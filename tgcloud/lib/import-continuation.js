import { api, db, tasks } from 'sdk';
import { eq } from 'sdk/db';
import { indi, fam, chil, edges } from '../schema.js';
import { parseTree, parseGedcom, trimImport } from './parse.cjs';
import { applyTree, importGedcom, splitText, treeReport } from './bot.js';
import { appendGedcom, deleteGedcomBuffer, GedcomDeadline, gedcomBudget, gedcomRetryAt, guardGedcom,
    readGedcom, reserveBufferKey, sendGedcomBuffer } from './gedcom-job.js';
import { cloudImportPanels } from './import-panel.js';
import { advanceImportTask, importActionMarkup, importFormats, importOwner, importProgressText, importQueued,
    importRecoveryMarkup, importRunLimit, importUnconfirmed, importWritten, logImportWriteEnd, readImportTask } from './import-task-state.js';
import { downloadDoc } from '../handlers/message.js';

const names = new Map([[indi, 'indi'], [fam, 'fam'], [chil, 'chil'], [edges, 'edges']]);
const keys = new Map([[indi, ['xref']], [fam, ['xref']], [chil, ['fam', 'indi']], [edges, ['parent', 'child']]]);
const budgetReached = Symbol('import budget reached');
const stopped = Symbol('import stopped');
const now = () => Date.now();

export async function clearOwnedImportTree(job, deadline, journal) {
    const { sql, args } = importOwner(job);
    const tables = ['focus_view', 'edges', 'chil', 'fam', 'indi'];
    const scope = table => `chat_id=:chat${table === 'focus_view' ? " AND substr(pkey,1,10)='dateless:[' AND substr(pkey,-1)=']'" : ''}`;
    await journal.checkpoint?.('import.clear.start');
    for (const table of tables) {
        guardGedcom(deadline);
        await db.run(`DELETE FROM ${table} WHERE ${scope(table)} AND ${sql}`, { ...args, ':chat': job.chatId });
    }
    guardGedcom(deadline);
    const [verified] = await db.all(`SELECT (${sql}) AS owned, (${tables.map(table =>
        `EXISTS (SELECT 1 FROM ${table} WHERE ${scope(table)})`).join(' OR ')}) AS remaining`, { ...args, ':chat': job.chatId });
    if (!verified?.owned) throw stopped;
    if (verified.remaining) throw new Error('Import cleanup not confirmed');
    await journal.checkpoint?.('import.clear.done');
}

function guardedInsert(job, table, rows, ignoreDuplicate = false) {
    const { sql, args } = importOwner(job);
    const fields = Object.keys(rows[0]);
    const column = field => field.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
    const toSql = value => typeof value === 'boolean' ? Number(value) : value ?? null;
    const tuples = rows.map((row, r) => '(' + fields.map((field, i) => {
        const name = `:v${r}_${i}`;
        args[name] = toSql(row[field]);
        return name;
    }).join(',') + ')');
    return db.run(`INSERT INTO ${names.get(table)} (${fields.map(column).join(',')})
        SELECT * FROM (VALUES ${tuples.join(',')}) WHERE ${sql}${ignoreDuplicate ?
        ` ON CONFLICT(chat_id,${keys.get(table).join(',')}) DO NOTHING` : ''}`, args);
}

function guardedUpdate(job, table, row, fields) {
    const { sql, args } = importOwner(job);
    const setters = Object.entries(fields).map(([key, value], i) => {
        args[`:field${i}`] = typeof value === 'boolean' ? Number(value) : value ?? null;
        return `${key.replace(/[A-Z]/g, c => '_' + c.toLowerCase())}=:field${i}`;
    });
    const identity = keys.get(table).map((key, i) => { args[`:k${i}`] = row[key]; return `${key}=:k${i}`; });
    return db.run(`UPDATE ${names.get(table)} SET ${setters.join(',')} WHERE chat_id=:ownerChat AND ${identity.join(' AND ')} AND ${sql}`, args);
}

