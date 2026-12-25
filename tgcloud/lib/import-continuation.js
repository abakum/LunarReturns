import { api, db, tasks } from 'sdk';
import { eq } from 'sdk/db';
import { indi, fam, chil, edges } from '../schema.js';
import { parseTree, parseGedcom, trimImport } from './parse.cjs';
import { applyTree, clearChatTree, getSettings, importGedcom, sendTreeBackup, splitText, treeReport } from './bot.js';
import { cloudImportPanels } from './import-panel.js';
import { advanceImportTask, clearImportParts, importFormats, readImportTask, releaseImportTask } from './import-task-state.js';
import { downloadDoc } from '../handlers/message.js';

const names = new Map([[indi, 'indi'], [fam, 'fam'], [chil, 'chil'], [edges, 'edges']]);
const keys = new Map([[indi, ['xref']], [fam, ['xref']], [chil, ['fam', 'indi']], [edges, ['parent', 'child']]]);
const budgetReached = Symbol('import budget reached');
const now = () => Date.now();

export default async function runImportContinuation(input, journal) {
    const { chatId, panelId, sourceId, threadId, noticeId, step } = input;
    const deadline = now() + 9000;
    const job = await readImportTask(chatId, panelId);
    if (!job || job.status !== 'queued') return;
    const state = JSON.parse(job.progress);
    if (state.step !== step) return;
    if (state.v === 1) {
        if (!await advanceImportTask(job, 'cancelled', state)) return;
        await clearImportParts(chatId, panelId);
        if (noticeId) await api.editMessageReplyMarkup({ chat_id: chatId, message_id: noticeId, reply_markup: { inline_keyboard: [] } });
        await api.sendMessage({ chat_id: chatId, text: 'Предыдущий импорт не завершён. Перешлите файл.' });
        return;
    }
    if (!importFormats.includes(state.v) || state.noticeId !== noticeId || now() - state.started >= 60000) return;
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
    const resumeMarkup = { inline_keyboard: [[{ text: 'Продолжить', callback_data: `import:resume:${panelId}` }]] };
    async function finishNotice() {
        if (!noticeId) return;
        try { await api.editMessageReplyMarkup({ chat_id: chatId, message_id: noticeId, reply_markup: empty }); }
        catch (error) { journal.error('import.stop.panel', error); }
    }
    async function next(params) {
        const progress = { ...state, ...params, input: { chatId, panelId, sourceId, threadId, noticeId }, step: step + 1, started: now() };
        journal.step(`import.continue step=${progress.step} phase=${progress.phase} cursor=${progress.cursor ?? 0}`);
        await journal.flush();
        if (!await advanceImportTask(job, 'queued', progress)) return;
        handedOff = true;
        try {
            await tasks.enqueue('importTree', { ...input, step: progress.step });
            journal.step('import.continue.queued');
        } catch (error) {
            journal.error('import.continue.enqueue', error);
            await api.sendMessage({ ...target, text: 'Не удалось продолжить импорт.', reply_markup: resumeMarkup });
        }
    }

    async function parseSource({ fileId, flat }) {
        await journal.checkpoint('import.download.start');
        let text;
        try { text = await downloadDoc({ file_id: fileId }, !flat, journal); }
        catch (error) {
            journal.error(null, error);
            await api.sendMessage({ ...target, text: '💥 Не удалось скачать файл.' + (phase === 'prepare' ? ' Прежнее древо цело.' : '') });
            return;
        }
        await journal.checkpoint('import.parse');
        const parsed = flat ? parseTree(text) : parseGedcom(text);
        if (!(flat ? parsed?.persons.length : parsed?.indis.length)) {
            journal.step('import.parse.invalid');
            await api.sendMessage({ ...target, text: '💥 Не удалось разобрать файл.' + (phase === 'prepare' ? ' Прежнее древо цело.' : '') });
            return;
        }
        journal.step('import.parse.done');
        return parsed;
    }

    try {
        await journal.checkpoint(`import.task.start step=${step} phase=${phase} cursor=${state.cursor ?? 0}`);
        if (phase === 'prepare') {
            const row = await cloudImportPanels.match(chatId, panelId, sourceId);
            if (!row) return;
            const source = state.source;
            if (!source || row.fileId !== source.fileId) throw new Error('Import source changed');
            if (await parseSource(source)) await next({ phase: 'backup', source });
        } else if (phase === 'backup') {
            const row = await cloudImportPanels.match(chatId, panelId, sourceId);
            if (!row || row.fileId !== state.source.fileId) return;
            await journal.checkpoint('import.legacy.clear');
            await cloudImportPanels.clearLegacy(chatId);
            await show('Идёт замена древа: ' + state.source.fileName);
            const measure = async (name, run) => { await journal.checkpoint('import.' + name); return run(); };
            if (!await measure('backup_total', () => sendTreeBackup(chatId, true, measure, undefined, journal))) {
                if (await current()) await show('💥 Не удалось выложить резерв — замена отменена, прежнее древо цело');
                return;
            }
            await journal.checkpoint('import.backup.ready');
            await next({ phase: 'clear' });
        } else if (phase === 'clear') {
            if (!await cloudImportPanels.remove(chatId, panelId, sourceId)) return;
            journal.step('import.panel.consumed');
            await finishNotice();
            await clearChatTree(chatId, journal);
            await next({ phase: 'write', cursor: 0 });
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
                const intent = { ...claimed, cursor, pending };
                if (encoder.encode(JSON.stringify(intent)).length > maxBytes) throw new Error('Import write intent too large');
                if (!await advanceImportTask(job, 'applying', intent)) throw new Error('Import cursor was superseded');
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
            await journal.checkpoint(`import.write.done cursor=${cursor}`);
            await journal.checkpoint('import.report');
            const [first, ...rest] = splitText(treeReport(report));
            await show(first);
            for (const text of rest) await api.sendMessage({ ...target, text });
            journal.step('import.done');
        }
    } catch (error) {
        journal.error(null, error);
        await journal.flush();
        if (await current()) await api.sendMessage({ ...target, text: '💥 Импорт не завершён. Подробности: /log.'
            + (uncertain ? ' Если запись прервана, продолжение будет доступно через минуту.' : '') });
        throw error;
    } finally {
        if (!handedOff && !uncertain) {
            try { await releaseImportTask(chatId, panelId, running); }
            catch (error) { journal.error('import.task.release', error); }
            if (phase === 'prepare' || phase === 'backup') await finishNotice();
        }
    }
}
