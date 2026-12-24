'use strict';

const { createDispatcher } = require('../../runtime/dispatcher.cjs');
const { readHistory, transient } = require('./catch-up');

function runVkInbox({ inbox, router, dispatch, api, allowed, sleep, retryDelay = 5000 }) {
    const active = new Set(), urgentPeers = new Set(), retries = new Map(), jobs = new Map();
    const scanning = new Set(), scans = new Set(), rescan = new Set(), failedScans = new Set(), denied = new Set();
    const checkpoints = new Map();
    const executor = createDispatcher({ onSettled: wake });
    let queued = false, paused = true, timer, readers = 0;

    function wake() {
        if (paused || queued) return;
        queued = true;
        queueMicrotask(pump);
    }

    function launch(row, payload, urgent) {
        const { seq, peer } = row;
        active.add(seq);
        if (urgent) urgentPeers.add(peer);
        executor.launch(peer, async () => {
            try {
                if (!row.applied) await dispatch(row, payload, (action, applied) => inbox.apply(row, action, applied));
                inbox.complete(row);
                retries.delete(seq);
            } catch (err) {
                retries.set(seq, Date.now() + retryDelay);
                console.error('VK inbox handler:', peer, seq, err.message);
            } finally {
                active.delete(seq);
                if (urgent) urgentPeers.delete(peer);
            }
        }, { id: seq, urgent });
    }

    function pump() {
        queued = false;
        clearTimeout(timer);
        for (const [peer, upper] of checkpoints) {
            if (!allowed(peer) || inbox.confirm(peer, upper)) checkpoints.delete(peer);
        }
        let when = Infinity;
        const ready = row => {
            const at = retries.get(row.seq) ?? 0;
            if (at <= Date.now()) return true;
            when = Math.min(when, at);
            return false;
        };
        const urgentRetry = new Set();
        for (const row of inbox.urgent()) {
            if (active.has(row.seq) || urgentPeers.has(row.peer)) continue;
            const payload = inbox.load(row);
            const e = router.normalize(payload.update);
            if (!e || !router.urgent(e, row.urgent)) continue;
            if (ready(row)) launch(row, payload, true);
            else urgentRetry.add(row.peer);
        }
        const heads = Map.groupBy(inbox.heads(), row => row.peer);
        for (const [peer, rows] of heads) {
            if (scanning.has(peer) || executor.hasChat(peer) || urgentPeers.has(peer) || urgentRetry.has(peer)) continue;
            const live = rows.find(row => !row.replay), replay = rows.find(row => row.replay);
            // Insert replay posts before their next live post, without reordering live callbacks or reactions.
            const row = replay && (!live || live.cmid > replay.cmid) ? replay : live;
            if (!active.has(row.seq) && ready(row)) launch(row, inbox.load(row), false);
        }
        for (const [peer, queue] of jobs) {
            if (heads.has(peer) || scanning.has(peer) || executor.hasChat(peer) || urgentPeers.has(peer)) continue;
            const { run, resolve, reject } = queue.shift();
            if (!queue.length) jobs.delete(peer);
            executor.launch(peer, async () => {
                try { resolve(await run()); } catch (err) { reject(err); }
            });
        }
        if (Number.isFinite(when)) timer = setTimeout(wake, Math.max(0, when - Date.now()));
    }

    function readNext() {
        while (readers < 3 && scans.size) {
            const peer = scans.values().next().value;
            scans.delete(peer);
            readers++;
            void (async () => {
                try {
                    if (!allowed(peer)) return;
                    const { upper, posts } = await readHistory(api, peer, inbox.boundary(peer), inbox.since, sleep);
                    if (!allowed(peer)) return;
                    inbox.stage(peer, posts, router.history);
                    if (!rescan.has(peer)) checkpoints.set(peer, upper);
                    failedScans.delete(peer);
                } catch (err) {
                    if ((err.vkCode || err.httpStatus) && !transient(err)) denied.add(peer);
                    else failedScans.add(peer);
                    console.error('VK catch-up:', peer, err.vkCode ?? err.httpStatus ?? err.name);
                } finally {
                    if (rescan.delete(peer) && !denied.has(peer)) scans.add(peer);
                    else scanning.delete(peer);
                    readers--;
                    readNext();
                    wake();
                }
            })();
        }
    }
    return {
        wake,
        running: seq => active.has(seq),
        resume() { paused = false; wake(); },
        scan(peers = [...new Set([...inbox.dirty(), ...failedScans])], reset = false) {
            if (reset) denied.clear();
            for (const peer of peers) {
                if (!allowed(peer) || denied.has(peer)) continue;
                if (scanning.has(peer)) {
                    if (reset && !scans.has(peer)) {
                        checkpoints.delete(peer);
                        rescan.add(peer);
                    }
                    continue;
                }
                checkpoints.delete(peer);
                scanning.add(peer);
                scans.add(peer);
            }
            readNext();
        },
        serial(peer, run) {
            return new Promise((resolve, reject) => {
                if (!jobs.has(peer)) jobs.set(peer, []);
                jobs.get(peer).push({ run, resolve, reject });
                wake();
            });
        },
    };
}

module.exports = { runVkInbox };
