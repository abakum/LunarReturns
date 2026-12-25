import { api, db, tasks } from 'sdk';
import { indi, fam, chil, edges } from '../schema.js';
import { parseTree, parseGedcom, trimImport } from './parse.cjs';
import { applyTree, clearChatTree, getSettings, importChartWarnings, importGedcom, sendTreeBackup, splitText, treeReport } from './bot.js';
import { cloudImportPanels } from './import-panel.js';
import { advanceImportTask, clearImportParts, readImportPart, readImportTask, releaseImportTask, saveImportPart } from './import-task-state.js';
import { downloadDoc } from '../handlers/message.js';

const tables = {
    persons: [indi, [indi.chatId, indi.xref]], families: [fam, [fam.chatId, fam.xref]],
    children: [chil, [chil.chatId, chil.fam, chil.indi]], edges: [edges, [edges.chatId, edges.parent, edges.child]],
};
const now = () => Date.now();

export default async function runImportContinuation(input, journal) {
    const { chatId, panelId, sourceId, threadId, noticeId, step } = input;
    const deadline = now() + 11000;
    const job = await readImportTask(chatId, panelId);
    if (!job || job.status !== 'queued') return;
    const state = JSON.parse(job.progress);
    if (state.v !== 1 || state.step !== step) return;
    const phase = state.phase ?? 'prepare';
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
            await api.sendMessage({ ...target, text: 'Не удалось продолжить импорт.', reply_markup: { inline_keyboard: [[
                { text: 'Продолжить', callback_data: `import:resume:${panelId}` },
            ]] } });
        }
    }

    try {
        await journal.checkpoint(`import.task.start step=${step} phase=${phase} cursor=${state.cursor ?? 0}`);
        if (phase === 'prepare') {
            const row = await cloudImportPanels.match(chatId, panelId, sourceId);
            if (!row) return;
            const flat = /\.ged\.txt$/i.test(row.fileName);
            await journal.checkpoint('import.download.start');
            let text;
            try { text = await downloadDoc({ file_id: row.fileId }, !flat, journal); }
            catch (error) {
                journal.error(null, error);
                if (await current()) await api.sendMessage({ ...target, text: '💥 Не удалось скачать файл. Прежнее древо цело.' });
                return;
            }
            await journal.checkpoint('import.parse');
            const parsed = flat ? parseTree(text) : parseGedcom(text);
            if (!(flat ? parsed?.persons.length : parsed?.indis.length)) {
                journal.step('import.parse.invalid');
                if (await current()) await api.sendMessage({ ...target, text: '💥 Не удалось разобрать файл. Прежнее древо цело.' });
                return;
            }
            if (!await current()) return;
            if ((await getSettings(chatId)).trim) trimImport(parsed);
            let parts = 0;
            journal.stageRows = async (label, rows) => {
                if (now() >= deadline) throw new Error('Preparation exceeded task budget');
                await saveImportPart(chatId, panelId, `batch:${parts++}`, JSON.stringify({ label, rows }));
            };
            // Reuse canonical builders; only SQL batches, not the parsed file, survive this call.
            const report = flat ? await applyTree(chatId, parsed, journal, true) : await importGedcom(chatId, parsed, journal, true);
            // Reports can also be larger than a single SQLite argument.
            const chunks = splitText(treeReport(report));
            for (const [i, text] of chunks.entries()) {
                if (now() >= deadline) throw new Error('Preparation exceeded task budget');
                await saveImportPart(chatId, panelId, `report:${i}`, text);
            }
            await next({ phase: 'backup', parts, reports: chunks.length, fileName: row.fileName });
        } else if (phase === 'backup') {
            if (!await cloudImportPanels.match(chatId, panelId, sourceId)) return;
            await journal.checkpoint('import.legacy.clear');
            await cloudImportPanels.clearLegacy(chatId);
            await show('Идёт замена древа: ' + state.fileName);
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
            await clearChatTree(chatId, journal);
            await next({ phase: 'write', cursor: 0 });
        } else if (phase === 'write') {
            let cursor = state.cursor;
            while (cursor < state.parts && now() < deadline) {
                const part = await readImportPart(chatId, panelId, `batch:${cursor}`);
                if (!part) throw new Error('Missing import batch');
                const { label, rows } = JSON.parse(part);
                if (!Object.hasOwn(tables, label) || !rows.length) throw new Error('Invalid import batch');
                if (now() >= deadline) break;
                await journal.checkpoint(`import.write.${label} cursor=${cursor} rows=${rows.length} params=${rows.length * Object.keys(rows[0]).length} data_bytes=${new TextEncoder().encode(part).length}`);
                if (now() >= deadline) break;
                const [table, keys] = tables[label];
                await db.insert(table).values(rows).onConflictDoNothing({ target: keys }).run();
                cursor++;
                const progress = { ...claimed, cursor };
                if (!await advanceImportTask(job, 'applying', progress)) throw new Error('Import cursor was superseded');
                job.progress = JSON.stringify(progress);
            }
            await next({ phase: cursor === state.parts ? 'report' : 'write', cursor });
        } else if (phase === 'report') {
            await journal.checkpoint('import.report');
            const warnings = await importChartWarnings(chatId, journal);
            const extra = warnings.length ? '\n' + warnings.map(text => '💥 Диаграмма не построена: ' + text).join('\n') : '';
            for (let i = 0; i < state.reports; i++) {
                const saved = await readImportPart(chatId, panelId, `report:${i}`);
                if (saved == null) throw new Error('Missing import report');
                const [first, ...rest] = splitText(saved + (i === state.reports - 1 ? extra : ''));
                if (i === 0) await show(first);
                else await api.sendMessage({ ...target, text: first });
                for (const text of rest) await api.sendMessage({ ...target, text });
            }
            journal.step('import.done');
            await cloudImportPanels.remove(chatId, panelId, sourceId);
        }
    } catch (error) {
        journal.error(null, error);
        await journal.flush();
        if (await current()) await api.sendMessage({ ...target, text: '💥 Импорт не завершён. Подробности: /log.' });
        throw error;
    } finally {
        if (!handedOff) {
            try { await clearImportParts(chatId, panelId); }
            finally { await releaseImportTask(chatId, panelId, running); }
            if (noticeId) {
                try { await api.editMessageReplyMarkup({ chat_id: chatId, message_id: noticeId, reply_markup: empty }); }
                catch (error) { journal.error('import.stop.panel', error); }
            }
        }
    }
}
