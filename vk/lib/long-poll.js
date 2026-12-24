"use strict";

const elapsed = (start, end = performance.now()) => Math.round(end - start);

const validTs = ts => typeof ts === 'string' && ts.length > 0 || Number.isSafeInteger(ts) && ts >= 0;

async function pollStep(state, { receive, init, gap, timing, raw, logUpdates, wait = 25, signal }) {
    const lp = state;
    const u = new URL(lp.server);
    u.searchParams.set("act", "a_check");
    u.searchParams.set("key", lp.key);
    u.searchParams.set("ts", lp.ts);
    u.searchParams.set("wait", String(wait));
    const pollStarted = timing && performance.now();
    let body;
    try {
        const timeout = AbortSignal.timeout((wait + 10) * 1000);
        const res = await fetch(u, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
        if (!res.ok) throw new Error('Long Poll HTTP ' + res.status);
        body = await res.json();
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid Long Poll response');
    } catch (e) {
        if (timing) timing('poll_error', { ms: elapsed(pollStarted), error: e.name });
        throw e;
    }
    const received = timing && performance.now();
    const receivedAt = timing && Date.now();
    if (timing && (body.failed || body.updates?.length)) {
        timing('poll', { received_at_ms: receivedAt, ms: elapsed(pollStarted, received),
            ts: body.ts ?? lp.ts, updates: body.updates?.length || 0, failed: body.failed });
    }
    if (raw) console.log("<< poll ts=" + lp.ts, JSON.stringify(body).slice(0, 1000));
    if (logUpdates && body.failed) console.log("poll failed:", JSON.stringify(body));
    if (body.failed) {
        if (body.failed === 1 && validTs(body.ts)) gap(String(body.ts));
        else if (body.failed === 2 || body.failed === 3) await init(body.failed === 3);
        else throw new Error('Invalid Long Poll failure: ' + body.failed);
        return body.failed === 2 ? 'renewed' : 'gap';
    }
    if (!validTs(body.ts) || !Array.isArray(body.updates)
        || body.updates.some(upd => !upd?.type || typeof upd.type !== 'string' || !upd.object || typeof upd.object !== 'object')
        || (body.updates.length && String(body.ts) === lp.ts)) throw new Error('Invalid Long Poll batch');
    const trace = timing && ((upd, o) => {
        const sent = Number(o.date);
        return { received, ts: body.ts, type: upd.type, peer: o.peer_id, cmid: o.conversation_message_id,
            message_id: upd.type === 'message_new' ? o.id : undefined,
            event_id: upd.type === 'message_event' ? o.event_id || o.id : undefined,
            ...(Number.isFinite(sent) && sent > 0 ? { sent_at_ms: sent * 1000, age_ms: receivedAt - sent * 1000 } : {}) };
    });
    for (const upd of body.updates) {
        if (logUpdates) console.log("upd:", JSON.stringify(upd).slice(0, 500));
    }
    receive(lp.ts, String(body.ts), body.updates, trace);
    return body.updates.length ? 'updates' : 'empty';
}

module.exports = { pollStep, validTs };
