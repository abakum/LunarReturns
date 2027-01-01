import { api, db } from 'sdk';
import { acquireExportGate, readExportGate } from './chat-gate.js';
import { emptyButtons, gedcomBudget } from './gedcom-job.js';
import { appendRuntimeLog } from './runtime-journal.js';

const interrupted = 'Выгрузка прервана. Повторите команду';
const unconfirmed = 'Не удалось подтвердить публикацию результата выгрузки. Проверьте сообщения чата перед повтором.';
const runningMs = 18000, queueMs = 60000, retentionMs = 86400000;
const token = () => `${Date.now().toString(36)}x${Math.random().toString(36).slice(2)}`;
const available = row => row && row.expires > Date.now();
export const exportState = row => JSON.parse(row?.progress ?? '{}');
export const exportPartPrefix = state => `export:${state.chatId}:${state.id}:${state.attempt}:`;
export const ownsExport = (state, id, step, attempt, lifecycle) => state.exportWatchdog === 1 && state.id === id &&
    state.step === step && state.attempt === attempt && state.lifecycle === lifecycle;

export async function createExport(chatId, id, state) {
    const notBefore = Date.now();
    return acquireExportGate(chatId, id, { ...state, exportWatchdog: 1, chatId, id, attempt: token(), step: 0,
        lifecycle: 'queued', notBefore, text: state.text ?? interrupted }, notBefore + queueMs);
}

export async function changeExport(row, state, expires = row.expires, active = true) {
    const next = { ...row, progress: JSON.stringify(state), expires };
    const result = await db.run(`UPDATE ged_export_job SET progress=:next,expires=:expires WHERE job_key=:key
        AND progress=:progress AND expires=:prior${active ? ' AND expires>:now' : ''}`,
    { ':next': next.progress, ':expires': expires, ':key': row.key, ':progress': row.progress, ':prior': row.expires,
        ...(active ? { ':now': Date.now() } : {}) });
    return result.rowsAffected === 1 ? next : null;
}

export async function claimExport(chatId, id, step, attempt, kind, panelId) {
    const row = await readExportGate(chatId, id);
    const state = exportState(row);
    const now = Date.now();
    if (!available(row) || !ownsExport(state, id, step, attempt, 'queued') || state.status !== kind || state.notBefore > now ||
        (kind === 'export' && state.panelId !== panelId)) return null;
    return changeExport(row, { ...state, lifecycle: 'running' }, now + runningMs);
}

export function nextExport(row, state, notBefore = 0) {
    return changeExport(row, { ...state, lifecycle: 'queued', step: state.step + 1, notBefore }, Math.max(Date.now(), notBefore) + queueMs);
}

export function wakeExport(row, state) {
    const notBefore = Date.now();
    return changeExport(row, { ...state, notBefore }, notBefore + queueMs);
}

export const exportSqlOwner = row => ({ sql: `EXISTS (SELECT 1 FROM ged_export_job WHERE job_key=:ownerKey
    AND progress=:ownerProgress AND expires=:ownerExpires AND expires>:ownerNow)`, args: {
    ':ownerKey': row.key, ':ownerProgress': row.progress, ':ownerExpires': row.expires, ':ownerNow': Date.now(),
} });

const missing = error => error?.code === 400 && /message (?:to edit )?not found|message is not modified/i.test(error.description ?? error.message ?? '');
const waitAfter = error => Date.now() + Math.max(1000, Math.ceil(Number(error?.parameters?.retry_after) || 10) * 1000);

