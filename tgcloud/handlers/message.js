import { api, db, InputFile } from 'sdk';
import { eq, lt } from 'sdk/db';
import { focusView } from '../schema.js';
import { parseTrigger, decodeGedcom, parseGedcom, gedStats, parseTree, FLAT_FILE_SUFFIX } from '../lib/parse.cjs';
import { fileBaseOf } from '../lib/chart.cjs';
import { parseSearchQuery, personSearchLines } from '../lib/flat.cjs';
import { jubileeText } from '../lib/text.js';
import { COMMAND_MAX_RADIUS, normalizeFocusRadius, focusListMessage, focusSearch, searchChain, searchRadius, searchProgressHead, prepareReplySearch } from '../lib/tree.cjs';
import { REPLY_TARGET_ERROR, resolveReplyRecord, TREE_EXPORT_COMMAND, UNLIMITED_EXPORT_COMMAND, BELL_COMMAND, exportReplyRadius,
    CHAT_SWITCH_COMMAND, CHAT_SWITCH_REPLY_ERROR, chatSwitchText, findPersonSearch, weddingSearchKey, findWeddingSearch, addressedExport, replyHeader } from '../lib/text.cjs';
import {
    helpText, startMarkup, chatAdmin, canDeleteChatTree, getSettings, patchSetting, todayMessages, jubileeMarkup, sendLong,
    recordOf, recordShownOf, recordByXref, replaceWithGedcom, clearChatTree,
    linkPairs, personRows, weddingRows, sendGedcom, sendViewer, sendPdf, focusHead, focusMarkup,
    focusListKeys, focusSpousePairs, focusDepth, focusListText, mmddToday, upcomingText, upsertPerson, applyTree, cutAndGraft, treeReport,
    editTrigger, hasTree, NOT_FOR_GRAFT,
    chatFlatText, flatSearch, sendFlatDocument, flatHitKey, searchHead, cutLines, missingWorkMessage,
    flatRows, flatRowsFrom, sendDatelessView, isDatelessView, startWork, deleteEventCascade, deleteDatelessPerson,
} from '../lib/bot.js';
import { withUpdateLog } from '../lib/update-log.js';
import { cloudImportPanels } from '../lib/import-panel.js';
import { importBlocksEdit } from '../lib/import-task-state.js';
import { queueGedcomExport } from '../tasks/exportGedcom.js';
import { queueFileExport } from '../lib/file-export-job.js';
import { withChatGate, withChatReader } from '../lib/chat-gate.js';
import { queueManualToday } from '../lib/manual-today.js';
import { report as conflictReport } from '../lib/event-conflicts.cjs';
import { addressedEvents, eventAt, eventForFocusCard, focusCardDepth } from '../lib/cloud-focus.js';
import { exportProgress } from '../lib/menu-layout.cjs';
import { readGedcom } from '../lib/gedcom-job.js';

const todayCommand = /^\/today(?:@[a-z0-9_]+)?$/i;
const cardCheckpoint = async (journal, name) => {
    journal?.step(name);
    await journal?.flush();
};

async function resolveReply(chatId, reply, cards, exact = false, conflicts, journal, source, eventAt, lookup, cloudJubilee) {
    if (!reply || reply.chat?.id !== chatId || !Number.isInteger(reply.from?.id)
        || reply.from.id <= 0 || reply.sender_chat) return null;
    const bot = !!reply.from?.is_bot;
    let context = null;
    if (bot) {
        let me;
        try { me = await api.getMe({}); } catch (error) { journal?.error('reply.getMe', error); return null; }
        if (reply.from.id !== me.id) return null;
        if (cards) {
            const payloads = (reply.reply_markup?.inline_keyboard ?? []).flat().map(button => button.callback_data)
                .filter(data => data?.startsWith('~'));
            const decoded = payloads.map(cards.decodeCard);
            const target = decoded[0];
            if (payloads.length) {
                if (!target || decoded.some(c => c?.chat !== chatId || c.kind !== target.kind || c.xref !== target.xref
                    || c.hash !== target.hash || c.radius !== target.radius)) return null;
                const rec = await (eventAt ?? recordByXref)(chatId, target.xref, target.kind);
                return rec && cards.fingerprint(rec) === target.hash ? { ...rec, cardRadius: target.radius, cardHash: target.hash } : null;
            }
            const dateless = /^Без даты: ([^\r\n]+)\r?\n/.exec(reply.text ?? '');
            if (dateless) {
                const [rows] = await flatRows(chatId);
                const matches = rows.filter(row => row.d == null && row.name === dateless[1]);
                const rec = matches.length === 1 && { n: matches[0].name, d: null, xref: matches[0].key };
                return rec ? { ...rec, cardHash: cards.fingerprint(rec) } : null;
            }
        }
        const contexts = await db.select().from(focusView).where(eq(focusView.chatId, chatId), eq(focusView.messageId, reply.message_id)).all();
        if (contexts.length > 1) return null;
        context = contexts[0] ?? null;
        if (isDatelessView(context) || reply.reply_markup?.inline_keyboard?.some(row =>
            row.some(b => b.callback_data?.startsWith('dateless:')))) return null;
        if (cloudJubilee) {
            const rec = await eventForFocusCard(chatId, reply, context);
            if (rec !== undefined) return rec;
        }
    }
    if (exact && !bot) return null;
    const body = reply.text ?? (cloudJubilee && bot ? reply.caption : undefined);
    const key = (lookup || cloudJubilee) && replyHeader(body, bot);
    if (cloudJubilee && !key) return null;
    const rows = cloudJubilee ? await addressedEvents(chatId, key, { deadline: Date.now() + 1900 })
        : key && lookup ? await lookup(chatId, key) : [...await personRows(chatId, source), ...await weddingRows(chatId, Boolean(cards), source)];
    const hits = conflicts?.replyCandidates(rows, reply.text, bot);
    if (hits?.length > 1) return { conflicts: hits };
    const rec = hits?.[0] ?? (conflicts && / ~(?:p|f):/.test(reply.text ?? '') ? null
        : resolveReplyRecord(rows, body, bot, context, Boolean(cards && bot)));
    if (!rec) return null;
    const ids = new Set((reply.reply_markup?.inline_keyboard || []).flat()
        .map(b => b.callback_data?.match(/^(?:det|mon|del1):(.+)$/)?.[1]).filter(Boolean));
    for (const id of ids) {
        const identified = await recordByXref(chatId, id);
        if (!identified || identified.n !== rec.n || identified.d !== rec.d) return null;
    }
    return cards && bot ? { ...rec, cardHash: cards.fingerprint(rec) } : rec;
}

