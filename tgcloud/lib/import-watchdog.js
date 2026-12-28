import { api, db } from 'sdk';
import { clearOwnedImportTree } from './import-continuation.js';
import { reserveBufferKey } from './gedcom-job.js';
import { advanceImportTask, importCleaned, importInterrupted, importOwner, importRunLimit, importTerminalRetention,
    importUnconfirmed, importWritten } from './import-task-state.js';
import { appendRuntimeLog } from './runtime-journal.js';

const limit = 8;
const maxAttempts = 3;
const now = () => Date.now();
const columns = 'chat_id AS chatId, panel_id AS panelId, status, progress';
const deadlineJson = "json_extract(progress,'$.deadline')";
const tracked = "json_valid(progress) AND json_extract(progress,'$.watchdog')=1";
const definitiveMissing = error => error?.code === 400 && /not (?:modified|found)|message to edit|message can.t be edited/i
    .test(error.description ?? error.message ?? '');

async function save(job, status, state) {
    if (!await advanceImportTask(job, status, state)) return false;
    job.status = status;
    job.progress = JSON.stringify(state);
    return true;
}

async function cleanReserve(job, state, deadline) {
    const { sql, args } = importOwner(job);
    const keys = [reserveBufferKey(job.chatId, job.panelId, state.attempt)];
    for (const item of state.previousCleanup ?? []) keys.push(reserveBufferKey(job.chatId, item.panelId, item.attempt));
    for (const key of keys) {
        // Limit each deletion, then let a later tick finish exceptionally large buffers.
        if (now() >= deadline) return false;
        const result = await db.run(`DELETE FROM ged_export_part WHERE rowid IN (
            SELECT rowid FROM ged_export_part WHERE job_key=:key LIMIT 64
        ) AND ${sql}`, { ...args, ':key': key });
        if (result.rowsAffected === 64) return false;
    }
    return true;
}

function retryAt(error, fallback) {
    return now() + (error?.code === 429 ? Math.max(1, Number(error.parameters?.retry_after) || 0) * 1000 : fallback);
}

async function notify(job, state, deadline, journal) {
    const notice = state.notice;
    if (!notice || notice.status !== 'pending' || notice.at > now()) return;
    const change = updates => save(job, job.status, { ...state, notice: { ...notice, ...updates } });
    while (notice.panels.length && now() < deadline) {
        try {
            await api.editMessageReplyMarkup({ chat_id: job.chatId, message_id: notice.panels[0], reply_markup: { inline_keyboard: [] } });
        } catch (error) {
            if (!definitiveMissing(error)) {
                journal.error('watchdog.import.markup', error);
                if ((notice.markupTries ?? 0) < maxAttempts - 1) {
                    await change({ at: retryAt(error, 30000), markupTries: (notice.markupTries ?? 0) + 1 });
                    return;
                }
            }
        }
        notice.panels = notice.panels.slice(1);
        notice.markupTries = 0;
        if (!await change({})) return;
    }
    if (now() >= deadline) return;
    // Mark before sending. A hard termination after this point is indistinguishable from delivery.
    if (!await change({ status: 'sending', at: now() + importRunLimit })) return;
    const { messageId, threadId, text } = state;
    let outcome;
    try {
        const sent = await api.sendMessage({ chat_id: job.chatId, text,
            ...(threadId > 0 ? { message_thread_id: threadId } : {}),
            ...(messageId > 0 ? { reply_parameters: { message_id: messageId, allow_sending_without_reply: true } } : {}) });
        outcome = { status: sent?.message_id > 0 ? 'sent' : 'unknown' };
    } catch (error) {
        journal.error('watchdog.import.notice', error);
        const tries = (notice.sendTries ?? 0) + 1;
        outcome = error?.code === 429 && tries < maxAttempts ? { status: 'pending', sendTries: tries, at: retryAt(error, 30000) }
            : { status: error?.code === 429 || error?.code === 400 || error?.code === 403 ? 'failed' : 'unknown' };
    }
    await change(outcome);
}

