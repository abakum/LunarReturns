import { db } from 'sdk';
import { eq } from 'sdk/db';
import { importTaskState } from '../schema.js';

const key = (chatId, panelId) => [eq(importTaskState.chatId, chatId), eq(importTaskState.panelId, panelId)];
export const importFormats = [2, 3];
export const importQueueGrace = 60000;
export const importRunLimit = 18000;
export const importTerminalRetention = 86400000;
export const importInterrupted = 'Импорт прерван. Прежнее древо сохранено.';
export const importUnconfirmed = 'Импорт прерван, очистку подтвердить не удалось. Загрузите исходный файл заново.';
export const importCleaned = 'Импорт прерван. Древо очищено. Загрузите исходный файл заново.';
export const importWritten = 'Запись древа завершилась. Доставку итогового отчёта подтвердить не удалось.';
const working = ['queued', 'preparing', 'applying'];
const active = progress => (progress.v === 1 || importFormats.includes(progress.v))
    && Date.now() - Math.max(progress.started ?? 0, progress.reserveRetryAt ?? 0) < 60000;
export const importNeedsRecovery = progress => progress.replacement || ['clear', 'write'].includes(progress.phase);

export function importQueued(progress, input, notBefore = 0) {
    return { ...progress, watchdog: 1, input, threadId: input.threadId ?? 0, messageId: input.panelId,
        text: progress.mutated || progress.replacement ? importUnconfirmed : importInterrupted,
        notBefore, deadline: Math.max(Date.now(), notBefore) + importQueueGrace, retainUntil: undefined };
}

// The same SQL statement must check the owner, including requests that arrive after an isolate dies.
export function importOwner(job) {
    const { attempt, step } = JSON.parse(job.progress);
    return { sql: `EXISTS (SELECT 1 FROM import_task_state WHERE chat_id=:ownerChat AND panel_id=:ownerPanel
        AND status=:ownerStatus AND json_extract(progress,'$.attempt')=:ownerAttempt AND json_extract(progress,'$.step')=:ownerStep)`,
    args: { ':ownerChat': job.chatId, ':ownerPanel': job.panelId, ':ownerStatus': job.status,
        ':ownerAttempt': attempt, ':ownerStep': step } };
}

export function logImportWriteEnd(journal, status, progress) {
    const event = status !== 'done' && importNeedsRecovery(progress) ? 'retained' : 'clear';
    journal.step(`tree.WO.${event} operation=import attempt=${progress.attempt ?? 0} status=${status}`);
}

export const importTaskStatus = (chatId, panelId) => db.select({ status: importTaskState.status, fromId: importTaskState.fromId, progress: importTaskState.progress }).from(importTaskState)
    .where(...key(chatId, panelId)).get();

export async function startImportTask(chatId, panelId, fromId, source, input) {
    const current = await db.select().from(importTaskState).where(eq(importTaskState.chatId, chatId)).get();
    const previous = JSON.parse(current?.progress ?? '{}');
    const running = working.includes(current?.status);
    const fresh = active(previous);
    const replacement = current?.status === 'needs_replacement' || current?.status === 'cleanup_pending' && previous.deadline <= Date.now();
    // Old deployments could leave an applying row without any continuation state.
    if (current && (current.panelId >= panelId || !replacement && (current.status === 'cleanup_pending'
        || running && (previous.watchdog === 1 || fresh) || previous.attempt && (previous.pending || previous.clearing)))) return false;
    const attempt = Math.max(Number.isSafeInteger(previous.attempt) ? previous.attempt + 1 : 1, Date.now());
    const previousCleanup = previous.previousCleanup ?? [];
    if (previous.watchdog === 1 && (replacement || previous.reserveClean === false || previous.notice?.panels?.length)) {
        previousCleanup.unshift({ panelId: current.panelId, attempt: previous.attempt,
            panels: previous.notice?.panels ?? previous.panels ?? [previous.messageId, previous.backupPanel].filter(id => id > 0) });
    }
    const progress = JSON.stringify(importQueued({ v: 3, attempt, step: 0, started: Date.now(), source,
        ...(previousCleanup.length ? { previousCleanup } : {}),
        ...(replacement ? { replacement: true, backup: previous.backup } : {}) }, { ...input, attempt }));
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
    if (['cleanup_pending', 'needs_replacement'].includes(job.status) || progress.watchdog === 1 && working.includes(job.status)) return true;
    // A timed-out writer can still resume from its cursor. No edits until it is resumed or replaced.
    if (['failed', 'cancelled'].includes(job.status)) return importNeedsRecovery(progress);
    return active(progress) || importFormats.includes(progress.v) && importNeedsRecovery(progress);
}

export async function stopPanelImport(job, state) {
    if (state.phase === 'report') return 'stale';
    if (job.status === 'queued') return await advanceImportTask(job, state.replacement ? 'needs_replacement' : 'cancelled',
        { ...state, ...(state.replacement ? { input: null, pending: null } : {}) }) ? 'cancelled' : 'stale';
    if (!['preparing', 'applying'].includes(job.status)) return 'stale';
    if (!state.watchdog && !active(state) && !state.pending && !state.clearing) {
        if (await advanceImportTask(job, 'cancelled', state)) return 'cancelled';
        return 'stale';
    }
    if (state.stop) return 'requested';
    return await advanceImportTask(job, job.status, { ...state, stop: true }) ? 'requested' : 'stale';
}

export async function advanceImportTask(job, status, progress) {
    if (progress.watchdog === 1 && progress.retainUntil == null && ['closed', 'done', 'failed', 'cancelled'].includes(status))
        progress = { ...progress, retainUntil: Date.now() + importTerminalRetention };
    if (progress.watchdog === 1 && ['closed', 'done'].includes(status))
        progress = { ...progress, input: null, source: null, pending: null };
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

export const canResumePanelImport = state => !state.replacement && !state.clearing && (state.phase === 'write' || Boolean(state.input && state.step > 0
    && !(state.stop && !state.cleared)));
export function importRecoveryMarkup(panelId, state) {
    if (state.replacement || state.clearing) return { inline_keyboard: [] };
    const buttons = state.pending ? [] : importActionMarkup(panelId, state.attempt).inline_keyboard[0];
    if (!state.invalid && canResumePanelImport(state)) buttons.push({ text: 'Продолжить', callback_data: `job:resume:${panelId}:${state.attempt}` });
    return { inline_keyboard: buttons.length ? [buttons] : [] };
}