// сжатый юбилей + единая клавиатура (jubileeMarkup): цифры радиуса, 👎,
// Кнопки фокуса работают через строку focus_view —
// вставляем её по message_id отправленного сообщения (радиус 1);
// replyTo — реплай на запрос поиска (как фокус-панель раньше)
export const sendJubilee = async (chatId, rec, note = "", replyTo = 0, cards, journal, focusCard = false, threadId) => {
    const key = rec.n + " " + rec.d;
    const cloud = focusCard && !cards;
    let depth;
    if (cloud) {
        await cardCheckpoint(journal, 'jubilee.depth.start');
        try { depth = await focusCardDepth(chatId, key, journal); }
        catch (error) { journal?.error('jubilee.depth', error); }
        // The resolved event can still be shown when optional radius buttons cannot be calculated.
        journal?.step(`jubilee.depth.done available=${Number(depth != null)}`);
    } else depth = focusDepth(await linkPairs(chatId), await focusSpousePairs(chatId), key);
    depth = Math.max(1, depth ?? 1);
    // xref персоны или ключ fam-пары у свадьбы.
    const xref = rec.xref ?? rec.fx ?? null;
    if (!xref) throw new Error("нет xref у записи");
    let text = jubileeText(rec, note), markup = jubileeMarkup(xref, depth, false, rec.n.includes('+'), focusCard);
    if (cloud) {
        const utf8 = new TextEncoder();
        markup.inline_keyboard = markup.inline_keyboard.map(row => row.filter(b => utf8.encode(b.callback_data).length <= 64)).filter(row => row.length);
    }
    if (cards) {
        const card = cards.cardRecord(chatId, rec, 1);
        markup = cards.pollingMarkup(markup, card);
        if (!markup.inline_keyboard.length) text = cards.replyHint(card, text);
    }
    if (cloud) await cardCheckpoint(journal, 'jubilee.send.start');
    const sent = await sendLong(chatId, text, markup, undefined, replyTo, true, journal, { threadId,
        ...(cloud && { fallback: () => false }) });
    if (cloud) await cardCheckpoint(journal, `jubilee.send.done confirmed=${Number(Number.isSafeInteger(sent?.message_id) && sent.message_id > 0)}`);
    if (!cards && sent && sent.message_id) {
        // чистка устаревших строк чата (старше 7 суток) + запись текущей
        const weekAgo = Date.now() - 7 * 24 * 3600000;
        await db.delete(focusView).where(eq(focusView.chatId, chatId), lt(focusView.ts, weekAgo)).run();
        await db.insert(focusView).values({
            chatId, messageId: sent.message_id, pkey: key, radius: 1, ts: Date.now(),
        }).run();
        if (cloud) journal?.step('jubilee.bind.done');
    }
    return sent;
};

export async function downloadDoc(doc, ged, journal) {
    journal?.step('import.download', doc.file_size);
    const bytes = await api.getFileContent(doc.file_id);
    journal?.step('import.decode', bytes.byteLength);
    return ged ? decodeGedcom(bytes) : new TextDecoder().decode(bytes);
}

async function graftDocument(chatId, doc, replyTo, local, journal) {
    const resolved = await resolveReply(chatId, replyTo, undefined, false, undefined, journal);
    if (!resolved) {
        await api.sendMessage({ chat_id: chatId, text: REPLY_TARGET_ERROR });
        return;
    }
    const name = doc.file_name || "роспись.gedcom";
    let content;
    try {
        content = await downloadDoc(doc, false, journal);
    } catch (e) {
        journal?.error(null, e);
        console.error("txt download:", e.message);
        await api.sendMessage({ chat_id: chatId, text: "💥 Не удалось скачать файл " + name + ". Повторите отправку файла в чат." });
        return;
    }
    journal?.step('import.parse.flat');
    const tree = local?.parseImport ? await local.parseImport('parse_flat', content, parseTree) : parseTree(content);
    if (!tree) return;
    if ((await resolveReply(chatId, replyTo, undefined, false, undefined, journal))?.xref !== resolved.xref) {
        await api.sendMessage({ chat_id: chatId, text: REPLY_TARGET_ERROR });
        return;
    }
    if (!tree.persons.length && !tree.errors.length) {
        await api.sendMessage({ chat_id: chatId, text: "💥 Не удалось разобрать файл " + name + " (ждём роспись «плоское древо»)" });
        return;
    }
    journal?.step('import.graft');
    const rep = await cutAndGraft(chatId, resolved.n + ' ' + resolved.d, tree, (await getSettings(chatId)).trim);
    await sendLong(chatId, treeReport(rep), undefined, undefined, 0, false, journal);
    console.log("txt tree:", rep.cut !== undefined ? "срезано " + rep.cut + ", " : "", rep.persons, "персон,", rep.links, "детей, чат", chatId);
}

// фокус-сообщение: «/» ответом на триггер, радиус 1 сразу; ключ персоны —
// в focus_view по id сообщения с кнопками (callback_data короткий);
// само сообщение — реплаем на «/» (как в VK sendFocus); body — готовое тело
// (список 🔔, единственное попадание поиска) — сразу с панелью, не после тапа;
// ng — вести тело с меткой «не для прививки» (перед головой: реплай на такое
// сообщение прививкой не идёт); xref — для единых кнопок 👎/👀 (focusMarkup)
export async function sendFocus(chat, chatId, key, radius, dd, replyTo = 0, body = "", ng = false, xref = null, dabt, cards, rec, journal) {
    // тело (список/гедком) — после тапа по кнопке; цифры радиуса — по глубине предков
    const head = focusHead(key, radius, dd, dabt);
    if (cards && rec) {
        const depth = focusDepth(await linkPairs(chatId), await focusSpousePairs(chatId), key);
        const card = cards.cardRecord(chatId, rec, radius);
        const markup = cards.pollingMarkup(focusMarkup(chat, chatId, await getSettings(chatId), radius, depth, xref), card);
        const display = rec.repairLabel ? focusHead(rec.repairLabel, radius, dd, dabt) : head;
        // Keep the established send/edit sequence for focus panels.
        const first = await api.sendMessage({ chat_id: chatId, text: head + '\n⏳',
            ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}) });
        let text = display + (ng ? '\n' + NOT_FOR_GRAFT : '') + (body ? '\n' + body : '');
        if (!markup.inline_keyboard.length) text = cards.replyHint(card, text);
        await api.editMessageText({ chat_id: chatId, message_id: first.message_id, text, reply_markup: markup });
        return;
    }
    const first = await api.sendMessage({
        chat_id: chatId,
        // перелив с героем: порядок строк — герой, метка, тело
        // (правило — коммент у NOT_FOR_GRAFT в lib/bot.js)
        text: head + "\n⏳",
        ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    });
    try {
    const markup = focusMarkup(chat, chatId, await getSettings(chatId), radius,
        focusDepth(await linkPairs(chatId), await focusSpousePairs(chatId), key), xref);
    if (first && first.message_id) {
        // чистка устаревших строк чата (старше 7 суток) + запись текущей
        const weekAgo = Date.now() - 7 * 24 * 3600000;
        const stale = (await db.select().from(focusView).where(eq(focusView.chatId, chatId)).all())
            .filter(r => r.ts < weekAgo);
        for (const r of stale) await db.delete(focusView).where(eq(focusView.id, r.id)).run();
        await db.insert(focusView).values({
            chatId, messageId: first.message_id, pkey: key, radius, ts: Date.now(),
        }).run();
    }
    await api.editMessageText({ chat_id: chatId, message_id: first.message_id,
        text: head + (ng ? "\n" + NOT_FOR_GRAFT : "") + (body ? "\n" + body : ""), reply_markup: markup });
    } catch (e) {
        journal?.error('focus.panel', e);
        console.error("focus panel:", e);
        await api.editMessageText({ chat_id: chatId, message_id: first.message_id,
            text: head + "\n💥 Не удалось подготовить кнопки: " + e.message });
    }
    console.log("focus:", key, "chat", chatId);
    return first;
}