export default async function runImportContinuation(input, journal) {
    const { chatId, panelId, sourceId, threadId, noticeId, attempt, step } = input;
    const deadline = now() + gedcomBudget;
    const job = await readImportTask(chatId, panelId);
    if (!job || job.status !== 'queued') return;
    const state = JSON.parse(job.progress);
    if (state.step !== step) return;
    if (state.attempt !== attempt) return;
    if (!attempt) {
        if (!await advanceImportTask(job, 'cancelled', state)) return;
        logImportWriteEnd(journal, 'cancelled', state);
        const reply_markup = { inline_keyboard: [] };
        if (noticeId) await api.editMessageReplyMarkup({ chat_id: chatId, message_id: noticeId, reply_markup });
        await api.editMessageText({ chat_id: chatId, message_id: panelId, text: 'Предыдущий импорт не завершён. Перешлите файл.', reply_markup });
        return;
    }
    if (!importFormats.includes(state.v) || (state.watchdog === 1
        ? now() < state.notBefore || now() >= state.deadline
        : now() - Math.max(state.started, state.reserveRetryAt ?? 0) >= 60000)) return;
    const phase = state.phase ?? 'prepare';
    if (!['prepare', 'backup', 'clear', 'write'].includes(phase)) throw new Error('Unknown import phase');
    const running = phase === 'prepare' || phase === 'backup' ? 'preparing' : 'applying';
    const claimed = { ...state, started: now(), reserveRetryAt: null,
        ...(state.watchdog === 1 ? { deadline: now() + importRunLimit } : {}) };
    if (!await advanceImportTask(job, running, claimed)) return;
    job.status = running;
    job.progress = JSON.stringify(claimed);
    journal.checkpoints(true);

    const target = { chat_id: chatId, ...(threadId > 0 ? { message_thread_id: threadId } : {}) };
    const empty = { inline_keyboard: [] };
    const guardReserve = () => guardGedcom(deadline);
    const show = async text => {
        try { await api.editMessageText({ chat_id: chatId, message_id: panelId, text, reply_markup: empty }); }
        catch (error) {
            if (!/not modified/i.test(error?.description || error?.message || ''))
                await api.sendMessage({ ...target, text });
        }
    };
    const current = async () => {
        const row = await readImportTask(chatId, panelId);
        return row?.status === job.status && row.progress === job.progress;
    };
    let handedOff = false;
    let uncertain = false;
    let finished = false, completed = false;
    const indicatorState = () => ({ dots: claimed.dots, lastDot: claimed.lastDot, noDots: claimed.noDots });
    const patch = async (params, status = job.status) => {
        const progress = { ...JSON.parse(job.progress), ...params };
        if (!await advanceImportTask(job, status, progress)) return false;
        job.status = status;
        job.progress = JSON.stringify(progress);
        return true;
    };
    async function checkStop(params = {}) {
        const row = await readImportTask(chatId, panelId);
        if (!row || row.status !== job.status) throw stopped;
        const progress = JSON.parse(row.progress);
        if (progress.attempt !== attempt || progress.step !== step) throw stopped;
        if (!progress.stop) {
            if (row.progress !== job.progress) throw stopped;
            return;
        }
        job.progress = row.progress;
        await settlePoint();
        await stopOrFail('cancelled', (params.cleared ?? progress.cleared) ? 'Импорт остановлен. Записанные строки сохранены.' : 'Импорт остановлен. Прежнее древо цело.', params);
        if (phase === 'backup') {
            await deleteGedcomBuffer(reserveBufferKey(chatId, panelId, attempt));
            if (progress.backupPanel && !progress.reserveSending && !progress.backup && !params.backup)
                await api.deleteMessage({ chat_id: chatId, message_id: progress.backupPanel }).catch(error => journal.error('import.backup.panel', error));
        }
        throw stopped;
    }
    async function stopOrFail(status, text, params = {}) {
        if (!await patch({ ...indicatorState(), input: state.replacement ? null : input, ...params },
            state.replacement ? 'needs_replacement' : status)) return;
        finished = true;
        const progress = JSON.parse(job.progress);
        logImportWriteEnd(journal, status, progress);
        try { await api.editMessageText({ chat_id: chatId, message_id: panelId, text: state.replacement ? importUnconfirmed : text,
            reply_markup: progress.invalid ? empty : importRecoveryMarkup(panelId, progress) }); }
        catch (error) { journal.error('import.panel.edit', error); }
    }
    let dotEdit;
    function point() {
        if (now() >= deadline) return;
        const progress = claimed;
        if (progress.noDots || now() - (progress.lastDot ?? -Infinity) < 5000) return;
        const queued = dotEdit;
        claimed.lastDot = now();
        dotEdit = (async () => {
            await queued;
            if (claimed.noDots) return;
            if (!await current()) return;
            const dots = Math.min(4000, (progress.dots ?? 0) + 1);
            try { await api.editMessageText({ chat_id: chatId, message_id: panelId, text: importProgressText + '.'.repeat(dots),
                reply_markup: importActionMarkup(panelId, attempt, true) }); }
            catch (error) { journal.error('import.panel.progress', error); claimed.noDots = true; }
            claimed.dots = dots;
        })().catch(error => journal.error('import.panel.progress', error));
    }
    async function settlePoint() {
        await dotEdit;
        dotEdit = undefined;
    }
    async function next(params, delay) {
        await settlePoint();
        await checkStop(params);
        let progress = { ...JSON.parse(job.progress), ...indicatorState(),
            ...params, input, step: step + 1, started: now() };
        if (state.watchdog === 1) progress = importQueued(progress, { ...input, step: progress.step }, delay ? now() + delay * 1000 : 0);
        journal.step(`import.continue step=${progress.step} phase=${progress.phase} cursor=${progress.cursor ?? 0}`);
        await journal.flush();
        if (!await advanceImportTask(job, 'queued', progress)) { await checkStop(params); return; }
        handedOff = true;
        try {
            await tasks.enqueue('importTree', { ...input, step: progress.step }, delay ? { delay } : undefined);
            journal.step('import.continue.queued');
        } catch (error) {
            journal.error('import.continue.enqueue', error);
            job.status = 'queued';
            job.progress = JSON.stringify(progress);
            await stopOrFail('failed', 'Не удалось продолжить импорт.');
        }
    }

    async function parseSource({ fileId, flat }) {
        await journal.checkpoint('import.download.start');
        let text;
        try { text = await downloadDoc({ file_id: fileId }, !flat, journal); }
        catch (error) {
            journal.error(null, error);
            await checkStop();
            const intact = !state.cleared && phase === 'prepare';
            const unavailable = [400, 404].includes(error?.code);
            await stopOrFail('failed', '💥 Не удалось скачать файл.' + (intact ? ' Прежнее древо цело.' : '')
                + (unavailable ? ' Перешлите файл.' : ''), { invalid: unavailable });
            return;
        }
        await checkStop();
        await journal.checkpoint('import.parse');
        const parsed = flat ? parseTree(text) : parseGedcom(text);
        if (!(flat ? parsed?.persons.length : parsed?.indis.length)) {
            journal.step('import.parse.invalid');
            await stopOrFail('failed', '💥 Не удалось разобрать файл. Перешлите файл.', { invalid: true });
            return;
        }
        journal.step('import.parse.done');
        await checkStop();
        return parsed;
    }

    try {
        await checkStop();
        await journal.checkpoint(`import.task.start step=${step} phase=${phase} cursor=${state.cursor ?? 0}`);
        if (phase === 'prepare') {
            const row = await cloudImportPanels.match(chatId, panelId, sourceId);
            if (!row && !state.cleared) return;
            const source = state.source;
            if (!source || row && row.fileId !== source.fileId) throw new Error('Import source changed');
            if (state.previousCleanup) {
                for (const [i, { panelId: oldPanel, attempt: oldAttempt, panels }] of state.previousCleanup.entries()) {
                    guardReserve();
                    await deleteGedcomBuffer(reserveBufferKey(chatId, oldPanel, oldAttempt));
                    for (const id of panels) await api.editMessageReplyMarkup({ chat_id: chatId, message_id: id, reply_markup: empty })
                        .catch(error => journal.error('import.previous.markup', error));
                    if (!await patch({ previousCleanup: state.previousCleanup.slice(i + 1) })) { await checkStop(); return; }
                }
            }
            if (await parseSource(source)) { point(); await next({ phase: state.replacement ? 'clear' : 'backup', source }); }
        } else if (phase === 'backup') {
            const key = reserveBufferKey(chatId, panelId, attempt);
            const row = await cloudImportPanels.match(chatId, panelId, sourceId);
            if (!row && !state.cleared || row && row.fileId !== state.source.fileId) return;
            const ready = async backup => {
                if (!await patch({ backup })) { await checkStop({ backup }); return; }
                if (backup.messageId) await journal.checkpoint('import.backup.sent');
                await deleteGedcomBuffer(key);
                await journal.checkpoint('import.backup.ready');
                point();
                await next({ phase: 'clear', backupPanel: null, reserveRetryAt: null });
            };
            if (state.backup?.empty || state.backup?.messageId > 0) return await ready(state.backup);
            if (!state.backupPanel) {
                guardReserve();
                if (!state.reservePhase && !await patch({ reservePhase: 'snapshot' })) { await checkStop(); return; }
                const person = await db.select({ id: indi.id }).from(indi).where(eq(indi.chatId, chatId)).get();
                await checkStop();
                if (!person) {
                    await journal.checkpoint('import.backup.empty');
                    return await ready({ empty: true });
                }
                guardReserve();
                const sent = await api.sendMessage({ ...target, text: '🧬 Резерв прежнего древа ⏳',
                    reply_parameters: { message_id: panelId, allow_sending_without_reply: false } });
                const backupPanel = sent?.message_id;
                if (!(backupPanel > 0)) throw new Error('GEDCOM reserve panel not confirmed');
                if (!await patch({ backupPanel, reservePhase: 'build' })) {
                    await api.deleteMessage({ chat_id: chatId, message_id: backupPanel }).catch(error => journal.error('import.backup.panel', error));
                    await checkStop();
                    return;
                }
                try {
                    await api.editMessageReplyMarkup({ chat_id: chatId, message_id: backupPanel,
                        reply_markup: importActionMarkup(panelId, attempt, true) });
                    if (!await current()) await api.editMessageReplyMarkup({ chat_id: chatId, message_id: backupPanel, reply_markup: empty });
                } catch (error) { journal.error('import.backup.markup', error); }
                point();
                return await next({});
            }
            let sending = false, messageId;
            try {
                if (state.reservePhase !== 'publish' || !state.reserveCursor) {
                    const rows = await readGedcom(chatId, deadline, journal);
                    if (!rows.people.length) throw new Error('GEDCOM reserve source disappeared');
                    const result = await appendGedcom({ key, rows, chatId, cursor: state.reserveCursor,
                        deadline, journal, beforeWrite: () => checkStop(), owner: importOwner(job) });
                    return await next({ reserveCursor: result.cursor, reservePhase: result.done ? 'publish' : 'build' });
                }
                messageId = await sendGedcomBuffer({ key, cursor: state.reserveCursor, chatId, panelId: state.backupPanel, reserve: true,
                    deadline, journal, beforeSend: async () => {
                        await checkStop();
                        if (!await patch({ reserveSending: true })) throw stopped;
                        sending = true;
                    } });
            } catch (error) {
                if (error === stopped) throw error;
                await checkStop();
                const timedOut = error instanceof GedcomDeadline;
                const reserveRetryAt = sending && !timedOut && error?.code === 429 ? gedcomRetryAt(error) : 0;
                journal.error('import.backup.upload', error);
                if (reserveRetryAt) return await next({ reserveRetryAt, reserveSending: false }, Math.max(1, Math.ceil((reserveRetryAt - now()) / 1000)));
                await deleteGedcomBuffer(key);
                if (sending) await api.editMessageReplyMarkup({ chat_id: chatId, message_id: state.backupPanel, reply_markup: empty })
                    .catch(error => journal.error('import.backup.markup', error));
                else await api.deleteMessage({ chat_id: chatId, message_id: state.backupPanel }).catch(error => journal.error('import.backup.panel', error));
                return await stopOrFail('failed', timedOut ? '💥 Не удалось выложить резерв за 9 секунд. Прежнее древо цело.'
                    : '💥 Не удалось выложить резерв. Прежнее древо цело.',
                { backupPanel: null, reservePhase: null, reserveRetryAt: null, reserveCursor: null });
            }
            return await ready({ messageId });
        } else if (phase === 'clear') {
            if (!state.replacement && !(state.backup?.messageId > 0 || state.backup?.empty === true)) {
                await stopOrFail('failed', '💥 Резерв не подтверждён. Прежнее древо цело.', { phase: 'backup' });
                return;
            }
            const row = await cloudImportPanels.match(chatId, panelId, sourceId);
            if (!row && !state.cleared) throw new Error('Missing import panel');
            journal.step('import.panel.consumed');
            await checkStop();
            if (!await patch({ clearing: true, mutated: true, text: importUnconfirmed })) { await checkStop(); return; }
            await clearOwnedImportTree(job, deadline, journal);
            claimed.cleared = true;
            claimed.clearing = false;
            point();
            await checkStop({ cleared: true, clearing: false, phase: 'write', cursor: 0 });
            await next({ phase: 'write', cursor: 0, cleared: true, clearing: false });
        } else if (phase === 'write') {
            const source = state.source;
            const parsed = await parseSource(source);
            if (!parsed || !await current()) return;
            if (source.trim) trimImport(parsed);
            let cursor = state.cursor, ordinal = 0;
            let pendingWrite = state.pending ?? null;
            const encoder = new TextEncoder();
            const maxBytes = 480 * 1024;
            let batchTable, batchColumns, batch = [], batchBytes = 0;

            const rowKey = (table, row) => keys.get(table).map(field => row[field]);
            const conditions = (table, identity) => [eq(table.chatId, chatId), ...keys.get(table).map((field, i) => eq(table[field], identity[i]))];
            const sqlValue = value => typeof value === 'boolean' ? Number(value) : value ?? null;
            const matches = (actual, expected, fields = Object.keys(expected)) => actual
                && fields.every(field => sqlValue(actual[field]) === sqlValue(expected[field]));

            async function saveIntent(pending) {
                await checkStop({ cursor, pending: pendingWrite });
                const intent = { ...JSON.parse(job.progress), ...indicatorState(), cursor, pending };
                if (encoder.encode(JSON.stringify(intent)).length > maxBytes) throw new Error('Import write intent too large');
                if (!await advanceImportTask(job, 'applying', intent)) {
                    await checkStop({ cursor, pending: pendingWrite });
                    throw new Error('Import cursor was superseded');
                }
                job.progress = JSON.stringify(intent);
                pendingWrite = pending;
            }

            async function flushBatch() {
                if (!batch.length) return;
                if (now() >= deadline) throw budgetReached;
                const table = batchTable;
                const rows = batch;
                const identities = rows.map(row => rowKey(table, row));
                const pending = { kind: 'batch', table: names.get(table), identities };
                const recovering = state.pending?.kind === 'batch' && cursor === state.cursor;
                if (recovering && JSON.stringify(state.pending) !== JSON.stringify(pending)) throw new Error('Import operations changed');
                await saveIntent(pending);
                try {
                    let missing = rows;
                    if (recovering) {
                        missing = [];
                        for (const [i, row] of rows.entries()) {
                            if (now() >= deadline) throw budgetReached;
                            const actual = await db.select().from(table).where(...conditions(table, identities[i])).get();
                            if (!actual) missing.push(row);
                            else if (!matches(actual, row)) throw new Error('Uncertain import batch state');
                        }
                    }
                    if (now() >= deadline) throw budgetReached;
                    if (missing.length) {
                        const result = await guardedInsert(job, table, missing);
                        if (result.rowsAffected !== missing.length) throw new Error('Unconfirmed import batch');
                    }
                } catch (error) {
                    if (error === budgetReached) throw error;
                    uncertain = true;
                    journal.error(`import.write.${names.get(table)} batch from=${cursor + 1} rows=${rows.length}`, error);
                    throw error;
                }
                cursor += rows.length;
                pendingWrite = null;
                journal.step(`import.write.${names.get(table)} cursor=${cursor} rows=${rows.length} params=${rows.length * batchColumns.length} data_bytes=${batchBytes + 1}`);
                point();
                batch = [];
                batchBytes = 0;
            }

            async function addBatchRow(table, row) {
                if (batch.length && batchTable !== table) await flushBatch();
                const recovering = state.pending?.kind === 'batch' && cursor === state.cursor;
                if (recovering && (names.get(table) !== state.pending.table
                    || JSON.stringify(rowKey(table, row)) !== JSON.stringify(state.pending.identities[batch.length])))
                    throw new Error('Import operations changed');
                // A consistent column list also makes byte and bind-parameter bounds deterministic.
                const columns = Object.keys(row).sort();
                const values = Object.fromEntries(columns.map(key => [key, row[key] ?? null]));
                const bytes = encoder.encode(JSON.stringify(values)).length + 1;
                if (bytes + 1 > maxBytes) throw new Error('Import row too large');
                if (batch.length && (batchColumns.join() !== columns.join() || batchBytes + bytes + 1 > maxBytes)) await flushBatch();
                batchTable = table;
                batchColumns = columns;
                batch.push(values);
                batchBytes += bytes;
                const limit = Math.min(100, Math.floor(900 / columns.length));
                if (batch.length >= (recovering ? state.pending.identities.length : limit)) await flushBatch();
            }

            async function mutate(kind, table, row, fields, noChange = false) {
                if (now() >= deadline) throw budgetReached;
                if (++ordinal <= state.cursor) return;
                if (kind === 'insert' && !noChange && !(ordinal === state.cursor + 1 && state.pending && state.pending.kind !== 'batch')) {
                    await addBatchRow(table, row);
                    return;
                }
                await flushBatch();
                const identity = rowKey(table, row);
                const where = conditions(table, identity);
                const pending = { kind, table: names.get(table), identity };
                const isRetry = ordinal === state.cursor + 1 && state.pending;
                if (isRetry && JSON.stringify(state.pending) !== JSON.stringify(pending)) throw new Error('Import operations changed');
                const values = fields ?? row;
                if (encoder.encode(JSON.stringify(values)).length > maxBytes) throw new Error('Import row too large');
                await saveIntent(pending);
                try {
                    const actual = isRetry && await db.select().from(table).where(...where).get();
                    if (now() >= deadline) throw budgetReached;
                    if (actual && matches(actual, values)) { /* SQL succeeded before the checkpoint. */ }
                    else if (noChange && kind === 'insert') {
                        if (isRetry && !actual) throw new Error('Missing import duplicate');
                        const result = await guardedInsert(job, table, [row], true);
                        if (result.rowsAffected !== 0) throw new Error('Unexpected import duplicate insertion');
                    } else {
                        if (isRetry && (kind === 'insert' ? actual : actual ? !matches(actual, row, Object.keys(fields)) : !noChange))
                            throw new Error('Uncertain import row state');
                        const result = kind === 'insert' ? await guardedInsert(job, table, [row]) : await guardedUpdate(job, table, row, fields);
                        if (result.rowsAffected !== (noChange ? 0 : 1)) throw new Error('Unconfirmed import row');
                    }
                } catch (error) {
                    if (error === budgetReached) throw error;
                    // A rejected or interrupted request may have committed. Keep its intent for recovery.
                    uncertain = true;
                    journal.error(`import.write.${names.get(table)} row=${ordinal}`, error);
                    throw error;
                }
                cursor = ordinal;
                pendingWrite = null;
                if (cursor === state.cursor + 1 || cursor % 100 === 0) journal.step(`import.write.${names.get(table)} cursor=${cursor}`);
                point();
            }
            const writer = { importYear: source.importYear, insertCompleteFamily: state.v >= 3,
                insert: (table, row, noChange) => mutate('insert', table, row, undefined, noChange),
                update: (table, row, fields, noChange) => mutate('update', table, row, fields, noChange) };
            let report;
            try {
                report = source.flat ? await applyTree(chatId, parsed, journal, false, writer)
                    : await importGedcom(chatId, parsed, journal, false, writer);
                await flushBatch();
            } catch (error) {
                if (error !== budgetReached) throw error;
                if (cursor === state.cursor) throw new Error('Import budget exhausted without new rows');
                await next({ phase: 'write', cursor, pending: pendingWrite });
                return;
            }
            if (ordinal !== cursor) throw new Error('Import cursor does not match the input');
            await settlePoint();
            if (!await patch({ phase: 'report', cursor, pending: null, input: null, text: importWritten })) {
                await checkStop({ cursor, pending: null });
                return;
            }
            completed = true;
            try {
                await cloudImportPanels.remove(chatId, panelId, sourceId);
                await journal.checkpoint(`import.write.done cursor=${cursor}`);
                await journal.checkpoint('import.report');
                const [first, ...rest] = splitText(treeReport(report));
                if (await current()) await show(first);
                for (const text of rest) if (await current()) await api.sendMessage({ ...target, text });
                journal.step('import.done');
            } finally { if (await patch({}, 'done')) logImportWriteEnd(journal, 'done', claimed); }
        }
    } catch (error) {
        if (error === stopped) return;
        journal.error(null, error);
        await journal.flush();
        await settlePoint();
        // A failed DELETE may also have committed. Leave an unsafe clear to the watchdog.
        if (state.watchdog === 1 && JSON.parse(job.progress).clearing) {
            uncertain = true;
            throw error;
        }
        if (!completed && !uncertain) {
            try { await checkStop(); }
            catch (stop) { if (stop === stopped) return; throw stop; }
        }
        if (!completed && await current()) await stopOrFail('failed', '💥 Импорт не завершён. Подробности: / → 🗑️.');
        throw error;
    } finally {
        await settlePoint();
        if (!handedOff && !finished && !uncertain && !completed && await current()) {
            await stopOrFail('failed', '💥 Импорт не завершён.');
        }
    }
}
