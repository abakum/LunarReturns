import { api, db, tasks } from 'sdk';
import { eq } from 'sdk/db';
import { indi, fam, chil, edges } from '../schema.js';
import { parseTree, parseGedcom, trimImport } from './parse.cjs';
import { applyTree, clearChatTree, importGedcom, splitText, treeReport } from './bot.js';
import { buildGedcom, captureGedcom, emptyButtons, forgetGedcom, gedcomBudget, gedcomRetryAt,
    guardGedcom, publishGedcom, reapGedcom, reserveKey } from './gedcom-job.js';
import { cloudImportPanels } from './import-panel.js';
import { advanceImportTask, clearImportParts, importActionMarkup, importFormats, importProgressText, importRecoveryMarkup, readImportTask } from './import-task-state.js';
import { downloadDoc } from '../handlers/message.js';

const names = new Map([[indi, 'indi'], [fam, 'fam'], [chil, 'chil'], [edges, 'edges']]);
const keys = new Map([[indi, ['xref']], [fam, ['xref']], [chil, ['fam', 'indi']], [edges, ['parent', 'child']]]);
const budgetReached = Symbol('import budget reached');
const stopped = Symbol('import stopped');
const now = () => Date.now();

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
        await clearImportParts(chatId, panelId);
        const reply_markup = { inline_keyboard: [] };
        if (noticeId) await api.editMessageReplyMarkup({ chat_id: chatId, message_id: noticeId, reply_markup });
        await api.editMessageText({ chat_id: chatId, message_id: panelId, text: 'Предыдущий импорт не завершён. Перешлите файл.', reply_markup });
        return;
    }
    if (!importFormats.includes(state.v) || now() - state.started >= 60000) return;
    const phase = state.phase ?? 'prepare';
    if (!['prepare', 'backup', 'clear', 'write'].includes(phase)) throw new Error('Unknown import phase');
    const running = phase === 'prepare' || phase === 'backup' ? 'preparing' : 'applying';
    const claimed = { ...state, started: now() };
    if (!await advanceImportTask(job, running, claimed)) return;
    job.status = running;
    job.progress = JSON.stringify(claimed);
    journal.checkpoints(true);

    const target = { chat_id: chatId, ...(threadId > 0 ? { message_thread_id: threadId } : {}) };
    const empty = { inline_keyboard: [] };
    const reserve = reserveKey(chatId, panelId, attempt);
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
            await forgetGedcom(reserve);
            if (progress.backupPanel && !progress.backup && !params.backup)
                await api.deleteMessage({ chat_id: chatId, message_id: progress.backupPanel }).catch(error => journal.error('import.backup.panel', error));
        }
        throw stopped;
    }
    async function stopOrFail(status, text, params = {}) {
        if (!await patch({ ...indicatorState(), input, ...params }, status)) return;
        finished = true;
        const progress = JSON.parse(job.progress);
        try { await api.editMessageText({ chat_id: chatId, message_id: panelId, text,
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
    async function next(params) {
        await settlePoint();
        await checkStop(params);
        const progress = { ...JSON.parse(job.progress), ...indicatorState(),
            ...params, input, step: step + 1, started: now() };
        journal.step(`import.continue step=${progress.step} phase=${progress.phase} cursor=${progress.cursor ?? 0}`);
        await journal.flush();
        if (!await advanceImportTask(job, 'queued', progress)) { await checkStop(params); return; }
        handedOff = true;
        try {
            await tasks.enqueue('importTree', { ...input, step: progress.step });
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
            if (await parseSource(source)) { point(); await next({ phase: 'backup', source }); }
        } else if (phase === 'backup') {
            const row = await cloudImportPanels.match(chatId, panelId, sourceId);
            if (!row && !state.cleared || row && row.fileId !== state.source.fileId) return;
            const ready = async backup => {
                if (!await patch({ backup })) { await checkStop({ backup }); return; }
                if (backup.messageId) await journal.checkpoint('import.backup.sent');
                await journal.checkpoint('import.backup.ready');
                await forgetGedcom(reserve);
                point();
                await next({ phase: 'clear', backupPanel: null, reserveRetryAt: null });
            };
            if (state.backup?.empty || state.backup?.messageId > 0) return await ready(state.backup);
            if (!state.reservePhase || state.reservePhase === 'snapshot') {
                await journal.checkpoint('import.legacy.clear');
                await cloudImportPanels.clearLegacy(chatId);
                await reapGedcom();
                guardReserve();
                if (!state.reservePhase && !await patch({ reservePhase: 'snapshot' })) { await checkStop(); return; }
                const summary = await captureGedcom({ key: reserve, chatId, reserve: true, owner: job, journal });
                await checkStop();
                if (!summary || summary.oversize) {
                    await forgetGedcom(reserve);
                    throw new Error('GEDCOM reserve snapshot unavailable or exceeds size limit');
                }
                if (summary.empty) {
                    await journal.checkpoint('import.backup.empty');
                    return await ready({ empty: true });
                }
                guardReserve();
                const sent = await api.sendMessage({ ...target, text: '🧬 Резерв прежнего древа ⏳',
                    reply_parameters: { message_id: panelId, allow_sending_without_reply: false },
                    reply_markup: importActionMarkup(panelId, attempt, true) });
                const backupPanel = sent?.message_id;
                if (!(backupPanel > 0)) throw new Error('GEDCOM reserve panel not confirmed');
                if (!await patch({ backupPanel, reservePhase: 'build' })) {
                    await api.deleteMessage({ chat_id: chatId, message_id: backupPanel }).catch(error => journal.error('import.backup.panel', error));
                    await checkStop();
                    return;
                }
                point();
                return await next({});
            }
            if (state.reservePhase === 'build') {
                const reserveBlocks = await buildGedcom({ key: reserve, chatId, guard: guardReserve, journal });
                await checkStop();
                const fields = { reservePhase: 'publish', reserveBlocks };
                if (!state.reserveNoDots && now() - (state.reserveDotAt ?? -Infinity) >= 5000 && now() < deadline) {
                    try {
                        fields.reserveDots = (state.reserveDots ?? 0) + 1;
                        fields.reserveDotAt = now();
                        await api.editMessageText({ chat_id: chatId, message_id: state.backupPanel,
                            text: '🧬 Резерв прежнего древа ⏳' + '.'.repeat(fields.reserveDots),
                            reply_markup: importActionMarkup(panelId, attempt, true) });
                    } catch (error) { journal.error('import.backup.progress', error); fields.reserveNoDots = true; }
                }
                point();
                return await next(fields);
            }
            if (state.reservePhase !== 'publish') throw new Error('Unknown GEDCOM reserve phase');
            let sending = false, messageId;
            try {
                messageId = await publishGedcom({ key: reserve, chatId, panelId: state.backupPanel, reserve: true,
                    blocks: state.reserveBlocks, guard: guardReserve, journal, beforeSend: async () => { await checkStop(); sending = true; } });
            } catch (error) {
                if (error === stopped) throw error;
                await checkStop();
                const reserveRetryAt = sending ? gedcomRetryAt(error) : 0;
                journal.error('import.backup.upload', error);
                if (!reserveRetryAt) {
                    await forgetGedcom(reserve);
                    await api.deleteMessage({ chat_id: chatId, message_id: state.backupPanel }).catch(error => journal.error('import.backup.panel', error));
                }
                return await stopOrFail('failed', '💥 Не удалось выложить резерв. Прежнее древо цело.', reserveRetryAt
                    ? { reserveRetryAt } : { backupPanel: null, reservePhase: null, reserveRetryAt: null });
            }
            return await ready({ messageId });
        } else if (phase === 'clear') {
            if (!(state.backup?.messageId > 0 || state.backup?.empty === true)) {
                await stopOrFail('failed', '💥 Резерв не подтверждён. Прежнее древо цело.', { phase: 'backup' });
                return;
            }
            const row = await cloudImportPanels.match(chatId, panelId, sourceId);
            if (!row && !state.cleared) throw new Error('Missing import panel');
            journal.step('import.panel.consumed');
            await checkStop();
            if (!await patch({ clearing: true })) { await checkStop(); return; }
            await clearChatTree(chatId, journal);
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
                        const result = await db.insert(table).values(missing).run();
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
                        const result = await db.insert(table).values(row).onConflictDoNothing({ target: [table.chatId, ...keys.get(table).map(key => table[key])] }).run();
                        if (result.rowsAffected !== 0) throw new Error('Unexpected import duplicate insertion');
                    } else {
                        if (isRetry && (kind === 'insert' ? actual : actual ? !matches(actual, row, Object.keys(fields)) : !noChange))
                            throw new Error('Uncertain import row state');
                        const result = kind === 'insert' ? await db.insert(table).values(row).run()
                            : await db.update(table).set(fields).where(...where).run();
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
            if (!await patch({ cursor, pending: null, input: null }, 'done')) {
                await checkStop({ cursor, pending: null });
                return;
            }
            completed = true;
            finished = true;
            await cloudImportPanels.remove(chatId, panelId, sourceId);
            await journal.checkpoint(`import.write.done cursor=${cursor}`);
            await journal.checkpoint('import.report');
            const [first, ...rest] = splitText(treeReport(report));
            await show(first);
            for (const text of rest) await api.sendMessage({ ...target, text });
            journal.step('import.done');
        }
    } catch (error) {
        if (error === stopped) return;
        journal.error(null, error);
        await journal.flush();
        await settlePoint();
        if (!completed && !uncertain) {
            try { await checkStop(); }
            catch (stop) { if (stop === stopped) return; throw stop; }
        }
        if (!completed && await current()) await stopOrFail('failed', '💥 Импорт не завершён. Подробности: /log.');
        throw error;
    } finally {
        await settlePoint();
        if (!handedOff && !finished && !uncertain && !completed && await current()) {
            await stopOrFail('failed', '💥 Импорт не завершён.');
        }
    }
}
