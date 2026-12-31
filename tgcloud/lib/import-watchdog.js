import { api, db } from 'sdk';
import { guardGedcom, reserveBufferKey } from './gedcom-job.js';
import { advanceImportTask, importCleaned, importInterrupted, importOwner, importRunLimit, importTerminalRetention,
    importUnconfirmed, importWritten } from './import-task-state.js';
import { appendRuntimeLog } from './runtime-journal.js';

const limit = 8;
const maxAttempts = 3;
const now = () => Date.now();
const columns = 'chat_id AS chatId, panel_id AS panelId, status, progress';
const deadlineJson = "json_extract(progress,'$.deadline')";
const tracked = "json_valid(progress) AND json_extract(progress,'$.watchdog')=1";
export const importStopped = Symbol('import stopped');
const definitiveMissing = error => error?.code === 400 && /not (?:modified|found)|message to (?:edit|delete)|message can.t be edited/i
    .test(error.description ?? error.message ?? '');

async function save(job, status, state) {
    if (!await advanceImportTask(job, status, state)) return false;
    job.status = status;
    job.progress = JSON.stringify(state);
    return true;
}

export async function clearOwnedImportTree(job, deadline, journal) {
    const { sql, args } = importOwner(job);
    const tables = ['focus_view', 'edges', 'chil', 'fam', 'indi'];
    const scope = table => `chat_id=:chat${table === 'focus_view' ? " AND substr(pkey,1,10)='dateless:[' AND substr(pkey,-1)=']'" : ''}`;
    await journal.checkpoint?.('import.clear.start');
    for (const table of tables) {
        guardGedcom(deadline);
        await db.run(`DELETE FROM ${table} WHERE ${scope(table)} AND ${sql}`, { ...args, ':chat': job.chatId });
    }
    guardGedcom(deadline);
    const [verified] = await db.all(`SELECT (${sql}) AS owned, (${tables.map(table =>
        `EXISTS (SELECT 1 FROM ${table} WHERE ${scope(table)})`).join(' OR ')}) AS remaining`, { ...args, ':chat': job.chatId });
    if (!verified?.owned) throw importStopped;
    if (verified.remaining) throw new Error('Import cleanup not confirmed');
    await journal.checkpoint?.('import.clear.done');
}

export async function finishInterruptedImport(job, outcome, text, journal, deadline = now() + 1800) {
    const state = JSON.parse(job.progress);
    if (!await save(job, 'cleanup_pending', { ...state, watchdog: 1, messageId: state.messageId ?? job.panelId,
        threadId: state.threadId ?? state.input?.threadId, outcome, failureText: text, deadline: now() + importRunLimit })) return false;
    if (now() < deadline) await recover(job, deadline, journal);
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

async function notify(job, state, deadline, journal, fromWatchdog) {
    const notice = state.notice;
    if (!notice || notice.status !== 'pending' || notice.at > now()) return;
    const change = updates => save(job, job.status, { ...state, notice: { ...notice, ...updates } });
    while (notice.panels.length && now() < deadline) {
        const messageId = notice.panels[0];
        try {
            if (messageId === state.messageId && state.outcome && !fromWatchdog) {
                try { await api.editMessageText({ chat_id: job.chatId, message_id: messageId, text: state.text, reply_markup: { inline_keyboard: [] } }); }
                catch (error) {
                    if (error?.code !== 400 || !/not modified/i.test(error.description ?? error.message ?? '')) throw error;
                }
                notice.panelResult = true;
            } else if (messageId === state.backupPanel && !state.reserveSending && !state.backup) {
                await api.deleteMessage({ chat_id: job.chatId, message_id: messageId });
            } else await api.editMessageReplyMarkup({ chat_id: job.chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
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
    if (notice.panelResult && !fromWatchdog) { await change({ status: 'sent' }); return; }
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

async function recover(job, deadline, journal, fromWatchdog = false) {
    let state = JSON.parse(job.progress);
    if (job.status === 'cleanup_pending' || ['queued', 'preparing', 'applying', 'failed', 'cancelled'].includes(job.status) && !state.notice) {
        const recovered = job.status === 'cleanup_pending';
        const phase = state.phase ?? 'prepare';
        const step = state.step;
        const destructive = phase !== 'report' && Boolean(state.mutated || state.cleared || state.clearing || state.phase === 'write');
        const tries = (state.cleanupTries ?? 0) + 1;
        const panels = state.panels ?? [...new Set([state.backupPanel, state.messageId,
            ...(state.previousCleanup ?? []).flatMap(item => item.panels)].filter(id => id > 0))];
        state = { ...state, panels, step: step + 1, cleanupTries: tries, deadline: now() + importRunLimit };
        if (!await save(job, 'cleanup_pending', state)) return;
        const reason = recovered ? tries === 1 ? state.outcome ?? 'retry' : 'retry' : 'expired';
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
        const status = phase === 'report' ? 'done' : !confirmed && (destructive || state.replacement) ? 'needs_replacement' : state.outcome ?? 'failed';
        const text = phase === 'report' ? importWritten : confirmed ? importCleaned : destructive || state.replacement ? importUnconfirmed
            : state.failureText ? `${state.failureText}${state.failureText.includes('Прежнее древо цело.') ? '' : ' Прежнее древо цело.'} Для новой попытки перешлите файл.`
                : `${importInterrupted} Для новой попытки перешлите файл.`;
        const { sql, args } = importOwner(job);
        // Do not leave the original confirmation usable after the tombstone expires.
        await db.run(`DELETE FROM ged_import_panel WHERE chat_id=:ownerChat AND panel_id=:ownerPanel AND ${sql}`, args);
        state = { ...state, text, retainUntil: now() + importTerminalRetention, input: null, source: null, pending: null, clearing: false,
            ...(['failed', 'cancelled'].includes(status) ? { phase: 'aborted', replacement: false, mutated: false } : {}),
            reserveClean, notice: { status: 'pending', at: now(), panels } };
        if (!await save(job, status, state)) return;
        journal.step(`tree.WO.${status === 'needs_replacement' ? 'retained' : 'clear'} operation=import attempt=${state.attempt ?? 0} status=${status}`);
        await log(status);
    }
    if (state.notice?.status === 'sending' && state.notice.at <= now()) {
        await save(job, job.status, { ...state, notice: { ...state.notice, status: 'unknown' } });
        return;
    }
    await notify(job, state, deadline, journal, fromWatchdog);
}

export async function sweepImportWatchdog(journal, deadline) {
    const rows = await db.all(`SELECT ${columns} FROM import_task_state WHERE ${tracked} AND (
        status IN ('queued','preparing','applying','cleanup_pending') AND ${deadlineJson}<=:now
        OR status IN ('failed','cancelled') AND json_extract(progress,'$.input') IS NOT NULL
            AND COALESCE(${deadlineJson}, json_extract(progress,'$.started')+60000, 0)<=:now
        OR json_extract(progress,'$.notice.status') IN ('pending','sending') AND json_extract(progress,'$.notice.at')<=:now
    ) ORDER BY COALESCE(json_extract(progress,'$.notice.at'),${deadlineJson}),chat_id LIMIT ${limit}`, { ':now': now() });
    for (const row of rows) {
        if (now() >= deadline) return;
        try { await recover(row, deadline, journal, true); }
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
