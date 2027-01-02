import { api, db, InputFile, tasks } from 'sdk';
import { and, eq } from 'sdk/db';
import { focusView } from '../schema.js';
import { jubileeText } from '../lib/text.js';
import { normalizeFocusRadius, focusListMessage } from '../lib/tree.cjs';
import { parseGedcom, parseTree, trimImport, FLAT_FILE_SUFFIX } from '../lib/parse.cjs';
import { fileBaseOf } from '../lib/chart.cjs';
import { datelessFocusList } from '../lib/flat.cjs';
import { sendFlatPack } from '../lib/bot.js';
import { REL_DEFS, religiousYear } from '../lib/religion.cjs';
import { callbackToast, calendarToast, detailToast, exportProgress, exportToast, isSlashMenu } from '../lib/menu-layout.cjs';
import { telegramCaption } from '../lib/text.cjs';
import {
    isHelpText, GED_TTL, relMarkup, getSettings, patchSetting, startMarkup, chatAdmin, jubileeMarkup,
    recordOf, recordByXref, sendLong,
    deleteEventCascade, replaceWithGedcom, clearChatTree, countTreeRows,
    linkPairs, personRows, weddingRows, sendTreeBackup,
    NOT_FOR_GRAFT, cutLines,
    upcomingText, mmddToday, focusKeys, focusHasPair, focusHead, focusLabel, focusMarkup, focusMarkupState, canDeleteChatTree, splitText,
    focusWithSpouses, focusListKeys, focusSpousePairs, focusListText, focusDepth, sendGedPdf,
    applyTree, cutAndGraft, treeReport, chatFlatText, flatRows, flatRowsFrom,
    isDatelessView, loadDatelessView, datelessMarkup, deleteDatelessPerson, sendDatelessView, startWork, editWorkText, missingWorkMessage, VIEW_AGE,
} from '../lib/bot.js';
import { downloadDoc, runExportAction, sendFocus, sendJubilee } from './message.js';
import { withUpdateLog } from '../lib/update-log.js';
import { bindTreeDelete, consumeRuntimeLog, consumeTreeDelete, importDbStats, matchTreeDelete, readRuntimeLog } from '../lib/runtime-journal.js';
import { localDbStats, treeRowCount, presentDbStats, deleteQuestion, emptyTree, staleDelete } from '../lib/tree-stats.cjs';
import { cloudImportPanels } from '../lib/import-panel.js';
import { queueGedcomExport, stopGedcomExport } from '../tasks/exportGedcom.js';
import { cancelFileExport, queueFileExport, withFileExportOrigin } from '../lib/file-export-job.js';
import { eventForFocusCard, focusCardDepth } from '../lib/cloud-focus.js';
import { withChatGate, withChatReader } from '../lib/chat-gate.js';
import { cancelImportTask, importActionMarkup, importBlocksEdit, importProgressText,
    importTaskStatus, readImportTask, startImportTask, stopPanelImport } from '../lib/import-task-state.js';
import { finishInterruptedImport } from '../lib/import-watchdog.js';

const exportTap = /^(foc:)?export:(gedcom|html|epub|pdf|links|csv|bell)$/;
const treeDeleteTap = /^tree:delete:(yes|no):([a-z0-9]{1,40})(:origin)?$/;
const emptyInline = { inline_keyboard: [] };
const legacyMenuBell = data => data === 'bell' || data === 'bell:help';
const menuOrigin = message => message?.message_id > 0 && isSlashMenu(message.reply_markup, message.text);
const panelEditRefused = error => [400, 403, 404].includes(error?.code) && !missingWorkMessage(error) &&
    /can(?:not|'t) (?:edit|add|change|replace)|can(?:not|'t) be edited|not allowed to edit|no (?:text|media|caption) in the message|editing .*not supported|(?:unknown|unsupported) method|method not found/i
        .test(error.description ?? error.message ?? '');
const notModified = error => error?.code === 400 && /not modified/i.test(error.description ?? error.message ?? '');
const confirmedEdit = (result, id) => result === true || result?.message_id === id;

export default withUpdateLog('callback_query', async (cq, ctx, journal) => {
    const answer = text => answerCallback(cq, text, journal);
    const data = cq.data ?? '';
    const focusEdit = /^(?:foc[1-5]$|foc:(?:det|mon):)/.test(data);
    const run = () => handleCallback(cq, ctx, journal);
    let runPanel = run;
    if (!ctx?.local && cq.message?.chat?.id != null) {
        const origin = menuOrigin(cq.message);
        runPanel = () => withFileExportOrigin(cq, answer, journal, run);
        if (/^xf:[\da-z]+:(?:all|\d+)$/.test(cq.data ?? '')) return cancelFileExport(cq, answer, journal);
        const tapped = exportTap.exec(cq.data ?? '');
        if (tapped) {
            if (tapped[1] || origin) return queueFileExport('callback', cq, tapped[2], journal, answer, { origin: true });
            if (!tapped[1] && tapped[2] === 'gedcom')
                return queueGedcomExport(cq.message, journal, { id: cq.id, user: cq.from?.id, answer });
            return queueFileExport('callback', cq, tapped[2], journal, answer);
        }
        if (origin && legacyMenuBell(data)) return queueFileExport('callback', cq, 'bell', journal, answer, { origin: true });
        if (['bell', 'flat', 'tree', 'focbell', 'foctree', 'focflat', 'dateless:bell', 'dateless:tree', 'dateless:flat'].includes(cq.data))
            return queueFileExport('callback', cq, null, journal, answer);
        if (data === 'close' && await cancelFileExport(cq, answer, journal, true, { origin })) return;
    }
    if (ctx?.local || cq.message?.chat?.id == null || /^gedexport:stop(?::[a-z0-9]+)?$|^job:stop:/.test(cq.data ?? ''))
        return handleCallback(cq, ctx, journal);
    if (data === 'close') return run();
    if (data === 'tree:delete' || data.startsWith('tree:delete:no:') || staleDelete.test(data)) return runPanel();
    const busy = () => answer('Древо чата занято. Повторите позже.');
    if (!/^(?:doc:yes:|job:(?:yes|resume|no):|ged:|tree:delete:yes:|del1:|dateless:delete$|rel:)/.test(cq.data ?? ''))
        return withChatReader(cq.message.chat.id, `callback:${cq.id}`, busy,
            async () => await importBlocksEdit(cq.message.chat.id) ? busy() : focusEdit ? runPanel() : run(), journal);
    return withChatGate(cq.message.chat.id, cq.id, busy, () => /^(?:rel:|tree:delete:yes:)/.test(data) ? runPanel() : run(), journal,
        /^(?:doc:yes:|job:(?:yes|resume|no):)/.test(cq.data ?? '') ? 'import-admission' : 'mutation');
});

async function answerCallback(cq, text, journal, local = false, alert) {
    if (journal?.answered() === false) return;
    try {
        await api.answerCallbackQuery({ callback_query_id: cq.id,
            text: local ? text?.trim() || 'Готово' : callbackToast(cq, text),
            ...(alert !== undefined && { show_alert: alert }) });
    } catch (error) { journal?.error('callback.answer', error); }
}

