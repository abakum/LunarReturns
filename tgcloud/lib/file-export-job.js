import { api, db, InputFile, tasks } from 'sdk';
import { and, eq } from 'sdk/db';
import { focusView, gedExportPart } from '../schema.js';
import { hasOtherReaders, readExportGate, sourceExportGates } from './chat-gate.js';
import { changeExport, claimExport, createExport, exportPartPrefix, exportSqlOwner, exportState, finishExport, nextExport,
    ownsExport, wakeExport } from './export-watchdog.js';
import { VIEW_AGE, branchFlatText, edgeKids, editWorkText, flatRowsFrom, getSettings, isDatelessView, missingWorkMessage } from './bot.js';
import { exportPrivacy } from './export-privacy.cjs';
import { flatTreeRecords } from './flat.cjs';
import { NOT_FOR_GRAFT, packCsvRecords } from './parse.cjs';
import { ambiguousExportPublication, appendExportRecords, emptyButtons, exportPublicationRetryAt, GedcomDeadline, gedcomBudget,
    guardGedcom, readExportRecords, readGedcom, writeExportPart } from './gedcom-job.js';
import { streamBell } from './event-stream.js';
import { addressedEvents, eventAt, familyFocusSelection, focusBell, focusSelection } from './cloud-focus.js';
import { importBlocksEdit } from './import-task-state.js';

const busy = 'Древо чата занято. Повторите после завершения операции.';
const task = 'exportFiles';
const options = (state, index) => ({ inline_keyboard: [[{ text: '❌', callback_data: `xf:${state.id}:${index}` }]] });
const key = (state, index) => exportPartPrefix(state) + index;
const topic = payload => payload.message_thread_id > 0 ? { message_thread_id: payload.message_thread_id } : {};
const partSize = 32768;
const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function payloadOf(kind, source) {
    const message = kind === 'message' ? source : source.message;
    const take = ({ chat, from, sender_chat, message_id, message_thread_id, date, text, entities, caption, caption_entities, reply_markup }) =>
        ({ chat, from, sender_chat, message_id, message_thread_id, date, text, entities, caption, caption_entities, reply_markup });
    const payload = take(message);
    if (kind === 'message') {
        if (message.reply_to_message) payload.reply_to_message = take(message.reply_to_message);
        return payload;
    }
    return { id: source.id, from: source.from, data: source.data, message: payload };
}

export async function queueFileExport(kind, source, format, journal, answer) {
    const message = kind === 'message' ? source : source.message;
    const chatId = message.chat.id;
    const target = { chat_id: chatId, ...topic(message), reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } };
    const onBusy = () => answer ? answer(busy) : api.sendMessage({ ...target, text: busy });
    const id = kind === 'callback' ? 'c' + (source.id.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(-32) || Date.now().toString(36))
        : 'm' + message.message_id.toString(36);
    let row = await createExport(chatId, id, { status: 'files', user: source.from?.id, threadId: message.message_thread_id,
        source: message.message_id, kind, format, payload: payloadOf(kind, source), files: {} });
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
            const saved = await changeExport(row, { ...state, focus: { pkey: focus.pkey, radius: focus.radius } });
            if (!saved) return await onBusy();
            row = saved;
        }
        if (answer) await answer('Готовлю выгрузку…');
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

