'use strict';

const { decodeCard } = require('../tgcloud/lib/card-buttons.cjs');
const { createDispatcher } = require('./dispatcher.cjs');
const { runReceiver, validateUpdates } = require('./local-bot.cjs');
const { inboxTransaction } = require('./sqlite-inbox.cjs');
const { setTimeout: delay } = require('node:timers/promises');

function route(update) {
    const cq = update.callback_query;
    const approval = typeof cq?.data === 'string' && /^group:(?:yes|no):(-?[1-9]\d*)$/.exec(cq.data);
    const chat = approval ? Number(approval[1]) : update.my_chat_member?.chat?.id ?? update.message?.chat?.id ?? cq?.message?.chat?.id;
    return Number.isSafeInteger(chat) ? chat : 0;
}

function isWorkCancel(update) {
    const data = update.callback_query?.data;
    return typeof data === 'string' && (/^(?:backup:cancel:[a-f0-9]{24}|work:cancel:\d+(?::[a-f0-9]{24})?|close|dateless:close)$/.test(data)
        || ['close', 'dateless:close'].includes(decodeCard(data)?.action));
}

function pollingInbox(db) {
    if (!db.prepare('PRAGMA table_info(lr_inbox)').all().some(col => col.name === 'route')) {
        inboxTransaction(db, () => {
            db.exec('ALTER TABLE lr_inbox ADD COLUMN route INTEGER NOT NULL DEFAULT 0; ALTER TABLE lr_inbox ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0');
            const read = db.prepare('SELECT update_id,payload FROM lr_inbox WHERE update_id>? ORDER BY update_id LIMIT 100');
            const write = db.prepare('UPDATE lr_inbox SET route=?,urgent=? WHERE update_id=?');
            let last = -1, batch;
            while ((batch = read.all(last)).length) for (const row of batch) {
                const update = JSON.parse(row.payload);
                write.run(route(update), Number(isWorkCancel(update)), row.update_id);
                last = row.update_id;
            }
        });
    }
    db.exec('CREATE INDEX IF NOT EXISTS lr_inbox_route ON lr_inbox(route,update_id); CREATE INDEX IF NOT EXISTS lr_inbox_urgent ON lr_inbox(urgent,update_id)');
    const insert = db.prepare('INSERT OR IGNORE INTO lr_inbox(update_id,payload,route,urgent) VALUES (?,?,?,?)');
    const checkpoint = db.prepare('UPDATE lr_poll_state SET offset=max(offset,?) WHERE id=1');
    const readOffset = db.prepare('SELECT offset FROM lr_poll_state WHERE id=1');
    const read = db.prepare(`SELECT i.update_id,i.route FROM lr_inbox i
        WHERE (i.update_id>? OR (i.update_id=? AND i.route>?))
        AND i.update_id=(SELECT first.update_id FROM lr_inbox first WHERE first.route=i.route ORDER BY first.update_id LIMIT 1)
        ORDER BY i.update_id,i.route LIMIT 32`);
    const cancels = db.prepare('SELECT update_id,payload FROM lr_inbox WHERE urgent=1 AND update_id>? ORDER BY update_id LIMIT 32');
    const remove = db.prepare('DELETE FROM lr_inbox WHERE update_id=?');
    const payload = db.prepare('SELECT payload FROM lr_inbox WHERE update_id=?');
    const count = db.prepare('SELECT count(*) AS n FROM lr_inbox');
    return {
        receive(updates, offset, handled) {
            return inboxTransaction(db, () => {
                let next = offset;
                for (const update of updates) {
                    if (update.update_id < offset) continue;
                    if (!handled?.has(update.update_id)) insert.run(update.update_id, JSON.stringify(update), route(update), Number(isWorkCancel(update)));
                    next = Math.max(next, update.update_id + 1);
                }
                checkpoint.run(next);
                return readOffset.get().offset;
            });
        },
        ready: (id, chat) => read.all(id, id, chat),
        update: id => JSON.parse(payload.get(id).payload),
        cancellations: id => cancels.all(id),
        count: () => count.get().n,
        complete: id => remove.run(id),
    };
}