async function handleTreeDelete(cq, ctx, journal, answer) {
    const { chat, message_id, message_thread_id } = cq.message;
    const chatId = chat.id, userId = cq.from?.id, local = ctx?.local;
    const target = { chat_id: chatId, ...(message_thread_id > 0 ? { message_thread_id } : {}) };
    const origin = local?.platform !== 'wb' && menuOrigin(cq.message);
    const updatePanel = async (text, reply_markup) => {
        const panel = { chat_id: chatId, message_id, reply_markup };
        try {
            const result = cq.message.document
                ? await api.editMessageCaption({ ...panel, caption: text })
                : await api.editMessageText({ ...panel, text });
            if (!confirmedEdit(result, message_id)) throw new Error('Delete panel edit not confirmed');
            return message_id;
        } catch (error) {
            if (notModified(error)) return message_id;
            if (!panelEditRefused(error)) throw error;
            return (await api.sendMessage({ ...target, text, reply_markup }))?.message_id;
        }
    };
    const strip = id => api.editMessageReplyMarkup({ chat_id: chatId, message_id: id, reply_markup: emptyInline })
        .catch(error => { if (!/not modified/i.test(error.description ?? error.message ?? '')) journal?.error('delete.markup', error); });
    if (staleDelete.test(cq.data)) {
        await answer('Устарело');
        await strip(message_id);
        return;
    }

    if (cq.data === 'tree:delete') {
        if (!await canDeleteChatTree(chat, userId, journal)) return answer('Только владелец чата');
        await answer('Статистика древа');
        let rows;
        try {
            rows = local ? await local.isolated(() => localDbStats(local.connection, chatId)) : await importDbStats(chatId);
        } catch (error) {
            journal?.error('delete.stats', error);
            const text = 'Не удалось получить статистику БД.';
            if (origin) await updatePanel(text, cq.message.reply_markup).catch(error => journal?.error('delete.panel', error));
            else await api.sendMessage({ ...target, text });
            return;
        }
        const hasTree = treeRowCount(rows) > 0;
        const text = `${presentDbStats(rows)}\n${hasTree ? deleteQuestion : emptyTree}`;
        const id = hasTree ? local ? await local.deletions.offer(chatId, userId, '', '')
            : cq.id.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(-32) || Date.now().toString(36) : null;
        const suffix = origin ? ':origin' : '';
        const reply_markup = id ? { inline_keyboard: [[
            { text: 'Да', callback_data: `tree:delete:yes:${id}${suffix}` },
            { text: 'Нет', callback_data: `tree:delete:no:${id}${suffix}` },
        ]] } : emptyInline;
        let panelId;
        if (origin && local) {
            try { panelId = await updatePanel(text, reply_markup); }
            catch (error) { journal?.error('delete.panel', error); }
        } else if (local) {
            try {
                await api.editMessageText({ chat_id: chatId, message_id, text, reply_markup });
                panelId = message_id;
            } catch (error) {
                if (/not modified/i.test(error.description ?? error.message ?? '')) return;
                panelId = (await api.sendMessage({ ...target, text, reply_markup }))?.message_id;
            }
        } else {
            try {
                const log = await readRuntimeLog(chatId);
                const document = new InputFile(new TextEncoder().encode(log || 'Журнала пока нет.\n'), 'log.txt', { type: 'text/plain' });
                let sent;
                if (origin) {
                    try {
                        const result = await api.editMessageMedia({ chat_id: chatId, message_id, reply_markup,
                            media: { type: 'document', media: document, caption: text } });
                        if (!confirmedEdit(result, message_id)) throw new Error('Log edit not confirmed');
                        sent = { message_id };
                    } catch (error) { if (!panelEditRefused(error)) throw error; }
                }
                if (!sent) sent = await api.sendDocument({ ...target, caption: text, reply_markup, document });
                if (!(Number.isSafeInteger(sent?.message_id) && sent.message_id > 0)) throw new Error('Log upload not confirmed');
                panelId = sent.message_id;
                try {
                    await consumeRuntimeLog(chatId, log);
                    journal?.discard();
                } catch (error) { journal?.error('delete.log.consume', error); }
            } catch (error) {
                journal?.error('delete.log', error);
                // A lost acknowledgement cannot justify a second publication or a live confirmation.
                if (origin) {
                    if (!panelEditRefused(error)) {
                        if (!missingWorkMessage(error)) await strip(message_id);
                        return;
                    }
                    panelId = await updatePanel(text + '\nЖурнал не приложен.', reply_markup)
                        .catch(error => journal?.error('delete.panel', error));
                } else panelId = (await api.sendMessage({ ...target, text: text + '\nЖурнал не приложен.', reply_markup }))?.message_id;
            }
        }
        if (id && Number.isSafeInteger(panelId) && panelId > 0) {
            try {
                if (local) await local.deletions.bind(chatId, id, panelId);
                else await bindTreeDelete(chatId, id, panelId, userId, GED_TTL);
            } catch (error) {
                journal?.error('delete.prompt.bind', error);
                await strip(panelId);
                const text = 'Не удалось сохранить запрос на удаление. Откройте статистику заново.';
                if (origin && panelId === message_id) await updatePanel(text, emptyInline).catch(error => journal?.error('delete.panel', error));
                else await api.sendMessage({ ...target, text });
            }
        }
        return;
    }

    const [, action, id, sourcePanel] = treeDeleteTap.exec(cq.data);
    const stale = 'Запрос устарел или недоступен';
    const match = () => local ? local.deletions.match(chatId, id, message_id, userId, GED_TTL)
        : matchTreeDelete(chatId, id, message_id, userId);
    const consume = row => local ? local.deletions.consume(chatId, id) : consumeTreeDelete(row);
    const row = await match();
    if (!row) return answer(stale);
    if (action === 'no') {
        if (!await consume(row)) return answer(stale);
        await answer('Удаление отменено');
        if (sourcePanel) await updatePanel('Удаление отменено.', emptyInline).catch(error => journal?.error('delete.panel', error));
        else await strip(message_id);
        return;
    }
    if (!await canDeleteChatTree(chat, userId, journal)) return answer('Только владелец чата');
    if (local ? local.importWriting?.() : await importBlocksEdit(chatId)) return answer('Идёт импорт древа');
    const stage = journal && (async name => { journal.step('delete.' + name); await journal.flush(); });
    let consumed = false, count;
    try {
        const remove = async () => {
            const current = await match();
            if (!current || !await consume(current)) return;
            consumed = true;
            await answer('Удаляю древо…');
            const n = await countTreeRows(chatId);
            if (n) await clearChatTree(chatId, undefined, stage);
            return n;
        };
        count = local ? await local.replaceTree(remove) : await remove();
    } catch (error) {
        journal?.error(null, error);
        if (!consumed) await answer('Не удалось удалить древо');
        const text = 'Не удалось завершить очистку древа. Подробности: / → 🗑️.';
        if (sourcePanel && consumed) await updatePanel(text, emptyInline).catch(error => journal?.error('delete.panel', error));
        else {
            if (consumed) await strip(message_id);
            await api.sendMessage({ ...target, text });
        }
        return;
    }
    if (!consumed) return answer(stale);
    await stage?.(`report count=${count}`);
    const text = count ? `Древо чата удалено. Строк древа: ${count}.` : emptyTree;
    if (sourcePanel) await updatePanel(text, emptyInline).catch(error => journal?.error('delete.panel', error));
    else {
        await strip(message_id);
        await api.sendMessage({ ...target, text });
    }
    journal?.step('delete.done');
}