// прицеп .txt/.ged.txt ответом на сообщение с ⏳ (панель, поиск): документ +
// правка текста (⏳ снят); провал — правка «…✂️💥 err» (часы сняты)
// (правило метки NOT_FOR_GRAFT — коммент у константы в lib/bot.js)
async function holdReply(chatId, first, holdTxt, finalTxt, content, name, journal, threadId) {
    try {
        await api.sendDocument({
            chat_id: chatId,
            ...(threadId > 0 ? { message_thread_id: threadId } : {}),
            document: new InputFile(
                new TextEncoder().encode("\uFEFF" + content), name, { type: "text/plain" }),
            ...(first && first.message_id
                ? { reply_parameters: { message_id: first.message_id,
                    allow_sending_without_reply: true } } : {}),
        });
        if (first && first.message_id)
            await api.editMessageText({ chat_id: chatId,
                message_id: first.message_id, text: finalTxt });
    } catch (e) {
        journal?.error('reply.document', e);
        console.error("hold document:", e.message);
        if (first && first.message_id)
            await api.editMessageText({ chat_id: chatId,
                message_id: first.message_id,
                text: holdTxt.replace("\n✂️⏳", "\n✂️💥 " + e.message) }).catch(error => journal?.error('reply.status', error));
    }
}

export default withUpdateLog('message', async (message, ctx, journal) => {
    const text = (message.text || '').trim();
    const addressed = addressedExport(text);
    const format = addressed?.format ?? TREE_EXPORT_COMMAND.exec(text)?.[1].toLowerCase();
    const toggle = CHAT_SWITCH_COMMAND.exec(text);
    if (ctx?.local) return handleMessage(message, ctx, journal);
    const today = todayCommand.test(text);
    const exportFile = !message.document && !(toggle && !message.reply_to_message) &&
        (addressed || format && (format !== 'gedcom' || message.reply_to_message) || BELL_COMMAND.test(text) || /^\/(?:links|csv)(?:@\S+)?$|^связи$/i.test(text));
    const direct = !message.reply_to_message && !message.document && (format === 'gedcom' || /^\/(?:start(?:@\w+)?)?$/i.test(text));
    const first = text.split(/\r?\n/).find(line => line.trim() && !line.trimStart().startsWith('#'));
    const read = !message.document && /^\//.test(first ?? '') && !toggle && !/^\/(?:rm|hide|trim|fynny)/i.test(text);
    const botCommand = message.entities?.some(entity => entity.type === 'bot_command') || message.caption_entities?.some(entity => entity.type === 'bot_command');
    journal.step(`message.route id=${Number.isSafeInteger(message.message_id) ? message.message_id : 0}`
        + ` text=${Number(typeof message.text === 'string')} caption=${Number(typeof message.caption === 'string')}`
        + ` document=${Number(Boolean(message.document))} bot_command=${Number(Boolean(botCommand))} today=${Number(today)}`
        + ` route=${today && !message.document ? 'task' : exportFile ? 'export' : direct ? 'direct' : read ? 'reader' : 'writer'}`
        + ` reply=${Number(Boolean(message.reply_to_message))} external_reply=${Number(Boolean(message.external_reply))}`
        + ` slash=${Number(text === '/')} search=${Number(read && text !== '/' && !exportFile && !today)}`);
    if (today && !message.document) return queueManualToday(message, journal);
    if (exportFile) return queueFileExport('message', message, format, journal);
    if (direct) return handleMessage(message, ctx, journal);
    const busy = () => api.sendMessage({ chat_id: message.chat.id,
            ...(message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}),
            text: 'Древо чата занято. Повторите после завершения операции.' });
    if (read) return withChatReader(message.chat.id, `message:${message.message_id}`, busy,
        async () => await importBlocksEdit(message.chat.id) ? busy() : handleMessage(message, ctx, journal), journal);
    return withChatGate(message.chat.id, message.message_id, busy, () => handleMessage(message, ctx, journal), journal);
});

