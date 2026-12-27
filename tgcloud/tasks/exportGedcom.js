import { api, tasks } from 'sdk';
import { getSettings, missingWorkMessage } from '../lib/bot.js';
import { acquireExportGate, hasOtherReaders, readExportGate, releaseGate, updateGate } from '../lib/chat-gate.js';
import { appendGedcom, deleteGedcomBuffer, emptyButtons, exportBufferKey, GedcomDeadline, gedcomBudget, gedcomRetryAt,
    readGedcom, sendGedcomBuffer } from '../lib/gedcom-job.js';
import { importBlocksEdit } from '../lib/import-task-state.js';
import { withUpdateLog } from '../lib/update-log.js';

const markup = id => ({ inline_keyboard: [[{ text: '❌', callback_data: `gedexport:stop:${id}` }]] });
const busy = 'Древо чата занято. Повторите после завершения операции.';

export async function queueGedcomExport(message, journal, tap) {
    const chatId = message.chat.id;
    const id = `ged${message.message_id.toString(36)}${tap ? 'x' + (tap.id.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(-32) || Date.now().toString(36)) : ''}`;
    const target = { chat_id: chatId, ...(message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}),
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } };
    const onBusy = () => tap ? tap.answer(busy) : api.sendMessage({ ...target, text: busy });
    let state = { status: 'export', command: message.message_id, fromId: tap?.user ?? message.from?.id ?? 0, step: 0, started: Date.now() };
    let row = await acquireExportGate(chatId, id, state);
    if (!row) { journal.step('gedcom.busy gate'); return onBusy(); }
    journal.step(`tree.RO.set operation=gedcom id=${id}`);
    let queued = false, panelId;
    try {
        if (await importBlocksEdit(chatId)) { journal.step('gedcom.busy import'); return await onBusy(); }
        if (tap) await tap.answer('Готовлю выгрузку…');
        journal.step('export.gedcom.command');
        await journal.flush(!await hasOtherReaders(chatId, row));
        ({ message_id: panelId } = await api.sendMessage({ ...target, text: 'ged⏳', reply_markup: markup(id) }));
        if (!Number.isSafeInteger(panelId) || panelId <= 0) throw new Error('GEDCOM panel not confirmed');
        state = { ...state, panelId, queued: true };
        const saved = await updateGate(row, state);
        if (!saved) return;
        row = saved;
        await tasks.enqueue('exportGedcom', { chatId, panelId, step: 0, exportId: id });
        queued = true;
    } catch (error) {
        journal.error('gedcom.enqueue', error);
        if (panelId && (await readExportGate(chatId, id))?.progress === row.progress)
            await showFailure(target.chat_id, panelId, 'Не удалось поставить выгрузку в очередь.');
    } finally {
        if (!queued && (await releaseGate(row)).rowsAffected === 1) journal.step(`tree.RO.clear operation=gedcom id=${id}`);
    }
}

export async function stopGedcomExport(chatId, panelId, user, answer, journal, id) {
    const row = id && await readExportGate(chatId, id);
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
    if ((await releaseGate(cancelled)).rowsAffected === 1) journal.step(`tree.RO.clear operation=gedcom id=${id}`);
    try {
        await answer('Выгрузка отменена');
        await api.deleteMessage({ chat_id: chatId, message_id: panelId });
    } catch (error) { if (!missingWorkMessage(error)) journal.error('gedcom.cancel.panel', error); }
    finally { await deleteGedcomBuffer(exportBufferKey(chatId, panelId)); }
}

function showFailure(chatId, panelId, reason) {
    const prefix = reason + '\nПовторить: ';
    return api.editMessageText({ chat_id: chatId, message_id: panelId, text: prefix + '/gedcom', reply_markup: emptyButtons,
        entities: [{ type: 'bot_command', offset: prefix.length, length: 7 }] });
}

export default withUpdateLog('task', async ({ chatId, panelId, step, exportId: id }, _ctx, journal) => {
    const deadline = Date.now() + gedcomBudget;
    let row = id && await readExportGate(chatId, id);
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
    let empty = false;
    let handedOff = false;
    const next = async (fields, delay) => {
        if (!await save({ ...fields, step: step + 1, queued: true, publishing: false }, delay ? Date.now() + delay * 1000 : undefined)) return;
        await tasks.enqueue('exportGedcom', { chatId, panelId, step: step + 1, exportId: id }, delay ? { delay } : undefined);
        handedOff = true;
        journal.step(`gedcom.enqueue step=${step + 1}${delay ? ` delay=${delay}` : ''}`);
    };
    const owned = async () => {
        const current = await readExportGate(chatId, id);
        if (current?.progress !== row.progress || current.expires <= Date.now()) throw new Error('GEDCOM export superseded');
    };
    const point = async () => {
        const now = Date.now();
        if (state.noDots || now - (state.lastDot ?? -Infinity) < 5000 || now >= deadline - 500) return;
        const dots = Math.min(4000, (state.dots ?? 0) + 1);
        if (!await save({ dots, lastDot: now })) return;
        try { await api.editMessageText({ ...target, text: 'ged⏳' + '.'.repeat(dots), reply_markup: markup(id) }); }
        catch (error) {
            journal.error('gedcom.progress', error);
            await save({ noDots: true });
        }
    };
    let failure;
    try {
        if (step === 0) {
            const { hide } = await getSettings(chatId);
            return await next({ phase: 'build', hide, cursor: 0 });
        }
        if (state.phase !== 'publish') {
            await point();
            const rows = await readGedcom(chatId, deadline, journal);
            if (!rows.children.length && !rows.families.some(f => f.husb != null || f.wife != null)) {
                empty = true;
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
        failure = error;
    } finally {
        if (!handedOff && (await releaseGate(row)).rowsAffected === 1) {
            journal.step(`tree.RO.clear operation=gedcom id=${id}`);
            if (failure && !missingWorkMessage(failure)) {
                await showFailure(chatId, panelId, failure instanceof GedcomDeadline ? 'Не удалось продолжить выгрузку GEDCOM за 9 секунд.' : 'Не удалось выгрузить GEDCOM.')
                    .catch(err => journal.error('gedcom.panel', err));
            }
            await deleteGedcomBuffer(key);
            if (empty) await show('связей пока нет');
        }
    }
});
