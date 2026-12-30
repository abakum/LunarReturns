import { api, tasks } from 'sdk';
import { getSettings, missingWorkMessage } from '../lib/bot.js';
import { hasOtherReaders, readExportGate } from '../lib/chat-gate.js';
import { ambiguousExportPublication, appendGedcom, emptyButtons, exportPublicationRetryAt, GedcomDeadline, gedcomBudget,
    readGedcom, sendGedcomBuffer } from '../lib/gedcom-job.js';
import { changeExport, claimExport, createExport, exportPartPrefix, exportSqlOwner, exportState, finishExport, nextExport } from '../lib/export-watchdog.js';
import { importBlocksEdit } from '../lib/import-task-state.js';
import { exportProgress, exportToast } from '../lib/menu-layout.cjs';
import { withUpdateLog } from '../lib/update-log.js';

const markup = id => ({ inline_keyboard: [[{ text: '❌', callback_data: `gedexport:stop:${id}` }]] });
const busy = 'Древо чата занято. Повторите после завершения операции.';

export async function queueGedcomExport(message, journal, tap) {
    const chatId = message.chat.id;
    const id = `ged${message.message_id.toString(36)}${tap ? 'x' + (tap.id.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(-32) || Date.now().toString(36)) : ''}`;
    const target = { chat_id: chatId, ...(message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}),
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } };
    const onBusy = () => tap ? tap.answer(busy) : api.sendMessage({ ...target, text: busy });
    let row = await createExport(chatId, id, { status: 'export', fromId: tap?.user ?? message.from?.id ?? 0, threadId: message.message_thread_id });
    if (!row) { journal.step('gedcom.busy gate'); return onBusy(); }
    journal.step(`tree.RO.set operation=gedcom id=${id}`);
    const state = exportState(row);
    let queued = false, panelId;
    try {
        if (await importBlocksEdit(chatId)) { journal.step('gedcom.busy import'); return await onBusy(); }
        if (tap) await tap.answer(exportToast('gedcom'));
        journal.step('export.gedcom.command');
        await journal.flush(!await hasOtherReaders(chatId, row));
        ({ message_id: panelId } = await api.sendMessage({ ...target, text: exportProgress('gedcom') }));
        if (!Number.isSafeInteger(panelId) || panelId <= 0) throw new Error('GEDCOM panel not confirmed');
        const saved = await changeExport(row, { ...state, panelId });
        if (!saved) return;
        row = saved;
        await api.editMessageReplyMarkup({ chat_id: chatId, message_id: panelId, reply_markup: markup(id) });
        queued = true;
        await tasks.enqueue('exportGedcom', { chatId, panelId, step: 0, exportId: id, attempt: state.attempt });
    } catch (error) {
        journal.error('gedcom.enqueue', error);
    } finally {
        if (!queued) await finishExport(row, journal, 'cancelled', { text: panelId ? 'Не удалось поставить выгрузку в очередь.' : undefined });
    }
}

export async function stopGedcomExport(chatId, panelId, user, answer, journal, id) {
    const row = id && await readExportGate(chatId, id);
    const state = exportState(row);
    if (state.status !== 'export' || state.panelId !== panelId || !['running', 'queued'].includes(state.lifecycle) || row.expires <= Date.now()) {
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
    if (!await finishExport(row, journal, 'cancelled')) return answer('Запрос устарел или недоступен');
    try {
        await answer('Экспорт отменён');
        await api.deleteMessage({ chat_id: chatId, message_id: panelId });
    } catch (error) { if (!missingWorkMessage(error)) journal.error('gedcom.cancel.panel', error); }
}

function showFailure(chatId, panelId, reason) {
    const prefix = reason + '\nПовторить: ';
    return api.editMessageText({ chat_id: chatId, message_id: panelId, text: prefix + '/gedcom', reply_markup: emptyButtons,
        entities: [{ type: 'bot_command', offset: prefix.length, length: 7 }] });
}

export default withUpdateLog('task', async ({ chatId, panelId, step, exportId: id, attempt }, _ctx, journal) => {
    const deadline = Date.now() + gedcomBudget;
    let row = id && await claimExport(chatId, id, step, attempt, 'export', panelId);
    if (!row) return;
    let state = exportState(row);
    const key = exportPartPrefix(state) + 'ged';
    const save = async fields => {
        const next = { ...state, ...fields };
        const saved = await changeExport(row, next);
        if (!saved) return false;
        row = saved;
        state = next;
        return true;
    };
    journal.checkpoints(true);
    journal.step(`gedcom.start step=${step}`);
    const target = { chat_id: chatId, message_id: panelId };
    const show = text => api.editMessageText({ ...target, text, reply_markup: emptyButtons });
    let handedOff = false;
    const next = async (fields, delay) => {
        if (!await nextExport(row, { ...state, ...fields, publishing: false }, delay ? Date.now() + delay * 1000 : undefined)) return;
        handedOff = true;
        await tasks.enqueue('exportGedcom', { chatId, panelId, step: step + 1, exportId: id, attempt }, delay ? { delay } : undefined);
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
        try { await api.editMessageText({ ...target, text: exportProgress('gedcom') + '.'.repeat(dots), reply_markup: markup(id) }); }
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
                await owned();
                await show('связей пока нет');
                return;
            }
            const result = await appendGedcom({ key, rows, chatId, hide: state.hide, cursor: state.cursor,
                deadline, beforeWrite: async () => { await owned(); await point(); }, owner: () => exportSqlOwner(row), journal });
            return await next({ cursor: result.cursor, phase: result.done ? 'publish' : 'build' });
        }
        try {
            await sendGedcomBuffer({ key, cursor: state.cursor, chatId, panelId, deadline, journal, beforeSend: async () => {
                if (!await save({ publishing: true })) throw new Error('GEDCOM export superseded');
            } });
            await save({ publishing: false, confirmed: true });
        } catch (error) {
            const retry = state.publishing && exportPublicationRetryAt(error);
            if (state.publishing && (error instanceof GedcomDeadline || !ambiguousExportPublication(error) && !retry)) await save({ publishing: false });
            if (!retry) throw error;
            journal.error('gedcom.publish.retry', error);
            await next({}, Math.max(1, Math.ceil((retry - Date.now()) / 1000)));
        }
    } catch (error) {
        journal.error(null, error);
        failure = error;
    } finally {
        if (!handedOff) {
            if (failure && !state.publishing && !missingWorkMessage(failure) && row.expires > Date.now()
                && (await readExportGate(chatId, id))?.progress === row.progress) {
                await showFailure(chatId, panelId, failure instanceof GedcomDeadline ? 'Не удалось продолжить выгрузку GEDCOM за 9 секунд.' : 'Не удалось выгрузить GEDCOM.')
                    .catch(err => journal.error('gedcom.panel', err));
            }
            await finishExport(row, journal, failure ? 'failed' : 'done', { deadline });
        }
    }
});