export async function handleMessage(message, ctx, journal) {
    const chatId = message.chat.id;
    const text = (message.text || "").trim();
    const local = ctx?.local;
    const fileExport = ctx?.fileExport;
    if (local && message.reply_to_message?.from?.is_bot && message.reply_to_message.text == null
        && typeof message.reply_to_message.caption === 'string') {
        message = { ...message, reply_to_message: { ...message.reply_to_message, text: message.reply_to_message.caption } };
    }
    const replyTo = (local || fileExport) && message.message_id;
    const topic = message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {};
    const reply = { ...topic, ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}) };
    const editBlocked = async () => {
        if (local || !await importBlocksEdit(chatId)) return false;
        await api.sendMessage({ chat_id: chatId, text: 'Идёт импорт древа. Повторите команду после завершения.' });
        return true;
    };

    const removeGedcom = !local && /^\/rm(?:@(\w+))?\s+gedcom$/i.exec(text);
    if (removeGedcom) {
        const target = { chat_id: chatId, ...(message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}) };
        const trace = async stage => { journal.step('delete.command.' + stage); await journal.flush(); };
        if (removeGedcom[1] && removeGedcom[1].toLowerCase() !== (await api.getMe()).username?.toLowerCase()) return;
        if (!await chatAdmin(message.chat, message.from?.id, journal)) {
            journal.step('delete.command.denied');
            await api.sendMessage({ ...target, text: 'Удалять древо могут только администраторы чата.' });
            return;
        }
        if (await editBlocked()) return;
        journal.step('delete.command.permissions');
        await journal.flush(true);
        try { await clearChatTree(chatId, undefined, trace); }
        catch (error) {
            journal.error(null, error);
            await journal.flush();
            await api.sendMessage({ ...target, text: 'Не удалось завершить очистку древа. Подробности: / → 🗑️.' });
            return;
        }
        await trace('report');
        await api.sendMessage({ ...target, text: 'Древо чата удалено.' });
        journal.step('delete.command.done');
        return;
    }

    const name = message.document?.file_name ?? '';
    const flat = FLAT_FILE_SUFFIX.test(name);
    if (flat && message.reply_to_message) {
        if (await editBlocked()) return;
        await graftDocument(chatId, message.document, message.reply_to_message, local, journal);
        return;
    }
    if (/\.ged$/i.test(name) || flat) {
        if (!Number.isSafeInteger(message.message_id) || message.message_id <= 0 || !message.document.file_id) return;
        const source = message.message_id;
        local?.importLog('panel', { source });
        journal?.step('import.panel.read');
        if (!local && !await importBlocksEdit(chatId)) await journal.flush(true);
        const previous = !local && await cloudImportPanels.current(chatId);
        const removePanel = async old => {
            try {
                if (await api.deleteMessage({ chat_id: chatId, message_id: old }) !== true) {
                    local?.importLog('panel.delete.unconfirmed', { panel: old });
                    journal?.error('import.panel.delete', new Error('Deletion not confirmed'));
                }
            } catch (error) {
                local?.importLog('panel.delete.error', { panel: old, code: Number.isInteger(error?.code) ? error.code : undefined });
                journal?.error('import.panel.delete', error);
            }
        };
        let panel, replaced;
        try {
            journal?.step('import.panel.send');
            const sent = await api.sendMessage({ chat_id: chatId, reply_parameters: { message_id: source, allow_sending_without_reply: false },
                ...(message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}),
                 text: flat ? `📄 Файл ${name}. Заменить этим древо чата? В ответ на триггер — без замены: будет срезана и привита ветвь триггера.`
                    : `🧬 Файл ${name}. Заменить события чата древом?`,
                reply_markup: { inline_keyboard: [[{ text: 'Нет', callback_data: `doc:no:${source}` },
                    { text: 'Да', callback_data: `doc:yes:${source}` }]] } });
            panel = sent?.message_id;
            if (!Number.isSafeInteger(panel) || panel <= 0) throw new Error('Import panel not confirmed');
            journal?.step('import.panel.save');
            const args = [chatId, panel, source, message.from?.id ?? 0, message.document.file_id, name];
            if (local) replaced = await local.importPanels.save(...args);
            else if (await cloudImportPanels.save(...args, previous)) replaced = previous ? [{ panel: previous.panelId }] : [];
            else throw new Error('Import panel superseded');
        } catch (error) {
            local?.importLog('panel.error', { source, code: Number.isInteger(error?.code) ? error.code : undefined });
            journal?.error(null, error);
            if (Number.isSafeInteger(panel) && panel > 0) await removePanel(panel);
            if (!local || local.platform === 'tg') {
                await api.sendMessage({ chat_id: chatId, text: '💥 Не удалось сохранить заявку на импорт. Древо не изменено.',
                    ...(local && message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}) });
                return;
            }
            throw error;
        }
        for (const { panel: old } of replaced) await removePanel(old);
        journal?.step('import.pending.ready');
        return;
    }

    if (!text) return;
    if (local && message.entities?.some(entity => ['bold', 'italic', 'underline', 'strikethrough', 'spoiler', 'code', 'pre', 'text_link', 'blockquote', 'expandable_blockquote'].includes(entity.type))) return;
    const slashJubilee = !local && text === '/';
    const conflicts = local?.eventConflicts;
    const eventRows = async () => [...await personRows(chatId), ...await weddingRows(chatId, true)];
    const focus = local ?? fileExport;
    const listConflicts = rows => sendLong(chatId, conflictReport(rows), undefined, undefined, message.message_id, false, journal,
        { threadId: message.message_thread_id });
    const unlimited = local?.platform === 'tg' && local.buildExport && UNLIMITED_EXPORT_COMMAND.exec(text);
    if (unlimited) {
        const [, kind, bot, target] = unlimited;
        const format = kind.toLowerCase(), command = '/' + format + '0';
        if (bot && bot.toLowerCase() !== (await api.getMe({})).username?.toLowerCase()) return;
        let resolved;
        if (target) {
            const rows = await local.addressedEvents(chatId, target);
            if (rows.length > 1) return listConflicts(rows);
            resolved = rows[0];
        } else if (message.reply_to_message) {
            resolved = await resolveReply(chatId, message.reply_to_message, local.cards, false, conflicts, journal,
                undefined, local.focusEventAt, local.addressedEvents);
            if (resolved?.conflicts) return listConflicts(resolved.conflicts);
        }
        if (!resolved) return api.sendMessage({ chat_id: chatId, ...reply, text: target || message.reply_to_message
            ? REPLY_TARGET_ERROR : `Отправьте ${command} в ответ на карточку или укажите ${command} Имя ДР.` });
        if (format === 'html') return local.relayHtml0(resolved);
        return runExportAction('gedcom', message, resolved, 0, ctx, journal);
    }
    const addressed = focus?.addressedEvents && addressedExport(text);
    if (addressed) {
        const { bot, target, radius, format } = addressed;
        if (bot && bot.toLowerCase() !== (await api.getMe({})).username?.toLowerCase()) return;
        const rows = await focus.addressedEvents(chatId, target);
        if (rows.length > 1) return listConflicts(rows);
        if (rows.length === 1) return runExportAction(format, message, rows[0], radius, ctx, journal);
        return handleTreeInput({ ...message, reply_to_message: undefined }, ctx, journal,
            { chatId, text: '/' + target, conflicts, searchInput: true, reply, replyTo, editBlocked, eventRows, listConflicts, searchOnly: true });
    }
    if (conflicts && !message.reply_to_message && /^\/.*\d{4}(?:[-_]\d{2}){0,2}[?=<>~]?$/.test(text)) {
        const rows = await eventRows();
        const key = text.slice(1).trim();
        const exact = conflicts.explicit(rows, key);
        if (exact !== undefined) {
            if (!exact) await api.sendMessage({ chat_id: chatId, text: local.cards.STALE, ...reply });
            else await sendFocus(message.chat, chatId, exact.n + ' ' + exact.d, 1, exact.dd, replyTo, '', false,
                exact.fx ?? exact.xref, exact.dabt, local.cards, { ...exact, repairLabel: conflicts.label(exact) });
            return;
        }
        const hits = conflicts.matches(rows, key);
        if (hits.length > 1) { await listConflicts(hits); return; }
    }
    if (local?.cards && /^\/rm(?:@[a-z0-9_]+)?$/i.test(text)) {
        const target = message.reply_to_message;
        const rec = target && await resolveReply(chatId, target, local.cards, true, conflicts);
        if (rec?.conflicts) return listConflicts(rec.conflicts);
        if (rec?.d && conflicts && conflicts.matches(await eventRows(), rec.n + ' ' + rec.d).length > 1) {
            await api.sendMessage({ chat_id: chatId, text: 'Сначала разделите совпадающие записи правкой имени или даты.', ...reply });
            return;
        }
        const execute = async () => {
            const current = await recordByXref(chatId, rec.fx ?? rec.xref, rec.fx ? 'family' : rec.d == null ? 'dateless' : 'person');
            if (!current || local.cards.fingerprint(current) !== rec.cardHash) return local.cards.STALE;
            if (current.d == null) {
                const person = (await flatRows(chatId))[0].find(row => row.key === current.xref);
                if (!person || !(await deleteDatelessPerson(chatId, person))) return local.cards.STALE;
            } else await deleteEventCascade(chatId, current.n + ' ' + current.d, current);
            return 'Событие удалено: ' + current.n;
        };
        const result = !target ? 'Ответьте /rm на карточку события.' : !rec ? local.cards.STALE
            : rec.d == null && !(await chatAdmin(message.chat, message.from?.id)) ? 'только владелец' : await local.replaceTree(execute);
        await api.sendMessage({ chat_id: chatId, text: result, ...reply });
        return;
    }

    // в группах команда приходит с упоминанием бота: /start@botname
    const start = /^\/start(?:@[a-z0-9_]+)?$/i.test(text);

    const tm = text.match(/^\/trim([01])(?:@[a-z0-9_]+)?$/i);
    if (tm) {
        const trim = tm[1] === "1";
        await patchSetting(chatId, 'trim', trim);
        await api.sendMessage({ chat_id: chatId,
            text: "Импорт: " + (trim ? "инициалы, без мест и примечаний." : "полные данные.") });
        return;
    }
    const hm = text.match(/^\/hide([01])(?:@[a-z0-9_]+)?$/i);
    if (hm) {
        const hide = hm[1] === "1";
        await patchSetting(chatId, 'hide', hide);
        await api.sendMessage({ chat_id: chatId, text: hide
            ? "Экспорт: даты живых только до года, без их примечаний. Сообщения и резерв остаются полными."
            : "Экспорт: полные данные." });
        return;
    }
    const fm = text.match(/^\/fynny([01])(?:@[a-z0-9_]+)?$/i);
    if (fm) {
        const fynny = fm[1] === "1";
        await patchSetting(chatId, 'fynny', fynny);
        await api.sendMessage({ chat_id: chatId,
            text: fynny ? "Родство: цепочки." : "Родство: обычные названия." });
        return;
    }

    const chatSwitch = CHAT_SWITCH_COMMAND.exec(text);
    if (chatSwitch) {
        const key = chatSwitch[1].toLowerCase(), enabled = chatSwitch[2] === '1';
        if (!message.reply_to_message) {
            await patchSetting(chatId, key, enabled);
            await api.sendMessage({ chat_id: chatId, text: chatSwitchText(enabled) });
            return;
        }
        if (!enabled) {
            await api.sendMessage({ chat_id: chatId, text: CHAT_SWITCH_REPLY_ERROR });
            return;
        }
    }

    const exportCommand = TREE_EXPORT_COMMAND.exec(text);
    if (!local && exportCommand?.[1].toLowerCase() === 'gedcom' && !message.reply_to_message) {
        await queueGedcomExport(message, journal);
        return;
    }
    if (!fileExport && journal && exportCommand?.[1].toLowerCase() === 'gedcom' && !await importBlocksEdit(chatId)) {
        journal.step('export.gedcom.command');
        await journal.flush(true);
    }
    const gedcomStage = journal && exportCommand?.[1].toLowerCase() === 'gedcom' ? async stage => {
        journal.step('export.gedcom.' + stage);
        await journal.flush();
    } : undefined;
    const bm = BELL_COMMAND.exec(text);
    const viewerReply = Boolean(fileExport?.startViewer && /^(?:html|epub|pdf)$/i.test(exportCommand?.[1] ?? ''));
    const flatCommand = (local?.buildXlsx && /^\/xlsx(?:@\S+)?$/i.test(text) ? 'xlsx' : /^\/(links|csv)(?:@\S+)?$/i.exec(text)?.[1].toLowerCase())
        ?? (text.toLowerCase() === 'связи' ? 'links' : null);
    const scopedCommand = start || text === "/" || exportCommand || bm || flatCommand;
    const searchInput = /^\//.test(text.split(/\r?\n/).find(l => l.trim() && !l.trimStart().startsWith('#')) || "");
    const anchorInput = !searchInput && (text.split(/\r?\n/).some(l => /^\s*[-+=]/.test(l))
        || (text.split(/\r?\n/).length === 1 && parseTrigger(text)));
    let resolved = null;
    if (message.reply_to_message && (scopedCommand || anchorInput) && !parseGedcom(text)) {
        await gedcomStage?.('resolve');
        if (slashJubilee) await cardCheckpoint(journal, 'jubilee.reply.resolve.start');
        try {
            resolved = await resolveReply(chatId, message.reply_to_message, local?.cards, false, conflicts, journal,
                bm && !focus?.focusBell ? await fileExport?.bellRows() : undefined,
                bm ? focus?.focusEventAt : undefined, bm ? focus?.addressedEvents : undefined, slashJubilee || viewerReply);
        } catch (error) {
            if (!slashJubilee) throw error;
            journal?.error('jubilee.reply.resolve', error);
            await api.sendMessage({ chat_id: chatId, text: 'Не удалось прочитать цитируемую запись. Повторите команду.', ...topic });
            return;
        }
        if (slashJubilee) journal?.step(`jubilee.reply.resolve.done found=${Number(Boolean(resolved))}`);
        if (resolved?.conflicts) return listConflicts(resolved.conflicts);
        if (resolved?.d == null && !(bm && focus?.focusBell && resolved?.xref)) resolved = null;
        if (!resolved) {
            await api.sendMessage({ chat_id: chatId, text: REPLY_TARGET_ERROR, ...(slashJubilee && topic) });
            return;
        }
    }
    if (conflicts && anchorInput && /^Найдено несколько записей\./.test(message.reply_to_message?.text ?? '')) {
        await api.sendMessage({ chat_id: chatId, text: REPLY_TARGET_ERROR, ...reply });
        return;
    }

    if (start || text === "/") {
        if (slashJubilee && !resolved) {
            if (message.external_reply) {
                journal?.step('jubilee.reply.external');
                await api.sendMessage({ chat_id: chatId, text: REPLY_TARGET_ERROR, ...topic });
                return;
            }
            journal?.step('slash.menu');
        }
        // «/» ответом на триггер — фокус-сообщение с радиусом родни
        if (resolved) {
            const rec = resolved;
            if (rec) {
                if (slashJubilee) return sendJubilee(chatId, rec, '', message.message_id, undefined, journal, true, message.message_thread_id);
                // показанный ключ → хранимый
                await sendFocus(message.chat, chatId, rec.n + " " + rec.d, 1, rec.dd, message.message_id,
                    "", false, rec.xref ?? rec.fx ?? null, rec.dabt, local?.cards, rec, journal);
                return;
            }
        }
        const canDelete = await canDeleteChatTree(message.chat, message.from?.id, journal);
        const settings = await getSettings(chatId);
        await api.sendMessage({
            chat_id: chatId, text: helpText(settings, Boolean(local), Boolean(local?.buildXlsx), local?.platform === 'tg'),
            ...(message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}),
            reply_markup: startMarkup(message.chat, canDelete, chatId, settings),
        });
        return;
    }

    // /today и /today@имя_бота (пишут и планировщики вроде Crondule)
    if (todayCommand.test(text)) {
        const readEvents = local?.readAnniversaries && ((mmdd, visit) => local.readAnniversaries(chatId, mmdd, visit));
        for (const part of await todayMessages(chatId, { readEvents })) await sendLong(chatId, part, undefined, 'Сегодня', 0, true, journal);
        return;
    }

    const format = exportCommand?.[1].toLowerCase() ?? (bm ? 'bell' : flatCommand);
    if (format) {
        const reply = message.reply_to_message;
        const radius = flatCommand ? 1 : bm ? Number(bm[1]) || 1 : ((!exportCommand?.[2] && resolved?.cardRadius)
            || exportReplyRadius(exportCommand?.[2], reply?.from?.is_bot ? reply.text : null));
        return runExportAction(format, message, resolved, radius, ctx, journal, gedcomStage);
    }

    return handleTreeInput(message, ctx, journal, { chatId, text, resolved, conflicts, searchInput, reply, replyTo, editBlocked, eventRows, listConflicts });
}

