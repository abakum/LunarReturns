import { api, BotApiError, db, InputFile, tasks } from 'sdk';
import { TZ_MS } from '../lib/astro.cjs';
import { getSettings, splitText, stripHtml } from '../lib/bot.js';
import { todayCalendar } from '../lib/today.cjs';
import { acquireExportGate, readExportGate, releaseGate } from '../lib/chat-gate.js';
import { changeExport } from '../lib/export-watchdog.js';
import { importBlocksEdit } from '../lib/import-task-state.js';
import { collectTodayPage } from '../lib/today-collection.js';

const DAY = 86400000, LEASE = 18000, PAGE = 6, PARTS = 4;
const name = 'dailyToday';
const dayAt = ms => new Date(ms + TZ_MS).toISOString().slice(0, 10);
const tickAt = day => Date.parse(day + 'T06:00:00Z');
// Permit a delayed nominal tick past MSK midnight, but never beyond the following tick.
const cutoff = day => tickAt(day) + DAY;
const live = (day, ms) => /^\d{4}-\d{2}-\d{2}$/.test(day) && tickAt(day) <= ms && ms < cutoff(day);
const key = (day, chatId) => ({ ':day': day, ':chat': chatId });
const work = `INSERT INTO daily_today_work (day,chat_id,step,wake_at,cursor) VALUES (:day,:chat,0,:now,NULL)
    ON CONFLICT(day,chat_id) DO NOTHING`;
const workOwner = `EXISTS (SELECT 1 FROM daily_today_work WHERE day=:day AND chat_id=:chat AND step=:step AND wake_at=:lease AND wake_at>:now)`;
const readerOwner = `EXISTS (SELECT 1 FROM ged_export_job WHERE job_key=:reader AND progress=:progress AND expires>:now)`;

async function enqueue(day, chatId, at = Date.now()) {
    if (at >= cutoff(day)) return;
    try {
        const delay = Math.max(0, Math.ceil((at - Date.now()) / 1000));
        await tasks.enqueue(name, { day, chatId }, delay ? { delay } : undefined);
    } catch { console.warn('dailyToday enqueue failed', day, chatId); }
}

