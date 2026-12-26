import { api, tasks } from 'sdk';
import { getSettings, missingWorkMessage } from '../lib/bot.js';
import { acquireGate, readGate, releaseGate, updateGate } from '../lib/chat-gate.js';
import { appendGedcom, deleteGedcomBuffer, emptyButtons, exportBufferKey, GedcomDeadline, gedcomBudget, gedcomRetryAt,
    readGedcom, sendGedcomBuffer } from '../lib/gedcom-job.js';
import { importBlocksEdit } from '../lib/import-task-state.js';
import { withUpdateLog } from '../lib/update-log.js';

const markup = { inline_keyboard: [[{ text: '❌', callback_data: 'gedexport:stop' }]] };
const busy = 'Древо чата занято. Повторите после завершения операции.';

export async function queueGedcomExport(message, journal) {
    const chatId = message.chat.id;
    const target = { chat_id: chatId, ...(message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}),
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } };
    let state = { status: 'export', command: message.message_id, fromId: message.from?.id ?? 0, step: 0, started: Date.now() };
    let row = await acquireGate(chatId, state);
    if (!row) return api.sendMessage({ ...target, text: busy });
    let queued = false, panelId;
    try {
        if (await importBlocksEdit(chatId)) return await api.sendMessage({ ...target, text: busy });
        journal.step('export.gedcom.command');
        await journal.flush(true);
        ({ message_id: panelId } = await api.sendMessage({ ...target, text: 'ged⏳', reply_markup: markup }));
        if (!Number.isSafeInteger(panelId) || panelId <= 0) throw new Error('GEDCOM panel not confirmed');
        state = { ...state, panelId, queued: true };
        const saved = await updateGate(row, state);
        if (!saved) return;
        row = saved;
        await tasks.enqueue('exportGedcom', { chatId, panelId, step: 0 });
        queued = true;
    } catch (error) {
        journal.error('gedcom.enqueue', error);
        if (panelId && (await readGate(chatId))?.progress === row.progress)
            await showFailure(target.chat_id, panelId, 'Не удалось поставить выгрузку в очередь.');
    } finally { if (!queued) await releaseGate(row); }
}

export async function stopGedcomExport(chatId, panelId, user, answer, journal) {
    const row = await readGate(chatId);
    const state = JSON.parse(row?.progress ?? '{}');
    if (state.status !== 'export' || state.panelId !== panelId || row.expires <= Date.now()) {
        await answer('Запрос устарел или недоступен');
        try { await api.editMessageReplyMarkup({ chat_id: chatId, message_id: panelId, reply_markup: emptyButtons }); }
        catch (error) {
            if (!missingWorkMessage(error) && !/message is not modified/i.test(error?.description ?? error?.message ?? ''))
                journal.error('gedcom.cancel.stale', error);
        }
        return;
    }
    if (state.fromId !== user) return answer('Только инициатор операции');
    if (state.publishing) return answer('Файл уже отправляется');
    const cancelled = await updateGate(row, { ...state, status: 'cancelled' });
    if (!cancelled) return answer('Запрос устарел или недоступен');
    try {
        await answer('Выгрузка отменена');
        await api.deleteMessage({ chat_id: chatId, message_id: panelId });
    } catch (error) { if (!missingWorkMessage(error)) journal.error('gedcom.cancel.panel', error); }
    finally {
        try { await deleteGedcomBuffer(exportBufferKey(chatId, panelId)); }
        finally { await releaseGate(cancelled); }
    }
}

function showFailure(chatId, panelId, reason) {
    const prefix = reason + '\nПовторить: ';
    return api.editMessageText({ chat_id: chatId, message_id: panelId, text: prefix + '/gedcom', reply_markup: emptyButtons,
        entities: [{ type: 'bot_command', offset: prefix.length, length: 7 }] });
}

export default withUpdateLog('task', async ({ chatId, panelId, step }, _ctx, journal) => {
    const deadline = Date.now() + gedcomBudget;
    let row = await readGate(chatId);
    let state = JSON.parse(row?.progress ?? '{}');
    if (state.status !== 'export' || state.panelId !== panelId || state.step !== step || !state.queued || row.expires <= Date.now()) return;
    const key = exportBufferKey(chatId, panelId);
    const save = async (fields, notBefore) => {
        const next = { ...state, ...fields };
        const saved = await updateGate(row, next, notBefore);
        if (!saved) return false;
        row = saved;
        state = next;
        return true;
    };
    if (!await save({ queued: false })) return;
    journal.checkpoints(true);
    journal.step(`gedcom.start step=${step}`);
    const target = { chat_id: chatId, message_id: panelId };
    const show = text => api.editMessageText({ ...target, text, reply_markup: emptyButtons });
    let handedOff = false;
    const next = async (fields, delay) => {
        if (!await save({ ...fields, step: step + 1, queued: true, publishing: false }, delay ? Date.now() + delay * 1000 : undefined)) return;
        await tasks.enqueue('exportGedcom', { chatId, panelId, step: step + 1 }, delay ? { delay } : undefined);
        handedOff = true;
        journal.step(`gedcom.enqueue step=${step + 1}${delay ? ` delay=${delay}` : ''}`);
    };
    const owned = async () => {
        const current = await readGate(chatId);
        if (current?.progress !== row.progress || current.expires <= Date.now()) throw new Error('GEDCOM export superseded');
    };
    const point = async () => {
        const now = Date.now();
        if (state.noDots || now - (state.lastDot ?? -Infinity) < 5000 || now >= deadline - 500) return;
        const dots = Math.min(4000, (state.dots ?? 0) + 1);
        if (!await save({ dots, lastDot: now })) return;
        try { await api.editMessageText({ ...target, text: 'ged⏳' + '.'.repeat(dots), reply_markup: markup }); }
        catch (error) {
            journal.error('gedcom.progress', error);
            await save({ noDots: true });
        }
    };
    try {
        if (step === 0) {
            const { hide } = await getSettings(chatId);
            return await next({ phase: 'build', hide, cursor: 0 });
        }
        if (state.phase !== 'publish') {
            await point();
            const rows = await readGedcom(chatId, deadline, journal);
            if (!rows.children.length && !rows.families.some(f => f.husb != null || f.wife != null)) {
                if (await save({ status: 'done' })) await show('связей пока нет');
                return;
            }
            const result = await appendGedcom({ key, rows, chatId, hide: state.hide, cursor: state.cursor,
                deadline, beforeWrite: async () => { await owned(); await point(); }, journal });
            return await next({ cursor: result.cursor, phase: result.done ? 'publish' : 'build' });
        }
        try {
            await sendGedcomBuffer({ key, cursor: state.cursor, chatId, panelId, deadline, journal, beforeSend: async () => {
                if (!await save({ publishing: true })) throw new Error('GEDCOM export superseded');
            } });
        } catch (error) {
            const retry = state.publishing && !(error instanceof GedcomDeadline) && gedcomRetryAt(error);
            if (!retry) throw error;
            journal.error('gedcom.publish.retry', error);
            await next({}, Math.max(1, Math.ceil((retry - Date.now()) / 1000)));
        }
    } catch (error) {
        journal.error(null, error);
        if (await save({ status: 'done' }) && !missingWorkMessage(error)) {
            await showFailure(chatId, panelId, error instanceof GedcomDeadline ? 'Не удалось продолжить выгрузку GEDCOM за 9 секунд.' : 'Не удалось выгрузить GEDCOM.')
                .catch(err => journal.error('gedcom.panel', err));
        }
    } finally {
        if (!handedOff) {
            try { await deleteGedcomBuffer(key); }
            finally { await releaseGate(row); }
        }
    }
});