export async function runExportAction(format, message, resolved, radius, ctx, journal, gedcomStage) {
    const chatId = message.chat.id;
    const local = ctx?.local;
    const fileExport = ctx?.fileExport;
    const focus = local ?? fileExport;
    const report = fileExport?.report ?? (text => api.sendMessage({ chat_id: chatId, text,
        ...(message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}) }));
    if (format === 'bell') {
        const { finish } = await (fileExport?.startWork ?? startWork)(chatId, message, exportProgress('bell'));
        try {
        if (resolved && focus?.focusBell) {
            const key = resolved.n + ' ' + resolved.d;
            const result = await focus.focusBell(chatId, resolved.d == null ? resolved.xref : key, radius, {
                mmdd: mmddToday(), chain: (await getSettings(chatId)).fynny, maxRadius: COMMAND_MAX_RADIUS,
                dateless: resolved.d == null ? {} : undefined,
                heading: { key: resolved.d == null ? resolved.n : key, tail: focusHead('', 1, resolved.dd, resolved.dabt).slice(2) },
            });
            if (!result) { await finish(REPLY_TARGET_ERROR); return; }
            const { head, body, hasEvents } = result;
            await finish(focusListMessage(head, hasEvents ? body : '(в радиусе нет событий)'));
            return;
        }
        const source = resolved ? await fileExport?.bellRows() : undefined;
        if (source) await journal.checkpoint('export.bell.render');
        if (resolved) {
            const rec = resolved;
            if (rec) {
                const skey = rec.n + " " + rec.d; // показанный ключ → хранимый
                // как тап: радиус не глубже имеющихся связей
                const pairs = source ? source.edges.map(l => [l.parent, l.child]) : await linkPairs(chatId);
                const spPairs = await focusSpousePairs(chatId, source && flatRowsFrom(source));
                const r = normalizeFocusRadius(radius, focusDepth(pairs, spPairs, skey, radius), COMMAND_MAX_RADIUS);
                const people = await personRows(chatId, source);
                const sexMap = new Map(people
                    .map(rw => [rw.n + " " + rw.d, rw.sex ?? null]));
                // уровневый радиус («жизненный»: кровь 1, брак 1, полнокровный
                // сиблинг 1); супруги — по лимиту слов ярлыка (fynny)
                const keys = focusListKeys(pairs, spPairs, skey, r,
                    k => sexMap.get(k) ?? null, true);
                const items = [...people, ...await weddingRows(chatId, false, source)];
                const body = focusListText(items, keys, skey, pairs,
                    spPairs, k => sexMap.get(k) ?? null, false, mmddToday(), r, (await getSettings(chatId)).fynny)
                    || "(в радиусе нет событий)";
                fileExport?.bellCheck();
                await finish(focusListMessage(focusHead(skey, r, rec.dd, rec.dabt), body));
                console.log("bell text:", skey, "радиус", r, "chat", chatId);
                return;
            }
        }
        // как у 🔔 чата: список «от сегодня» одним сообщением — что не
        // влезает, отрезаем (целые строки)
        const mmdd = mmddToday();
        const list = fileExport ? await fileExport.bellText(mmdd)
            : local?.bellText ? await local.bellText(chatId, mmdd) : await upcomingText(chatId, false, mmdd);
        fileExport?.bellCheck();
        const shownList = cutLines(list || "", 4000);
        await finish(shownList || "Событий нет");
        console.log("bell chat:", (list ? list.split("\n").length : 0) + "->" + shownList.split("\n").length, "строк, chat", chatId);
        return;
        } catch (e) {
            journal?.error('bell', e);
            console.error("bell text:", e.message);
            await finish("Не удалось подготовить список. Попробуйте ещё раз.", true).catch(err => {
                journal?.error('bell.status', err);
                console.error('bell status:', err.message);
            });
            return;
        }
    }

    if (format !== 'links' && format !== 'csv' && format !== 'xlsx') {
        try {
        if (resolved) {
            await gedcomStage?.('focus.persons');
            const skey = resolved.n + ' ' + resolved.d;
            if (format === 'gedcom' && radius === 0 && local?.platform === 'tg') {
                const key = resolved.d == null ? resolved.n : skey;
                return await sendGedcom(chatId, { familyXref: resolved.fx }, focusHead(key, 0, resolved.dd, resolved.dabt).slice(2),
                    message, key, resolved.fx ?? resolved.xref, local, journal, fileExport, 0);
            }
            if (fileExport?.startViewer && ['html', 'epub', 'pdf'].includes(format) && resolved.d != null) {
                return await fileExport.startViewer(format, { heroKey: skey, heroXref: resolved.fx ?? resolved.xref, radius,
                    family: Boolean(resolved.fx), dd: resolved.dd, dabt: resolved.dabt });
            }
            const family = resolved.fx && focus?.familyFocusSelection;
            const preselected = family || fileExport?.focusSelection;
            const rows = preselected ? [] : await personRows(chatId);
            const hero = !family && (preselected ? resolved.xref && resolved : rows.find(r =>
                focus?.addressedEvents && resolved.xref ? r.xref === resolved.xref : r.n + ' ' + r.d === skey));
            if (!hero && !family && format !== 'gedcom') {
                await report(REPLY_TARGET_ERROR);
                return;
            }
            await gedcomStage?.('focus.links');
            const pairs = preselected ? [] : await linkPairs(chatId), spouses = preselected ? [] : await focusSpousePairs(chatId);
            const selection = family ? await focus.familyFocusSelection(chatId, resolved.fx, Math.min(radius, COMMAND_MAX_RADIUS))
                : preselected ? await fileExport.focusSelection(chatId, skey, radius) : null;
            if (family && !selection) { await report(REPLY_TARGET_ERROR); return; }
            const r = selection?.radius ?? normalizeFocusRadius(radius, focusDepth(pairs, spouses, skey, radius), COMMAND_MAX_RADIUS);
            const head = focusHead(skey, r, resolved.dd, resolved.dabt);
            if (format === 'pdf') {
                await sendPdf(chatId, head, skey, r, message, family ? resolved.fx : hero.xref, local, journal, fileExport, family ? selection : undefined);
                return;
            }
            const sex = new Map(rows.map(p => [p.n + ' ' + p.d, p.sex ?? null]));
            const keys = family ? selection : selection?.keys ?? focusListKeys(pairs, spouses, skey, r, k => sex.get(k) ?? null);
            if (format === 'epub' || format === 'html') {
                await sendViewer(format, chatId, keys, head, skey, family ? resolved.fx : hero.xref, message, local, journal, fileExport, r);
                return;
            }
            await sendGedcom(chatId, keys, head, message, skey, resolved.fx ?? resolved.xref, local, journal, fileExport, r,
                resolved.d == null ? resolved.n : skey);
            if (!focus?.addressedEvents) console.log("focus text:", skey, "радиус", r, "chat", chatId);
            return;
        }
        if (['html', 'epub', 'pdf'].includes(format) && fileExport?.startViewer) {
            const linked = await db.get(`SELECT 1 FROM fam WHERE chat_id=:chat AND (husb IS NOT NULL OR wife IS NOT NULL)
                UNION ALL SELECT 1 FROM chil WHERE chat_id=:chat LIMIT 1`, { ':chat': chatId });
            if (!linked) return await report('связей пока нет');
            return await fileExport.startViewer(format, { head: 'Древо чата', radius: 1 });
        }
        await gedcomStage?.('check');
        if (!(await hasTree(chatId, gedcomStage))) {
            await gedcomStage?.('empty');
            await report('связей пока нет');
            return;
        }
        if (format === 'epub' || format === 'html') {
            await sendViewer(format, chatId, undefined, 'Древо чата', null, null, message, local, journal, fileExport);
            return;
        }
        if (format === 'pdf') {
            await sendPdf(chatId, 'Древо чата', null, null, message, null, local, journal, fileExport);
            return;
        }
        await sendGedcom(chatId, undefined, "Древо чата", message, null, null, local, journal);
        return;
        } catch (e) {
            journal?.error(gedcomStage ? null : 'export', e);
            console.error('tree export:', e.message);
            await report('Не удалось подготовить файл.');
            return;
        }
    }

    const key = resolved ? resolved.n + ' ' + resolved.d : null;
    const head = key ? focusHead(key, radius, resolved.dd, resolved.dabt) : '';
    try {
        const branch = resolved?.fx && focus?.addressedEvents ? { familyXref: resolved.fx, heroKey: key }
            : resolved?.xref ? { xref: resolved.xref, heroKey: resolved.d ? key : resolved.n } : key;
        await sendFlatDocument(chatId, branch, head,
            { ...message, publishAttachment: local?.publishAttachment }, local, journal, fileExport, format, radius);
    } catch (error) {
        if (missingWorkMessage(error)) return;
        journal?.error('export.' + format, error);
        await report('Не удалось подготовить файл.');
    }
}

