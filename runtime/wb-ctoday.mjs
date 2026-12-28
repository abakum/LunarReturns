import { tasks, withTaskQueue } from 'sdk';
import { setImmediate as yieldIO } from 'node:timers/promises';
import { getSettings, recOfIndi, sendLong } from '../tgcloud/lib/bot.js';
import { todayCalendar } from '../tgcloud/lib/today.cjs';
import { TZ_MS } from '../tgcloud/lib/astro.cjs';
import { jubileeText } from '../tgcloud/lib/text.js';
import { isAnniversary } from '../tgcloud/lib/tree.cjs';
import { treeReadPageRows as pageSize } from '../tgcloud/lib/tree-read-page.js';
import { anniversaryFilter, anniversaryParams, weddingEvent } from '../tgcloud/lib/event-query.cjs';

const personCols = 'rowid AS id, xref, name, birt_d AS birtD, birt_abt AS birtAbt, birt_h AS birtH, birt_m AS birtM,'
    + ' src_h AS srcH, src_m AS srcM, deat_d AS deatD, deat_abt AS deatAbt, deat_h AS deatH, deat_m AS deatM,'
    + ' dsrc_h AS dsrcH, dsrc_m AS dsrcM, sex, plac, deat_plac AS deatPlac, note';
const familyCols = 'f.rowid AS id, f.xref, f.marr_d AS marrD, f.marr_abt AS marrAbt, f.div_d AS divD, f.div_abt AS divAbt,'
    + ' f.marr_plac AS marrPlac, f.div_plac AS divPlac, f.note, h.name AS husbandName, w.name AS wifeName';
const millis = () => Date.now();
const errorCode = error => Number.isInteger(error?.code) ? error.code : error?.name === 'TimeoutError' ? 'timeout' : 'error';