export async function finishExport(row, journal, finalStatus, { text, expired = false, deadline = Date.now() + gedcomBudget } = {}) {
    const state = exportState(row);
    if (!['queued', 'running'].includes(state.lifecycle)) return null;
    const files = Object.values(state.files ?? {});
    if (['sending', 'unconfirmed'].includes(state.textPublication) || state.publishing || files.some(file => ['publishing', 'unconfirmed'].includes(file.phase))) {
        text = state.status === 'today' ? 'Не удалось подтвердить отправку сводки /today. Проверьте сообщения чата перед повтором.' : unconfirmed;
        if (finalStatus === 'done') finalStatus = 'failed';
    }
    if (expired && !text && (state.confirmed || state.textPublication === 'done' && !files.length ||
        state.phase === 'publish' && files.some(file => file.confirmed) && files.every(file => ['done', 'cancelled'].includes(file.phase)))) {
        text = state.status === 'today' ? 'Сводка /today опубликована.' : 'Выгрузка опубликована.';
        finalStatus = 'done';
    }
    const panelIds = [state.panelId, state.parent, ...files.map(file => file.panel)].filter(Number.isSafeInteger);
    const panels = state.origin ? [] : [...new Set([state.confirmed ? null : state.panelId, state.parent,
        ...files.filter(file => file.phase !== 'done' || !file.confirmed).map(file => file.panel)].filter(Number.isSafeInteger))];
    const { chatId, id, step, attempt, threadId, status, exportWatchdog, retiredSource } = state;
    const started = expired || deadline <= Date.now() ? 0 : Date.now() + runningMs;
    const stage = state.postRelay && (state.relayStage ?? (state.phase === 'publish' ? state.viewer?.format : state.viewer?.stage) ?? 'build');
    const relayNotice = stage && `Этап: ${stage}.`;
    const fallback = state.text === interrupted && state.format ? `Выгрузка ${state.format.toUpperCase()} прервана. Повторите команду.` : state.text ?? interrupted;
    const notice = expired ? text ?? fallback : state.postRelay && finalStatus !== 'cancelled' ? state.relayError && (text ?? state.relayError) : state.origin ? undefined : text;
    const claimed = await changeExport(row, { chatId, id, step, attempt, threadId, status, exportWatchdog, retiredSource,
        lifecycle: 'cleanup_pending', finalStatus, panels,
        // Reply without editing the source; it can already belong to a newer attempt.
        replyTo: state.origin ? state.source : panels[0] ?? panelIds[0] ?? state.resultPanel ?? state.source,
        text: notice && relayNotice ? `${notice} ${relayNotice}` : notice,
        ...((expired || state.postRelay && notice) && { expiredNotice: true }),
        ...(started && { cleanupLease: started }) }, 0, !expired);
    if (!claimed) return null;
    const line = `tree.RO.clear operation=${status === 'export' ? 'gedcom' : status === 'today' ? 'today' : 'export-files'} id=${id}${expired ? ` watchdog=${state.lifecycle} step=${step}` : ''}`;
    journal.step(line);
    if (expired) await appendRuntimeLog(chatId, `${line}\n`).catch(error => journal.error('export.watchdog.log', error));
    if (started) await serviceExport(claimed, journal, deadline);
    return claimed;
}

