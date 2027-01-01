import { api, db, InputFile, tasks } from 'sdk';
import { and, eq } from 'sdk/db';
import { focusView } from '../schema.js';
import { acquireSourcePanel, hasOtherReaders, readExportGate, releaseGate, retireSourcePanel, sourceExportGates } from './chat-gate.js';
import { changeExport, claimExport, createExport, exportPartPrefix, exportSqlOwner, exportState, finishExport, nextExport,
    ownsExport, wakeExport } from './export-watchdog.js';
import { VIEW_AGE, branchFlatText, edgeKids, editWorkText, flatRowsFrom, focusHead, getSettings, isDatelessView, missingWorkMessage, snapshotGedcomRecords } from './bot.js';
import { CHART_LIMIT_MESSAGE, fileBaseOf } from './chart.cjs';
import { viewerOutput, viewerPartSize } from './viewer-io.js';
import { exportProgress, exportToast, isSlashMenu } from './menu-layout.cjs';
import { exportPrivacy } from './export-privacy.cjs';
import { flatTreeRecords } from './flat.cjs';
import { NOT_FOR_GRAFT, packCsvRecords, flatExportFilename } from './parse.cjs';
import { ambiguousExportPublication, appendExportRecords, emptyButtons, exportPublicationRetryAt, GedcomDeadline, gedcomBudget,
    guardGedcom, readExportRecords, readGedcom, writeExportPart } from './gedcom-job.js';
import { streamBell } from './event-stream.js';
import { addressedEvents, eventAt, eventForFocusCard, familyFocusSelection, focusBell, focusSelection } from './cloud-focus.js';
import { importBlocksEdit } from './import-task-state.js';
import { telegramCaption } from './text.cjs';
import { advanceViewer, viewerRelayInput } from './viewer-relay.js';

const busy = 'Древо чата занято. Повторите после завершения операции.';
const exportLimitMessage = error => error.message === CHART_LIMIT_MESSAGE || /^VIEWER_DB_(?:READ|WRITE)$/.test(error.code) ? error.message
    : /^(?:PDF|EPUB|HTML): лимит [^\n]{1,160}$/.exec(error.message ?? '')?.[0];
const task = 'exportFiles';
const options = (state, index) => ({ inline_keyboard: [[{ text: '❌', callback_data: `xf:${state.id}:${index}` }]] });
const key = (state, index) => exportPartPrefix(state) + index;
const topic = payload => payload.message_thread_id > 0 ? { message_thread_id: payload.message_thread_id } : {};
const partSize = viewerPartSize;
const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const confirmedId = sent => Number.isSafeInteger(sent?.message_id) && sent.message_id > 0;
const captionLimit = 1024;
const editUnavailable = error => [400, 403, 404].includes(error?.code) && !missingWorkMessage(error)
    && /message can(?:not|'t) be edited|(?:can(?:not|'t)|not allowed to) (?:edit|add|change|replace)|no (?:text|media|caption) in the message|editing .*not supported|(?:unknown|unsupported) method|method not found/i
        .test(error.description ?? error.message ?? '');

function payloadOf(kind, source, format, origin) {
    const message = kind === 'message' ? source : source.message;
    const take = ({ chat, from, sender_chat, message_id, message_thread_id, date, text, entities, caption, caption_entities, reply_markup }) =>
        ({ chat, from, sender_chat, message_id, message_thread_id, date, text, entities, caption, caption_entities, reply_markup });
    const payload = take(message);
    if (kind === 'message') {
        if (message.reply_to_message) {
            payload.reply_to_message = take(message.reply_to_message);
            if (['html', 'epub', 'pdf'].includes(format) && message.reply_to_message.document) payload.reply_to_message.document = true;
        }
        return payload;
    }
    if (origin) {
        if (message.document) payload.document = true;
        if (message.photo?.length) payload.photo = true;
    }
    return { id: source.id, from: source.from, data: origin && !source.data.startsWith('foc:export:') ? `export:${format}` : source.data, message: payload };
}

export async function queueFileExport(kind, source, format, journal, answer, { origin = false } = {}) {
    const message = kind === 'message' ? source : source.message;
    const chatId = message.chat.id;
    const target = { chat_id: chatId, ...topic(message), reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } };
    const onBusy = () => answer ? answer(busy) : api.sendMessage({ ...target, text: busy });
    const id = kind === 'callback' ? 'c' + (source.id.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(-32) || Date.now().toString(36))
        : 'm' + message.message_id.toString(36);
    const postRelay = origin && /^(?:foc:)?export:(?:html|epub)$/.test(source.data) ? format : undefined;
    let row = await createExport(chatId, id, { status: 'files', user: source.from?.id, threadId: message.message_thread_id,
        source: message.message_id, kind, format, postRelay, payload: payloadOf(kind, source, format, origin), files: {}, ...(origin && { origin }) });
    if (!row) { journal.step('export.files.busy gate'); return onBusy(); }
    const state = exportState(row);
    journal.step(`tree.RO.set operation=export-files id=${id}`);
    let queued = false;
    try {
        if (await importBlocksEdit(chatId)) { journal.step('export.files.busy import'); return await onBusy(); }
        if (kind === 'callback' && source.data.startsWith('foc:export:')) {
            const focus = await db.select().from(focusView).where(and(eq(focusView.chatId, chatId),
                eq(focusView.messageId, message.message_id))).get();
            if (!focus || isDatelessView(focus) || focus.ts < Date.now() - VIEW_AGE)
                return await answer('Карточка устарела. Откройте фокус заново.');
            const rec = await eventForFocusCard(chatId, message, focus);
            if (rec === null) return await answer('Карточка устарела. Откройте фокус заново.');
            const saved = await changeExport(row, { ...state, focus: { pkey: focus.pkey, radius: focus.radius, xref: rec?.xref, fx: rec?.fx,
                ...(origin && { head: focusHead(focus.pkey, focus.radius, rec?.dd, rec?.dabt) }) } });
            if (!saved) return await onBusy();
            row = saved;
        }
        if (answer) await answer(exportToast(format, source.data));
        journal.step(`export.files.route origin=${+origin} focus=${+Boolean(exportState(row).focus)} format=${format ?? 'legacy'}`);
        journal.step(`export.files.accept id=${state.id}`);
        await journal.flush(!await hasOtherReaders(chatId, row));
        queued = true;
        await tasks.enqueue(task, { chatId, id, step: 0, attempt: state.attempt });
    } catch (error) {
        journal.error('export.files.enqueue', error);
    } finally {
        if (!queued) await finishExport(row, journal, 'cancelled');
    }
}

