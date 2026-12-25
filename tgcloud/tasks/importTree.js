import { api } from 'sdk';
import { parseTree, parseGedcom, trimImport } from '../lib/parse.cjs';
import { applyTree, clearChatTree, getSettings, replaceWithGedcom, splitText, treeReport } from '../lib/bot.js';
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
    journal.step('import.task.start');
    const row = await cloudImportPanels.match(chatId, panelId, sourceId);
    if (!row) return;
    journal.checkpoints();
    const flat = /\.ged\.txt$/i.test(row.fileName);
    let content, parsed;
    try { content = await downloadDoc({ file_id: row.fileId }, !flat, journal); }
    catch (error) {
        journal.error(null, error);
        await notify('💥 Не удалось скачать файл. Прежнее древо цело.');
        return;
    }
    journal.step('import.parse');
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
    try {
        journal.step('import.settings');
        if ((await getSettings(chatId)).trim) trimImport(parsed);
        journal.step('import.legacy.clear');
        await cloudImportPanels.clearLegacy(chatId);
        journal.step('import.panel.consume');
        if (!await cloudImportPanels.remove(chatId, panelId, sourceId)) return;
        consumed = true;
        journal.step('import.backup.skipped');
        let head, done = 'import.done';
        if (flat) {
            await clearChatTree(chatId, journal);
            const rep = await applyTree(chatId, parsed, journal, true);
            head = treeReport(rep);
            done += ` persons=${rep.persons} families=${rep.fams} children=${rep.links}`;
        } else {
            const measure = (stage, run) => { journal.step('import.' + stage); return run(); };
            ({ head } = await replaceWithGedcom(chatId, parsed, false, undefined, measure, undefined, journal));
        }
        journal.step('import.report');
        const [first, ...rest] = splitText(head);
        await showResult(first);
        for (const part of rest) await api.sendMessage({ ...target, text: part });
        journal.step(done);
    } catch (error) {
        try {
            if (consumed) await showResult('💥 Импорт не завершён. Подробности: /log.');
            else await notify('💥 Не удалось начать импорт. Прежнее древо цело. Подробности: /log.');
        }
        catch (delivery) { journal.error('import.report.delivery', delivery); }
        throw error;
    }
});