async function serviceExport(row, journal, deadline) {
    const state = exportState(row);
    const change = async fields => {
        const next = await changeExport(row, { ...state, ...fields }, 0, false);
        if (!next) return false;
        row = next;
        Object.assign(state, fields);
        return true;
    };
    const notify = async () => {
        if (!state.text || state.notice) return true;
        if (!await change({ notice: 'sending' })) return false;
        try {
            const result = await api.sendMessage({ chat_id: state.chatId, text: state.text,
                ...(state.threadId > 0 && { message_thread_id: state.threadId }),
                ...(state.replyTo && { reply_parameters: { message_id: state.replyTo, allow_sending_without_reply: true } }) });
            return change({ notice: result?.message_id > 0 ? 'sent' : 'unconfirmed' });
        } catch (error) {
            journal.error('export.watchdog.notice', error);
            const tries = (state.noticeTries ?? 0) + 1;
            if (error?.code === 429 && tries < 3) {
                await change({ notice: null, noticeTries: tries, cleanupLease: 0, cleanupAfter: waitAfter(error) });
                return false;
            }
            return change({ notice: [400, 403, 429].includes(error?.code) ? 'failed' : 'unconfirmed' });
        }
    };
    if (Date.now() >= deadline) { await change({ cleanupLease: 0 }); return; }
    if (state.expiredNotice && !await notify()) return;
    if (Date.now() >= deadline) { await change({ cleanupLease: 0 }); return; }
    if (!state.partsDone) {
        const prefix = exportPartPrefix(state);
        const result = await db.run(`DELETE FROM ged_export_part WHERE rowid IN (
            SELECT rowid FROM ged_export_part WHERE job_key>=:prefix AND job_key<:upper LIMIT 64
        ) AND EXISTS (SELECT 1 FROM ged_export_job WHERE job_key=:key AND progress=:progress AND expires=0)`,
        { ':prefix': prefix, ':upper': prefix.slice(0, -1) + ';', ':key': row.key, ':progress': row.progress });
        if (result.rowsAffected === 64) { await change({ cleanupLease: 0 }); return; }
        if (!await change({ partsDone: true })) return;
    }
    while (state.panels.length && Date.now() < deadline) {
        const [message_id, ...panels] = state.panels;
        try { await api.editMessageReplyMarkup({ chat_id: state.chatId, message_id, reply_markup: emptyButtons }); }
        catch (error) {
            if (!missing(error)) {
                journal.error('export.watchdog.panel', error);
                const retries = (state.panelRetries ?? 0) + 1;
                if (retries <= 3 && (!error?.code || error.code === 429 || error.code >= 500)) {
                    await change({ cleanupLease: 0, cleanupAfter: waitAfter(error), panelRetries: retries });
                    return;
                }
            }
        }
        if (!await change({ panels, cleanupAfter: 0, panelRetries: 0 })) return;
    }
    if (state.panels.length || Date.now() >= deadline) { await change({ cleanupLease: 0 }); return; }
    if (!await notify()) return;
    const { id, attempt, step, finalStatus, exportWatchdog, retiredSource } = state;
    await changeExport(row, { id, attempt, step, exportWatchdog, retiredSource, lifecycle: finalStatus,
        ...(state.notice && { notice: state.notice === 'sending' ? 'unconfirmed' : state.notice }), retainUntil: Date.now() + retentionMs }, 0, false);
}

export async function sweepExportWatchdog(journal, deadline = Date.now() + gedcomBudget) {
    const now = Date.now();
    const rows = await db.all(`SELECT job_key AS key,progress,expires FROM ged_export_job WHERE job_key>='read:' AND job_key<'read;'
        AND json_extract(progress,'$.exportWatchdog')=1 AND ((expires<=:now AND json_extract(progress,'$.lifecycle') IN ('queued','running'))
        OR (json_extract(progress,'$.lifecycle')='cleanup_pending' AND COALESCE(json_extract(progress,'$.cleanupLease'),0)<=:now
            AND COALESCE(json_extract(progress,'$.cleanupAfter'),0)<=:now)) LIMIT 8`, { ':now': now });
    for (const row of rows) {
        if (Date.now() >= deadline) break;
        try {
            const state = exportState(row);
            const claimed = state.lifecycle === 'cleanup_pending'
                ? await changeExport(row, { ...state, cleanupLease: Date.now() + runningMs }, 0, false)
                : await finishExport(row, journal, 'failed', { expired: true });
            if (!claimed || Date.now() >= deadline) continue;
            const claimedState = exportState(claimed);
            const owner = claimedState.cleanupLease ? claimed
                : await changeExport(claimed, { ...claimedState, cleanupLease: Date.now() + runningMs }, 0, false);
            if (owner) await serviceExport(owner, journal, deadline);
        } catch (error) { journal.error('export.watchdog', error); }
    }
    if (Date.now() < deadline) await db.run(`DELETE FROM ged_export_job WHERE job_key IN (
        SELECT job_key FROM ged_export_job WHERE (job_key>='read:' AND job_key<'read;'
            AND json_extract(progress,'$.exportWatchdog')=1 AND json_extract(progress,'$.lifecycle') IN ('done','cancelled','failed','closed')
            AND json_extract(progress,'$.retainUntil')<=:now) OR (job_key>='panel:' AND job_key<'panel;' AND expires<=:now) LIMIT 16
    )`, { ':now': Date.now() });
}
