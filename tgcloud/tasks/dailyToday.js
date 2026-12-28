import { api, BotApiError, db, InputFile, tasks } from 'sdk';
import { TZ_MS } from '../lib/astro.cjs';
import { splitText, stripHtml, todayParts } from '../lib/bot.js';
import { acquireExportGate, releaseGate } from '../lib/chat-gate.js';
import { importBlocksEdit } from '../lib/import-task-state.js';
import { scanAnniversaries } from '../lib/event-stream.js';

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

    // The tree gate covers both the reads and publication. Hold it only for one bounded worker step.
    const deliver = async includeTree => {
        const { parts, bell } = await todayParts(chatId, new Date(tickAt(day) + TZ_MS), { automatic: true, includeTree,
            readEvents: (mmdd, visit) => scanAnniversaries(chatId, Math.min(budget, cutoff(day)), mmdd, visit) });
        parts.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
        let cursor = row.cursor, processed = 0;
        for (const part of parts) {
            if (cursor !== null && part.key <= cursor) continue;
            if (processed >= PARTS || !current()) return { cursor, wake: Date.now() };
            if (includeTree && await importBlocksEdit(chatId)) return { cursor, wake: Date.now() + 60000 };
            const retryAt = await publish(day, chatId, part, step, lease, current);
            if (retryAt !== null) return { cursor, wake: retryAt };
            cursor = part.key;
            processed++;
        }
        // An import does not disable calendar subscriptions. Preserve the tree cursor while sending
        // the independently subscribed calendar part, then try anniversaries again after the lock clears.
        return includeTree || !bell ? { cursor, wake: null } : { cursor: row.cursor, wake: Date.now() + 60000 };
    };
    const treeBusy = () => deliver(false);
    try {
        const reader = await acquireExportGate(chatId, 'daily-today', { status: 'daily-today', day, step }, lease);
        let result;
        try { result = !reader || await importBlocksEdit(chatId) ? await treeBusy() : await deliver(true); }
        finally { if (reader) await releaseGate(reader); }
        const { cursor, wake } = result;
        await advance(cursor, wake);
    } catch {
        console.warn('dailyToday chat failed', day, chatId);
        await advance(row.cursor, Date.now() + 60000);
    }
}

async function publish(day, chatId, { key: part, render }, step, lease, current) {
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
        SELECT :day,:chat,:part,:attempt,'sending' WHERE EXISTS (
            SELECT 1 FROM daily_today_work WHERE day=:day AND chat_id=:chat AND step=:step AND wake_at=:lease AND wake_at>:now
        ) ON CONFLICT(day,chat_id,part) DO UPDATE SET status='sending',attempt=:attempt,retry_at=NULL
          WHERE daily_today_delivery.status='retry' AND daily_today_delivery.attempt=:attempt-1 AND daily_today_delivery.retry_at<=:now`,
    { ...args, ':attempt': attempt, ':step': step, ':lease': lease, ':now': Date.now() });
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
