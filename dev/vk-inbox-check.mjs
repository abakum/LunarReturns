import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readHistory } from '../vk/lib/catch-up.js';
import { vkInbox } from '../vk/lib/inbox.js';
import { createStore } from '../tgcloud/lib/local-sqlite.cjs';

const date = Math.floor(Date.now() / 1000);
const post = (cmid, text, peer_id = 11) => ({ peer_id, conversation_message_id: cmid, date, id: 0, from_id: peer_id, text });
const update = (type, object) => ({ type, object, group_id: 99 });
const incoming = (...args) => update('message_new', { message: post(...args) });

test('history pages overlap, keep oldest-first order, and stop at a deleted boundary', async () => {
    const posts = [post(109), post(107), post(103), post(101), post(99)];
    const offsets = [], pauses = [];
    const api = async (_, { offset, count }) => {
        offsets.push(offset);
        if (offsets.length === 2) throw Object.assign(new Error('Temporary'), { httpStatus: 503 });
        return { items: posts.slice(offset, offset + count) };
    };
    const result = await readHistory(api, 11, 100, 0, ms => pauses.push(ms), 3);
    assert.deepEqual(offsets, [0, 2, 2]);
    assert.deepEqual(pauses, [1000]);
    assert.equal(result.upper, 109);
    assert.deepEqual(result.posts.map(p => p.conversation_message_id), [101, 103, 107, 109]);
    assert.deepEqual(await readHistory(async () => ({ items: [] }), 11, 100, 0), { upper: 100, posts: [] });
    for (const invalid of [undefined, {}, { items: [post(9), post(10)] }])
        await assert.rejects(readHistory(async () => invalid, 11, 0, 0), /Invalid history page/);
    await assert.rejects(readHistory(async () => ({ items: [], count: 2 }), 11, 0, 0), /Incomplete history page/);
    await assert.rejects(readHistory(async () => ({ items: posts.slice(0, 3) }), 11, 100, 0, null, 3), /changed during pagination/);
    let denied = 0;
    await assert.rejects(readHistory(async () => {
        denied++;
        throw Object.assign(new Error('Access denied'), { vkCode: 15 });
    }, 11, 0, 0), /Access denied/);
    assert.equal(denied, 1);
});