export async function cancelFileExport(cq, answer, journal, closing = false) {
    const { chat, message_id: panel } = cq.message;
    const [, token, index] = (cq.data ?? '').split(':');
    // Closing a source panel must not cancel a different user's export of it.
    const id = closing ? (await sourceExportGates(chat.id, panel)).map(row => JSON.parse(row.progress))
        .find(state => state.user === cq.from?.id && !state.stopping)?.id : token;
    if (closing && !id) return false;
    for (;;) {
        const row = await readExportGate(chat.id, id);
        const state = exportState(row);
        const all = closing || index === 'all';
        const file = state.files?.[index];
        const alive = state.status === 'files' && ['queued', 'running'].includes(state.lifecycle) && row.expires > Date.now() && (closing || id === state.id);
        const valid = alive && (all ? (closing ? state.kind === 'callback' && state.source === panel : state.parent === panel) : file?.panel === panel);
        if (valid && state.user !== cq.from?.id) { await answer('Только инициатор операции'); return true; }
        if (valid && !all && file.phase === 'publishing') { await answer('Файл уже отправляется'); return true; }
        if (!valid || state.stopping || !all && !['ready', 'panel'].includes(file.phase)) {
            if (closing) return false;
            await answer('Запрос устарел или недоступен');
            if (!valid || !all && file.phase !== 'publishing')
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
        const terminal = state.lifecycle === 'queued' && (all || state.phase === 'publish' && !Object.values(files).some(item => item.phase === 'ready'));
        if (terminal) await finishExport(saved, journal, 'cancelled');
        await answer(all ? 'Выгрузка остановлена' : 'Выгрузка отменена');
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
    const patchFile = (index, fields, expected) => save(s => !s.stopping && (!expected || s.files[index]?.phase === expected)
        ? { ...s, files: { ...s.files, [index]: { ...s.files[index], ...fields } } } : null);
    const showError = async (panel, text) => {
        if (!panel) return;
        const tapFormat = state.kind === 'callback' && /^export:(links|csv|bell|html|pdf|epub)$/.exec(state.payload.data)?.[1];
        const command = tapFormat ? '/' + tapFormat : state.kind === 'message' && !message.reply_to_message
            && /^\/(?:links|csv|bell|html|pdf|epub)(?:@\w+)?$/i.exec(message.text?.trim())?.[0];
        const prefix = text + '\nПовторить: ';
        await api.editMessageText({ ...target(panel), reply_markup: emptyButtons, ...(command
            ? { text: prefix + command, entities: [{ type: 'bot_command', offset: prefix.length, length: command.length }] }
            : { text }) }).catch(() => api.editMessageReplyMarkup({ ...target(panel), reply_markup: emptyButtons }).catch(() => {}));
    };
    const enqueue = async (phase, delay, retryIndex) => {
        const retryAt = delay ? Date.now() + delay * 1000 : undefined;
        for (;;) {
            await refresh();
            if (state.stopping) return;
            if (!await nextExport(row, { ...state, phase, retryIndex }, retryAt)) continue;
            handedOff = true;
            await tasks.enqueue(task, { chatId, id, step: step + 1, attempt }, delay ? { delay } : undefined);
            return;
        }
    };
    const point = async (index, file) => {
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
            const status = last.stopping ? 'cancelled' : failed ? 'failed' : 'done';
            if (await finishExport(current, journal, status, { deadline, text: failed && !last.stopping ? 'Не удалось завершить выгрузку.' : undefined })) return;
        }
    };
    let failed = false;
    try {
        journal.checkpoints(true);
        await journal.checkpoint(`export.files id=${id} step=${step} phase=${state.phase ?? 'build'}`);
        if (state.stopping) return;
        if (state.phase === 'publish') {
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
                const bytes = file.lines ? await readExportRecords(key(state, index), file.cursor, deadline) : new Uint8Array(file.size);
                for (let seq = 0; !file.lines && seq * partSize < file.size; seq++) {
                    guardGedcom(deadline);
                    const offset = seq * partSize;
                    const part = await db.select({ content: gedExportPart.content }).from(gedExportPart)
                         .where(eq(gedExportPart.key, key(state, index)), eq(gedExportPart.kind, 'bytes'), eq(gedExportPart.seq, seq)).get();
                    if (!part || part.content.length !== 2 * Math.min(partSize, file.size - offset)) throw new Error('Incomplete export buffer');
                    for (let j = 0; j < part.content.length; j += 2) bytes[offset + j / 2] = parseInt(part.content.slice(j, j + 2), 16);
                }
                guardGedcom(deadline);
                await journal.checkpoint(`export.files id=${id} file=${index} upload bytes=${bytes.length}`);
                guardGedcom(deadline);
                if (!await patchFile(index, { phase: 'publishing' }, 'ready')) {
                    await schedulePublish();
                    return;
                }
                const sent = await api.editMessageMedia({ ...target(file.panel), reply_markup: emptyButtons,
                    media: { type: 'document', media: new InputFile(bytes, file.name, { type: file.type }),
                        ...(file.caption === undefined ? {} : { caption: file.caption }) } });
                if (sent?.message_id !== file.panel) throw new Error('Unconfirmed document edit');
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
                    if (!state.stopping) await showError(file.panel, 'Не удалось выложить файл.');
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
                    const label = (format === 'gedcom' ? 'ged' : format) + '⏳';
                    if (!await patchFile(i, { label, phase: 'creating' })) return;
                    const sent = await api.sendMessage({ chat_id: chatId, ...topic(message), text: label,
                        reply_parameters });
                    if (!sent?.message_id) throw new Error('Unconfirmed file panel');
                    if (!await patchFile(i, { panel: sent.message_id, phase: 'panel' }, 'creating')) {
                        await api.deleteMessage(target(sent.message_id)).catch(() => {});
                        return;
                    }
                    file = state.files[i];
                    await api.editMessageReplyMarkup({ ...target(file.panel), reply_markup: options(state, i) });
                }
                await point(i, file);
                await refresh();
                if (state.stopping || state.files[i].phase !== 'panel') return;
                await journal.checkpoint(`export.files id=${id} file=${i} render ${format}`);
                const [document, caption, text] = await make();
                guardGedcom(deadline);
                if (!document) {
                    if (await patchFile(i, { phase: 'done' }, 'panel')) {
                        if (text) await editWorkText(chatId, file.panel, text, emptyButtons);
                        else await api.deleteMessage(target(file.panel)).catch(() => {});
                    }
                    return;
                }
                const { bytes, records, filename: name, type } = document;
                if (records) {
                    const result = await appendExportRecords({ key: key(state, i), cursor: file.cursor,
                        owner: () => exportSqlOwner(row),
                        records, deadline, journal, stage: 'export.flat', beforeWrite: async () => {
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
                if (await patchFile(i, { phase: 'failed' }, file ? 'panel' : 'creating')) {
                    const limit = /^(?:PDF|EPUB|HTML): лимит [^\n]{1,160}$/.exec(error.message ?? '')?.[0];
                    if (file) await showError(file.panel, limit ?? (error instanceof GedcomDeadline
                        ? 'Не удалось подготовить файл за 9 секунд.' : 'Не удалось подготовить файл.'));
                    else await api.sendMessage({ chat_id: chatId, ...topic(message), text: `Не удалось подтвердить панель файла ${format}.` }).catch(() => {});
                }
            }
        };
        const buildFlat = async (_chat, branch) => {
            const needsEdges = branch !== null && !branch?.pairs;
            const rows = !branch?.snapshot || needsEdges
                ? await readGedcom(chatId, deadline, journal, 'export.flat', needsEdges) : null;
            const snapshot = branch?.snapshot ?? flatRowsFrom(rows);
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
            const text = await streamBell(chatId, deadline, mmdd, journal);
            await journal.checkpoint('export.bell.render');
            return text;
        };
        const bellCheck = () => guardGedcom(deadline);
        const bounds = { deadline, journal };
        await handlers[state.kind](state.payload, { fileExport: { startWork, publishAttachment, publishText, buildFlat, buildFlatDocument, readFlat, bellRows, bellText, bellCheck,
            addressedEvents: (chat, target) => addressedEvents(chat, target, bounds),
            focusEventAt: eventAt,
            familyFocusSelection: (chat, fx, radius) => familyFocusSelection(chat, fx, radius, bounds),
            focusSelection: (chat, key, radius) => focusSelection(chat, key, radius, bounds),
            focusBell: (chat, key, radius, opts) => focusBell(chat, key, radius, { ...opts, ...bounds }),
            focus: state.focus,
            file: (bytes, filename, { type }) => ({ bytes, filename, type }) } }, journal);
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
