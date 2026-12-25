import { db } from 'sdk';
import { eq } from 'sdk/db';
import { importTaskPart, importTaskState } from '../schema.js';

const key = (chatId, panelId) => [eq(importTaskState.chatId, chatId), eq(importTaskState.panelId, panelId)];
export const importFormats = [2, 3];
const active = progress => (progress.v === 1 || importFormats.includes(progress.v)) && Date.now() - (progress.started ?? 0) < 60000;
const destructive = progress => ['clear', 'write', 'report'].includes(progress.phase);

export const importTaskStatus = (chatId, panelId) => db.select({ status: importTaskState.status, fromId: importTaskState.fromId, progress: importTaskState.progress }).from(importTaskState)
    .where(...key(chatId, panelId)).get();

export async function startImportTask(chatId, panelId, fromId, source) {
    const current = await db.select().from(importTaskState).where(eq(importTaskState.chatId, chatId)).get();
    const previous = JSON.parse(current?.progress ?? '{}');
    const running = ['preparing', 'applying'].includes(current?.status)
        || current?.status === 'queued' && destructive(previous);
    const fresh = active(previous);
    // Old deployments could leave an applying row without any continuation state.
    if (current && (current.panelId >= panelId || running && fresh)) return false;
    const progress = JSON.stringify({ v: 3, step: 0, started: Date.now(), source });
    const result = current
        ? await db.update(importTaskState).set({ panelId, fromId, status: 'queued', progress })
            .where(...key(chatId, current.panelId), eq(importTaskState.status, current.status), eq(importTaskState.progress, current.progress)).run()
        : await db.insert(importTaskState).values({ chatId, panelId, fromId, status: 'queued', progress })
            .onConflictDoNothing({ target: importTaskState.chatId }).run();
    if (result.rowsAffected === 1 && current) {
        try { await clearImportParts(chatId, current.panelId); }
        catch { console.error('Could not clean superseded import parts'); }
    }
    return result.rowsAffected === 1;
}

export const readImportTask = (chatId, panelId) => db.select().from(importTaskState).where(...key(chatId, panelId)).get();

export async function bindImportNotice(chatId, panelId, noticeId) {
    const job = await readImportTask(chatId, panelId);
    if (!job || job.status !== 'queued') return false;
    const progress = JSON.parse(job.progress);
    if (!importFormats.includes(progress.v) || progress.step !== 0 || progress.noticeId !== undefined) return false;
    return advanceImportTask(job, 'queued', { ...progress, noticeId });
}

export async function importBlocksEdit(chatId) {
    const job = await db.select().from(importTaskState).where(eq(importTaskState.chatId, chatId)).get();
    if (!job || job.status === 'cancelled') return false;
    const progress = JSON.parse(job.progress);
    // A timed-out writer can still resume from its cursor. No edits until it is resumed or replaced.
    return active(progress) || importFormats.includes(progress.v) && destructive(progress);
}

export async function recoverableImport(chatId) {
    const job = await db.select().from(importTaskState).where(eq(importTaskState.chatId, chatId)).get();
    if (!job) return;
    const state = JSON.parse(job.progress);
    if (importFormats.includes(state.v) && state.input && (job.status === 'queued' && state.step > 0
        || job.status === 'applying' && state.phase === 'write' && !active(state))) return { job, state };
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
    if (!await advanceImportTask(job, 'cancelled', progress)) return false;
    if (job.status === 'queued') {
        try { await clearImportParts(chatId, panelId); }
        catch { console.error('Could not clean cancelled import parts'); }
    }
    return true;
}

export const clearImportParts = (chatId, panelId) => db.delete(importTaskPart)
    .where(eq(importTaskPart.chatId, chatId), eq(importTaskPart.panelId, panelId)).run();

export async function setImportTaskStatus(chatId, panelId, from, status) {
    const result = await db.update(importTaskState).set({ status }).where(...key(chatId, panelId), eq(importTaskState.status, from)).run();
    return result.rowsAffected === 1;
}

export async function releaseImportTask(chatId, panelId, status) {
    await db.delete(importTaskState).where(...key(chatId, panelId), eq(importTaskState.status, status)).run();
}

export const importStopMarkup = panelId => ({ inline_keyboard: [[{ text: '❌', callback_data: `import:stop:${panelId}` }]] });