export async function withFileExportOrigin(cq, answer, journal, run) {
    const row = await acquireSourcePanel(cq.message.chat.id, cq.message.message_id, cq.id);
    if (!row) return answer(busy);
    try { return await run(); }
    finally { await releaseGate(row).catch(error => journal.error('export.origin.release', error)); }
}

async function closeOrigin(cq, answer, journal, verified) {
    const { chat, message_id: panel } = cq.message;
    const operation = async () => (await sourceExportGates(chat.id, panel)).find(row => exportState(row).origin);
    if (!verified && !await operation()) return false;
    const guard = await acquireSourcePanel(chat.id, panel, cq.id, true);
    if (!guard) { await answer(busy); return true; }
    let deleted = false;
    try {
        let row, state;
        while ((row = await operation())) {
            state = exportState(row);
            if (state.user !== cq.from?.id) { await answer('Только инициатор операции'); return true; }
            if (state.stopping) break;
            if ((row = await changeExport(row, { ...state, stopping: true }))) break;
        }
        await answer(row ? 'Экспорт отменён' : 'Закрываю');
        if (row && state.postRelay && (state.relayAttachment || state.payload.message.document || state.payload.message.photo
            || state.files['0']?.phase === 'publishing')) {
            if (state.lifecycle === 'queued') await finishExport(row, journal, 'cancelled');
            return true;
        }
        if (row && state.replacement) {
            // Fence the replacement too if the worker releases its lease during close.
            const replacement = await acquireSourcePanel(chat.id, state.replacement, cq.id, true, panel);
            if (replacement) {
                let removed = false;
                try { removed = await api.deleteMessage({ chat_id: chat.id, message_id: state.replacement }) === true; }
                catch (error) {
                    removed = missingWorkMessage(error);
                    if (!removed) journal.error('export.origin.close.replacement', error);
                } finally {
                    await (removed ? retireSourcePanel(replacement) : releaseGate(replacement)).catch(error => journal.error('export.origin.release', error));
                }
            }
        }
        try { deleted = await api.deleteMessage({ chat_id: chat.id, message_id: panel }) === true; }
        catch (error) {
            deleted = missingWorkMessage(error);
            if (!deleted) journal.error('export.origin.close', error);
        }
        if (row && state.lifecycle === 'queued') await finishExport(row, journal, 'cancelled');
        return true;
    } finally {
        await (deleted ? retireSourcePanel(guard) : releaseGate(guard)).catch(error => journal.error('export.origin.release', error));
    }
}

export async function cancelFileExport(cq, answer, journal, closing = false, { origin = false } = {}) {
    const { chat, message_id: panel } = cq.message;
    const [, token, index] = (cq.data ?? '').split(':');
    if (closing && await closeOrigin(cq, answer, journal, origin)) return true;
    // Closing a source panel must not cancel a different user's export of it.
    const id = closing ? (await sourceExportGates(chat.id, panel)).map(row => JSON.parse(row.progress))
        .find(state => !state.origin && state.user === cq.from?.id && !state.stopping)?.id : token;
    if (closing && !id) return false;
    for (;;) {
        const row = await readExportGate(chat.id, id);
        const state = exportState(row);
        if (state.origin) { await answer('Запрос устарел или недоступен'); return true; }
        const all = closing || index === 'all';
        const file = state.files?.[index];
        const alive = state.status === 'files' && ['queued', 'running'].includes(state.lifecycle) && row.expires > Date.now() && (closing || id === state.id);
        const valid = alive && (all ? (closing ? state.kind === 'callback' && state.source === panel : state.parent === panel) : file?.panel === panel);
        if (valid && state.user !== cq.from?.id) { await answer('Только инициатор операции'); return true; }
        if (valid && !all && file.phase === 'publishing') { await answer('Файл уже отправляется'); return true; }
        if (!valid || state.stopping || !all && !['ready', 'panel'].includes(file.phase)) {
            if (closing) return false;
            await answer('Запрос устарел или недоступен');
            if ((!valid || !all && file.phase !== 'publishing') && !isSlashMenu(cq.message.reply_markup, cq.message.text))
                await api.editMessageReplyMarkup({ chat_id: chat.id, message_id: panel, reply_markup: emptyButtons }).catch(() => {});
            return true;
        }
        const files = { ...state.files };
        const remove = [];
        for (const [i, item] of Object.entries(files)) {
            if ((all || i === index) && ['ready', 'panel'].includes(item.phase)) {
                files[i] = { ...item, phase: 'cancelled' };
                remove.push([i, item.panel]);
            }
        }
        const next = { ...state, files, ...(all ? { stopping: true } : {}) };
        const saved = await changeExport(row, next);
        if (!saved) continue;
        const terminal = state.lifecycle === 'queued' && (all || state.phase === 'viewer'
            || state.phase === 'publish' && !Object.values(files).some(item => item.phase === 'ready'));
        if (terminal) await finishExport(saved, journal, 'cancelled');
        await answer('Экспорт отменён');
        if (all) remove.push(['all', panel]);
        for (const [, message_id] of remove) if (message_id)
            await api.deleteMessage({ chat_id: chat.id, message_id }).catch(error => { if (!missingWorkMessage(error)) journal.error('export.files.cancel', error); });
        if (!terminal && state.lifecycle === 'queued' && index === String(state.retryIndex) && await wakeExport(saved, next)) {
            await tasks.enqueue(task, { chatId: chat.id, id, step: state.step, attempt: state.attempt })
                .catch(error => journal.error('export.files.cancel.wake', error));
        }
        return true;
    }
}