export async function handleCallback(cq, ctx, journal) {
    const chatId = cq.message?.chat?.id;
    const cards = ctx?.local?.cards;
    const card = cards?.decodeCard(cq.data);
    const closeOnly = cards && (cards.isCardClose(card, chatId) || cq.data === 'dateless:close');
    const data = closeOnly ? 'close' : card ? cards.pollingAction(card) : cq.data || "";
    const exportTiming = () => ctx?.local?.exportTiming?.({ chat: chatId, message_id: cq.message?.message_id,
        callback: cq.id, scope: data === 'tree' ? 'chat' : 'focus' });
    const timed = (timing, stage, run) => timing ? timing.measure(stage, run) : run();
    const fileExport = ctx?.fileExport;
    const answer = (text, alert) => fileExport ? undefined : answerCallback(cq, text, journal, !!ctx?.local, !!alert);
    if (chatId == null || !cq.message.message_id) { await answer('Кнопка недоступна'); return; }
    if (data === 'tree:delete' || treeDeleteTap.test(data) || staleDelete.test(data))
        return handleTreeDelete(cq, ctx, journal, answer);
    const exportStop = !ctx?.local && /^gedexport:stop(?::([a-z0-9]+))?$/.exec(data);
    if (exportStop) return stopGedcomExport(chatId, cq.message.message_id, cq.from?.id, answer, journal, exportStop[1]);
    const panelAction = !ctx?.local && /^job:(stop|no|yes|resume):([1-9]\d*):([1-9]\d*)$/.exec(data);
    const updateImportPanel = (panelId, text, reply_markup) => api.editMessageText({ chat_id: chatId, message_id: panelId, text, reply_markup });
    async function queueImport(input, state, reset = false) {
        const { panelId, attempt } = input;
        try {
            try { await updateImportPanel(panelId, importProgressText + '.'.repeat(state.dots ?? 0), importActionMarkup(panelId, attempt)); }
            catch (error) { if (!/not modified/i.test(error?.description ?? error?.message ?? '')) throw error; }
            journal.step('import.task.enqueue');
            await journal.flush(reset && !state.replacement);
            await tasks.enqueue('importTree', input);
            journal.step('import.task.queued');
        } catch (error) {
            journal.error('import.task.enqueue', error);
            const job = await readImportTask(chatId, panelId);
            if (!job || job.status !== 'queued') return;
            const saved = JSON.parse(job.progress);
            if (saved.attempt !== attempt || saved.step !== input.step) return;
            await finishInterruptedImport(job, 'failed', '💥 Не удалось поставить импорт в очередь. Прежнее древо цело.', journal);
        }
    }
    if (panelAction) {
        const [, action, panel, id] = panelAction;
        if (action !== 'stop') { await answer('Запрос устарел. Перешлите файл.'); return; }
        const panelId = Number(panel), attempt = Number(id);
        let job = await readImportTask(chatId, panelId);
        let state = JSON.parse(job?.progress ?? '{}');
        if (!job || state.attempt !== attempt || cq.message.message_id !== panelId && cq.message.message_id !== state.backupPanel
            || job.fromId !== cq.from?.id && !await chatAdmin(cq.message.chat, cq.from?.id, journal)) {
            await answer('Кнопка недоступна');
            return;
        }
        let status = await stopPanelImport(job, state);
        if (status === 'stale' && ['preparing', 'applying'].includes(job.status)) {
            job = await readImportTask(chatId, panelId);
            state = JSON.parse(job?.progress ?? '{}');
            if (state.attempt === attempt) status = await stopPanelImport(job, state);
        }
        await answer(status === 'stale' ? 'Запрос устарел или недоступен' : 'Остановка импорта запрошена');
        if (status === 'cancelled' && !await finishInterruptedImport(job, 'cancelled', 'Импорт остановлен. Прежнее древо цело.', journal)) {
            const current = await readImportTask(chatId, panelId);
            const progress = JSON.parse(current?.progress ?? '{}');
            if (progress.attempt === attempt && await stopPanelImport(current, progress) === 'cancelled')
                await finishInterruptedImport(current, 'cancelled', 'Импорт остановлен. Прежнее древо цело.', journal);
        }
        return;
    }
    const stopImport = !ctx?.local && /^import:stop:([1-9]\d*)$/.exec(data);
    const resumeImport = !ctx?.local && /^import:resume:([1-9]\d*)$/.exec(data);
    if (resumeImport) {
        await answer('Запрос устарел. Перешлите файл.');
        return;
    }
    if (!ctx?.local && /^(?:del1:|dateless:delete$|ged:(?:rep|bak)(?::|$))/.test(data) && await importBlocksEdit(chatId)) {
        await answer('Идёт импорт древа');
        return;
    }
    if (stopImport) {
        const panelId = Number(stopImport[1]);
        const job = Number.isSafeInteger(panelId) && await importTaskStatus(chatId, panelId);
        const notice = job && JSON.parse(job.progress ?? '{}').noticeId;
        if (!job || notice !== undefined && notice !== cq.message.message_id
            || job.fromId !== cq.from?.id && !await chatAdmin(cq.message.chat, cq.from?.id, journal)) {
            await answer('Кнопка недоступна');
            return;
        }
        const stopped = await cancelImportTask(chatId, panelId);
        const current = !stopped && await importTaskStatus(chatId, panelId);
        await answer(stopped ? 'импорт остановлен' : current?.status === 'applying' || ['write', 'report'].includes(JSON.parse(current?.progress ?? '{}').phase)
            ? 'запись уже началась' : 'запрос устарел или недоступен');
        if (stopped) {
            journal.step('import.cancelled');
            await api.editMessageText({ chat_id: chatId, message_id: cq.message.message_id,
                text: 'Импорт остановлен. Прежнее древо не изменилось.', reply_markup: { inline_keyboard: [] } });
        }
        return;
    }
    let selected;
    if (cards && !closeOnly && (card || /^(?:~|det:|mon:|del1:|foc(?::|(?:[1-5]|bell|tree|flat)$)|dateless:)/.test(cq.data || ''))) {
        if (!card || card.chat !== chatId) { await answer(cards.STALE); return; }
        selected = ctx.local.focusEventAt && /^(?:focbell|dateless:bell)$/.test(data)
            ? await ctx.local.focusEventAt(chatId, card.xref, card.kind) : await recordByXref(chatId, card.xref, card.kind);
        if (!selected || cards.fingerprint(selected) !== card.hash) {
            await answer(cards.STALE);
            if (selected && card.kind === 'dateless') {
                const snapshot = await flatRows(chatId);
                const person = snapshot[0].find(row => row.key === card.xref);
                if (person) await sendDatelessView(chatId, person, snapshot, cq.message.message_id, cards, card.radius);
            } else if (selected && card.kind === 'family')
                await sendJubilee(chatId, selected, '', cq.message.message_id, cards, journal, ctx.local.platform === 'wb');
            else if (selected) {
                const key = selected.n + ' ' + selected.d;
                const radius = normalizeFocusRadius(card.radius, focusDepth(await linkPairs(chatId), await focusSpousePairs(chatId), key));
                await sendFocus(cq.message.chat, chatId, key, radius, selected.dd, cq.message.message_id,
                    '', false, card.xref, selected.dabt, cards, selected);
            }
            return;
        }
    }
    const cardMarkup = (markup, radius = card?.radius) => card ? cards.pollingMarkup(markup, { ...card, radius }) : markup;
    ctx?.local?.activateExport?.();
    const editMarkup = markup =>
        api.editMessageReplyMarkup({ chat_id: chatId, message_id: cq.message.message_id, reply_markup: markup })
            .catch(error => { if (!/not modified/i.test(error.description || error.message || '')) journal?.error('callback.markup', error); });
    const removePanel = async () => {
        if (!cq.message?.message_id || chatId == null) return false;
        try {
            const result = await api.deleteMessage({ chat_id: chatId, message_id: cq.message.message_id });
            if (ctx?.local && result !== true) throw new Error('deleteMessage not confirmed');
            return true;
        } catch (e) {
            if (missingWorkMessage(e)) return true;
            journal?.error('callback.close', e);
            console.error('close panel:', e.message);
            if (ctx?.local) {
                await api.sendMessage({ chat_id: chatId, text: 'Не удалось удалить сообщение.' }).catch(() => {});
            } else await answer('Не удалось удалить сообщение');
            return false;
        }
    };
    // как editOrigin в VK: при неудачной правке (сообщение старое/удалено) —
    // новым сообщением; «message is not modified» (повторное нажатие) глушим
    const editText = (text, markup, parseMode) =>
        api.editMessageText({ chat_id: chatId, message_id: cq.message.message_id, text, parse_mode: parseMode, reply_markup: markup })
            .catch(e => {
                if (e && /not modified/i.test(e.description || e.message || "")) return;
                journal?.error('callback.edit', e);
                console.error("editMessageText:", e.message, "— отправляю сообщением");
                return api.sendMessage({ chat_id: chatId, text, parse_mode: parseMode,
                    reply_markup: ctx?.local ? { inline_keyboard: [] } : markup })
                    .catch(error => journal?.error('callback.edit.fallback', error));
            });

    const legacyWbBell = ctx?.local?.platform === 'wb' && ['bell', 'bell:help', 'focbell'].includes(data);
    const legacyLocalMenuBell = ctx?.local?.runSourceExport && menuOrigin(cq.message) && legacyMenuBell(data);
    const tapped = exportTap.exec(data);
    if (tapped || legacyWbBell || legacyLocalMenuBell) {
        const [, focused, format] = tapped ?? [null, data === 'focbell', 'bell'];
        let rec = null, radius = 1;
        if (focused) {
            const row = card ? { pkey: selected.n + ' ' + selected.d, radius: card.radius }
                : fileExport?.focus ?? (legacyWbBell ? await db.select().from(focusView)
                    .where(eq(focusView.chatId, chatId), eq(focusView.messageId, cq.message.message_id)).get() : null);
            if (row && !isDatelessView(row)) {
                const lookup = (fileExport ?? ctx?.local)?.addressedEvents;
                if (row.xref || row.fx) {
                    rec = await fileExport.focusEventAt(chatId, row.xref ?? row.fx, row.fx ? 'family' : 'person');
                    if (rec && `${rec.n} ${rec.d}` !== row.pkey) rec = null;
                } else rec = selected ?? (lookup ? (await lookup(chatId, row.pkey))[0] : await recordOf(chatId, row.pkey));
                radius = row.radius;
            }
            if (!rec) {
                const text = 'Карточка устарела. Откройте фокус заново.';
                if (fileExport) await api.sendMessage({ chat_id: chatId, text,
                    ...(cq.message.message_thread_id > 0 ? { message_thread_id: cq.message.message_thread_id } : {}),
                    reply_parameters: { message_id: cq.message.message_id, allow_sending_without_reply: true } });
                else await answer(text);
                return;
            }
        }
        await answer(exportToast(format));
        const head = focused && ctx?.local ? focusHead(`${rec.n} ${rec.d}`, radius, rec.dd, rec.dabt) : undefined;
        if (focused && ctx?.local?.platform === 'wb') ctx.local.setFocusExportHead?.(head);
        const { chat, message_id, message_thread_id } = cq.message;
        const outputFormat = format === 'csv' && ctx?.local?.buildXlsx ? 'xlsx' : format;
        const run = () => runExportAction(outputFormat, { chat, message_id, message_thread_id, ownerId: cq.from?.id,
            publishAttachment: ctx?.local?.publishAttachment }, rec, radius, ctx, journal);
        if (ctx?.local?.runSourceExport && (focused ? card && message_id > 0 : menuOrigin(cq.message)))
            return ctx.local.runSourceExport(format, run, head);
        return run();
    }

    // большой текст — ВЕСЬ текст одним файлом: «.ged.txt» (роспись древа) либо
    // «.txt» (список событий); не выложился — ошибка. Файл — ответом на то же
    // сообщение (к которому кнопки), а не отдельным; после выкладки — правка:
    // ⏳ снимается, ✂️ остаётся (признак «не влезло — полное в файле»);
    // finalText — сообщение с ✂️
    const tailDoc = async (text, nameBase, ext = ".ged.txt", finalText = null, markup = undefined) => {
        const base = fileBaseOf(nameBase || "Продолжение") + ext;
        const make = () => {
            const content = "\uFEFF" + (text.trimStart().toLowerCase().startsWith(NOT_FOR_GRAFT.toLowerCase())
                ? text : NOT_FOR_GRAFT + "\n" + text);
            const bytes = new TextEncoder().encode(content);
            return fileExport ? fileExport.file(bytes, base, { type: 'text/plain' }) : new InputFile(bytes, base, { type: 'text/plain' });
        };
        const reply_parameters = { message_id: cq.message.message_id, allow_sending_without_reply: false };
        try {
            const publish = fileExport?.publishAttachment ?? ctx?.local?.publishAttachment;
            if (publish) await publish(chatId, reply_parameters, ext.slice(1), () => [make()]);
            else await api.sendDocument({ chat_id: chatId, document: make(), reply_parameters });
            if (finalText !== null)
                await editWorkText(chatId, cq.message.message_id, finalText, markup);
            return;
        } catch (e) {
            if (missingWorkMessage(e)) return;
            journal?.error('callback.document', e);
            console.error("tail document:", e.message);
            if (finalText !== null) {
                await editWorkText(chatId, cq.message.message_id, finalText + "\n💥 Не удалось выложить файл.", markup);
                return;
            }
            await api.sendMessage({ chat_id: chatId,
                text: "💥 Не удалось выложить файл " + base });
        }
    };

    if (data.startsWith("rel:")) {
        const telegram = ctx?.local?.platform !== 'wb';
        if (telegram && (cq.message.chat.type !== 'private' || cq.from?.id !== chatId))
            return answer('Календарь доступен только в личном чате');
        const key = data.slice(4).replace(/:shown$/, '');
        if (!Object.hasOwn(REL_DEFS, key)) { await answer('Календарь недоступен'); return; }
        const head = REL_DEFS[key].icon + " " + REL_DEFS[key].name + " дни";
        // календарь уже показан в этом сообщении (заголовок совпадает) — toggle,
        // иначе первый тап: показать календарь (как в VK-боте)
        const cur = cq.message.text ?? cq.message.caption;
        const shown = cards ? data === `rel:${key}:shown` : cur?.split('\n', 1)[0] === head;
        if (shown) {
            const enabled = await patchSetting(chatId, key);
            await answer(enabled ? 'Подписка включена' : 'Подписка выключена');
        } else {
            await answer(calendarToast(key));
        }
        const text = head + '\n' + religiousYear(key);
        const markup = relMarkup(chatId, await getSettings(chatId), key);
        if (!telegram) await editText(text, markup);
        else {
            const fallback = () => api.sendMessage({ chat_id: chatId, text, reply_markup: markup,
                ...(cq.message.message_thread_id > 0 ? { message_thread_id: cq.message.message_thread_id } : {}) });
            if (cq.message.document && text.length > 1024) return fallback();
            try {
                if (cq.message.document) await api.editMessageCaption({ chat_id: chatId, message_id: cq.message.message_id, caption: text, reply_markup: markup });
                else await api.editMessageText({ chat_id: chatId, message_id: cq.message.message_id, text, reply_markup: markup });
            } catch (error) {
                if (notModified(error)) return;
                journal?.error('calendar.edit', error);
                if (panelEditRefused(error)) await fallback();
            }
        }
        return;
    }

    // сообщение со справкой (/start) редактировать нельзя — только тост;
    // в остальных (со списком событий) при пустом списке стираем показанное
    const isHelp = data === 'bell:help' || isHelpText(cq.message?.text);

    if (data === "bell" || cards && data === 'bell:help') {
        // список событий (.txt): всегда рендер по ММ-ДД, без подписного
        // переключения тапом; список начинается с сегодня — что не влезает
        // в сообщение, просто отрезаем
        // список событий: круговой порядок «от сегодня» (как religiousYear)
        const mmdd = mmddToday();
        const list = fileExport ? await fileExport.bellText(mmdd)
            : ctx?.local?.bellText ? await ctx.local.bellText(chatId, mmdd) : await upcomingText(chatId, false, mmdd);
        fileExport?.bellCheck();
        const showBell = (text, markup) => fileExport
            ? fileExport.publishText(cq.message.message_id, editWorkText, chatId, cq.message.message_id, text, markup)
            : editText(text, markup);
        if (!list) {
            if (!isHelp) await showBell("Событий нет", cq.message.reply_markup);
            await answer("Событий нет");
            return;
        }
        await answer(exportToast('bell'));
        // список в этом же сообщении, клавиатура с той же подпиской
        const markup = await startMarkup(cq.message.chat, await canDeleteChatTree(cq.message.chat, cq.from?.id, journal),
            chatId, await getSettings(chatId));
        // целые строки, суммарно не превышающие лимит сообщения
        const shownList = cutLines(list, 4000);
        await showBell(shownList || "Событий нет", markup);
        return;
    }

    if (data === "flat") {
        // «-+=» — родословная роспись -+= древа чата: ВСЕГДА файлом .ged.txt — правка
        // этого сообщения «⏳», файл ответом на него, потом ⏳ → невидимый
        // символ (sendFlatPack с key=null; клавиатура остаётся на сообщении)
        if (ctx?.local) await answer(exportToast('links'));
        const markup = await startMarkup(cq.message.chat, await canDeleteChatTree(cq.message.chat, cq.from?.id, journal),
            chatId, await getSettings(chatId));
        if (!ctx?.local) await answer(exportToast('links'));
        await sendFlatPack(chatId, null, "", null,
            { edit: { message_id: cq.message.message_id, markup } }, ctx?.local, journal, fileExport);
        return;
    }

    // строка focus_view по сообщению с кнопками
    const fvOf = async () =>
        db.select().from(focusView).where(eq(focusView.chatId, chatId), eq(focusView.messageId, cq.message.message_id)).get();

    // события чата записями {n,d,h,m,dd} (персоны + свадьбы);
    // Фильтрация неточных дат — в общих форматтерах tree.cjs.
    const items = async () => [...await personRows(chatId), ...await weddingRows(chatId)];
    // пол по ключу «Имя Д» (ярлыки родства)
    const sexOf = async () => (rows => k => (rows.find(r => r.n + " " + r.d === k) || {}).sex ?? null)
        (await personRows(chatId));
    // Метаданные радиуса без построения списка: часы показываем до обхода родни.
    const radiusOf = async (key, fvRadius, source) => {
        const pairs = source ? source.edges.map(l => [l.parent, l.child]) : await linkPairs(chatId);
        const spPairs = await focusSpousePairs(chatId, source && flatRowsFrom(source));
        const depth = Math.max(1, focusDepth(pairs, spPairs, key));
        const r = normalizeFocusRadius(fvRadius, depth);
        return [r, pairs, spPairs, depth];
    };

    if (data === "close" || /^work:cancel:\d+$/.test(data)) {
        const work = data !== 'close';
        if (work && cq.message?.chat?.type !== 'private' && (!cq.from?.id || data !== 'work:cancel:' + cq.from.id)) {
            await answer('Только инициатор операции');
            return;
        }
        if (ctx?.local) await answer(work ? 'Экспорт отменён' : 'Закрываю');
        if (await removePanel()) {
            if (!work) await db.delete(focusView).where(and(eq(focusView.chatId, chatId), eq(focusView.messageId, cq.message.message_id))).run();
            if (!ctx?.local) await answer(work ? 'Экспорт отменён' : 'Закрываю');
        }
        return;
    }

    if (data.startsWith('dateless:')) {
        const action = data.slice('dateless:'.length);
        const select = /^[1-5]$/.test(action);
        if (!select && !['close', 'delete', 'bell', 'tree', 'flat'].includes(action)) { await answer('Кнопка недоступна'); return; }
        const messageId = cq.message?.message_id;
        const stale = 'сообщение устарело — найдите персону заново';
        const stream = ctx?.local?.focusBell ?? fileExport?.focusBell;
        if (action === 'bell' && stream && chatId != null && messageId && (card || cq.message.date !== 0)) {
            const row = card ?? await fvOf();
            if (!row || !card && (!isDatelessView(row) || row.ts < Date.now() - VIEW_AGE)) { await answer(stale); return; }
            let expected, key = card?.xref;
            if (!card) {
                try { expected = row.pkey.slice('dateless:'.length); [key] = JSON.parse(expected); }
                catch { await answer(stale); return; }
            }
            let work;
            try {
                if (ctx?.local?.platform === 'wb') {
                    await answer(exportToast('bell'));
                    work = await startWork(chatId, { ...cq.message, ownerId: cq.from?.id }, exportProgress('bell'));
                }
                const result = await stream(chatId, key, row.radius, {
                    mmdd: mmddToday(), chain: (await getSettings(chatId)).fynny, dateless: { expected },
                    heading: { prefix: NOT_FOR_GRAFT },
                });
                if (!result) { if (work) await work.finish(stale); else await answer(stale); return; }
                const { label, person, body, radius, depth, hasEvents } = result;
                const title = NOT_FOR_GRAFT + '\n' + (label.length > 3000 ? label.slice(0, 2999) + '…' : label);
                if (!work) await answer(exportToast('bell'));
                const text = focusListMessage(title, '\n' + focusHead(person.name, radius) + '\n' + (hasEvents ? body : '(в радиусе нет событий)'));
                const markup = cardMarkup(datelessMarkup(radius, depth), radius);
                if (work) await work.finish(text);
                else if (fileExport) await fileExport.publishText(messageId, editWorkText, chatId, messageId, text, markup);
                else await api.editMessageText({ chat_id: chatId, message_id: messageId, text, reply_markup: markup }).catch(e => {
                    if (!/not modified/i.test(e.description || e.message || '')) journal?.error('dateless.edit', e);
                });
            } catch (e) {
                journal?.error('dateless.focus', e);
                if (work) await work.finish('Не удалось подготовить список').catch(error => journal?.error('dateless.edit', error));
                else await answer('Не удалось подготовить список');
            }
            return;
        }
        const view = chatId != null && messageId && (card || cq.message.date !== 0) ? await loadDatelessView(chatId, messageId, card) : null;
        if (!view?.text) { await answer(stale); return; }
        const { row, person, scope, snapshot, text } = view;
        const rowWhere = and(eq(focusView.chatId, chatId), eq(focusView.id, row.id), eq(focusView.messageId, messageId),
            eq(focusView.pkey, row.pkey));
        if (action === 'close') {
            if (await removePanel()) {
                if (!card) await db.delete(focusView).where(rowWhere).run();
                await answer('Закрываю');
            }
            return;
        }
        if (action === 'delete') {
            if (!(await chatAdmin(cq.message.chat, cq.from?.id, journal))) { await answer('только владелец'); return; }
            if (!card && !(await db.select().from(focusView).where(rowWhere).get())) { await answer(stale); return; }
            const remove = async () => {
                if (card) {
                    const current = await recordByXref(chatId, card.xref, card.kind);
                    if (!current || cards.fingerprint(current) !== card.hash) return false;
                }
                return deleteDatelessPerson(chatId, person);
            };
            if (await (card ? ctx.local.replaceTree(remove) : remove())) {
                await editText('🗑 Персона удалена: ' + person.name, { inline_keyboard: [] });
                await answer('Персона удалена');
            } else await answer(card ? cards.STALE : stale);
            return;
        }
        const depth = scope.depthOf(person.key);
        const radius = normalizeFocusRadius(select ? Number(action) : row.radius, depth);
        const head = focusHead(person.name, radius);
        const label = text + '\n\n' + head;
        const kb = cardMarkup(datelessMarkup(radius, depth), radius);
        // The context belongs only to this message; never copy its keyboard to a fallback reply.
        const edit = (body, markup = kb) => api.editMessageText({ chat_id: chatId, message_id: messageId,
            text: body, reply_markup: markup }).catch(e => {
            if (!/not modified/i.test(e.description || e.message || '')) {
                journal?.error('dateless.edit', e);
                console.error('dateless edit:', e.message);
            }
        });
        try {
            if (select) {
                if (Number(action) !== radius) { await answer('радиус недоступен'); return; }
                if (!card) await db.update(focusView).set({ radius }).where(rowWhere).run();
                await answer(`${radius}: ${focusLabel(radius)}`);
                await edit(focusListMessage(text, head));
            } else if (action === 'bell') {
                await answer(exportToast('bell'));
                const body = datelessFocusList(snapshot, scope, person.key, radius, mmddToday(), (await getSettings(chatId)).fynny);
                await edit(focusListMessage(text, '\n' + head + '\n' + (body || '(в радиусе нет событий)')));
            } else if (action === 'tree') {
                const timing = exportTiming();
                let status = 'error';
                try {
                const keys = { xrefs: [...scope.keysOf(person.key, radius)], heroXref: person.key, snapshot, text: label };
                const pack = await timed(timing, 'pack', () => ctx?.local?.buildFlat
                    ? ctx.local.buildFlat(chatId, keys) : chatFlatText(chatId, keys, snapshot));
                if (!pack) { status = 'empty'; await answer('древо пусто'); return; }
                await answer(exportToast('gedcom'));
                status = await sendGedPdf(chatId, keys, head, person.name, pack, await getSettings(chatId), messageId, kb, snapshot, person.key,
                      timing, ctx?.local?.exportSignal, ctx?.local, journal, fileExport, radius);
                } finally { timing?.finish(status); }
            } else {
                await answer(exportToast('links'));
                await sendFlatPack(chatId, { xref: person.key, snapshot, pairs: scope.pairs }, label, null,
                       { edit: { message_id: messageId, markup: kb }, heroKey: person.name, heroXref: person.key, radius }, ctx?.local, journal, fileExport);
            }
        } catch (e) {
            journal?.error('dateless.focus', e);
            console.error('dateless focus:', e);
            await edit(focusListMessage(text, '💥 Не удалось подготовить ответ. Попробуйте ещё раз.'));
        }
        return;
    }

    if (data.startsWith("del1:")) {
        // 👎 — удалить событие правкой сообщения (как реакция 👎 в VK-боте);
        // xref — персоны (INDI) либо fam-пары (свадьба/развод)
        const xref = data.slice(5);
        const rec = selected ?? await recordByXref(chatId, xref);
        if (!rec) { await answer("Событие не найдено"); return; }
        // связи персоны, свадьба пары «Имя+Имя», висячие кандидаты, семьи
        if (card && !rec.fx && ctx.local.eventConflicts) {
            const conflicts = ctx.local.eventConflicts;
            const duplicates = conflicts.matches([...await personRows(chatId), ...await weddingRows(chatId, true)], rec.n + ' ' + rec.d);
            if (duplicates.length > 1) {
                await answer('Сначала разделите совпадающие записи');
                for (const part of conflicts.reportParts(conflicts.report(duplicates))) await api.sendMessage({ chat_id: chatId, text: part });
                return;
            }
        }
        if (card) {
            const deleted = await ctx.local.replaceTree(async () => {
                const current = await recordByXref(chatId, xref, card.kind);
                if (!current || cards.fingerprint(current) !== card.hash) return false;
                await deleteEventCascade(chatId, current.n + ' ' + current.d, current);
                return true;
            });
            if (!deleted) { await answer(cards.STALE); return; }
        } else await deleteEventCascade(chatId, rec.n + " " + rec.d);
        await editText("🗑 Событие удалено: " + rec.n + " " + rec.d, { inline_keyboard: [] });
        await answer('Событие удалено');
        console.log("deleted:", rec.n, rec.d, "xref", xref, "chat", chatId);
        return;
    }

    const detailTap = /^(foc:)?(det|mon):(.+)$/.exec(data);
    if (detailTap) {
        // 👀/🌙 — тоггл детальности правкой сообщения (подпись кнопки —
        // состояние: 👀 на сжатом, 🌙 на подробном); xref — персоны (INDI)
        // либо fam-пары (свадьба/развод)
        const [, inFocus, action, xref] = detailTap;
        const cloudFocus = inFocus && !ctx?.local;
        const focus = cloudFocus ? await fvOf() : undefined;
        const record = cloudFocus ? await eventForFocusCard(chatId, cq.message, focus) : undefined;
        const rec = selected ?? (record === undefined ? await recordByXref(chatId, xref) : record);
        if (!rec || cloudFocus && (rec.xref ?? rec.fx) !== xref) { await answer("Событие не найдено"); return; }
        const expand = action === 'det';
        const key = `${rec.n} ${rec.d}`;
        const depth = cloudFocus ? await focusCardDepth(chatId, key, journal)
            : focusDepth(await linkPairs(chatId), await focusSpousePairs(chatId), key);
        if (inFocus) {
            const row = card ?? focus ?? await fvOf();
            if (!row || !card && row.pkey !== rec.n + ' ' + rec.d) { await answer('Карточка устарела'); return; }
            const radius = normalizeFocusRadius(row.radius, depth);
            if (ctx?.local?.platform === 'tg') {
                try {
                    if (await renderFocus(rec, radius, depth, expand, true) === false) return;
                } catch (error) {
                    journal?.error('focus.detail.edit', error);
                    return answer('Не удалось обновить карточку');
                }
            } else await renderFocus(rec, radius, depth, expand, cloudFocus || ctx?.local?.platform === 'wb');
            await answer(detailToast(expand));
            return;
        }
        // строка focusView по id сообщения — чтобы foc*/focbell/foctree
        // работали и на развёрнутом отчёте, и на сжатом юбилее (радиус 1)
        if (!card) {
        await db.delete(focusView).where(and(eq(focusView.chatId, chatId), eq(focusView.messageId, cq.message.message_id))).run();
        await db.insert(focusView).values({
            chatId, messageId: cq.message.message_id, pkey: rec.n + " " + rec.d, radius: 1, ts: Date.now(),
        }).run();
        }
        await editText(jubileeText(rec, '', expand),
            cardMarkup(jubileeMarkup(xref, depth, expand, rec.n.includes('+'), ctx?.local?.platform === 'wb')), 'HTML');
        await answer(detailToast(expand));
        return;
    }

    // 🧬 — роспись всего чата, включая персоны без связей.
    if (data === "tree") {
        if (ctx?.local) await answer(exportToast('gedcom'));
        const kb = cq.message.reply_markup ?? (ctx?.local ? startMarkup(cq.message.chat,
            await canDeleteChatTree(cq.message.chat, cq.from?.id, journal), chatId, await getSettings(chatId)) : undefined);
        const timing = exportTiming();
        let status = 'error';
        try {
            const snapshot = await timed(timing, 'snapshot', () => flatRows(chatId));
            const pack = await timed(timing, 'pack', () => ctx?.local?.buildFlat
                ? ctx.local.buildFlat(chatId, null) : chatFlatText(chatId, null, snapshot));
            if (!pack.trim()) {
                status = 'empty';
                if (ctx?.local) await editText('Древо чата\n(древо пусто)', kb);
                else await answer('древо пусто');
                return;
            }
            if (!ctx?.local) await answer(exportToast('gedcom'));
            status = await sendGedPdf(chatId, undefined, "Древо чата", null, pack,
                await getSettings(chatId), cq.message.message_id, kb, snapshot, undefined, timing, ctx?.local?.exportSignal, ctx?.local, journal, fileExport);
        } catch (e) {
            if (ctx?.local?.exportSignal?.aborted) { status = 'closed'; return; }
            journal?.error('export.dna', e);
            console.error("DNA export:", e);
            await editWorkText(chatId, cq.message.message_id, "💥 Не удалось подготовить древо. Попробуйте ещё раз.", kb);
        } finally { timing?.finish(status); }
        return;
    }

    // фокус-сообщение: радиус родни 1–5, 🔔/🧬 в радиусе; «-+=» — ветвь героя
    if (!ctx?.local && /^foc[1-5]$/.test(data)) {
        const want = Number(data.slice(3));
        const point = async name => { journal?.step(name); await journal?.flush(); };
        await point(`focus.radius.start panel=${cq.message.message_id} want=${want} markup=${+Boolean(cq.message.reply_markup)}`);
        const row = await fvOf();
        if (!row || isDatelessView(row) || row.ts < Date.now() - VIEW_AGE) {
            journal?.step('focus.radius.stale panel');
            return answer('Карточка устарела. Откройте фокус заново.');
        }
        let rec, radius, depth;
        try {
            rec = await eventForFocusCard(chatId, cq.message, row, true);
            if (!rec) {
                journal?.step('focus.radius.stale record');
                return answer('Карточка устарела. Откройте фокус заново.');
            }
            await point('focus.radius.depth');
            depth = Math.max(1, await focusCardDepth(chatId, row.pkey, journal));
            radius = normalizeFocusRadius(want, depth);
        } catch (error) {
            journal?.error('focus.radius.resolve', error);
            return answer('Не удалось рассчитать радиус');
        }
        if (radius !== want) return answer('Этот радиус недоступен');
        await answer(`${radius}: ${focusLabel(radius)}`);
        const detail = focusMarkupState(cq.message.reply_markup).detail;
        const markup = focusMarkup(cq.message.chat, chatId, null, radius, depth, rec.xref ?? rec.fx, detail);
        const utf8 = new TextEncoder();
        markup.inline_keyboard = markup.inline_keyboard.map(buttons => buttons.filter(b => utf8.encode(b.callback_data).length <= 64)).filter(buttons => buttons.length);
        const target = { chat_id: chatId, message_id: cq.message.message_id, reply_markup: markup };
        try {
            await point(`focus.radius.edit radius=${radius}`);
            try {
                const head = focusHead(row.pkey, radius, rec.dd, rec.dabt);
                if (cq.message.document || cq.message.photo?.length) await editMediaRadius(head, markup);
                else if (!confirmedEdit(await api.editMessageText({ ...target, text: head }), target.message_id))
                    throw new Error('Radius panel edit not confirmed');
            } catch (error) { if (!notModified(error)) throw error; }
            const saved = await db.update(focusView).set({ radius }).where(eq(focusView.id, row.id), eq(focusView.radius, row.radius)).run();
            journal?.step(`focus.radius.done saved=${saved.rowsAffected}`);
        } catch (error) { journal?.error('focus.radius.edit', error); }
        return;
    }
    if (/^foc[1-5]$/.test(data) || data === "focbell" || data === "foctree" || data === "focflat") {
        const row = card ? { pkey: selected.n + ' ' + selected.d, radius: card.radius } : await fvOf();
        if (!row || isDatelessView(row)) { await answer("сообщение устарело — ответьте «/» на триггер заново"); return; }
        const focus = ctx?.local ?? fileExport;
        const source = data === 'focbell' && !focus?.focusBell ? await fileExport?.bellRows() : undefined;
        const people = source && await personRows(chatId, source);
        const rec = selected ?? (people ? people.find(r => r.n + ' ' + r.d === row.pkey)
            : data === 'focbell' && focus?.addressedEvents ? (await focus.addressedEvents(chatId, row.pkey))[0]
                : await recordOf(chatId, row.pkey));
        if (!rec) { await answer("персона не найдена"); return; }
        const selectRadius = /^foc[1-5]$/.test(data);
        const currentDetail = card?.detail ?? (cq.message.reply_markup?.inline_keyboard ?? []).flat()
            .some(button => button.text === '🌙');
        const wantR = selectRadius ? Number(data.slice(3)) : row.radius;
        let streamed;
        if (data === 'focbell' && focus?.focusBell) {
            try {
                streamed = await focus.focusBell(chatId, row.pkey, wantR, {
                    mmdd: mmddToday(), chain: (await getSettings(chatId)).fynny, firstSex: true,
                    heading: { key: row.pkey, tail: focusHead('', 1, rec.dd, rec.dabt).slice(2) },
                });
            } catch (e) {
                journal?.error('focus.list', e);
                await answer('Не удалось подготовить список');
                return;
            }
        }
        const [radius, pairs, spPairs, depth] = streamed ? [streamed.radius, null, null, streamed.depth] : await radiusOf(row.pkey, wantR, source);
        // xref для единых кнопок 👎/👀 (персона — xref, свадьба — fx fam-пары)
        const fxref = rec.xref ?? rec.fx ?? null;
        // список всегда по ММ-ДД (сортировка подписки касается только дампа)
        const byFull = false;
        const head = focusHead(row.pkey, radius, rec.dd, rec.dabt);
        if (selectRadius && ctx?.local?.platform === 'tg' && (cq.message.document || cq.message.photo?.length)) {
            await answer(`${radius}: ${focusLabel(radius)}`);
            const markup = cardMarkup(focusMarkup(cq.message.chat, chatId, null, radius, depth, fxref, currentDetail), radius);
            try {
                await editMediaRadius(head, markup);
                if (!card) await db.update(focusView).set({ radius }).where(eq(focusView.id, row.id)).run();
            } catch (error) { journal?.error('focus.radius.edit', error); }
            return;
        }
        if (selectRadius && !card)
            await db.update(focusView).set({ radius }).where(eq(focusView.id, row.id)).run();
        if (data !== 'foctree') await answer(selectRadius ? `${radius}: ${focusLabel(radius)}` : exportToast(null, data));
        if (selectRadius) {
            await renderFocus(rec, radius, depth, currentDetail);
            return;
        }
        const isFocused = card?.focus ?? focusMarkupState(cq.message.reply_markup).focus;
        const legacyMarkup = s => cardMarkup(isFocused || !fxref
            ? focusMarkup(cq.message.chat, chatId, s, radius, depth, fxref, currentDetail)
            : jubileeMarkup(fxref, depth, currentDetail, rec.n.includes('+')), radius);
        const loading = exportProgress('bell');
        if (data === "focbell") {
            let kb = cq.message.reply_markup;
            // Не создаём отдельное сообщение с вечными часами, если правка недоступна.
            if (!fileExport && !(await editWorkText(chatId, cq.message.message_id, head + "\n" + loading, kb))) return;
            let text;
            try {
                const sexMap = people && new Map(people.map(r => [r.n + ' ' + r.d, r.sex]));
                const s = await getSettings(chatId);
                let body = streamed?.body;
                if (!streamed) {
                    const sex = sexMap ? key => sexMap.get(key) ?? null : await sexOf();
                    const keys = focusListKeys(pairs, spPairs, row.pkey, radius, sex, true);
                    body = focusListText(people ? [...people, ...await weddingRows(chatId, false, source)] : await items(),
                        keys, row.pkey, pairs, spPairs, sex, byFull, mmddToday(), radius, s.fynny);
                }
                fileExport?.bellCheck();
                kb = legacyMarkup(s);
                text = focusListMessage(head, (streamed ? streamed.hasEvents : body) ? body : "(в радиусе нет событий)");
            } catch (e) {
                journal?.error('focus.list', e);
                console.error("focus list:", e);
                text = head + "\nНе удалось подготовить список. Попробуйте ещё раз.";
            }
            if (fileExport) await fileExport.publishText(cq.message.message_id, editWorkText, chatId, cq.message.message_id, text, kb);
            else await editWorkText(chatId, cq.message.message_id, text, kb);
            return;
        }
        // 🧬 в радиусе: полная роспись выбранной родни и включённые файлы.
        if (data === "foctree") {
            const kb = cq.message.reply_markup;
            const timing = exportTiming();
            let status = 'error';
            try {
                const keys = focusListKeys(pairs, spPairs, row.pkey, radius, await sexOf(), false);
                const snapshot = keys.length ? await timed(timing, 'snapshot', () => flatRows(chatId)) : null;
                const pack = snapshot ? await timed(timing, 'pack', () => ctx?.local?.buildFlat
                    ? ctx.local.buildFlat(chatId, keys) : chatFlatText(chatId, keys, snapshot)) : '';
                if (!pack.trim() || pack.trim() === NOT_FOR_GRAFT) { status = 'empty'; await answer("древо пусто"); return; }
                await answer(exportToast('gedcom'));
                const s = await getSettings(chatId);
                status = await sendGedPdf(chatId, keys, head, row.pkey, pack, s, cq.message.message_id,
                    (card ? null : kb) ?? legacyMarkup(s), snapshot, fxref, timing, ctx?.local?.exportSignal, ctx?.local, journal, fileExport, radius);
            } catch (e) {
                journal?.error('export.dna', e);
                console.error("DNA export:", e);
                await editWorkText(chatId, cq.message.message_id, head + "\n💥 Не удалось подготовить древо. Попробуйте ещё раз.", kb);
            } finally { timing?.finish(status); }
            return;
        }
        // «-+=» на фокусе: роспись ВЕТВИ героя (.ged.txt) — вся глубина, герой
        // первой строкой; реплай правленной росписью на цитату заменяет ветвь
        if (data === "focflat") {
            const kb = cq.message.reply_markup;
            try {
            const fKb0 = legacyMarkup(await getSettings(chatId));
            await sendFlatPack(chatId, row.pkey, head, null,
                  { edit: { message_id: cq.message.message_id, markup: fKb0 }, heroKey: row.pkey, heroXref: fxref, radius }, ctx?.local, journal, fileExport);
            } catch (e) {
                journal?.error('export.flat', e);
                console.error("flat export:", e);
                await editWorkText(chatId, cq.message.message_id, head + "\n💥 Не удалось подготовить ветвь. Попробуйте ещё раз.", kb);
            }
            return;
        }
    }

    async function editMediaRadius(head, reply_markup) {
        const message_id = cq.message.message_id;
        try {
            const result = await api.editMessageCaption({ chat_id: chatId, message_id, caption: telegramCaption(head), reply_markup,
                ...(cq.message.photo?.length && { show_caption_above_media: true }) });
            if (!confirmedEdit(result, message_id)) throw new Error('Radius panel edit not confirmed');
        } catch (error) { if (!notModified(error)) throw error; }
    }

    async function renderFocus(rec, radius, depth, detail, jubilee = false) {
        const head = focusHead(rec.repairLabel ?? rec.n + ' ' + rec.d, radius, rec.dd, rec.dabt);
        const markup = cardMarkup(focusMarkup(cq.message.chat, chatId, await getSettings(chatId), radius, depth, rec.xref ?? rec.fx, detail), radius);
        if (jubilee && (!ctx?.local || ctx.local.platform === 'tg')) {
            const text = jubileeText(rec, '', detail);
            const target = { chat_id: chatId, message_id: cq.message.message_id, parse_mode: 'HTML', reply_markup: markup };
            const media = cq.message.document || cq.message.photo?.length;
            if (text.length > (media ? 1024 : 4000)) {
                await answer('Юбилей не помещается при правке сообщения');
                return false;
            }
            try {
                if (media) {
                    const result = await api.editMessageCaption({ ...target, caption: text,
                        ...(cq.message.photo?.length && { show_caption_above_media: true }) });
                    if (ctx?.local && !confirmedEdit(result, target.message_id)) throw new Error('Focus detail edit not confirmed');
                }
                else {
                    const result = await api.editMessageText({ ...target, text });
                    if (ctx?.local && !confirmedEdit(result, target.message_id)) throw new Error('Focus detail edit not confirmed');
                }
            } catch (error) { if (!notModified(error)) throw error; }
            return;
        }
        if (jubilee) return editText(jubileeText(rec, '', detail), markup, 'HTML');
        const escaped = head.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return editText(detail ? escaped + '\n\n' + jubileeText(rec, '', true).split('\n').slice(1).join('\n') : head,
            markup, detail ? 'HTML' : undefined);
    }

    // «Нет / Да» на дроп: замена с резервом или отказ.
    // ged:bak остаётся для уже отправленных подтверждений живого дропа.
    // (в группе — только отправивший файл)
    const importAction = /^ged:(rep|bak|ign)(?::([a-f0-9]{24}))?$/.exec(data);
    const local = ctx?.local;
    const deferred = /^doc:(yes|no):([1-9][0-9]*)$/.exec(data);
    if (importAction || deferred) {
        const emptyMarkup = { inline_keyboard: [] };
        const [, action, id] = importAction || [null, deferred[1] === 'yes' ? 'rep' : 'ign', deferred[2]];
        const panels = local?.importPanels ?? cloudImportPanels;
        let row, parsed;
        if (deferred) {
            const panel = cq.message;
            const source = Number(id);
            journal?.step('import.panel.read');
            row = Number.isSafeInteger(source) && await panels.match(chatId, panel.message_id, source);
            if (!row) {
                local?.importLog('reference.stale');
                await answer('запрос устарел или недоступен');
                return;
            }
            if (panel.chat.type !== 'private' && (!row.fromId || row.fromId !== cq.from?.id)) {
                local?.importLog('reference.forbidden');
                await answer('только отправивший файл');
                return;
            }
            local?.importLog('reference.ready', { source });
        } else if (local) {
            const pending = id && await local.imports.match(chatId, id, cq.message.message_id, cq.from?.id, GED_TTL);
            if (!pending) {
                console.log('кнопка: запрос устарел или недоступен', JSON.stringify({ action: `ged:${action}`,
                    request: id ?? null, prompt_message_id: cq.message.message_id ?? null, chat: chatId }));
                await answer('запрос устарел или недоступен');
                return;
            }
            row = { fileName: pending.name, content: pending.text };
        } else {
            await answer('Запрос устарел. Перешлите файл заново.');
            return;
        }
        const consumePanel = async () => {
            try {
                const result = await api.editMessageReplyMarkup({ chat_id: chatId, message_id: cq.message.message_id, reply_markup: emptyMarkup });
                if (result === true || result?.message_id === cq.message.message_id && !result.reply_markup?.inline_keyboard?.length) return true;
                local.importLog('panel.remove.unconfirmed');
            } catch (error) { local.importLog('panel.remove.error', { code: Number.isInteger(error?.code) ? error.code : undefined }); }
            return false;
        };
        const deletePanel = async messageId => {
            try {
                if (await api.deleteMessage({ chat_id: chatId, message_id: messageId }) === true) return;
                local?.importLog('panel.delete.unconfirmed', { panel: messageId });
                journal?.error('import.panel.delete', new Error('Deletion not confirmed'));
            } catch (error) {
                if (!missingWorkMessage(error)) {
                    local?.importLog('panel.delete.error', { panel: messageId, code: Number.isInteger(error?.code) ? error.code : undefined });
                    journal?.error('import.panel.delete', error);
                }
            }
        };
        const removeRequest = async () => {
            if (!local) journal?.step('import.panel.consume');
            return panels.remove(chatId, cq.message.message_id, Number(id));
        };
        // ответ сразу: callback_query короткоживущий, замена большого древа
        // идёт дольше — поздний answer теряется, «вращение» висит на кнопке
        if (action === "ign") {
            if (deferred) {
                if (!local && await importBlocksEdit(chatId)) { await answer('Идёт импорт древа'); return; }
                const removed = await removeRequest();
                await answer(removed ? 'Файл не добавлен' : 'запрос устарел или недоступен');
                if (removed) { await deletePanel(cq.message.message_id); local?.importLog('cancelled'); journal?.step('import.cancelled'); }
                return;
            }
            await answer('Файл не добавлен');
            await local?.imports.consume(chatId, id);
            await editText("Файл не добавлен: " + row.fileName, emptyMarkup);
            journal?.step('import.cancelled');
            return;
        }
        const flat = FLAT_FILE_SUFFIX.test(row.fileName);
        if (!flat && !/\.ged$/i.test(row.fileName)) return answer('Нужен файл .ged или .gedcom');
        if (deferred && !local) {
            const message = cq.message;
            if (JSON.parse((await readImportTask(chatId, message.message_id))?.progress ?? '{}').attempt) {
                await answer('запрос устарел или недоступен'); return;
            }
            const source = { fileId: row.fileId, flat, fileName: row.fileName,
                trim: Boolean((await getSettings(chatId)).trim), importYear: new Date(Date.now() + 180 * 60000).getUTCFullYear() };
            const input = { chatId, panelId: message.message_id, sourceId: Number(id), threadId: message.message_thread_id ?? 0, step: 0 };
            const attempt = await startImportTask(chatId, message.message_id, cq.from?.id ?? 0, source, input);
            if (!attempt) { await answer('импорт уже запущен или недоступен'); return; }
            journal.step(`tree.WO.set operation=import attempt=${attempt}`);
            journal.step('import.confirmed');
            await answer('Начинаю замену древа');
            const saved = JSON.parse((await readImportTask(chatId, message.message_id))?.progress ?? '{}');
            await queueImport({ ...input, attempt }, saved, true);
            await journal.flush();
            return;
        }
        const timing = local?.importTiming?.({ chat: chatId, request: id, ...(deferred ? {} : { file: row.fileName }) });
        const measure = timing?.measure ?? ((stage, run) => { journal?.step('import.' + stage); return run(); });
        const backupEnabled = Boolean(local); // Temporarily skip cloud backups for the import timing test.
        let status = 'error';
        let work;
        const retryMarkup = local?.startImport && deferred ? { inline_keyboard: [[{ text: 'Нет', callback_data: `doc:no:${id}` },
            { text: 'Да', callback_data: `doc:yes:${id}` }]] } : emptyMarkup;
        try {
        journal?.checkpoints();
        await measure('ack', () => answer('Начинаю замену древа'));
        if (deferred) {
            const notice = text => api.sendMessage({ chat_id: chatId, text,
                reply_parameters: { message_id: cq.message.message_id, allow_sending_without_reply: true } });
            const readLog = local ? { step: (stage, bytes) => local.importLog(stage, { bytes }) } : journal;
            work = local?.startImport?.('🧬 Идёт замена древа ⏳');
            await work?.open();
            const failed = async text => {
                work?.signal.throwIfAborted();
                if (!work) return notice(text);
                await work.finish();
                return editText(text, retryMarkup);
            };
            let content;
            try { content = await measure('download', () => downloadDoc({ file_id: row.fileId }, !flat, readLog)); }
            catch (error) { journal?.error(null, error); await failed('💥 Не удалось скачать файл. Прежнее древо цело.'); return; }
            work?.signal.throwIfAborted();
            work?.show();
            try {
                const parse = flat ? parseTree : parseGedcom;
                parsed = await measure('parse', () => local ? local.parseImport(flat ? 'parse_flat' : 'parse_gedcom', content, parse) : parse(content), Boolean);
            } catch (error) { journal?.error(null, error); await failed('💥 Не удалось разобрать файл. Прежнее древо цело.'); return; }
            work?.signal.throwIfAborted();
            if (!(flat ? parsed?.persons.length : parsed?.indis.length)) {
                journal?.step('import.parse.invalid');
                if (!local || parsed !== undefined) await failed('💥 Не удалось разобрать файл. Прежнее древо цело.');
                return;
            }
            if (work) work.show();
            else if ((local && !await measure('consume_panel', consumePanel, Boolean)) || !await removeRequest()) {
                await notice('Запрос устарел или недоступен. Древо не изменено.');
                return;
            }
        }
        work?.signal.throwIfAborted();
        if (!work) await measure('progress', () => editText('Идёт замена древа: ' + row.fileName, emptyMarkup));
        if (!backupEnabled) journal?.step('import.backup.skipped');
        const commit = local && (run => local.replaceTree(async () => {
            if (work ? !await removeRequest() : !deferred && !await local.imports.consume(chatId, id)) throw new Error('Import request superseded');
            return run();
        }, work));
        const replaceLocal = async run => {
            try { return await run(); }
            catch (err) {
                if (!local) throw err;
                work?.signal.throwIfAborted();
                await work?.finish();
                console.error('local tree replacement failed:', err.code || err.name);
                if (work) {
                    const pending = await local.importPanels.match(chatId, cq.message.message_id, Number(id));
                    await measure('report', () => editText('💥 Не удалось заменить древо; прежнее древо сохранено.', pending ? retryMarkup : emptyMarkup));
                    return;
                }
                await measure('report', () => editText('💥 Не удалось заменить древо; прежнее древо сохранено. Перешлите файл для новой попытки.', emptyMarkup));
            }
        };
        // роспись .ged.txt: ЗАМЕНА древа чата (с резервом сначала файлом)
        if (flat) {
            const backup = backupEnabled ? await measure('backup_total', () => sendTreeBackup(chatId, Boolean(local), measure, local?.publishBackup, journal), result => result === true) : true;
            if (backup !== true) {
                work?.signal.throwIfAborted();
                await work?.finish();
                journal?.step('import.backup.incomplete');
                await measure('report', () => editText(backup === 'cancelled' ? 'Замена отменена, прежнее древо цело'
                    : '💥 Не удалось выложить резерв — замена отменена, прежнее древо цело', work && backup !== 'cancelled' ? retryMarkup : emptyMarkup));
                return;
            }
            if (backupEnabled) await journal?.checkpoint('import.backup.ready');
            const tree = parsed ?? await measure('parse', () => local?.parseImport
                ? local.parseImport('parse_flat', row.content, parseTree) : parseTree(row.content));
            if (!tree) {
                journal?.step('import.parse.invalid');
                await work?.finish();
                await editText('Замена отменена, прежнее древо цело', emptyMarkup);
                return;
            }
            await journal?.checkpoint(`import.settings persons=${tree.persons.length} families=${tree.weddings.length} children=${tree.children.length}`);
            if ((await getSettings(chatId)).trim) trimImport(tree);
            // A replacement starts with empty tables; reuse the import indexes without batching local writes.
            const writer = local && {
                insert: (table, row) => db.insert(table).values(row).run(),
                update: (table, row, fields) => db.update(table).set(fields)
                    .where(eq(table.chatId, chatId), eq(table.xref, row.xref)).run(),
            };
            const replace = async () => {
                await clearChatTree(chatId, journal);
                return applyTree(chatId, tree, journal, !local, writer, true);
            };
            const rep = await replaceLocal(() => measure('transaction', () => commit ? commit(replace) : replace()));
            if (!rep) return;
            await work?.finish();
            const parts = splitText(treeReport(rep));
            await journal?.checkpoint('import.report');
            await measure('report', async () => {
                await editText(parts[0], emptyMarkup);
                for (const part of parts.slice(1)) await api.sendMessage({ chat_id: chatId, text: part });
            });
            status = 'ok';
            await journal?.checkpoint(`import.done persons=${rep.persons} families=${rep.fams} children=${rep.links}`);
            console.log("txt replace:", rep.persons, "персон,", rep.links, "детей, chat", chatId);
            return;
        }
        const g = parsed ?? await measure('parse', () => local?.parseImport
            ? local.parseImport('parse_gedcom', row.content, parseGedcom) : parseGedcom(row.content), Boolean);
        if (g === undefined && local?.parseImport) { await editText('Замена отменена, прежнее древо цело', emptyMarkup); return; }
        const r = await replaceLocal(async () => replaceWithGedcom(chatId, (await getSettings(chatId)).trim ? trimImport(g) : g, backupEnabled, commit || undefined, measure, local?.publishBackup, journal, { batched: !local }));
        if (!r) return;
        work?.signal.throwIfAborted();
        await work?.finish();
        const parts = splitText(r.head);
        if (r.ok) await journal?.checkpoint('import.report');
        await measure('report', async () => {
            await editText(parts[0], work && !r.ok && !r.head.startsWith('Замена отменена') ? retryMarkup : emptyMarkup);
            for (const part of parts.slice(1)) await api.sendMessage({ chat_id: chatId, text: part });
        });
        status = r.ok ? 'ok' : 'error';
        if (r.ok) await journal?.checkpoint('import.done');
        else journal?.step('import.incomplete');
        console.log("ged replace:", data, "chat", chatId);
        return;
        } catch (error) {
            if (!work || work.committed) throw error;
            if (!work.controller.signal.aborted) {
                await work.finish();
                if (local.pollSignal?.aborted) throw error;
                console.error('local import failed:', error.code || error.name);
                const pending = await local.importPanels.match(chatId, cq.message.message_id, Number(id));
                await measure('report', () => editText('💥 Не удалось заменить древо; прежнее древо сохранено.', pending ? retryMarkup : emptyMarkup));
                return;
            }
            status = 'cancelled';
            await work.finish();
            if (await local.importPanels.match(chatId, cq.message.message_id, Number(id))) await removeRequest();
            await measure('report', () => editText('Замена отменена, прежнее древо цело', emptyMarkup));
        } finally { timing?.finish(status); }
    }

    await answer('Кнопка недоступна');
}
