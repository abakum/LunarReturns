import { api } from 'sdk';
import runImportContinuation from '../lib/import-continuation.js';
import { parseTree, parseGedcom, trimImport, FLAT_FILE_SUFFIX } from '../lib/parse.cjs';
import { applyTree, clearChatTree, getSettings, replaceWithGedcom, sendTreeBackup, splitText, treeReport } from '../lib/bot.js';
import { cloudImportPanels } from '../lib/import-panel.js';
import { withUpdateLog } from '../lib/update-log.js';
import { downloadDoc } from '../handlers/message.js';
import { importTaskStatus, releaseImportTask, setImportTaskStatus } from '../lib/import-task-state.js';
import { withChatGate } from '../lib/chat-gate.js';

export default withUpdateLog('task', async (input, _ctx, journal) => {
    const { chatId, panelId, sourceId, threadId, noticeId } = input;
    if (!Number.isSafeInteger(chatId) || !chatId || !Number.isSafeInteger(panelId) || panelId <= 0
        || !Number.isSafeInteger(sourceId) || sourceId <= 0) return;
    if (input.step !== undefined) return runImportContinuation(input, journal);
    return withChatGate(chatId, `legacy-import:${panelId}`, () => journal.step('import.chat.busy'),
        () => runLegacyImport(input, journal), journal, 'legacy-import');
});

async function runLegacyImport({ chatId, panelId, sourceId, threadId, noticeId }, journal) {
    const target = { chat_id: chatId, ...(threadId > 0 ? { message_thread_id: threadId } : {}) };
    const emptyMarkup = { inline_keyboard: [] };
    const notify = text => api.sendMessage({ ...target, text,
        reply_parameters: { message_id: panelId, allow_sending_without_reply: true } });
    const showResult = async text => {
        try { await api.editMessageText({ chat_id: chatId, message_id: panelId, text, reply_markup: emptyMarkup }); }
        catch (error) {
            if (/not modified/i.test(error?.description || error?.message || '')) return;
            journal.error('import.report.edit', error);
            await notify(text);
        }
    };
    // In-flight jobs from the previous deployment have no persisted stop flag.
    const tracked = Number.isSafeInteger(noticeId) && noticeId > 0;
    if (tracked && !await setImportTaskStatus(chatId, panelId, 'queued', 'preparing')) {
        journal.step('import.task.skipped');
        return;
    }
    let status = 'preparing';
    const stopped = async () => tracked && (await importTaskStatus(chatId, panelId))?.status !== status;
    try {
        await runImport();
    } finally {
        if (tracked) {
            try { await releaseImportTask(chatId, panelId, status); }
            catch (error) { journal.error('import.task.release', error); }
            try { await api.editMessageReplyMarkup({ chat_id: chatId, message_id: noticeId, reply_markup: emptyMarkup }); }
            catch (error) { journal.error('import.stop.panel', error); }
        }
    }

    async function runImport() {
    journal.checkpoints(true);
    journal.step('import.task.start');
    await journal.checkpoint('import.panel.read');
    const row = await cloudImportPanels.match(chatId, panelId, sourceId);
    if (!row) { journal.step('import.panel.stale'); return; }
    const flat = FLAT_FILE_SUFFIX.test(row.fileName);
    if (!flat && !/\.ged$/i.test(row.fileName)) {
        await notify('Нужен файл .ged или .gedcom. Прежнее древо цело.');
        return;
    }
    let content, parsed;
    await journal.checkpoint('import.download.start');
    try { content = await downloadDoc({ file_id: row.fileId }, !flat, journal); }
    catch (error) {
        journal.error(null, error);
        await notify('💥 Не удалось скачать файл. Прежнее древо цело.');
        return;
    }
    await journal.checkpoint('import.parse');
    try {
        parsed = flat ? parseTree(content) : parseGedcom(content);
    } catch (error) {
        journal.error(null, error);
        await notify('💥 Не удалось разобрать файл. Прежнее древо цело.');
        return;
    }
    if (!(flat ? parsed?.persons.length : parsed?.indis.length)) {
        journal.step('import.parse.invalid');
        await notify('💥 Не удалось разобрать файл. Прежнее древо цело.');
        return;
    }
    if (await stopped()) return;

    let consumed = false;
    const measure = async (stage, run) => {
        await journal.checkpoint('import.' + stage);
        return run();
    };
    try {
        await journal.checkpoint('import.settings');
        if ((await getSettings(chatId)).trim) trimImport(parsed);
        if (await stopped()) return;
        await journal.checkpoint('import.panel.consume');
        if (!await cloudImportPanels.remove(chatId, panelId, sourceId)) { journal.step('import.panel.stale'); return; }
        consumed = true;
        journal.step('import.panel.consumed');
        await journal.checkpoint('import.progress');
        await showResult('Идёт замена древа: ' + row.fileName);
        const saved = await measure('backup_total', () => sendTreeBackup(chatId, true, measure, undefined, journal));
        if (await stopped()) { journal.step('import.task.stopped'); return; }
        if (saved !== true) {
            await journal.checkpoint('import.incomplete');
            await showResult('💥 Не удалось выложить резерв — замена отменена, прежнее древо цело');
            return;
        }
        await journal.checkpoint('import.backup.ready');
        if (tracked && !await setImportTaskStatus(chatId, panelId, 'preparing', 'applying')) {
            journal.step('import.task.stopped');
            return;
        }
        status = 'applying';
        let head, done = 'import.done';
        if (flat) {
            await clearChatTree(chatId, journal);
            const rep = await applyTree(chatId, parsed, journal);
            head = treeReport(rep);
            done += ` persons=${rep.persons} families=${rep.fams} children=${rep.links}`;
        } else {
            const result = await replaceWithGedcom(chatId, parsed, false, undefined, measure, undefined, journal);
            if (!result.ok) {
                await journal.checkpoint('import.incomplete');
                await showResult(result.head);
                return;
            }
            head = result.head;
        }
        await journal.checkpoint('import.report');
        const [first, ...rest] = splitText(head);
        await showResult(first);
        for (const part of rest) await api.sendMessage({ ...target, text: part });
        journal.step(done);
    } catch (error) {
        journal.error(null, error);
        await journal.flush();
        try {
            if (consumed) await showResult('💥 Импорт не завершён. Подробности: / → 🗑️.');
            else await notify('💥 Не удалось начать импорт. Прежнее древо цело. Подробности: / → 🗑️.');
        }
        catch (delivery) { journal.error('import.report.delivery', delivery); }
        throw error;
    }
    }
}
