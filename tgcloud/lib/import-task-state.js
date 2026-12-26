import { db } from 'sdk';
import { eq } from 'sdk/db';
import { importTaskState } from '../schema.js';

const key = (chatId, panelId) => [eq(importTaskState.chatId, chatId), eq(importTaskState.panelId, panelId)];
export const importFormats = [2, 3];
const active = progress => (progress.v === 1 || importFormats.includes(progress.v))
    && Date.now() - Math.max(progress.started ?? 0, progress.reserveRetryAt ?? 0) < 60000;
export const importNeedsRecovery = progress => ['clear', 'write'].includes(progress.phase);

export function logImportWriteEnd(journal, status, progress) {
    const event = status !== 'done' && importNeedsRecovery(progress) ? 'retained' : 'clear';
    journal.step(`tree.WO.${event} operation=import attempt=${progress.attempt ?? 0} status=${status}`);
}

export const importTaskStatus = (chatId, panelId) => db.select({ status: importTaskState.status, fromId: importTaskState.fromId, progress: importTaskState.progress }).from(importTaskState)
    .where(...key(chatId, panelId)).get();

export async function startImportTask(chatId, panelId, fromId, source, input) {
    const current = await db.select().from(importTaskState).where(eq(importTaskState.chatId, chatId)).get();
    const previous = JSON.parse(current?.progress ?? '{}');
    const running = ['queued', 'preparing', 'applying'].includes(current?.status);
    const fresh = active(previous);
    // Old deployments could leave an applying row without any continuation state.
    if (current && (current.panelId >= panelId || running && fresh || previous.attempt && (previous.pending || previous.clearing))) return false;
    const attempt = Math.max(Number.isSafeInteger(previous.attempt) ? previous.attempt + 1 : 1, Date.now());
    const progress = JSON.stringify({ v: 3, attempt, step: 0, started: Date.now(), source, input: { ...input, attempt } });
    const result = current
        ? await db.update(importTaskState).set({ panelId, fromId, status: 'queued', progress })
            .where(...key(chatId, current.panelId), eq(importTaskState.status, current.status), eq(importTaskState.progress, current.progress)).run()
        : await db.insert(importTaskState).values({ chatId, panelId, fromId, status: 'queued', progress })
            .onConflictDoNothing({ target: importTaskState.chatId }).run();
    return result.rowsAffected === 1 ? attempt : false;
}

export const readImportTask = (chatId, panelId) => db.select().from(importTaskState).where(...key(chatId, panelId)).get();

export async function importBlocksEdit(chatId) {
    const job = await db.select().from(importTaskState).where(eq(importTaskState.chatId, chatId)).get();
    if (!job || ['closed', 'done'].includes(job.status)) return false;
    const progress = JSON.parse(job.progress);
    // A timed-out writer can still resume from its cursor. No edits until it is resumed or replaced.
    if (['failed', 'cancelled'].includes(job.status)) return importNeedsRecovery(progress);
    return active(progress) || importFormats.includes(progress.v) && importNeedsRecovery(progress);
}

export async function stopPanelImport(job, state) {
    if (state.phase === 'report') return 'stale';
    if (job.status === 'queued') return await advanceImportTask(job, 'cancelled', state) ? 'cancelled' : 'stale';
    if (!['preparing', 'applying'].includes(job.status)) return 'stale';
    if (!active(state) && !state.pending && !state.clearing) {
        if (await advanceImportTask(job, 'cancelled', state)) return 'cancelled';
        return 'stale';
    }
    if (state.stop) return 'requested';
    return await advanceImportTask(job, job.status, { ...state, stop: true }) ? 'requested' : 'stale';
}

export async function advanceImportTask(job, status, progress) {
    const result = await db.update(importTaskState).set({ status, progress: JSON.stringify(progress) })
        .where(...key(job.chatId, job.panelId), eq(importTaskState.status, job.status), eq(importTaskState.progress, job.progress)).run();
    return result.rowsAffected === 1;
}

export async function cancelImportTask(chatId, panelId) {
    const job = await readImportTask(chatId, panelId);
    if (!job) return false;
    const progress = JSON.parse(job.progress ?? '{}');
    if (!['queued', 'preparing'].includes(job.status) || ['write', 'report'].includes(progress.phase)) return false;
    return advanceImportTask(job, 'cancelled', progress);
}

export async function setImportTaskStatus(chatId, panelId, from, status) {
    const result = await db.update(importTaskState).set({ status }).where(...key(chatId, panelId), eq(importTaskState.status, from)).run();
    return result.rowsAffected === 1;
}

export async function releaseImportTask(chatId, panelId, status) {
    await db.delete(importTaskState).where(...key(chatId, panelId), eq(importTaskState.status, status)).run();
}

export const importProgressText = '🧬 Идёт замена древа ⏳';
export const importActionMarkup = (panelId, attempt, running = false) => running ? { inline_keyboard: [[{ text: '❌', callback_data: `job:stop:${panelId}:${attempt}` }]] }
    : { inline_keyboard: [[{ text: 'Нет', callback_data: `job:no:${panelId}:${attempt}` }, { text: 'Да', callback_data: `job:yes:${panelId}:${attempt}` }]] };

export const canResumePanelImport = state => !state.clearing && (state.phase === 'write' || Boolean(state.input && state.step > 0
    && !(state.stop && !state.cleared)));
export function importRecoveryMarkup(panelId, state) {
    if (state.clearing) return { inline_keyboard: [] };
    const buttons = state.pending ? [] : importActionMarkup(panelId, state.attempt).inline_keyboard[0];
    if (!state.invalid && canResumePanelImport(state)) buttons.push({ text: 'Продолжить', callback_data: `job:resume:${panelId}:${state.attempt}` });
    return { inline_keyboard: buttons.length ? [buttons] : [] };
}