export default async function dailyToday(input, ctx) {
    const schedule = ctx?.task?.schedule;
    let { day, chatId } = input ?? {};
    if (schedule) {
        if (schedule.name !== 'daily-today' || !Number.isSafeInteger(schedule.time)) return;
        const tick = schedule.time * 1000;
        if (!Number.isSafeInteger(tick) || tick < 0 || tick > 8.64e15 - TZ_MS) return;
        day = dayAt(tick);
        if (tick !== tickAt(day) || !live(day, Date.now())) return;
        if ((await db.run(work, { ...key(day, 0), ':now': Date.now() })).rowsAffected === 1) await enqueue(day, 0);
        return;
    }
    const start = Date.now();
    if (typeof day !== 'string' || !live(day, start) || !Number.isSafeInteger(chatId)) return;
    const args = key(day, chatId);
    const [row] = await db.all(`SELECT step,cursor FROM daily_today_work WHERE day=:day AND chat_id=:chat AND wake_at<=:now`,
        { ...args, ':now': start });
    if (!row) return;
    const step = row.step + 1;
    const lease = start + LEASE;
    if ((await db.run(`UPDATE daily_today_work SET step=:step,wake_at=:lease
        WHERE day=:day AND chat_id=:chat AND step=:prior AND wake_at<=:now`,
    { ...args, ':step': step, ':lease': lease, ':prior': row.step, ':now': start })).rowsAffected !== 1) return;

    const budget = start + 8000;
    const current = () => Date.now() < Math.min(budget, cutoff(day));
    const advance = async (cursor, wakeAt = null) => {
        if (wakeAt !== null && wakeAt >= cutoff(day)) wakeAt = null;
        const saved = await db.run(`UPDATE daily_today_work SET cursor=:cursor,wake_at=:wake
            WHERE day=:day AND chat_id=:chat AND step=:step AND wake_at=:lease AND wake_at>:now`,
        { ...args, ':cursor': cursor, ':wake': wakeAt, ':step': step, ':lease': lease, ':now': Date.now() });
        if (saved.rowsAffected === 1 && wakeAt !== null) await enqueue(day, chatId, wakeAt);
        return saved.rowsAffected === 1 && wakeAt !== null;
    };

    if (chatId === 0) {
        let cursor = row.cursor;
        const peers = await db.all(`WITH prefs AS (
            SELECT chat_id FROM settings WHERE chat_id>:after AND chat_id<>0 ORDER BY chat_id LIMIT :page
        ), people AS (
            SELECT DISTINCT chat_id FROM indi WHERE chat_id>:after AND chat_id<>0 ORDER BY chat_id LIMIT :page
        ), families AS (
            SELECT DISTINCT chat_id FROM fam WHERE chat_id>:after AND chat_id<>0 ORDER BY chat_id LIMIT :page
        ) SELECT chat_id AS chatId FROM (
            SELECT chat_id FROM prefs UNION SELECT chat_id FROM people UNION SELECT chat_id FROM families
        ) ORDER BY chat_id LIMIT :page`, { ':after': cursor === null ? Number.MIN_SAFE_INTEGER : Number(cursor), ':page': PAGE });
        for (const { chatId: peer } of peers) {
            if (!current()) return advance(cursor, Date.now());
            await db.run(work, { ...key(day, peer), ':now': Date.now() });
            cursor = String(peer);
        }
        await advance(cursor, peers.length === PAGE ? Date.now() : null);
        for (const { chatId: peer } of peers) {
            if (!current()) break; // The watchdog picks up any remaining durable work.
            await enqueue(day, peer);
        }
        return;
    }

    const now = new Date(tickAt(day) + TZ_MS);
    let reader, snapshotKey, keep = false;
    const readerArgs = () => ({ ':reader': reader.key, ':progress': reader.progress, ':now': Date.now() });
    try {
        const settings = await getSettings(chatId);
        const calendar = todayCalendar(now, settings);
        const send = part => publish(day, chatId, part, step, lease, current);
        const sendSummary = async () => send({ key: 'z:summary', render: calendar.render });
        const previous = row.cursor?.startsWith('{') ? JSON.parse(row.cursor) : null;
        const prior = await readExportGate(chatId, 'daily-today');
        const priorState = JSON.parse(prior?.progress ?? '{}');
        const same = previous && priorState.day === day && priorState.generation === previous.generation && priorState.step === row.step;
        const generation = same && prior.expires > start ? previous.generation : step;
        let progress = generation === step ? { generation, table: 'indi' } : previous;
        const state = { status: 'daily-today', day, generation, step };
        if (settings.bell) reader = generation === step ? await acquireExportGate(chatId, 'daily-today', state, lease)
            : await changeExport(prior, state, lease);
        if (!reader && same && (!settings.bell || prior.expires <= start)) await releaseGate(prior);
        if (!reader || await importBlocksEdit(chatId)) {
            const retryAt = calendar.digest ? await sendSummary() : null;
            return await advance(null, retryAt ?? (settings.bell ? Date.now() + 60000 : null));
        }
        snapshotKey = `daily:${day}:${chatId}:${generation}`;
        const queueNext = async (progress, at = Date.now()) => {
            // Renew only when handing off durable progress; an isolate lost mid-step
            // expires with its work lease and never resumes against a changed tree.
            const renewed = await changeExport(reader, state, Math.min(cutoff(day), Math.max(lease, at + 60000)));
            if (!renewed) return;
            reader = renewed;
            keep = await advance(JSON.stringify(progress), at);
        };
        if (progress.table !== 'publish') {
            const owner = { sql: `${workOwner} AND ${readerOwner}`,
                args: { ...args, ':step': step, ':lease': lease, ...readerArgs() } };
            const page = await collectTodayPage(chatId, now, progress.table, progress, {
                key: snapshotKey, owner, expires: cutoff(day), deadline: Math.min(budget, cutoff(day)),
            });
            progress = page.done ? { generation, table: progress.table === 'indi' ? 'fam' : 'publish' }
                : { ...progress, ...page };
            return await queueNext(progress);
        }

        // Select only keys here. Each body is fetched independently to bound the SDK response.
        const parts = await db.all(`SELECT kind,seq,json_extract(content,'$.part') AS part FROM ged_export_part
            WHERE job_key=:buffer AND json_extract(content,'$.text')<>'' AND json_extract(content,'$.part')>:after
            ORDER BY part LIMIT :limit`, { ':buffer': snapshotKey, ':after': progress.part ?? '', ':limit': PARTS + 1 });
        for (const { kind, seq, part } of parts.slice(0, PARTS)) {
            if (!current()) return await queueNext(progress);
            const [saved] = await db.all(`SELECT content FROM ged_export_part WHERE job_key=:buffer AND kind=:kind AND seq=:seq`,
                { ':buffer': snapshotKey, ':kind': kind, ':seq': seq });
            const retryAt = await publish(day, chatId, { key: part, render: () => JSON.parse(saved.content).text }, step, lease,
                current, readerArgs());
            if (retryAt !== null) {
                if (retryAt <= Date.now()) return await queueNext(progress);
                return await advance(null, retryAt); // Do not block writes while waiting for Telegram.
            }
            progress.part = part;
        }
        if (parts.length > PARTS) return await queueNext(progress);
        const retryAt = progress.part || calendar.digest ? await sendSummary() : null;
        if (retryAt !== null && retryAt <= Date.now()) return await queueNext(progress);
        await advance(null, retryAt);
    } catch {
        console.warn('dailyToday chat failed', day, chatId);
        await advance(null, Date.now() + 60000);
    } finally {
        if (reader && !keep) {
            try {
                if (snapshotKey) {
                    const cleanup = { ':buffer': snapshotKey, ...readerArgs() };
                    const removed = await db.run(`DELETE FROM ged_export_part WHERE rowid IN (
                        SELECT rowid FROM ged_export_part WHERE job_key=:buffer LIMIT 64) AND ${readerOwner}`, cleanup);
                    // Large or interrupted collections are reaped independently.
                    if (removed.rowsAffected === 64) await db.run(`UPDATE ged_export_part SET expires=:now
                        WHERE job_key=:buffer AND ${readerOwner}`, cleanup);
                }
            } finally { await releaseGate(reader); }
        }
    }
}