async function recover(job, deadline, journal) {
    let state = JSON.parse(job.progress);
    if (job.status === 'cleanup_pending' || ['queued', 'preparing', 'applying'].includes(job.status)) {
        const recovered = job.status === 'cleanup_pending';
        const phase = state.phase ?? 'prepare';
        const step = state.step;
        const destructive = phase !== 'report' && Boolean(state.mutated || state.replacement);
        const tries = (state.cleanupTries ?? 0) + 1;
        const panels = state.panels ?? [...new Set([state.messageId, state.backupPanel,
            ...(state.previousCleanup ?? []).flatMap(item => item.panels)].filter(id => id > 0))];
        state = { ...state, panels, step: step + 1, cleanupTries: tries, deadline: now() + importRunLimit };
        if (!await save(job, 'cleanup_pending', state)) return;
        const reason = recovered ? 'retry' : 'expired';
        const log = async result => {
            const line = `watchdog.import reason=${reason} phase=${phase} step=${step} result=${result}`;
            journal.step(line);
            try { await appendRuntimeLog(job.chatId, `${line}\n`); }
            catch (error) { journal.error('watchdog.import.log', error); }
        };
        let confirmed = false, reserveClean = false;
        try {
            if (destructive && tries <= maxAttempts) {
                await clearOwnedImportTree(job, deadline, journal);
                confirmed = true;
            }
            reserveClean = await cleanReserve(job, state, deadline);
        } catch (error) { journal.error('watchdog.import.cleanup', error); }
        if (destructive && !confirmed && tries < maxAttempts) {
            await log('retry');
            return;
        }
        const status = phase === 'report' ? 'done' : destructive && !confirmed ? 'needs_replacement' : 'failed';
        const text = phase === 'report' ? importWritten : confirmed ? importCleaned : destructive ? importUnconfirmed : importInterrupted;
        const { sql, args } = importOwner(job);
        // Do not leave the original confirmation usable after the tombstone expires.
        await db.run(`DELETE FROM ged_import_panel WHERE chat_id=:ownerChat AND panel_id=:ownerPanel AND ${sql}`, args);
        state = { ...state, text, retainUntil: now() + importTerminalRetention, input: null, source: null, pending: null, clearing: false,
            ...(status === 'failed' ? { phase: 'aborted', replacement: false, mutated: false } : {}),
            reserveClean, notice: { status: 'pending', at: now(), panels } };
        if (!await save(job, status, state)) return;
        await log(status);
    }
    if (state.notice?.status === 'sending' && state.notice.at <= now()) {
        await save(job, job.status, { ...state, notice: { ...state.notice, status: 'unknown' } });
        return;
    }
    await notify(job, state, deadline, journal);
}

export async function sweepImportWatchdog(journal, deadline) {
    const rows = await db.all(`SELECT ${columns} FROM import_task_state WHERE ${tracked} AND (
        status IN ('queued','preparing','applying','cleanup_pending') AND ${deadlineJson}<=:now
        OR json_extract(progress,'$.notice.status') IN ('pending','sending') AND json_extract(progress,'$.notice.at')<=:now
    ) ORDER BY COALESCE(json_extract(progress,'$.notice.at'),${deadlineJson}),chat_id LIMIT ${limit}`, { ':now': now() });
    for (const row of rows) {
        if (now() >= deadline) return;
        try { await recover(row, deadline, journal); }
        catch (error) { journal.error('watchdog.import.row', error); }
    }
    if (now() >= deadline) return;
    const reap = await db.all(`SELECT ${columns} FROM import_task_state WHERE ${tracked}
        AND status IN ('done','cancelled','failed','closed','needs_replacement')
        AND COALESCE(json_extract(progress,'$.notice.status'),'') NOT IN ('pending','sending')
        AND (json_extract(progress,'$.reserveClean')=0 OR status<>'needs_replacement'
            AND (status IN ('done','closed') OR json_extract(progress,'$.input') IS NULL)
            AND json_extract(progress,'$.retainUntil')<=:now)
        ORDER BY chat_id LIMIT ${limit}`, { ':now': now() });
    for (const row of reap) {
        if (now() >= deadline) return;
        try {
            const state = JSON.parse(row.progress);
            if (!await cleanReserve(row, state, deadline)) continue;
            if (row.status !== 'needs_replacement' && state.retainUntil <= now() && (['done', 'closed'].includes(row.status) || !state.input)) {
                await db.run('DELETE FROM import_task_state WHERE chat_id=:chat AND panel_id=:panel AND status=:status AND progress=:progress',
                    { ':chat': row.chatId, ':panel': row.panelId, ':status': row.status, ':progress': row.progress });
            } else if (!state.reserveClean) await save(row, row.status, { ...state, reserveClean: true });
        } catch (error) { journal.error('watchdog.import.reap', error); }
    }
}