async function handleTreeInput(message, ctx, journal, { chatId, text, resolved, conflicts, searchInput, reply, replyTo, editBlocked, eventRows, listConflicts, searchOnly }) {
    const local = ctx?.local;
    const showMatch = (rec, key = `${rec.n} ${rec.d}`) => local
        ? sendFocus(message.chat, chatId, key, 1, rec.dd, message.message_id, '', false, rec.xref ?? rec.fx, rec.dabt, local.cards, rec, journal)
        : sendJubilee(chatId, rec, '', message.message_id, undefined, journal, true, message.message_thread_id);
    // сообщение-гедком → ЗАМЕНА древа (до разбора триггеров); не пустой чат —
    // сначала автоматический резерв прежнего древа файлом
    const g = parseGedcom(text);
    if (g) {
        const st = gedStats(g);
        if (st.persons || st.links) {
            if (await editBlocked()) return;
            const measure = journal && ((stage, run) => { journal.step('import.' + stage); return run(); });
            const r = await replaceWithGedcom(chatId, g, true, local?.replaceTree, measure, undefined, journal);
            await sendLong(chatId, r.head, undefined, undefined, 0, false, journal);
            return;
        }
        // гедком без персон с датами — дальше как триггеры
    }

    // /Иван — префиксный поиск по родословной росписи -+= (/-Пётр — только
    // мужчины глубины 0, /--Иван — глубины 1, /=… — женщины); "/ текст" —
    // подстрока. В reply — события родни героя, включая неточные даты.
    if (searchInput) {
        let parsed;
        try { parsed = parseSearchQuery(text); }
        catch (e) {
            await api.sendMessage({ chat_id: chatId, text: e.message, ...reply });
            return;
        }
        const replySearch = !!message.reply_to_message;
        if (replySearch) {
            resolved ||= await resolveReply(chatId, message.reply_to_message, local?.cards, false, conflicts, journal);
            if (resolved?.conflicts) return listConflicts(resolved.conflicts);
            if (!resolved || !resolved.xref || resolved.n.includes("+")) {
                await api.sendMessage({ chat_id: chatId, text: REPLY_TARGET_ERROR });
                return;
            }
        }
        const plan = replySearch ? prepareReplySearch(parsed, (await getSettings(chatId)).fynny) : null;
        const chain = plan?.chain ?? searchChain(parsed, false);
        const radius = plan?.radius ?? searchRadius(parsed, chain);
        if (plan?.error) {
            await api.sendMessage({ chat_id: chatId, text: plan.error,
                reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } });
            return;
        }
        if (replySearch) {
            const fullHead = searchProgressHead(radius, chain, parsed, plan.decomposition);
            const head = fullHead.length > 2500
                ? searchProgressHead(radius, chain, parsed) + '\nПолное разложение — в файле.' : fullHead;
            if (head.length + NOT_FOR_GRAFT.length + 40 > 4000) {
                await api.sendMessage({ chat_id: chatId, text: "Ошибка поискового запроса: слишком длинный заголовок" });
                return;
            }
            const first = await api.sendMessage({ chat_id: chatId, text: head + "\n⏳",
                reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } });
            try {
                const hits = focusSearch(await personRows(chatId), await weddingRows(chatId),
                    await linkPairs(chatId), await focusSpousePairs(chatId),
                    resolved.n + " " + resolved.d, plan.query, chain, radius);
                const found = hits.join("\n");
                const prefix = head + "\n" + NOT_FOR_GRAFT;
                if (fullHead !== head || (found && prefix.length + 1 + found.length >= 4000)) {
                    const inner = cutLines(found, 4000, prefix.length + 1 + "\n✂️⏳".length);
                    const body = prefix + (inner ? "\n" + inner : "");
                    const holdTxt = body + "\n✂️⏳", finalTxt = body + "\n✂️";
                    await api.editMessageText({ chat_id: chatId, message_id: first.message_id, text: holdTxt });
                    await holdReply(chatId, first, holdTxt, finalTxt,
                          fullHead + '\n' + NOT_FOR_GRAFT + "\n" + (found || 'Ничего не найдено'), fileBaseOf(searchHead(text, hits.length)) + ".txt", journal, message.message_thread_id);
                } else {
                    await api.editMessageText({ chat_id: chatId, message_id: first.message_id,
                        text: found ? prefix + "\n" + found : head + "\nНичего не найдено" });
                }
            } catch (e) {
                journal?.error('search.reply', e);
                console.error("reply search:", e);
                await api.editMessageText({ chat_id: chatId, message_id: first.message_id,
                    text: head + "\nНе удалось выполнить поиск" });
            }
            return;
        }
        const ambiguous = [];
        const singleLine = !/[\r\n\u2028\u2029]/.test(message.text);
        const wedding = singleLine && weddingSearchKey(text.trim(), parsed);
        let snapshot, candidates;
        if (!local && !searchOnly && singleLine) {
            await cardCheckpoint(journal, 'jubilee.search.lookup.start');
            try { candidates = await addressedEvents(chatId, text.slice(1), { deadline: Date.now() + 1800 }); }
            catch (error) {
                journal?.error('jubilee.search.lookup', error);
                await api.sendMessage({ chat_id: chatId, text: 'Не удалось выполнить поиск.', ...reply });
                return;
            }
            journal?.step(`jubilee.search.lookup.done candidates=${candidates.length}`);
            const rec = wedding && findWeddingSearch(candidates.filter(r => r.fx), wedding);
            const person = findPersonSearch(candidates.filter(r => r.xref).map(r => ({ name: r.n, d: r.d, abt: r.abt, key: r.xref })), parsed);
            const resolved = rec || person && candidates.find(r => r.xref === person.key);
            if (resolved) return showMatch(resolved);
        }
        if (local) snapshot = await flatRows(chatId);
        else {
            await cardCheckpoint(journal, 'jubilee.search.snapshot.start');
            try {
                const trace = { step: name => journal?.step(name), checkpoint: name => cardCheckpoint(journal, name) };
                snapshot = flatRowsFrom(await readGedcom(chatId, Date.now() + 2000, trace, 'jubilee.search.snapshot'));
            } catch (error) {
                journal?.error('jubilee.search.snapshot', error);
                await api.sendMessage({ chat_id: chatId, text: 'Не удалось выполнить поиск.', ...reply });
                return;
            }
        }
        if (wedding && !searchOnly) {
            const rec = findWeddingSearch(candidates ?? await weddingRows(chatId, !local), wedding);
            if (rec) {
                await showMatch(rec);
                return;
            }
        }
        if (!local) await cardCheckpoint(journal, 'jubilee.search.match.start');
        const exact = singleLine ? findPersonSearch(snapshot[0], parsed, ambiguous) : null;
        if (!searchOnly && exact?.d != null) {
            const rec = local ? await recordByXref(chatId, exact.key) : await eventAt(chatId, exact.key, 'person');
            if (rec?.xref === exact.key && rec.d === exact.d && rec.n === exact.name) {
                await showMatch(rec);
                return;
            }
        } else if (!searchOnly && exact && await sendDatelessView(chatId, exact, snapshot, message.message_id, local?.cards)) return;

        const hits = exact === false ? personSearchLines(snapshot, ambiguous.map(p => p.key))
            : flatSearch(await chatFlatText(chatId, null, snapshot), parsed);
        if (!local) journal?.step(`jubilee.search.done hits=${hits.length}`);
        if (hits.length) {
            // ровно одно попадание, резолвящееся в персону, — фокус
            // с клавиатурой, реплаем на запрос; нерезолвимое (свадьба,
            // заглушка, тёзки) — списком
            if (!searchOnly && exact === null && hits.length === 1) {
                const people = local ? await personRows(chatId) : snapshot[0].filter(p => p.d != null)
                    .map(p => ({ n: p.name, d: p.d, abt: p.abt, xref: p.key }));
                const key = flatHitKey(hits[0], people);
                const matches = !local && key ? people.filter(r => `${r.n} ${r.d}` === key) : [];
                const rec = local ? key && await recordOf(chatId, key) : matches.length === 1 ? await eventAt(chatId, matches[0].xref, 'person') : null;
                if (rec && rec.xref) { // резолвится в персону (xref есть)
                    await showMatch(rec, key);
                    console.log("flat search:", JSON.stringify(text), "-> фокус", key, "чат", chatId);
                    return;
                }
            }
            // частые имена длиннее лимита — sendLong выложит файлом (как ВК);
            // имя файла — дословно как заголовок в ВК (lunarreturns.js)
            const q = text.trim();
            const head = searchHead(q, hits.length);
            // не влезает: метка + ✂️⏳ первым сообщением, ВЕСЬ список —
            // файлом .txt асинхронно ответом на него (как панель выше, как ВК;
            // текст — только метка, без «Найдено…», имя файла — из head),
            // потом ⏳ снят (✂️ остаётся)
            const found = hits.join("\n");
            if (found.length >= 4000) {
                // целые строки до ~4000 знака — в текст (как у панели выше,
                // как у 🧬), остальное — в файл; ✂️⏳ → после файла ✂️
                const inner = cutLines(found, 4000, NOT_FOR_GRAFT.length + 1);
                const holdTxt = NOT_FOR_GRAFT + (inner ? "\n" + inner : "") + "\n✂️⏳";
                const finalTxt = NOT_FOR_GRAFT + (inner ? "\n" + inner : "") + "\n✂️";
                const first = await api.sendMessage({
                     chat_id: chatId, text: holdTxt, ...reply });
                const delivery = holdReply(chatId, first, holdTxt, finalTxt,
                     NOT_FOR_GRAFT + "\n" + found, fileBaseOf(head) + ".txt", journal, message.message_thread_id);
                if (journal) await delivery;
            } else {
                // метка «не для прививки» — на любой ответ поиска
                await sendLong(chatId, NOT_FOR_GRAFT + "\n" + found, undefined, head, replyTo, false, journal,
                    { threadId: message.message_thread_id });
            }
            console.log("flat search:", JSON.stringify(text), "->", hits.length, "строк, чат", chatId);
            return;
        }
        await api.sendMessage({ chat_id: chatId, text: "Ничего не найдено",
            ...(message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}),
            reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } });
        return;
    }

    // родословная роспись -+=: строки с маркерами '-'/'=' (глубина), «+дата»/«+»
    // (свадьбы) и безмарковыми именами вторых половин — весь разбор одним
    // сообщением; в ответе сводка + ошибки построчно. В ответе на триггер —
    // резка-прививка: ветвь цитируемого срезана, роспись (герой = цитируемый,
    // ветвь целиком) привита; мимо цитаты — добавление merge'ем
    const lines0 = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines0.some(l => /^[-+=]/.test(l))) {
        const tree = parseTree(text);
        if (tree.persons.length || tree.errors.length) {
            if (await editBlocked()) return;
            // The reply resolver has already validated the current hero.
            let anchor = null;
            if (resolved) {
                const sh = resolved;
                if (sh) anchor = sh.n + " " + sh.d;
            }
            if (conflicts && anchor) {
                const hits = conflicts.matches(await eventRows(), anchor);
                if (hits.length > 1) return listConflicts(hits);
            }
            const rep = anchor ? await cutAndGraft(chatId, anchor, tree) : await applyTree(chatId, tree);
            const body = treeReport(rep);
            await sendLong(chatId, body, undefined, undefined, 0, false, journal);
            console.log("tree:", rep.cut !== undefined ? "срезано " + rep.cut + ", " : "", rep.persons, "персон,", rep.fams, "семей,",
                rep.links, "детей,", rep.errors.length, "ошибок, чат", chatId);
            return;
        }
    }

    // поштучного ввода детей больше нет: ребёнок/ветвь добавляется родословной
    // росписью -+= в ответе на героя (cutAndGraft выше)

    const lines = text.split(/\s*\n+\s*/).filter(Boolean);
    if (!local && lines.some(line => { const result = parseTrigger(line); return result && !result.error; }) && await editBlocked()) return;
    // точечная правка: одна строка без маркера в ответе на триггер (сообщение
    // пользователя) — ПОЛНАЯ замена записи цитируемого (пол не трогается,
    // ветвь и связи целы); якорь не персона — правки нет, обычный ввод
    if (lines.length === 1) {
        const parsed = parseTrigger(lines[0]);
        if (parsed && !parsed.error) {
            if (resolved) {
                const sh = resolved;
                const anchor = sh ? sh.n + " " + sh.d : "";
                const edit = () => editTrigger(chatId, anchor,
                    Object.assign({}, parsed.rec, parsed.tail ? { note: parsed.tail } : {}), conflicts ? sh : undefined, conflicts);
                const ed = conflicts ? await local.replaceTree(edit) : await edit();
                if (ed) {
                    if (ed.error) {
                        await api.sendMessage({ chat_id: chatId, text: "💥 " + lines[0] + "\n" + ed.error, ...reply });
                        return;
                    }
                    await sendJubilee(chatId, ed.rec, parsed.note, replyTo, local?.cards, journal, local?.platform === 'wb');
                    console.log("edit:", anchor, "->", ed.rec.n, ed.rec.d, "chat", chatId);
                    return;
                }
            }
        }
    }
    for (const line of lines) {
        const parsed = parseTrigger(line);
        if (!parsed) continue;
        if (parsed.error) {
            await api.sendMessage({ chat_id: chatId, text: "💥 " + line + "\n" + parsed.error, ...reply });
            continue;
        }
        if (conflicts && parsed.rec.d) {
            const hits = conflicts.matches(await eventRows(), parsed.rec.n + ' ' + parsed.rec.d);
            if (hits.length > 1) { await listConflicts(hits); continue; }
        }
        const rec = await upsertPerson(chatId, parsed.rec);
        const cloudCard = !local && !message.reply_to_message;
        await sendJubilee(chatId, rec, parsed.note, cloudCard ? message.message_id : replyTo, local?.cards, journal,
            cloudCard || local?.platform === 'wb', cloudCard ? message.message_thread_id : undefined);
        console.log("record:", rec.n, rec.d, "xref", rec.xref, "chat", chatId);
    }
}