async function fixture(t, onRequest) {
    const dir = await mkdtemp(join(tmpdir(), 'lr-vk-inbox-'));
    const dbPath = join(dir, 'vk.db');
    const requests = [], output = [];
    let origin, child, closed, sent = 800, credentials = 0;
    const seed = createStore(dbPath);
    const server = createServer(async (req, res) => {
        const url = new URL(req.url, origin);
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const p = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
        const reply = value => res.end(JSON.stringify(value));
        const method = url.pathname.replace('/method/', '');
        const request = { method, p, q: Object.fromEntries(url.searchParams), reply, ok: response => reply({ response }) };
        requests.push(request);
        if (onRequest(request)) return;
        switch (method) {
        case 'groups.getById': return request.ok({ groups: [{ id: 99, screen_name: 'test' }] });
        case 'groups.getLongPollServer': return request.ok({ server: origin + '/poll', key: `k${++credentials}`, ts: 'provider' });
        case 'groups.getMembers': return request.ok({ items: [{ id: 11, role: 'creator' }] });
        case 'messages.getHistory': return request.ok({ items: [] });
        case 'messages.getByConversationMessageId': return request.ok({ items: [] });
        case 'messages.send': return request.ok(p.peer_ids ? [{ peer_id: Number(p.peer_ids), conversation_message_id: ++sent }] : ++sent);
        default: return request.ok(1);
        }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${server.address().port}`;
    const stop = async () => { if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await closed; };
    t.after(async () => {
        await stop();
        seed.close();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await rm(dir, { recursive: true, force: true });
    });
    return {
        requests, output, seed,
        start(hook = '') {
            const code = `import { DatabaseSync } from 'node:sqlite';
                const fetch = globalThis.fetch;
                const origin = ${JSON.stringify(origin)};
                globalThis.fetch = (input, options) => {
                    let url = new URL(input);
                    if (url.origin === 'https://api.vk.com') url = new URL(url.pathname, origin);
                    if (url.origin !== origin) throw new Error('External request');
                    return fetch(url, options);
                };
                ${hook}`;
            child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(code), 'lunarreturns.js'], {
                env: { ...process.env, TZ: 'UTC', VK_TOKEN: 'test', VK_GROUP_ID: '99', LR_DB: dbPath, LOG_VK_TIMINGS: '1' },
            });
            for (const stream of [child.stdout, child.stderr]) stream.on('data', data => output.push(data.toString()));
            closed = once(child, 'close');
            return closed;
        },
        stop,
        read(sql, ...args) {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
                db.exec('PRAGMA busy_timeout=1000');
                return db.prepare(sql).all(...args).map(row => ({ ...row }));
            } finally { db.close(); }
        },
        async until(check) {
            for (let time = Date.now() + 9000; Date.now() < time; ) {
                const value = check();
                if (value) return value;
                if (child.exitCode !== null) break;
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            assert.fail('Condition did not arrive:\n' + output.join(''));
        },
    };
}

test('VK resumes a batch across crashes before and after its commit, including callbacks and reactions', { timeout: 30000 }, async t => {
    const updates = [incoming(101, 'Первый 2000-01-01'), update('message_event', {
        peer_id: 11, event_id: 'tap', user_id: 11, conversation_message_id: 700, payload: { c: 'unknown' },
    }), update('message_reaction_event', { peer_id: 11, cmid: 700, reacted_id: 11, reaction_id: 32 })];
    let epoch = 0;
    const f = await fixture(t, r => {
        if (r.method !== '/poll') return false;
        if (r.q.ts === 'provider') r.reply({ ts: 'next', updates });
        else if (r.q.ts === 'next' && r.q.wait === '1') r.reply({ ts: 'next', updates: [] });
        else if (epoch === 3 && r.q.ts === 'next' && r.q.key === 'k3') r.reply({ failed: 2 });
        return true;
    });
    f.seed.qr("INSERT INTO meta(k,v) VALUES ('checkedDate',?)", new Date(Date.now() + 10800000).toISOString().slice(0, 10));
    f.seed.close();
    const crash = before => `const exec = DatabaseSync.prototype.exec;
        DatabaseSync.prototype.exec = function(sql) {
            const stop = sql === 'COMMIT' && this.prepare("SELECT 1 FROM sqlite_schema WHERE name='lr_vk_inbox'").get()
                && this.prepare('SELECT 1 FROM lr_vk_inbox WHERE payload IS NOT NULL').get();
            if (stop && ${before}) process.exit(81);
            const value = exec.call(this, sql);
            if (stop) process.exit(81);
            return value;
        };`;
    assert.equal((await f.start(crash(true)))[0], 81);
    assert.deepEqual(f.read('SELECT ts FROM lr_vk_cursor'), [{ ts: 'provider' }]);
    assert.deepEqual(f.read('SELECT seq FROM lr_vk_inbox'), []);
    assert.equal((await f.start(crash(false)))[0], 81);
    assert.deepEqual(f.read('SELECT ts FROM lr_vk_cursor'), [{ ts: 'next' }]);
    assert.equal(f.read('SELECT seq FROM lr_vk_inbox WHERE payload IS NOT NULL').length, 3);
    epoch = 3;
    f.start();
    await f.until(() => f.read('SELECT seq FROM lr_vk_inbox WHERE payload IS NOT NULL').length === 0);
    await f.until(() => f.requests.some(r => r.method === '/poll' && r.q.key === 'k4' && r.q.ts === 'next'));
    assert.deepEqual(f.read('SELECT name FROM indi'), [{ name: 'Первый' }]);
    assert.equal(f.requests.filter(r => r.method === 'messages.sendMessageEventAnswer' && r.p.event_id === 'tap').length, 1);
    assert.equal(f.requests.filter(r => r.method === 'messages.getByConversationMessageId').length, 1);
    assert.deepEqual(f.read('SELECT cmid,payload FROM lr_vk_inbox'), [{ cmid: 101, payload: null }]);
    assert.equal(f.requests.filter(r => r.method === '/poll' && r.q.ts === 'provider').length, 2);
});

test('VK merges Long Poll and history after a lost cursor, then prunes only a committed chat boundary', { timeout: 22500 }, async t => {
    const A = 11, B = 22;
    const history = [post(104, '/bell0', A), post(103, 'НеПовторять 2000-01-01', A),
        post(101, 'Догнать 2000-01-01', A), post(99, 'Старое 2000-01-01', A)];
    let epoch = 0, held;
    const f = await fixture(t, r => {
        const peer = Number(r.p.peer_id);
        if (r.method === 'messages.getHistory' && peer === B) return r.reply({ error: { error_code: 15 } }), true;
        if (r.method === 'messages.getHistory' && peer === A) {
            if (epoch === 1) held = r;
            else r.ok({ items: history });
            return true;
        }
        if (r.method !== '/poll') return false;
        if (r.q.ts === 'expired') r.reply({ failed: 1, ts: 'gap' });
        else if (r.q.ts === 'gap') r.reply({ ts: 'live', updates: [incoming(103, 'НеПовторять 2000-01-01', A), incoming(8, '/', B)] });
        else if (r.q.wait === '1') r.reply({ ts: 'live', updates: [] });
        return true;
    });
    f.seed.qr("INSERT INTO meta(k,v) VALUES ('checkedDate',?)", new Date(Date.now() + 10800000).toISOString().slice(0, 10));
    const inbox = vkInbox(f.seed.sq(), 99, date - 100);
    inbox.setCursor('expired');
    inbox.confirm(A, 100);
    inbox.confirm(B, 7);
    inbox.stage(A, [post(103, 'НеПовторять 2000-01-01', A)], msg => msg);
    inbox.complete(inbox.heads()[0]);
    f.seed.close();

    epoch = 1;
    const crashed = f.start(`const exec = DatabaseSync.prototype.exec;
        DatabaseSync.prototype.exec = function(sql) {
            if (sql === 'COMMIT' && this.prepare("SELECT 1 FROM sqlite_schema WHERE name='lr_vk_history'").get()
                && this.prepare('SELECT 1 FROM lr_vk_history WHERE peer=11 AND cmid=104').get()) process.exit(83);
            return exec.call(this, sql);
        };`);
    await f.until(() => held);
    await f.until(() => f.requests.some(r => r.method === 'messages.send' && Number(r.p.peer_id) === B));
    assert.deepEqual(f.read('SELECT cmid FROM lr_vk_history WHERE peer=?', A), [{ cmid: 100 }]);
    assert.deepEqual(f.read('SELECT name FROM indi'), []);
    held.ok({ items: history });
    assert.equal((await crashed)[0], 83);
    assert.deepEqual(f.read('SELECT peer,cmid FROM lr_vk_history ORDER BY peer'), [{ peer: A, cmid: 100 }, { peer: B, cmid: 7 }]);
    assert.deepEqual(f.read('SELECT cmid FROM lr_vk_inbox WHERE peer=? ORDER BY cmid', A), [101, 103, 104].map(cmid => ({ cmid })));
    assert.deepEqual(f.read('SELECT name FROM indi'), [{ name: 'Догнать' }]);
    epoch = 2;
    f.start();
    await f.until(() => f.read('SELECT cmid FROM lr_vk_history WHERE peer=?', A)[0]?.cmid === 104);
    assert.deepEqual(f.read('SELECT peer,cmid,payload FROM lr_vk_inbox'), [{ peer: B, cmid: 8, payload: null }]);
    assert.deepEqual(f.read('SELECT name FROM indi'), [{ name: 'Догнать' }]);
    assert.equal(f.requests.filter(r => r.method === 'messages.send' && r.p.message.startsWith('Догнать')).length, 1);
});

test('VK prefers the saved Long Poll reply over its history copy and restores order', { timeout: 15000 }, async t => {
    const command = incoming(102, 'Новое 2000-01-01');
    command.object.message.reply_message = post(101, 'Старое 2000-01-01');
    const f = await fixture(t, r => {
        if (r.method === 'messages.getHistory') return r.ok({ items: [post(102, command.object.message.text), post(101, 'Старое 2000-01-01'), post(99, 'НеНадо 1990-01-01')] }), true;
        if (r.method !== '/poll') return false;
        if (r.q.ts === 'saved') r.reply({ ts: 'more', updates: [command] });
        else if (r.q.wait === '1') r.reply({ ts: 'more', updates: [] });
        return true;
    });
    f.seed.qr("INSERT INTO meta(k,v) VALUES ('checkedDate',?)", new Date(Date.now() + 10800000).toISOString().slice(0, 10));
    const inbox = vkInbox(f.seed.sq(), 99, date - 100);
    inbox.setCursor('saved');
    inbox.confirm(11, 100);
    f.seed.close();
    f.start();
    await f.until(() => f.read('SELECT cmid FROM lr_vk_history WHERE peer=11')[0].cmid === 102);
    assert.deepEqual(f.read('SELECT name,xref FROM indi'), [{ name: 'Новое', xref: 'P1' }]);
    assert.deepEqual(f.read('SELECT * FROM lr_vk_inbox'), []);
});

test('VK does not reapply a committed GEDCOM replacement after process exit before its response', { timeout: 15000 }, async t => {
    const ged = '0 HEAD\n1 GEDC\n2 VERS 5.5.1\n0 @I1@ INDI\n1 NAME Первый\n1 BIRT\n2 DATE 1 JAN 2000\n0 TRLR';
    const f = await fixture(t, r => {
        if (r.method !== '/poll') return false;
        if (r.q.ts === 'provider') r.reply({ ts: 'done', updates: [incoming(101, ged)] });
        else if (r.q.wait === '1') r.reply({ ts: 'done', updates: [] });
        return true;
    });
    f.seed.qr("INSERT INTO meta(k,v) VALUES ('checkedDate',?)", new Date(Date.now() + 10800000).toISOString().slice(0, 10));
    f.seed.sq().exec(`CREATE TABLE writes(n INTEGER); CREATE TRIGGER track_write AFTER INSERT ON indi
        BEGIN INSERT INTO writes VALUES (1); END`);
    f.seed.close();
    assert.equal((await f.start(`const exec = DatabaseSync.prototype.exec;
        DatabaseSync.prototype.exec = function(sql) {
            const result = exec.call(this, sql);
            if (sql === 'COMMIT' && this.prepare("SELECT 1 FROM sqlite_schema WHERE name='lr_vk_inbox'").get()
                && this.prepare('SELECT 1 FROM lr_vk_inbox WHERE applied=1').get()) process.exit(82);
            return result;
        };`))[0], 82);
    assert.deepEqual(f.read('SELECT applied FROM lr_vk_inbox'), [{ applied: 1 }]);
    f.start();
    await f.until(() => f.read('SELECT applied FROM lr_vk_inbox WHERE payload IS NULL').length);
    assert.deepEqual(f.read('SELECT n FROM writes'), [{ n: 1 }]);
    assert.deepEqual(f.read('SELECT name FROM indi'), [{ name: 'Первый' }]);
    assert.ok(!f.requests.some(r => r.method === 'messages.send' && /^✅ древо:/.test(r.p.message)));
});

test('VK retries an unexpected handler failure without releasing later events from that chat', { timeout: 15000 }, async t => {
    let fail = true;
    const f = await fixture(t, r => {
        if (r.method === '/poll') {
            if (r.q.ts === 'provider') r.reply({ ts: 'retry', updates: [incoming(11, '/', 11), incoming(12, '/bell0', 11), incoming(21, '/', 22)] });
            return true;
        }
        if (r.method === 'messages.send' && Number(r.p.peer_id) === 11 && fail) {
            fail = false;
            r.reply({ error: { error_code: 10 } });
            return true;
        }
        return false;
    });
    f.seed.qr("INSERT INTO meta(k,v) VALUES ('checkedDate',?)", new Date(Date.now() + 10800000).toISOString().slice(0, 10));
    f.seed.close();
    f.start();
    const sends = () => f.requests.filter(r => r.method === 'messages.send');
    await f.until(() => sends().some(r => Number(r.p.peer_id) === 22));
    assert.deepEqual(f.read('SELECT cmid FROM lr_vk_inbox WHERE peer=11 AND payload IS NOT NULL ORDER BY cmid'), [{ cmid: 11 }, { cmid: 12 }]);
    await f.until(() => sends().some(r => r.p.message.includes('выключены')));
    const peers = sends().map(r => Number(r.p.peer_id));
    assert.deepEqual(peers.slice(0, 2).sort(), [11, 22]);
    assert.deepEqual(peers.slice(2), [11, 11]);
});

test('VK keeps a nonadvancing or invalid batch from moving the saved cursor', { timeout: 15000 }, async t => {
    const invalid = [
        { ts: 'provider', updates: [incoming(1, '/')] },
        { ts: 'other', updates: [null] },
    ];
    const f = await fixture(t, r => {
        if (r.method !== '/poll') return false;
        if (invalid.length) r.reply(invalid.shift());
        return true;
    });
    f.seed.close();
    f.start();
    await f.until(() => f.output.join('').split('Invalid Long Poll batch').length === 3);
    assert.deepEqual(f.requests.filter(r => r.method === '/poll').map(r => r.q.ts), ['provider', 'provider']);
    assert.deepEqual(f.read('SELECT ts FROM lr_vk_cursor'), [{ ts: 'provider' }]);
    assert.deepEqual(f.read('SELECT seq FROM lr_vk_inbox'), []);
});
