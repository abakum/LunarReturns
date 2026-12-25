import { api } from 'sdk';
import { parseTree, parseGedcom, trimImport } from '../lib/parse.cjs';
import { applyTree, clearChatTree, getSettings, replaceWithGedcom, sendTreeBackup, splitText, treeReport } from '../lib/bot.js';
import { cloudImportPanels } from '../lib/import-panel.js';
import { withUpdateLog } from '../lib/update-log.js';
import { downloadDoc } from '../handlers/message.js';

export default withUpdateLog('task', async ({ chatId, panelId, sourceId, threadId }, _ctx, journal) => {
    if (!Number.isSafeInteger(chatId) || !chatId || !Number.isSafeInteger(panelId) || panelId <= 0
        || !Number.isSafeInteger(sourceId) || sourceId <= 0) return;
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
    journal.checkpoints(true);
    journal.step('import.task.start');
    await journal.checkpoint('import.panel.read');
    const row = await cloudImportPanels.match(chatId, panelId, sourceId);
    if (!row) { journal.step('import.panel.stale'); return; }
    const flat = /\.ged\.txt$/i.test(row.fileName);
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

    let consumed = false;
    const measure = async (stage, run) => {
        await journal.checkpoint('import.' + stage);
        return run();
    };
    try {
        await journal.checkpoint('import.settings');
        if ((await getSettings(chatId)).trim) trimImport(parsed);
        await journal.checkpoint('import.legacy.clear');
        await cloudImportPanels.clearLegacy(chatId);
        await journal.checkpoint('import.panel.consume');
        if (!await cloudImportPanels.remove(chatId, panelId, sourceId)) { journal.step('import.panel.stale'); return; }
        consumed = true;
        journal.step('import.panel.consumed');
        await journal.checkpoint('import.progress');
        await showResult('Идёт замена древа: ' + row.fileName);
        let head, done = 'import.done';
        if (flat) {
            const saved = await measure('backup_total', () => sendTreeBackup(chatId, true, measure, undefined, journal));
            if (saved !== true) {
                await journal.checkpoint('import.incomplete');
                await showResult('💥 Не удалось выложить резерв — замена отменена, прежнее древо цело');
                return;
            }
            await journal.checkpoint('import.backup.ready');
            await clearChatTree(chatId, journal);
            const rep = await applyTree(chatId, parsed, journal);
            head = treeReport(rep);
            done += ` persons=${rep.persons} families=${rep.fams} children=${rep.links}`;
        } else {
            const result = await replaceWithGedcom(chatId, parsed, true, undefined, measure, undefined, journal,
                { documentOnly: true });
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
            if (consumed) await showResult('💥 Импорт не завершён. Подробности: /log.');
            else await notify('💥 Не удалось начать импорт. Прежнее древо цело. Подробности: /log.');
        }
        catch (delivery) { journal.error('import.report.delivery', delivery); }
        throw error;
    }
});