export async function runCloudTodayStand({ state, call, wait, log, multipart, incoming, updateId, budgetMs }) {
    const chat = incoming.chat.id, thread = incoming.message_thread_id;
    const operation = `${chat}:${incoming.message_id}`;
    const requested = millis();
    const now = new Date(requested + TZ_MS);
    const mmdd = now.toISOString().slice(5, 10);
    const signal = state.pollSignal;
    const elapsed = () => performance.now();
    const sql = fn => state.isolated(() => fn(state.connection));
    const record = (stage, fields = {}) => log.log('WB Chat: ctoday ' + JSON.stringify({
        time: new Date().toISOString(), operation, updateId, chatId: chat, budgetMs, stage: `today.${stage}`, ...fields,
    }));
    const target = { chat_id: chat, ...(thread > 0 ? { message_thread_id: thread } : {}),
        reply_parameters: { message_id: incoming.message_id, allow_sending_without_reply: true } };
    const created = await sql(db => {
        db.exec(`CREATE TABLE IF NOT EXISTS lr_ctoday_job (
            operation TEXT PRIMARY KEY, chat INTEGER NOT NULL, thread INTEGER, source INTEGER NOT NULL,
            requested INTEGER NOT NULL, status TEXT NOT NULL, step INTEGER NOT NULL, phase TEXT NOT NULL,
            cursor INTEGER NOT NULL, not_before INTEGER NOT NULL, deadline INTEGER NOT NULL,
            publication TEXT NOT NULL DEFAULT 'none', part INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
            confirmed INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS lr_ctoday_part (
            id INTEGER PRIMARY KEY, operation TEXT NOT NULL, key TEXT NOT NULL, text TEXT NOT NULL, UNIQUE(operation,key));`);
        return db.prepare(`INSERT OR IGNORE INTO lr_ctoday_job
            (operation,chat,thread,source,requested,status,step,phase,cursor,not_before,deadline)
            VALUES (?,?,?,?,?,'queued',0,'prepare',0,?,?)`).run(operation, chat, thread ?? null, incoming.message_id,
            requested, requested, requested + 60000).changes === 1;
    });
    if (!created) { record('duplicate'); return; }
    record('start');

    let job, queued;
    const enqueue = async (step, notBefore = millis()) => {
        const delay = Math.max(0, Math.ceil((notBefore - millis()) / 1000));
        await tasks.enqueue('ctoday', { operation, step }, delay ? { delay } : undefined);
    };
    async function transition(phase, cursor = 0, { parts = [], notBefore = millis() } = {}) {
        signal?.throwIfAborted();
        const saved = await sql(db => {
            db.exec('BEGIN IMMEDIATE');
            try {
                const { changes } = db.prepare(`UPDATE lr_ctoday_job SET status='queued', step=step+1, phase=?, cursor=?, not_before=?, deadline=?
                    WHERE operation=? AND step=? AND status='running'`).run(phase, cursor, notBefore, notBefore + 60000, operation, job.step);
                if (changes !== 1) throw new Error('Old Today step');
                const insert = db.prepare('INSERT OR IGNORE INTO lr_ctoday_part (operation,key,text) VALUES (?,?,?)');
                for (const [key, text] of parts) insert.run(operation, key, text);
                db.exec('COMMIT');
                return job.step + 1;
            } catch (error) { db.exec('ROLLBACK'); throw error; }
        });
        await enqueue(saved, notBefore);
    }
    async function finish(status) {
        await sql(db => {
            db.exec('BEGIN IMMEDIATE');
            try {
                db.prepare(`UPDATE lr_ctoday_job SET status=?,deadline=0 WHERE operation=? AND status IN ('queued','running')`).run(status, operation);
                db.prepare('DELETE FROM lr_ctoday_part WHERE operation=?').run(operation);
                db.exec('COMMIT');
            } catch (error) { db.exec('ROLLBACK'); throw error; }
        });
    }
    try {
        await withTaskQueue((name, input) => {
            if (name !== 'ctoday' || input.operation !== operation || queued) throw new Error('Invalid Today handoff');
            queued = input;
        }, async () => {
            await enqueue(0);
            while (queued) {
                await yieldIO(undefined, { signal });
                const { step } = queued;
                queued = undefined;
                const read = db => db.prepare('SELECT * FROM lr_ctoday_job WHERE operation=?').get(operation);
                const prior = await sql(read);
                if (prior?.status !== 'queued' || prior.step !== step) throw new Error('Old Today step');
                while (prior.not_before > millis()) {
                    record('retry.wait', { step, notBefore: prior.not_before });
                    await wait(prior.not_before - millis(), undefined, { signal });
                    signal?.throwIfAborted();
                }
                signal?.throwIfAborted();
                const started = millis(), startedAt = elapsed(), deadline = startedAt + budgetMs;
                job = await sql(db => db.prepare(`UPDATE lr_ctoday_job SET status='running',deadline=?
                    WHERE operation=? AND status='queued' AND step=? AND deadline>? RETURNING *`)
                    .get(started + budgetMs * 2, operation, step, started));
                if (!job) throw new Error('Expired Today step');
                const mark = (stage, extra = {}) => record(stage, { step, phase: job.phase, ms: Math.round(elapsed() - startedAt), ...extra });
                let outcome = 'failed';
                try {
                    if (job.phase === 'prepare') {
                        const { bell } = await getSettings(chat);
                        await transition(bell ? 'indi' : 'summary');
                    } else if (job.phase === 'indi' || job.phase === 'fam') {
                        const family = job.phase === 'fam';
                        mark('read', { cursor: job.cursor, limit: pageSize });
                        const before = elapsed();
                        const rows = await sql(db => db.prepare(family ? `SELECT ${familyCols} FROM fam f
                            LEFT JOIN indi h ON h.chat=f.chat AND h.xref=f.husb LEFT JOIN indi w ON w.chat=f.chat AND w.xref=f.wife
                            WHERE f.chat=:chat AND f.rowid>:after AND f.marr_d IS NOT NULL${anniversaryFilter('f.marr_d')} ORDER BY f.rowid LIMIT :size`
                            : `SELECT ${personCols} FROM indi WHERE chat=:chat AND rowid>:after AND birt_d IS NOT NULL${anniversaryFilter('birt_d')}
                                ORDER BY rowid LIMIT :size`).all({ ...anniversaryParams(mmdd), ':chat': chat, ':after': job.cursor, ':size': pageSize }));
                        const sqlMs = Math.round(elapsed() - before);
                        const parts = [];
                        let cursor = job.cursor, processed = 0;
                        for (const row of rows) {
                            if (elapsed() >= deadline) break;
                            const event = family ? weddingEvent(row, row.husbandName, row.wifeName) : recOfIndi(row);
                            if (event) {
                                const exact = isAnniversary(event, mmdd);
                                // A first approximate wedding reserves the same key as on the cloud path.
                                if (exact || family && isAnniversary({ ...event, mabt: 0 }, mmdd)) parts.push([
                                    family ? `w:${event.n} ${event.d}` : `p:${event.xref}`, exact ? jubileeText(event, '', false, now.getUTCFullYear()) : '',
                                ]);
                            }
                            cursor = row.id;
                            processed++;
                        }
                        if (rows.length && !processed) throw new Error('Today read made no progress within the budget');
                        const done = rows.length < pageSize && processed === rows.length;
                        mark('page', { after: job.cursor, cursor, limit: pageSize, fetched: rows.length,
                            rows: processed, sqlMs, matches: parts.filter(([, text]) => text).length, done });
                        await transition(done ? family ? 'summary' : 'fam' : job.phase, done ? 0 : cursor, { parts });
                    } else if (job.phase === 'summary') {
                        const summary = todayCalendar(now, await getSettings(chat));
                        await transition('publish', 0, { parts: [['z:summary', summary.render()]] });
                    } else if (job.phase === 'publish') {
                        const part = await sql(db => db.prepare("SELECT id,text FROM lr_ctoday_part WHERE operation=? AND id>? AND text<>'' ORDER BY id LIMIT 1").get(operation, job.cursor));
                        if (!part) { await finish('done'); outcome = 'done'; continue; }
                        if (elapsed() >= deadline) throw new Error('Today publication did not start within the budget');
                        const attempt = job.part === part.id ? job.attempts + 1 : 1;
                        const claim = await sql(db => db.prepare(`UPDATE lr_ctoday_job SET publication='sending',part=?,attempts=?
                            WHERE operation=? AND step=? AND status='running' AND publication<>'sending'`).run(part.id, attempt, operation, step));
                        if (claim.changes !== 1) throw new Error('Today publication already claimed');
                        const progress = async publication => {
                            await sql(db => db.prepare(`UPDATE lr_ctoday_job SET publication=?, confirmed=confirmed+?
                                WHERE operation=? AND step=? AND status='running' AND part=? AND publication='sending'`)
                                .run(publication, Number(publication === 'sent'), operation, step, part.id));
                        };
                        const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - elapsed())));
                        const sending = signal ? AbortSignal.any([signal, timeout]) : timeout;
                        let sent;
                        try {
                            sent = await sendLong(chat, part.text, undefined, 'Сегодня', incoming.message_id, true, undefined, {
                                threadId: thread, fallback: () => false,
                                send: (method, args) => call(method, method === 'sendDocument' ? multipart(args, args.document) : args, sending, true),
                            });
                        } catch (error) {
                            if (signal?.aborted) throw error;
                            if (error?.code === 429 && attempt < 3) {
                                await progress('retry');
                                const notBefore = millis() + Math.max(1000, error.retryMs || 1000);
                                mark('retry', { part: part.id, attempt, notBefore });
                                await transition('publish', job.cursor, { notBefore });
                                outcome = 'retry';
                                continue;
                            }
                            const rejected = error?.code >= 400 && error.code < 500 && error.code !== 408;
                            await progress(rejected ? 'rejected' : 'unknown');
                            mark('delivery', { part: part.id, status: rejected ? 'rejected' : 'unknown', code: errorCode(error) });
                            if (rejected) throw error;
                        }
                        if (!(Number.isSafeInteger(sent?.message_id) && sent.message_id > 0)) {
                            await progress('unknown');
                            if (sent) mark('delivery', { part: part.id, status: 'unknown' });
                            await finish('unconfirmed');
                            outcome = 'unconfirmed';
                            continue;
                        }
                        await progress('sent');
                        mark('delivery', { part: part.id, attempt, bytes: Buffer.byteLength(part.text), status: 'sent', messageId: sent.message_id });
                        await transition('publish', part.id);
                    }
                    outcome = 'ok';
                } finally {
                    const overBudget = elapsed() >= deadline;
                    if (overBudget || (outcome !== 'ok' && outcome !== 'retry'))
                        mark('end', { outcome, overBudget, totalMs: millis() - requested });
                }
            }
        });
    } catch (error) {
        record('failed', { step: job?.step, phase: job?.phase, code: errorCode(error), shutdown: Boolean(signal?.aborted) });
        if (signal?.aborted) return; // Keep the last checkpoint to inspect an interrupted local run.
        const saved = await sql(db => db.prepare('SELECT publication FROM lr_ctoday_job WHERE operation=?').get(operation));
        await finish(saved?.publication === 'sending' ? 'unconfirmed' : 'failed');
        if (saved?.publication !== 'sending') await call('sendMessage', { ...target, text: 'Не удалось подготовить или отправить сводку.' }, signal, true)
            .catch(error => record('failure.notice', { code: errorCode(error) }));
    }
}