export async function runFileExport({ chatId, id, step, attempt }, journal, handlers) {
    const deadline = Date.now() + gedcomBudget;
    let row = await claimExport(chatId, id, step, attempt, 'files');
    if (!row) return;
    let state = exportState(row);
    const refresh = async () => {
        row = await readExportGate(chatId, id);
        state = exportState(row);
        if (!ownsExport(state, id, step, attempt, 'running') || row.expires <= Date.now())
            throw new Error('Export superseded');
    };
    const save = async change => {
        for (;;) {
            await refresh();
            const next = change(state);
            if (!next) return false;
            const saved = await changeExport(row, next);
            if (!saved) continue;
            row = saved;
            state = next;
            return true;
        }
    };
    const mark = (index, stage) => journal.step(`export.files id=${id} file=${index} ${stage}`);
    const message = state.kind === 'message' ? state.payload : state.payload.message;
    const target = message_id => ({ chat_id: chatId, message_id });
    const origin = state.origin;
    const source = state.source;
    const sourceMarkup = message.reply_markup ?? emptyButtons;
    const icon = exportProgress(state.format);
    const dotsLimit = 30;
    const head = state.focus?.head ?? (state.focus && focusHead(state.focus.pkey, state.focus.radius));
    const sourceMedia = Boolean(message.document || message.photo);
    const progressLabel = (title, limit) => {
        const room = limit - icon.length - dotsLimit - 1;
        const shown = title?.length > room ? title.slice(0, room - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : title;
        return shown ? `${shown}\n${icon}` : icon;
    };
    const label = progressLabel(head, sourceMedia ? captionLimit : 4096);
    const check = async () => {
        guardGedcom(deadline);
        await refresh();
        if (state.stopping || state.phase === 'viewer' && state.files['0']?.phase === 'cancelled') throw new Error('Export cancelled');
        guardGedcom(deadline);
    };
    const editSource = async (text, entities, probe = false) => {
        await check();
        try {
            const args = { ...target(source), reply_markup: sourceMarkup };
            const sent = probe ? await api.editMessageReplyMarkup(args)
                : sourceMedia || state.relayAttachment ? await api.editMessageCaption({ ...args, caption: text,
                    caption_entities: entities, ...(message.photo && !state.relayAttachment && { show_caption_above_media: true }) })
                : await api.editMessageText({ ...args, text, entities });
            if (sent !== true && sent?.message_id !== source) throw new Error('Unconfirmed source edit');
            return sent;
        } catch (error) {
            if (!(error?.code === 400 && /message is not modified/i.test(error.description ?? error.message))) throw error;
        }
    };
    const showOrigin = async () => {
        const now = Date.now();
        if (state.separate || state.relayAttachment && state.dots >= dotsLimit || now - (state.lastDot ?? -Infinity) < 5000
            || deadline - now < (state.relayAttachment ? 1800 : 500)) return;
        const dots = Math.min(dotsLimit, (state.dots ?? -1) + 1);
        if (!await save(s => !s.stopping && { ...s, dots, lastDot: now })) return;
        try { await editSource((state.relayAttachment ? state.relayLabel ?? icon : label) + '.'.repeat(dots)); }
        catch (error) {
            if (state.relayAttachment) { journal.error('export.viewer.relay.progress', error); return; }
            if (!editUnavailable(error) || !await save(s => !s.stopping && { ...s, separate: true })) throw error;
        }
    };
    const checkOriginProgress = async () => { await check(); await showOrigin(); };
    const remove = async message_id => {
        try { return await api.deleteMessage(target(message_id)) === true; }
        catch (error) {
            if (missingWorkMessage(error)) return true;
            journal.error('export.origin.delete', error);
            return false;
        }
    };
    const checkFilename = (method, filename, result) => {
        const returned = result.document?.file_name;
        if (typeof returned === 'string' && returned !== filename)
            journal.step(`export.files.filename.changed method=${method} format=${state.format} message_id=${result.message_id}`);
    };
    // Separate results are not interactive until we know their ID and can fence cancellation.
    const sendOrigin = async (send, args, attachment = false) => {
        if (!attachment && !await save(s => !s.stopping && { ...s, textPublication: 'sending' })) return false;
        await check();
        let sent;
        try {
            sent = await send({ chat_id: chatId, ...topic(message), ...args,
                reply_parameters: { message_id: source } });
            if (!confirmedId(sent) || sent.message_id === source) throw new Error('Unconfirmed replacement panel');
            if (attachment) checkFilename('sendDocument', args.document.filename, sent);
        } catch (error) {
            if (!attachment && !ambiguousExportPublication(error)) await save(s => ({ ...s, textPublication: 'failed' }));
            throw error;
        }
        const replacement = sent.message_id;
        let saved = false;
        try {
            saved = await save(s => !s.stopping && { ...s, replacement, ...(!attachment && { textPublication: 'done' }) });
            if (saved && state.focus) {
                const { pkey, radius } = state.focus;
                await check();
                await db.insert(focusView).values({ chatId, messageId: replacement, pkey, radius, ts: Date.now() }).run();
            }
        } finally { if (!saved) await remove(replacement); }
        if (!saved) return false;
        await check();
        try {
            await api.editMessageReplyMarkup({ ...target(replacement), reply_markup: sourceMarkup });
        } catch (error) { if (!missingWorkMessage(error)) journal.error('export.origin.markup', error); }
        return true;
    };
    const restoreOrigin = async () => {
        if (!state.separate) await editSource(sourceMedia ? message.caption ?? '' : message.text || label,
            sourceMedia ? message.caption_entities : message.entities);
    };
    const reportOrigin = async text => {
        if (!await save(s => !s.stopping && !s.textPublication && { ...s, textPublication: 'sending' })) return;
        try {
            if (sourceMedia) {
                await journal.checkpoint('export.origin.caption.edit');
                await editSource(telegramCaption(text));
                if (await save(s => !s.stopping && { ...s, textPublication: 'done' })) journal.step('export.origin.caption.confirmed');
            } else if (state.separate) {
                // Check again in case the source vanished during computation.
                try { await editSource(label + '.'.repeat(state.dots ?? 0), undefined, state.separate); }
                catch (error) { if (!editUnavailable(error)) throw error; }
                await sendOrigin(args => api.sendMessage(args), { text });
            } else {
                try { await editSource(text); }
                catch (error) {
                    if (!editUnavailable(error)) throw error;
                    await restoreOrigin().catch(error => { if (!editUnavailable(error)) throw error; });
                    await sendOrigin(args => api.sendMessage(args), { text });
                }
                await save(s => ({ ...s, textPublication: 'done' }));
            }
        } catch (error) {
            journal.error('export.origin.text', error);
            if (sourceMedia && !ambiguousExportPublication(error) && !state.stopping && !missingWorkMessage(error))
                await restoreOrigin().catch(error => { if (!missingWorkMessage(error)) journal.error('export.origin.restore', error); });
            await save(s => ({ ...s, textPublication: s.textPublication === 'sending'
                ? ambiguousExportPublication(error) ? 'unconfirmed' : 'failed' : s.textPublication }));
        }
    };
    const patchFile = (index, fields, expected) => save(s => !s.stopping && (!expected || s.files[index]?.phase === expected)
        ? { ...s, files: { ...s.files, [index]: { ...s.files[index], ...fields } } } : null);
    const showError = async (panel, text) => {
        if (origin) return reportOrigin(text);
        if (!panel) return;
        const tapFormat = state.kind === 'callback' && /^export:(links|csv|bell|html|pdf|epub)$/.exec(state.payload.data)?.[1];
        const command = tapFormat ? '/' + tapFormat : state.kind === 'message' && !message.reply_to_message
            && /^\/(?:links|csv|bell|html|pdf|epub)(?:@\w+)?$/i.exec(message.text?.trim())?.[0];
        const prefix = text + '\nПовторить: ';
        await api.editMessageText({ ...target(panel), reply_markup: emptyButtons, ...(command
            ? { text: prefix + command, entities: [{ type: 'bot_command', offset: prefix.length, length: command.length }] }
            : { text }) }).catch(() => api.editMessageReplyMarkup({ ...target(panel), reply_markup: emptyButtons }).catch(() => {}));
    };
    const enqueue = async (phase, delay, retryIndex, viewer, relayTransition) => {
        const retryAt = delay ? Date.now() + delay * 1000 : undefined;
        const started = Date.now();
        for (;;) {
            await refresh();
            if (state.stopping) return;
            if (viewer || state.postRelay) guardGedcom(deadline);
            const transition = relayTransition && { ...relayTransition, files: { '0': { panel: source, phase: 'panel' } } };
            if (!await nextExport(row, { ...state, phase, retryIndex, ...(viewer && { viewer }), ...transition }, retryAt)) continue;
            handedOff = true;
            await tasks.enqueue(task, { chatId, id, step: step + 1, attempt }, delay ? { delay } : undefined);
            if (viewer) journal.step(`export.viewer.handoff stage=${viewer.stage} ms=${Date.now() - started} remainingMs=${deadline - Date.now()}`);
            return;
        }
    };
    const failRelay = async (error, stage) => {
        journal.error(`export.viewer.relay.${stage}`, error);
        if (handedOff) return;
        await save(s => {
            if (s.stopping) return null;
            const uncertain = s.files['0']?.phase === 'publishing' && ambiguousExportPublication(error);
            return { ...s, relayError: missingWorkMessage(error) ? 'Пост выгрузки недоступен.'
                : exportLimitMessage(error) ?? (error instanceof GedcomDeadline ? 'Истёк бюджет шага выгрузки.' : 'Не удалось завершить выгрузку.'),
                relayStage: stage, files: { '0': { panel: source, phase: uncertain ? 'unconfirmed' : 'failed' } } };
        });
    };
    const publishRelay = async ({ name, type, caption, bytes }, continuation, stage) => {
        await check();
        const relayLabel = continuation && progressLabel(state.focus ? caption : undefined, captionLimit);
        const prepared = { type: 'document', media: new InputFile(bytes, name, { type }),
            ...(continuation ? { caption: relayLabel + '.'.repeat(state.dots ?? 0) }
                : caption !== undefined && { caption: telegramCaption(caption) }) };
        const started = Date.now();
        await journal.checkpoint(`export.viewer.relay.upload stage=${stage} bytes=${bytes.length}`);
        await check();
        if (!await patchFile('0', { phase: 'publishing' }, stage === 'gedcom' ? 'panel' : 'ready')) return;
        let sent;
        try {
            await check();
            sent = await api.editMessageMedia({ ...target(source), reply_markup: sourceMarkup, media: prepared });
            const document = sent?.document;
            if (sent?.message_id !== source || typeof document?.file_id !== 'string' || !document.file_id.trim()
                || document.file_size != null && document.file_size !== bytes.length) throw new Error('Unconfirmed relay document edit');
            checkFilename('editMessageMedia', name, sent);
        } catch (error) {
            const retry = (state.files['0'].relayTries ?? 0) < 2 && exportPublicationRetryAt(error);
            if (retry && await patchFile('0', { phase: stage === 'gedcom' ? 'panel' : 'ready',
                relayTries: (state.files['0'].relayTries ?? 0) + 1 }, 'publishing')) {
                await enqueue(state.phase, Math.ceil((retry - Date.now()) / 1000));
                return;
            }
            throw error;
        }
        journal.step(`export.viewer.relay.sent stage=${stage} bytes=${bytes.length} ms=${Date.now() - started}`);
        if (!continuation) {
            await save(s => !s.stopping && { ...s, files: { '0': { ...s.files['0'], phase: 'done', confirmed: true } } });
            return;
        }
        const attachment = { id: sent.document.file_id, size: bytes.length };
        const next = { ...continuation, ...(stage === 'gedcom' ? { gedFile: attachment } : { htmlFile: attachment }) };
        await enqueue('viewer', undefined, undefined, next, { relayAttachment: stage, relayLabel });
    };
    const dropRelayBuffers = async (stage) => {
        await check();
        const ownership = exportSqlOwner(row);
        await db.run(`DELETE FROM ged_export_part WHERE ${stage === 'gedcom' ? "job_key=:input AND kind='viewer-gedcom'"
            : "(job_key=:input AND kind<>'viewer-epub-meta' OR job_key=:output)"} AND ${ownership.sql}`,
        { ':input': key(state, 'viewer-input'), ...(stage === 'html' && { ':output': key(state, '0') }), ...ownership.args });
        await check();
    };
    const point = async (index, file) => {
        if (origin) return showOrigin();
        if (file.noDots || Date.now() - (file.lastDot ?? 0) < 5000 || deadline - Date.now() < 500) return;
        const dots = Math.min(4000, (file.dots ?? 0) + 1);
        if (!await patchFile(index, { dots, lastDot: Date.now() }, file.phase)) return;
        try { await api.editMessageText({ ...target(file.panel), text: file.label + '.'.repeat(dots), reply_markup: options(state, index) }); }
        catch (error) { journal.error('export.files.progress', error); await patchFile(index, { noDots: true }, file.phase); }
    };
    const schedulePublish = async () => {
        await refresh();
        if (state.stopping) return;
        const pending = Object.entries(state.files).filter(([, file]) => file.phase === 'ready');
        if (!pending.length) return;
        const now = Date.now();
        const ready = pending.find(([, file]) => (file.retryAt ?? 0) <= now);
        if (ready) { await enqueue('publish', undefined, ready[0]); return; }
        const [index, file] = pending.reduce((a, b) => a[1].retryAt <= b[1].retryAt ? a : b);
        await enqueue('publish', Math.ceil((file.retryAt - now) / 1000), index);
    };
    let handedOff = false, deferred = false, index = 0;
    const release = async failed => {
        for (;;) {
            const current = await readExportGate(chatId, id);
            const last = exportState(current);
            if (!ownsExport(last, id, step, attempt, 'running') || current.expires <= Date.now()) return;
            const status = last.stopping || last.phase === 'viewer' && last.files['0']?.phase === 'cancelled' ? 'cancelled' : failed || last.relayError || origin && (last.textPublication === 'failed'
                || Object.values(last.files).some(file => file.phase === 'failed')) ? 'failed' : 'done';
            if (await finishExport(current, journal, status, { deadline, text: failed && !last.stopping ? 'Не удалось завершить выгрузку.' : undefined })) return;
        }
    };
    let failed = false;
    try {
        journal.checkpoints(true);
        await journal.checkpoint(`export.files id=${id} step=${step} phase=${state.phase ?? 'build'}`);
        if (state.stopping) return;
        if (state.phase === 'publish') {
            if (state.postRelay) {
                const file = state.files['0'];
                if (file?.phase !== 'ready') return;
                const stage = state.viewer.format;
                try {
                    const bytes = await viewerOutput(db, key(state, stage === 'epub' ? 'relay-epub' : '0'), file.size, check);
                    await publishRelay({ ...file, bytes }, state.viewer.continuation, stage);
                } catch (error) { await failRelay(error, stage); }
                return;
            }
            const index = state.retryIndex ?? Object.keys(state.files).find(i => state.files[i].phase === 'ready');
            const file = state.files[index];
            if (!file || file.phase !== 'ready') {
                await schedulePublish();
                return;
            }
            if (file.retryAt > Date.now()) {
                await schedulePublish();
                return;
            }
            try {
                if (file.retryAt) await point(index, file);
                const validate = origin && state.format === 'gedcom' ? parts => parts[0]?.startsWith('0 HEAD\n')
                    && /(?:^|\n)0 TRLR$/.test(parts.at(-1) ?? '') : undefined;
                const started = Date.now();
                const bytes = file.lines ? await readExportRecords(key(state, index), file.cursor, deadline, validate)
                    : await viewerOutput(db, key(state, index), file.size, check);
                if (state.format === 'epub') journal.step(`export.viewer.publish.buffer ms=${Date.now() - started} bytes=${bytes.length}`);
                guardGedcom(deadline);
                await journal.checkpoint(`export.files id=${id} file=${index} upload bytes=${bytes.length}`);
                guardGedcom(deadline);
                if (!await patchFile(index, { phase: 'publishing' }, 'ready')) {
                    await schedulePublish();
                    return;
                }
                const inputStarted = Date.now();
                const filename = flatExportFilename(file.name);
                const media = { type: 'document', media: new InputFile(bytes, filename, { type: file.type }),
                    ...(file.caption === undefined ? {} : { caption: file.caption }) };
                if (state.format === 'epub') journal.step(`export.viewer.publish.input ms=${Date.now() - inputStarted} remainingMs=${deadline - Date.now()}`);
                let separate = origin && state.separate;
                if (!separate) {
                    try {
                        if (origin) await check();
                        const sent = await api.editMessageMedia({ ...target(file.panel), reply_markup: origin ? sourceMarkup : emptyButtons, media });
                        if (sent?.message_id !== file.panel) throw new Error('Unconfirmed document edit');
                        checkFilename('editMessageMedia', filename, sent);
                    } catch (error) {
                        if (!origin || !editUnavailable(error)) throw error;
                        await restoreOrigin().catch(error => { if (!editUnavailable(error)) throw error; });
                        separate = true;
                    }
                }
                if (separate) {
                    if (state.separate) {
                        try { await editSource('', undefined, true); }
                        catch (error) { if (!editUnavailable(error)) throw error; }
                    }
                    if (!await sendOrigin(args => api.sendDocument(args), { document: media.media, caption: media.caption }, true)) return;
                }
                await save(s => ({ ...s, files: { ...s.files, [index]: { ...s.files[index], phase: 'done', confirmed: true } } }));
                mark(index, 'sent');
            } catch (error) {
                journal.error('export.files.publish', error);
                const publishing = state.files[index]?.phase === 'publishing';
                const retry = publishing && exportPublicationRetryAt(error);
                if (retry && await patchFile(index, { phase: 'ready', retryAt: retry }, 'publishing')) {
                    await schedulePublish();
                    return;
                }
                if (publishing && ambiguousExportPublication(error)) {
                    await save(s => ({ ...s, files: { ...s.files, [index]: { ...s.files[index], phase: 'unconfirmed' } } }));
                } else if (state.files[index]?.phase !== 'cancelled') {
                    await patchFile(index, { phase: 'failed' });
                    if (!state.stopping && !(origin && missingWorkMessage(error))) await showError(file.panel,
                        exportLimitMessage(error) ?? (error instanceof GedcomDeadline
                            ? 'Не удалось прочитать файл для отправки за 9 секунд.' : 'Не удалось выложить файл.'));
                }
            }
            await schedulePublish();
            return;
        }

        let built = false;
        const publishText = async (panel, edit, ...args) => {
            guardGedcom(deadline);
            if (!await save(s => !s.stopping && s.textPublication !== 'unconfirmed'
                ? { ...s, resultPanel: panel, textPublication: 'sending' } : null)) return;
            let outcome;
            try {
                const result = await edit(...args);
                if (result === true || result?.message_id === panel) outcome = 'done';
                else if (result === false) outcome = 'failed';
                else outcome = 'unconfirmed';
            } catch (error) {
                if (/message is not modified/i.test(error?.description ?? '')) outcome = 'done';
                else if (ambiguousExportPublication(error)) {
                    journal.error('export.files.text', error);
                    outcome = 'unconfirmed';
                } else {
                    await save(s => ({ ...s, textPublication: 'failed' }));
                    throw error;
                }
            }
            await save(s => ({ ...s, textPublication: outcome }));
        };
        const startWork = async (_chat, _message, text) => {
            if (origin) return { message_id: source, finish: reportOrigin };
            if (!state.parent) {
                const sent = await api.sendMessage({ chat_id: chatId, ...topic(message), text,
                    reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } });
                if (!sent?.message_id) throw new Error('Unconfirmed export panel');
                if (!await save(s => !s.stopping && { ...s, parent: sent.message_id })) {
                    await api.deleteMessage(target(sent.message_id)).catch(() => {});
                    throw new Error('Export cancelled');
                }
                await api.editMessageReplyMarkup({ ...target(state.parent), reply_markup: options(state, 'all') });
            }
            return { message_id: state.parent, finish: async text => {
                await refresh();
                if (!state.stopping && !deferred) await publishText(state.parent, editWorkText, chatId, state.parent, text,
                    Object.values(state.files).some(f => f.phase === 'ready') ? options(state, 'all') : emptyButtons);
            } };
        };
        const publishAttachment = async (_chat, reply_parameters, format, make) => {
            const i = String(index++);
            await refresh();
            if (state.stopping || state.files[i] && state.files[i].phase !== 'panel') return;
            if (built || deadline - Date.now() < 500) { deferred = true; return; }
            built = true;
            let file = state.files[i];
            try {
                if (!file) {
                    if (origin) {
                        if (!await patchFile(i, { panel: source, phase: 'panel' })) return;
                    } else {
                        const label = exportProgress(format);
                        if (!await patchFile(i, { label, phase: 'creating' })) return;
                        const sent = await api.sendMessage({ chat_id: chatId, ...topic(message), text: label, reply_parameters });
                        if (!sent?.message_id) throw new Error('Unconfirmed file panel');
                        if (!await patchFile(i, { panel: sent.message_id, phase: 'panel' }, 'creating')) {
                            await api.deleteMessage(target(sent.message_id)).catch(() => {});
                            return;
                        }
                        await api.editMessageReplyMarkup({ ...target(state.files[i].panel), reply_markup: options(state, i) });
                    }
                    file = state.files[i];
                }
                await point(i, file);
                await refresh();
                if (state.stopping || state.files[i].phase !== 'panel') return;
                await journal.checkpoint(`export.files id=${id} file=${i} render ${format}`);
                const [document, caption, text] = await make();
                if (handedOff) return;
                guardGedcom(deadline);
                if (!document) {
                    if (await patchFile(i, { phase: 'done' }, 'panel')) {
                        if (origin) { if (text) await reportOrigin(text); else await restoreOrigin(); }
                        else if (text) await editWorkText(chatId, file.panel, text, emptyButtons);
                        else await api.deleteMessage(target(file.panel)).catch(() => {});
                    }
                    return;
                }
                const { bytes, records, filename: name, type } = document;
                if (records) {
                    const result = await appendExportRecords({ key: key(state, i), cursor: file.cursor,
                        owner: () => exportSqlOwner(row),
                        records, deadline, journal, stage: format === 'gedcom' ? 'gedcom' : 'export.flat', beforeWrite: async () => {
                            await refresh();
                            if (state.stopping || state.files[i].phase !== 'panel') throw new Error('Export cancelled');
                            await point(i, state.files[i]);
                        } });
                    if (await patchFile(i, { name, type, caption, lines: true, cursor: result.cursor,
                        phase: result.done ? 'ready' : 'panel' }, 'panel') && !result.done) deferred = true;
                    return;
                }
                const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
                if (!name || !data.length) throw new Error('Empty export file');
                const resumable = /^(?:gedcom|ged\.txt|ged\.csv|txt)$/.test(format);
                for (let offset = file.cursor ?? 0; offset < data.length; offset += partSize) {
                    await refresh();
                    if (state.stopping || state.files[i].phase !== 'panel') return;
                    if (resumable && offset > (file.cursor ?? 0) && Date.now() >= deadline - 500) { deferred = true; return; }
                    guardGedcom(deadline);
                    let content = '';
                    for (const byte of data.subarray(offset, offset + partSize)) content += hex[byte];
                    if ((await writeExportPart({ key: key(state, i), kind: 'bytes', seq: offset / partSize,
                        content, owner: exportSqlOwner(row) })).rowsAffected !== 1) return;
                    if (!await patchFile(i, { cursor: Math.min(offset + partSize, data.length) }, 'panel')) return;
                    await point(i, state.files[i]);
                }
                if (await patchFile(i, { name, type, caption, size: data.length, phase: 'ready' }, 'panel')) mark(i, `built bytes=${data.length}`);
            } catch (error) {
                journal.error('export.files.render', error);
                if (handedOff) return;
                if (await patchFile(i, { phase: 'failed' }, file ? 'panel' : 'creating')) {
                    const limit = exportLimitMessage(error);
                    if (origin && missingWorkMessage(error)) return;
                    if (origin && format === 'pdf' && error.message?.includes('персоны пусты'))
                        await showError(source, 'Нет персон с датами для диаграммы.');
                    else if (origin && format === 'gedcom') await showError(source, error instanceof GedcomDeadline
                        ? 'Не удалось продолжить выгрузку GEDCOM за 9 секунд.' : 'Не удалось выгрузить GEDCOM.');
                    else if (file) await showError(file.panel, limit ?? (error instanceof GedcomDeadline
                        ? 'Не удалось подготовить файл за 9 секунд.' : 'Не удалось подготовить файл.'));
                    else await api.sendMessage({ chat_id: chatId, ...topic(message), text: `Не удалось подтвердить панель файла ${format}.` }).catch(() => {});
                }
            }
        };
        const startViewer = async (format, input) => {
            await publishAttachment(chatId, { message_id: message.message_id, allow_sending_without_reply: true }, format, async () => {
                const settings = await getSettings(chatId);
                if (await save(s => !s.stopping && { ...s, viewer: { format: s.postRelay ? 'html' : format, input, settings, stage: 'read', postRelay: s.postRelay } }))
                    await enqueue('viewer');
                return [];
            });
        };
        if (state.phase === 'viewer') {
            const viewer = state.viewer;
            if (!viewer || state.files['0']?.phase !== 'panel') return;
            const progress = async () => { await check(); await point('0', state.files['0']); await check(); };
            try {
                if (viewer.format === 'epub' && ['annotations', 'render', 'pack'].includes(viewer.stage) && !state.relayAttachment) await check();
                else await progress();
                if (viewer.gedFile && viewer.stage === 'annotations' && !viewer.annotationCursor) await dropRelayBuffers('gedcom');
                if (viewer.htmlFile && viewer.stage === 'render' && !viewer.renderCursor) await dropRelayBuffers('html');
                const input = state.postRelay && viewerRelayInput(viewer);
                let inputBytes;
                if (input) {
                    const started = Date.now();
                    await journal.checkpoint(`export.viewer.relay.download stage=${viewer.format} bytes=${input.size}`);
                    await check();
                    inputBytes = await api.getFileContent(input.id);
                    await check();
                    if (!(inputBytes instanceof Uint8Array) || inputBytes.length !== input.size) throw new Error('Invalid relay attachment size');
                    journal.step(`export.viewer.relay.download.done stage=${viewer.format} bytes=${inputBytes.length} ms=${Date.now() - started}`);
                }
                const result = await advanceViewer(chatId, viewer, { deadline, journal, key: key(state, 'viewer-input'),
                    outputKey: key(state, state.postRelay && viewer.format === 'epub' ? 'relay-epub' : '0'),
                    check, progress, owner: () => exportSqlOwner(row), inputBytes });
                if (result.intermediate) await publishRelay(result.intermediate, result.viewer, 'gedcom');
                else if (result.viewer) {
                    if (state.postRelay || viewer.format === 'epub') await enqueue('viewer', undefined, undefined, result.viewer);
                    else if (await save(s => !s.stopping && { ...s, viewer: result.viewer })) await enqueue('viewer');
                } else {
                    const { name, type, size, caption } = result.document;
                    if (state.postRelay) {
                        if (await save(s => !s.stopping && { ...s, viewer: { format: viewer.format, continuation: result.continuation },
                            files: { '0': { panel: source, name, type, size, caption, phase: 'ready' } } })) await enqueue('publish');
                    } else if (await patchFile('0', { name, type, size, caption: telegramCaption(caption), phase: 'ready' }, 'panel'))
                        await schedulePublish();
                }
            } catch (error) {
                if (state.postRelay) { await failRelay(error, viewer.stage); return; }
                if (error.code === 'VIEWER_DB_WRITE') journal.step(`export.viewer.limit code=${error.code} ${error.detail}`);
                journal.error('export.viewer', error);
                if (!handedOff && await patchFile('0', { phase: 'failed' }, 'panel')) {
                    const limit = exportLimitMessage(error);
                    const text = limit ?? (error instanceof GedcomDeadline ? 'Не удалось подготовить файл за 9 секунд. Выберите меньший радиус.'
                        : viewer.format === 'pdf' && error.message?.includes('персоны пусты') ? 'Нет персон с датами для диаграммы.'
                            : 'Не удалось подготовить файл.');
                    await showError(state.files['0'].panel, text);
                }
            }
            return;
        }
        const buildFlat = async (_chat, branch, onSnapshot) => {
            const needsEdges = branch !== null && !branch?.pairs;
            const rows = !branch?.snapshot || needsEdges
                ? await readGedcom(chatId, deadline, journal, 'export.flat', needsEdges) : null;
            const snapshot = branch?.snapshot ?? flatRowsFrom(rows);
            onSnapshot?.(snapshot);
            await journal.checkpoint('export.flat.render');
            const xref = branch.xref ?? snapshot[0].find(p => p.name + ' ' + (p.d ?? '') === branch)?.key;
            if (xref == null && branch.familyXref == null) return '';
            const text = await branchFlatText(chatId, { xref, familyXref: branch.familyXref, snapshot, pairs: branch.pairs,
                kids: needsEdges ? await edgeKids(chatId, rows.people, rows.edges) : undefined });
            guardGedcom(deadline);
            journal.step(`export.flat.rendered chars=${text.length}`);
            return text;
        };
        const readFlat = edges => readGedcom(chatId, deadline, journal, 'export.flat', edges);
        const buildFlatDocument = async (format, empty) => {
            const snapshot = flatRowsFrom(await readFlat());
            if (!snapshot[0].length) return [null, null, empty];
            const csv = format === 'ged.csv';
            const rows = csv && (await getSettings(chatId)).hide ? exportPrivacy(snapshot).rows(snapshot) : snapshot;
            const records = (function* () {
                if (!csv) {
                    yield '\uFEFF' + NOT_FOR_GRAFT;
                    yield* flatTreeRecords(...rows, true);
                    return;
                }
                const lines = function* () {
                    for (const record of flatTreeRecords(...rows, true)) yield* record.split(/\r?\n/);
                };
                let prefix = '\uFEFF';
                for (const row of packCsvRecords(lines, () => guardGedcom(deadline))) {
                    yield prefix + row;
                    prefix = '';
                }
                if (prefix) yield prefix;
            })();
            return [undefined, { records, filename: 'Древо чата.' + format, type: csv ? 'text/csv' : 'text/plain' }];
        };
        let bellSource;
        const bellRows = () => bellSource ??= readGedcom(chatId, deadline, journal, 'export.bell', true);
        const bellText = async mmdd => {
            const text = await streamBell(chatId, deadline, mmdd, journal, 4000, origin ? checkOriginProgress : undefined);
            await journal.checkpoint('export.bell.render');
            return text;
        };
        const bellCheck = () => guardGedcom(deadline);
        const bounds = { deadline, journal };
        if (origin) {
            try { await showOrigin(); }
            catch (error) {
                if (!state.postRelay) throw error;
                await failRelay(error, 'build');
                return;
            }
        }
        if (origin && state.format === 'gedcom' && !state.focus) {
            if (step === 0) {
                const { hide } = await getSettings(chatId);
                if (await save(s => !s.stopping && { ...s, hide })) await enqueue('build');
                return;
            }
            await publishAttachment(chatId, undefined, 'gedcom', async () => {
                const rows = await readGedcom(chatId, deadline, journal, 'gedcom', false, checkOriginProgress);
                if (!rows.children.length && !rows.families.some(f => f.husb != null || f.wife != null)) return [null, null, 'связей пока нет'];
                return [{ records: snapshotGedcomRecords(chatId, rows, state.hide), filename: fileBaseOf('Древо чата') + '.ged', type: 'text/plain' }];
            });
        } else await handlers[state.kind](state.payload, { fileExport: { startWork, startViewer, publishAttachment, publishText, buildFlat, buildFlatDocument, readFlat, bellRows, bellText, bellCheck,
            ...(origin && { report: reportOrigin }),
            addressedEvents: (chat, target) => addressedEvents(chat, target, bounds),
            focusEventAt: eventAt,
            familyFocusSelection: (chat, fx, radius) => familyFocusSelection(chat, fx, radius, bounds),
            focusSelection: (chat, key, radius) => focusSelection(chat, key, radius, bounds),
            focusBell: (chat, key, radius, opts) => focusBell(chat, key, radius, { ...opts, ...bounds }),
            focus: state.focus,
             file: (bytes, filename, { type }) => ({ bytes, filename, type }) } }, journal);
        if (handedOff) return;
         await refresh();
        if (!state.stopping && deferred && built) await enqueue('build');
        else if (!state.stopping && deferred && !built) throw new GedcomDeadline();
        else if (!state.stopping) await schedulePublish();
    } catch (error) {
        journal.error('export.files', error);
        failed = true;
    } finally {
        if (!handedOff) await release(failed);
    }
}
