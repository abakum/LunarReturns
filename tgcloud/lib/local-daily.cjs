'use strict';

const { TZ_MS, nowText } = require('./astro.cjs');
const { REL_ORDER, religiousDigest } = require('./religion.cjs');
const { isAnniversary } = require('./tree.cjs');
const { conflicts, label, annualKey } = require('./event-conflicts.cjs');
const { jubileeText } = require('./text.cjs');
const { normalizeSettings } = require('./settings.cjs');

const dayMs = 86400000;
const nine = 9 * 3600000;
const mskNow = () => new Date(Date.now() + TZ_MS);
function untilNextDaily(now = mskNow()) {
    const delay = nine - now.getTime() % dayMs;
    return delay > 0 ? delay : delay + dayMs;
}

async function sendDaily({ db, now = mskNow(), allowed, send, gift, serial = (_chat, action) => action(), isolated = run => run(), log = console, signal }) {
    const today = now.toISOString().slice(0, 10), mmdd = today.slice(5), y = now.getUTCFullYear();
    const date = [y, now.getUTCMonth() + 1, now.getUTCDate()];
    const getMeta = db.prepare('SELECT v FROM meta WHERE k=?');
    const setMeta = db.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)');
    if (await isolated(() => getMeta.get('checkedDate')?.v) === today) return;
    const getConfig = db.prepare('SELECT config FROM settings WHERE chat=?');
    const settingsOf = chat => normalizeSettings(getConfig.get(chat)?.config);
    const getSent = db.prepare('SELECT last_year FROM sent WHERE chat=? AND key=?');
    const setSent = db.prepare('INSERT OR REPLACE INTO sent(chat,key,last_year) VALUES(?,?,?)');
    const jobs = await isolated(() => [
        ...db.prepare(`SELECT chat,xref,name AS n,birt_d AS d,birt_h AS h,birt_m AS m,deat_d AS dd,
            birt_abt AS abt,deat_abt AS dabt FROM indi WHERE birt_d IS NOT NULL`).all(),
        ...db.prepare(`SELECT f.chat,f.xref AS fx,h.name||'+'||w.name AS n,f.marr_d AS d,f.marr_abt AS mabt,f.div_d AS dd,f.div_abt AS dabt
            FROM fam f JOIN indi h ON h.chat=f.chat AND h.xref=f.husb
            JOIN indi w ON w.chat=f.chat AND w.xref=f.wife WHERE f.marr_d IS NOT NULL AND h.name<>'' AND w.name<>''`).all(),
    ]);
    const ambiguous = new Set([...Map.groupBy(jobs, row => row.chat).values()].flatMap(conflicts));
    const anniversaryPeers = new Set();
    for (const row of jobs.filter(row => isAnniversary(row, mmdd))) {
        const { chat, ...rec } = row;
        if (signal?.aborted) return;
        await serial(chat, async () => {
            if (signal?.aborted || !await allowed(chat) || !await isolated(() => settingsOf(chat).bell)) return;
            const textKey = rec.n + ' ' + rec.d;
            const shared = ambiguous.has(row);
            const { key, previous } = await isolated(() => {
                const key = shared || getSent.get(chat, annualKey(rec)) ? annualKey(rec) : textKey;
                // An old ambiguous send cannot be assigned to a specific record safely.
                const previous = Math.max(getSent.get(chat, key)?.last_year ?? 0, getSent.get(chat, textKey)?.last_year ?? 0);
                if (previous < y) setSent.run(chat, key, y);
                return { key, previous };
            });
            if (previous >= y) { anniversaryPeers.add(chat); return; }
            if (rec.h === null) { delete rec.h; delete rec.m; }
            let confirmed;
            try {
                confirmed = await send(chat, jubileeText(shared ? { ...rec, n: label(rec).slice(0, -11) } : rec, ''));
                log.log('annual:', chat);
            } catch (err) {
                await isolated(() => setSent.run(chat, key, previous));
                log.error('annual send failed:', err.message);
                return;
            }
            if (confirmed) {
                anniversaryPeers.add(chat);
                if (!shared) await gift?.(chat, textKey, today);
            }
        });
    }
    const summary = nowText(now);
    const peers = new Set([...await isolated(() => db.prepare('SELECT chat FROM settings UNION SELECT chat FROM indi').all().map(row => row.chat)), ...anniversaryPeers]);
    for (const peer of peers) {
        if (signal?.aborted) return;
        await serial(peer, async () => {
            if (signal?.aborted || !await allowed(peer)) return;
            const settings = await isolated(() => settingsOf(peer));
            if (!settings.bell && !REL_ORDER.some(key => settings[key])) return;
            const digestKey = 'digest:' + peer;
            if (await isolated(() => getMeta.get(digestKey)?.v) === today) return;
            const digest = religiousDigest(settings, date);
            let confirmed;
            try {
                confirmed = await send(peer, digest ? summary + '\n\n' + digest : summary);
                await isolated(() => setMeta.run(digestKey, today));
                log.log('digest:', peer);
            } catch (err) { log.error('digest send failed:', err.message); return; }
            if (confirmed && settings.bell && anniversaryPeers.has(peer)) await gift?.(peer, '', today);
        });
    }
    if (!signal?.aborted) await isolated(() => setMeta.run('checkedDate', today));
}

// Polling services keep this timer separate from their HTTP long poll.
function startPollingDaily({ state, call, signal, log = console, now = mskNow, serial }) {
    const allowed = async chat => {
        const group = await state.get(chat);
        return group ? group.status === 'approved' : chat > 0;
    };
    const send = async (chat_id, text) => {
        const result = await call('sendMessage', { chat_id, text }, stopped);
        if (!Number.isSafeInteger(result?.message_id) || result.message_id <= 0) throw new Error('Delivery not confirmed');
        return true;
    };
    const controller = new AbortController();
    const stopped = AbortSignal.any([signal, controller.signal]);
    let timer, running;
    function schedule() { if (!stopped.aborted) timer = setTimeout(run, untilNextDaily(now())); }
    function run() {
        if (stopped.aborted) return;
        running = sendDaily({ db: state.connection, now: now(), allowed, send, signal: stopped, log, serial, isolated: state.isolated })
            .catch(() => { if (!stopped.aborted) log.warn('Daily delivery failed'); }).finally(schedule);
    }
    stopped.addEventListener('abort', () => clearTimeout(timer), { once: true });
    if (now().getUTCHours() >= 9) run();
    else schedule();
    return async () => { controller.abort(); await running; };
}

module.exports = { sendDaily, startPollingDaily, untilNextDaily };