async function publish(day, chatId, { key: part, render }, step, lease, current, reader) {
    const args = { ...key(day, chatId), ':part': part };
    const [mark] = await db.all(`SELECT status,attempt,retry_at AS retryAt FROM daily_today_delivery
        WHERE day=:day AND chat_id=:chat AND part=:part`, args);
    if (mark && mark.status !== 'retry') return null; // An interrupted `sending` is ambiguous, not a retry.
    if (mark?.retryAt > Date.now()) return mark.retryAt;
    const attempt = (mark?.attempt ?? 0) + 1;
    const text = render();
    const long = splitText(text).length > 1;
    const document = long && new InputFile(new TextEncoder().encode('\uFEFF' + stripHtml(text)), 'Сегодня.txt', { type: 'text/plain' });
    if (!current()) return Date.now();
    // A stale worker cannot claim even a previously unseen part after losing the work lease.
    const claimed = await db.run(`INSERT INTO daily_today_delivery (day,chat_id,part,attempt,status)
        SELECT :day,:chat,:part,:attempt,'sending' WHERE ${workOwner}${reader ? ` AND ${readerOwner}` : ''}
        ON CONFLICT(day,chat_id,part) DO UPDATE SET status='sending',attempt=:attempt,retry_at=NULL
          WHERE daily_today_delivery.status='retry' AND daily_today_delivery.attempt=:attempt-1 AND daily_today_delivery.retry_at<=:now`,
    { ...args, ...reader, ':attempt': attempt, ':step': step, ':lease': lease, ':now': Date.now() });
    if (claimed.rowsAffected !== 1) return Date.now();
    let status = 'unknown', retryAt = null, messageId = null;
    if (current()) try {
        const sent = long ? await api.sendDocument({ chat_id: chatId, document })
            : await api.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML' });
        if (Number.isSafeInteger(sent?.message_id) && sent.message_id > 0) {
            status = 'sent';
            messageId = sent.message_id;
        }
    } catch (error) {
        if (error instanceof BotApiError) {
            if (error.code >= 400 && error.code < 500 && error.code !== 408) status = 'failed';
            if (error.code === 429 && attempt < 3) {
                const wait = Math.max(1, Math.ceil(Number(error.parameters?.retry_after) || 10));
                const after = Date.now() + wait * 1000;
                if (after < cutoff(day)) { status = 'retry'; retryAt = after; }
            }
        }
    } else { // No call started; unlike a lost acknowledgement this can be retried.
        status = 'retry';
        retryAt = Date.now();
    }
    await db.run(`UPDATE daily_today_delivery SET status=:status,retry_at=:retry,message_id=:message
        WHERE day=:day AND chat_id=:chat AND part=:part AND attempt=:attempt AND status='sending'`,
    { ...args, ':status': status, ':retry': retryAt, ':message': messageId, ':attempt': attempt });
    if (status === 'failed' || status === 'unknown') console.warn('dailyToday delivery', day, chatId, status);
    return retryAt;
}

export async function sweepDailyToday(deadline = Date.now() + 8000) {
    const now = Date.now();
    if (now >= deadline) return;
    await db.run(`DELETE FROM ged_export_part WHERE rowid IN (SELECT rowid FROM ged_export_part
        WHERE job_key>='daily:' AND job_key<'daily;' AND expires<=:now LIMIT 64)`, { ':now': now });
    if (Date.now() >= deadline) return;
    const oldest = dayAt(now - (now < tickAt(dayAt(now)) ? DAY : 0));
    for (const [table, columns] of [['daily_today_work', 'day,chat_id'], ['daily_today_delivery', 'day,chat_id,part']]) {
        if (Date.now() >= deadline) return;
        await db.run(`DELETE FROM ${table} WHERE (${columns}) IN (SELECT ${columns} FROM ${table}
            WHERE day<:day ORDER BY ${columns} LIMIT 64)`, { ':day': oldest });
    }
    if (Date.now() >= deadline) return;
    await db.run(`DELETE FROM ged_export_job WHERE job_key IN (SELECT job_key FROM ged_export_job
        WHERE expires<=:now AND job_key GLOB 'read:*:daily-today' AND json_extract(progress,'$.status')='daily-today' LIMIT 64)`, { ':now': now });
    if (Date.now() >= deadline) return;
    const due = await db.all(`SELECT day,chat_id AS chatId FROM daily_today_work WHERE wake_at<=:now AND day>=:day
        ORDER BY wake_at,day,chat_id LIMIT 4`, { ':now': now, ':day': oldest });
    for (const { day, chatId } of due) {
        if (Date.now() >= deadline) return;
        await enqueue(day, chatId);
    }
}
