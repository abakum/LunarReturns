'use strict';

// Store the provider checkpoint and the updates together before dispatching either chat.
function pollingInbox(db) {
    const insert = db.prepare('INSERT OR IGNORE INTO lr_inbox(update_id,payload) VALUES (?,?)');
    const checkpoint = db.prepare('UPDATE lr_poll_state SET offset=max(offset,?) WHERE id=1');
    const read = db.prepare('SELECT payload FROM lr_inbox ORDER BY update_id');
    const readCancels = db.prepare(`SELECT payload FROM lr_inbox
        WHERE json_extract(payload, '$.callback_query.data') GLOB 'backup:cancel:*'
        OR json_extract(payload, '$.callback_query.data') GLOB 'work:cancel:*'
        OR json_extract(payload, '$.callback_query.data') IN ('close', 'dateless:close')
        OR json_extract(payload, '$.callback_query.data') GLOB '~*' ORDER BY update_id`);
    const has = db.prepare('SELECT 1 FROM lr_inbox WHERE update_id=?');
    const remove = db.prepare('DELETE FROM lr_inbox WHERE update_id=?');
    return {
        receive(updates, offset) {
            db.exec('BEGIN IMMEDIATE');
            try {
                for (const update of updates) {
                    if (update.update_id < offset) continue;
                    insert.run(update.update_id, JSON.stringify(update));
                    checkpoint.run(update.update_id + 1);
                }
                db.exec('COMMIT');
                return db.prepare('SELECT offset FROM lr_poll_state WHERE id=1').get().offset;
            } catch (err) { db.exec('ROLLBACK'); throw err; }
        },
        pending: () => read.all().map(row => JSON.parse(row.payload)),
        cancellations: () => readCancels.all().map(row => JSON.parse(row.payload)).filter(isWorkCancel),
        has: id => Boolean(has.get(id)),
        complete: id => remove.run(id),
    };
}

async function drainInbox({ inbox, dispatch, signal, quiet, concurrency = 4 }) {
    const pending = inbox.pending();
    // Drain each segment before an ownership/membership barrier.
    const control = update => update.my_chat_member || update.message?.text === '/start'
        || typeof update.callback_query?.data === 'string' && update.callback_query.data.startsWith('group:');
    let queues = new Map();
    async function handle(update) {
        await quiet?.();
        if (signal.aborted || !inbox.has(update.update_id)) return;
        await dispatch(update);
        await quiet?.();
        inbox.complete(update.update_id);
    }
    async function drain() {
        const work = queues.values();
        let failure;
        async function worker() {
            try {
                for (const queue of work) for (const update of queue) {
                    if (failure || signal.aborted) return;
                    await handle(update);
                }
            } catch (err) { failure ??= err; }
        }
        await Promise.all(Array.from({ length: Math.min(concurrency, queues.size) }, worker));
        if (failure) throw failure;
        queues = new Map();
    }
    for (const update of pending) {
        if (signal.aborted) return;
        if (isWorkCancel(update)) {
            await drain();
            if (inbox.has(update.update_id)) await handle(update);
            continue;
        }
        if (control(update)) {
            await drain();
            await handle(update);
            continue;
        }
        const callback = update.callback_query;
        const chat = update.message?.chat?.id ?? callback?.message?.chat?.id;
        if (!queues.has(chat)) queues.set(chat, []);
        queues.get(chat).push(update);
    }
    await drain();
}

async function drainWithBackupControl({ state, inbox, drain, receive, logCancel, signal }) {
    const watcher = new AbortController();
    const watching = AbortSignal.any([signal, watcher.signal]);
    let reader;
    let poll;
    let active = 0;
    let failure;
    state.pollSignal = watching;
    state.watchWork = () => {
        active++;
        reader ??= (async () => {
            // Let an immediately successful upload finish without another long poll.
            await new Promise(resolve => setTimeout(resolve, 50));
            if (watching.aborted) return;
            const cancelPending = async () => {
                for (const update of inbox.cancellations()) {
                    const query = update.callback_query;
                    if (!(await state.cancelWork(query))) continue;
                    logCancel(query);
                    await state.quiet();
                    inbox.complete(update.update_id);
                }
            };
            await cancelPending();
            while (active && !watching.aborted) {
                poll = new AbortController();
                try { await receive(AbortSignal.any([watching, poll.signal])); }
                catch (err) { if (!poll.signal.aborted) throw err; }
                finally { poll = undefined; }
                if (!watching.aborted) await cancelPending();
            }
        })().catch(err => {
            if (!watching.aborted) { failure = err; watcher.abort(); }
        }).finally(() => { reader = undefined; });
        return () => { if (--active === 0) poll?.abort(); };
    };
    try { await drain(); }
    finally {
        watcher.abort();
        await reader;
        delete state.watchWork;
        delete state.pollSignal;
    }
    if (failure) throw failure;
}

const isWorkCancel = update => {
    const data = update.callback_query?.data;
    if (/^(?:backup:cancel:[a-f0-9]{24}|work:cancel:\d+|close|dateless:close)$/.test(data ?? '')) return true;
    if (!data?.startsWith('~')) return false;
    return ['close', 'dateless:close'].includes(require('./card-buttons.cjs').decodeCard(data)?.action);
};

module.exports = { pollingInbox, drainInbox, drainWithBackupControl };
