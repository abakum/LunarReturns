import { api, db, tasks } from 'sdk';
import { eq } from 'sdk/db';
import { gedExportJob } from '../schema.js';
import { getSettings, missingWorkMessage } from '../lib/bot.js';
import { buildGedcom, captureGedcom, emptyButtons, exportKey, forgetGedcom, gedcomBudget, gedcomExpires,
    gedcomRetryAt, guardGedcom, publishGedcom, reapGedcom } from '../lib/gedcom-job.js';
import { withUpdateLog } from '../lib/update-log.js';

const read = key => db.select().from(gedExportJob).where(eq(gedExportJob.key, key)).get();
const change = async (job, state) => (await db.update(gedExportJob).set({ progress: JSON.stringify(state) })
    .where(eq(gedExportJob.key, job.key), eq(gedExportJob.progress, job.progress)).run()).rowsAffected === 1;
const remove = key => db.delete(gedExportJob).where(eq(gedExportJob.key, key)).run();
const markup = { inline_keyboard: [[{ text: '❌', callback_data: 'gedexport:stop' }]] };

export async function queueGedcomExport(message, journal) {
    const chatId = message.chat.id;
    const { message_id: panelId } = await api.sendMessage({ chat_id: chatId, text: '⏳', reply_markup: markup,
        ...(message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}),
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } });
    if (!(panelId > 0)) return;
    const key = exportKey(chatId, panelId);
    const state = { fromId: message.from?.id ?? 0, step: 0, phase: 'snapshot', status: 'queued' };
    try {
        await db.insert(gedExportJob).values({ key, progress: JSON.stringify(state), expires: gedcomExpires() }).run();
        await tasks.enqueue('exportGedcom', { chatId, panelId, step: 0 });
    } catch (error) {
        journal.error('gedcom.enqueue', error);
        const job = await read(key);
        if (job && (job.progress !== JSON.stringify(state) || !await change(job, { ...state, status: 'failed' }))) return;
        await api.editMessageText({ chat_id: chatId, message_id: panelId, text: 'Не удалось поставить выгрузку в очередь.', reply_markup: emptyButtons });
        await remove(key);
    }
}

export async function stopGedcomExport(chatId, panelId, user, answer, journal) {
    const key = exportKey(chatId, panelId);
    const job = await read(key);
    const state = JSON.parse(job?.progress ?? '{}');
    if (!job || !['queued', 'running', 'publishing'].includes(state.status) || job.expires <= Date.now()) return answer('Запрос устарел или недоступен');
    if (state.fromId !== user) return answer('Только инициатор операции');
    if (state.status === 'publishing' && Date.now() - state.sending < 30000) return answer('Файл уже отправляется');
    if (!await change(job, { ...state, status: 'cancelled' })) return answer('Запрос устарел или недоступен');
    await answer('Выгрузка отменена');
    try { await api.deleteMessage({ chat_id: chatId, message_id: panelId }); }
    catch (error) { if (!missingWorkMessage(error)) journal.error('gedcom.cancel.panel', error); }
    await forgetGedcom(key);
    await remove(key);
}

export default withUpdateLog('task', async ({ chatId, panelId, step }, _ctx, journal) => {
    const deadline = Date.now() + gedcomBudget;
    const guard = () => guardGedcom(deadline);
    const key = exportKey(chatId, panelId);
    let job = await read(key);
    let state = JSON.parse(job?.progress ?? '{}');
    if (!job || state.status !== 'queued' || state.step !== step || job.expires <= Date.now()) return;
    const save = async fields => {
        const next = { ...state, ...fields };
        if (!await change(job, next)) return false;
        state = next;
        job = { ...job, progress: JSON.stringify(state) };
        return true;
    };
    if (!await save({ status: 'running' })) return;
    journal.checkpoints(true);
    const target = { chat_id: chatId, message_id: panelId };
    const finish = async text => {
        if (!await save({ status: 'done' })) return;
        try { if (text) await api.editMessageText({ ...target, text, reply_markup: emptyButtons }); }
        catch (error) { if (!missingWorkMessage(error)) journal.error('gedcom.panel', error); }
        finally { await forgetGedcom(key); await remove(key); }
    };
    try {
        if (state.phase === 'snapshot') {
            await reapGedcom();
            const { hide } = await getSettings(chatId);
            guard();
            const summary = await captureGedcom({ key, chatId, owner: job, journal });
            if (!summary) return await finish('Идёт импорт древа. Повторите команду после завершения.');
            if (!summary.linked) return await finish('связей пока нет');
            if (summary.oversize) throw new Error('GEDCOM snapshot row exceeds size limit');
            if (!await save({ hide, phase: 'build' })) return;
        } else if (state.phase === 'build') {
            const blocks = await buildGedcom({ key, chatId, hide: state.hide, guard, journal });
            if (!await save({ phase: 'publish', blocks })) return;
        } else if (state.phase === 'publish') {
            await publishGedcom({ key, chatId, panelId, blocks: state.blocks, guard, journal, beforeSend: async () => {
                if (!await save({ status: 'publishing', sending: Date.now() })) throw new Error('GEDCOM export superseded');
            } });
            return await finish();
        } else throw new Error('Unknown GEDCOM export phase');
        if (!state.noDots && Date.now() - (state.lastDot ?? -Infinity) >= 5000 && Date.now() < deadline) {
            try {
                const dots = (state.dots ?? 0) + 1;
                if (!await save({ dots, lastDot: Date.now() })) return;
                await api.editMessageText({ ...target, text: '⏳' + '.'.repeat(dots), reply_markup: markup });
            } catch (error) {
                if (missingWorkMessage(error)) return await finish();
                journal.error('gedcom.progress', error);
                if (!await save({ noDots: true })) return;
            }
        }
        if (await save({ status: 'queued', step: step + 1 })) await tasks.enqueue('exportGedcom', { chatId, panelId, step: step + 1 });
    } catch (error) {
        journal.error(null, error);
        const retry = state.status === 'publishing' && gedcomRetryAt(error);
        await finish(missingWorkMessage(error) ? null : 'Не удалось выгрузить GEDCOM.' +
            (retry ? ` Повторите /gedcom через ${Math.ceil((retry - Date.now()) / 1000)} с.` : ' Подробности: /log.'));
    }
});