async function runPollingInbox({ state, inbox, receive, dispatch, signal, logCancel, startDaily,
    concurrency = 4, buffer = 500, reserve = 100 }) {
    const stop = new AbortController();
    const running = AbortSignal.any([signal, stop.signal]);
    const timers = new Map(), urgent = new Set();
    let changed = Promise.withResolvers(), failure, daily;
    const wake = () => { const previous = changed; changed = Promise.withResolvers(); previous.resolve(); };
    const executor = createDispatcher({ concurrency, onSettled: wake });
    const fail = err => { if (!running.aborted) { failure = err; stop.abort(); } };
    const complete = id => state.isolated(() => inbox.complete(id));
    running.addEventListener('abort', wake, { once: true });
    state.pollSignal = running;
    let watched = 0;
    state.watchWork = () => {
        watched++;
        wake();
        return () => { watched--; wake(); };
    };
    function serial(chat, action) {
        if (running.aborted) return;
        return new Promise((resolve, reject) => {
            timers.set(chat, { action, resolve, reject });
            wake();
        });
    }
    async function dispatchUrgent() {
        if (!watched || running.aborted) return;
        let last = -1, page;
        while (watched && !running.aborted && (page = await state.isolated(() => inbox.cancellations(last))).length) {
            for (const row of page) {
                last = row.update_id;
                if (running.aborted) return;
                if (urgent.has(last) || executor.hasUpdate(last)) continue;
                urgent.add(last);
                const query = JSON.parse(row.payload).callback_query;
                try {
                    // The worker already awaits this tap. An unhandled stale tap must not wake it to retry itself.
                    if (await state.cancelWork(query, true)) {
                        logCancel(query);
                        await complete(last);
                    }
                } finally { urgent.delete(last); }
            }
        }
    }
    async function previewCancels(updates, handled) {
        // The tree transaction owns the connection; inspect only in-memory import handles.
        for (const update of updates) {
            if (!state.importWriting?.() || running.aborted) break;
            if (handled.has(update.update_id) || !isWorkCancel(update)) continue;
            if (await state.cancelWork(update.callback_query, true, true)) {
                handled.add(update.update_id);
                logCancel(update.callback_query);
            }
        }
    }
    function launch(chat, id, action) {
        // Report fatal errors before releasing the slot for the next ready task.
        executor.launch(chat, async () => {
            try { await action(); } catch (err) { fail(err); }
        }, { id });
    }
    async function worker() {
        while (!running.aborted) {
            const waiting = changed.promise;
            await dispatchUrgent();
            let checkpoint = -1, checkpointChat = 0;
            const waitingChats = new Set();
            while (!running.aborted && executor.size < concurrency) {
                const page = await state.isolated(() => inbox.ready(checkpoint, checkpointChat));
                if (running.aborted || !page.length) break;
                for (const row of page) {
                    checkpoint = row.update_id;
                    checkpointChat = row.route;
                    waitingChats.add(row.route);
                    if (executor.hasChat(row.route) || urgent.has(row.update_id)) continue;
                    launch(row.route, row.update_id, async () => {
                        if (running.aborted) return;
                        const update = await state.isolated(() => inbox.update(row.update_id));
                        if (running.aborted) return;
                        await dispatch(update);
                        if (!running.aborted) await complete(row.update_id);
                    });
                    if (executor.size >= concurrency) break;
                }
            }
            for (const [chat, job] of timers) {
                if (running.aborted || executor.size >= concurrency) break;
                if (executor.hasChat(chat) || waitingChats.has(chat)) continue;
                timers.delete(chat);
                launch(chat, null, async () => {
                    try { job.resolve(await job.action()); }
                    catch (err) { job.reject(err); }
                });
            }
            if (startDaily && !daily && !executor.size && !running.aborted && !await state.isolated(inbox.count) && !running.aborted)
                daily = startDaily?.(serial, running);
            await waiting;
        }
    }
    const dispatcher = worker().catch(fail);
    try {
        await runReceiver(async () => {
            const waiting = changed.promise;
            // The WB writer can be cancelled while its transaction is open; the inbox is unchanged in that case.
            const count = state.importWriting?.() ? inbox.count() : await state.isolated(inbox.count);
            const limit = Math.min(100, buffer + (watched ? reserve : 0) - count);
            if (limit <= 0) { await waiting; return; }
            await receive(running, limit, previewCancels);
            wake();
        }, { signal: running });
    } catch (err) { fail(err); }
    finally {
        stop.abort();
        await dispatcher;
        for (const job of timers.values()) job.resolve();
        await daily?.();
        await executor.drain();
        delete state.watchWork;
        delete state.pollSignal;
        running.removeEventListener('abort', wake);
    }
    if (failure) throw failure;
}

function runLocalPolling({ call, state, timeout, invalidResponse,
    allowedUpdates = ['message', 'callback_query', 'my_chat_member'], ...options }) {
    const inbox = pollingInbox(state.connection);
    let offset = state.offset;
    const handled = new Set();
    return runPollingInbox({ ...options, state, inbox, async receive(signal, limit, previewCancels) {
        const updates = validateUpdates(await call('getUpdates', {
            offset, timeout, allowed_updates: allowedUpdates, limit,
        }, signal), invalidResponse);
        if (state.importWriting?.()) {
            await previewCancels(updates.filter(update => update.update_id >= offset), handled);
            if (state.importWriting()) {
                // Keep the provider offset unchanged until the batch can be persisted.
                await delay(40, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
                return;
            }
        }
        offset = await state.isolated(() => inbox.receive(updates, offset, handled));
        for (const id of handled) if (id < offset) handled.delete(id);
    } });
}

module.exports = { pollingInbox, runPollingInbox, runLocalPolling };
