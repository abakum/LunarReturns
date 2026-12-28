import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore } from '../tgcloud/lib/local-sqlite.cjs';
import { sendDaily, startPollingDaily, untilNextDaily } from '../tgcloud/lib/local-daily.cjs';
import { jubileeText } from '../tgcloud/lib/text.js';
import { localAnniversaries, localBellText } from '../tgcloud/lib/local-events.cjs';
import { eventListText } from '../tgcloud/lib/tree.cjs';
import { cutLines } from '../tgcloud/lib/flat.cjs';

test('daily uses Moscow dates, skips blocked chats and preserves annual and daily delivery marks', async t => {
    const store = createStore(':memory:');
    t.after(store.close);
    const { sq, qr, q1 } = store;
    for (const [chat, xref, name, date, abt] of [
        [11, 'P1', 'Анна', '1900-01-01', null], [-20, 'P1', 'Иван', '1900-01-01', null],
        [-30, 'P1', 'Борис', '1900-01-01', null], [12, 'P1', 'Мария', '1900-01-01', 3],
        [11, 'P2', 'Олег', null, null],
    ]) qr('INSERT INTO indi(chat,xref,name,birt_d,birt_abt) VALUES(?,?,?,?,?)', chat, xref, name, date, abt);
    qr("INSERT INTO fam(chat,xref,husb,wife,marr_d) VALUES(11,'F1','P2','P1','2000-01-13')");
    qr('INSERT INTO settings(chat,config) VALUES(-30,?)', '{"bell":false}');
    const sent = [], gifts = [];
    const args = { db: sq(), now: new Date('2026-01-13T09:00:00Z'), allowed: chat => chat !== -20,
        send: async (chat, text) => { sent.push([chat, text.split('\n')[0]]); return true; },
        gift: (...args) => gifts.push(args), log: { log() {}, error: assert.fail } };
    await sendDaily(args);
    await sendDaily(args);
    assert.deepEqual(sent.map(([chat]) => chat), [11, 11, 11, 12]);
    assert.match(sent[0][1], /^Анна 1900_01_13/);
    assert.match(sent[1][1], /^Олег\+Анна 2000-01-13/);
    assert.match(sent[2][1], /^Сейчас 2026-01-13 09:00/);
    assert.deepEqual(gifts, [[11, 'Анна 1900-01-01', '2026-01-13'], [11, 'Олег+Анна 2000-01-13', '2026-01-13'], [11, '', '2026-01-13']]);
    qr("DELETE FROM meta WHERE k='checkedDate'");
    await sendDaily(args);
    assert.equal(sent.length, 4);
    assert.equal(q1("SELECT v FROM meta WHERE k='checkedDate'").v, '2026-01-13');
});

test('failed anniversary rolls back only its yearly mark; the next slot is 09:00 Moscow', async t => {
    const { sq, qr, q1, close } = createStore(':memory:');
    t.after(close);
    qr("INSERT INTO indi(chat,xref,name,birt_d) VALUES(11,'P1','Анна','2000-01-13')");
    let calls = 0;
    await sendDaily({ db: sq(), now: new Date('2026-01-13T09:00:00Z'), allowed: () => true,
        send: async () => { if (++calls === 1) throw new Error('not delivered'); return true; }, log: { log() {}, error() {} } });
    assert.equal(calls, 2);
    assert.equal(q1('SELECT last_year FROM sent').last_year, 0);
    assert.equal(q1("SELECT v FROM meta WHERE k='digest:11'").v, '2026-01-13');
    assert.equal(untilNextDaily(new Date('2026-01-13T08:59:59.500Z')), 500);
    assert.equal(untilNextDaily(new Date('2026-01-13T09:00:00Z')), 86400000);
});

test('polling startup after 09:00 catches up only once and does not send to unapproved groups', async t => {
    const store = createStore(':memory:');
    t.after(store.close);
    store.qr('INSERT INTO settings(chat) VALUES (11),(-20),(-30)');
    const attempts = [];
    const done = Promise.withResolvers();
    const opts = { state: { connection: store.sq(), get: id => id === -20 ? { status: 'approved' } : undefined },
        signal: new AbortController().signal, now: () => new Date('2026-01-13T10:00:00Z'),
        log: { log: (_, id) => { if (id === 11) done.resolve(); }, warn: assert.fail, error: assert.fail },
        call: async (method, { chat_id }) => { attempts.push([method, chat_id]); return { message_id: 1 }; } };
    const stop = startPollingDaily(opts);
    try { await done.promise; } finally { await stop(); }
    assert.deepEqual(attempts, [['sendMessage', -20], ['sendMessage', 11]]);
    const restart = startPollingDaily(opts);
    await restart();
    assert.equal(attempts.length, 2);
});

test('WB scheduled anniversaries hide future years without changing the daily summary', async t => {
    const store = createStore(':memory:');
    t.after(store.close);
    store.qr("INSERT INTO indi(chat,xref,name,birt_d) VALUES(11,'P1','Анна <&>','1980-12-28')");
    const published = [];
    const done = Promise.withResolvers();
    const stop = startPollingDaily({ state: { connection: store.sq(), get: () => null },
        signal: new AbortController().signal, now: () => new Date('2026-12-28T09:00:00Z'), htmlJubileeText: jubileeText,
        log: { log: stage => { if (stage === 'digest:') done.resolve(); }, warn: assert.fail, error: assert.fail },
        call: async (method, params) => {
            assert.equal(method, 'sendMessage');
            published.push(params);
            return { message_id: published.length };
        } });
    try { await done.promise; } finally { await stop(); }
    assert.equal(published.length, 2);
    const [annual, summary] = published;
    assert.equal(annual.parse_mode, 'HTML');
    assert.match(annual.text, /^Анна &lt;&amp;&gt; 1980-12-28/);
    assert.match(annual.text, /#2026г[^\n]*\n<tg-spoiler>#2028г[^\n]*<\/tg-spoiler>$/);
    assert.equal(summary.parse_mode, undefined);
    assert.match(summary.text, /^Сейчас 2026-12-28 09:00/);
    assert.equal(store.q1('SELECT last_year FROM sent').last_year, 2026);
});

test('local event reads iterate without pages and preserve collisions and Bell order', async t => {
    const store = createStore(':memory:');
    t.after(store.close);
    const raw = store.sq(), queries = [];
    const db = { prepare(sql) {
        queries.push(sql);
        assert.doesNotMatch(sql, /\bLIMIT\b|\bOFFSET\b/i);
        const stmt = raw.prepare(sql);
        return { iterate: args => stmt.iterate(args) };
    } };
    const events = Array.from({ length: 2048 }, (_, i) => ({ n: `Person ${i}`, d: '1980-02-07' }));
    const insert = raw.prepare('INSERT INTO indi(chat,xref,name,birt_d,birt_abt) VALUES (11,?,?,?,?)');
    for (const [i, row] of events.entries()) insert.run(`I${i}`, row.n, row.d, null);
    insert.run('exact', 'Shared', '1900-01-01', null);
    insert.run('rough', 'Shared', '1900-01-01', 3);
    insert.run('precise', 'Partner', null, null);
    insert.run('other', 'Other', '1990-01-14', null);
    store.qr("INSERT INTO indi(chat,xref,name,birt_d) VALUES (12,'exact','Shared','1900-01-01')");
    store.qr("INSERT INTO fam(chat,xref,husb,wife,marr_d) VALUES (11,'F1','exact','precise','2000-01-13'),(11,'F2','exact','precise','2000-01-13')");
    const today = localAnniversaries(db, '01-13', { chat: 11 });
    assert.deepEqual(today.map(({ event }) => event.xref ?? event.fx), ['exact', 'F1']);
    const vk = localAnniversaries(db, '01-13', { chat: 11, mode: 'vk', findConflicts: true });
    assert.deepEqual(vk.map(({ event, shared }) => [event.xref ?? event.fx, shared]), [['exact', true], ['F1', true], ['F2', true]]);
    const daily = localAnniversaries(db, '01-13', { mode: 'daily', findConflicts: true });
    assert.deepEqual(daily.map(({ event, shared }) => [event.chat, event.xref ?? event.fx, shared]),
        [[11, 'exact', true], [12, 'exact', false], [11, 'F1', true], [11, 'F2', true]]);
    assert.ok(queries.some(sql => sql.includes('substr(birt_d,6,5)=:mmdd')));
    assert.ok(queries.some(sql => sql.includes('substr(f.marr_d,6,5)=:mmdd')));

    events.push({ n: 'Shared', d: '1900-01-01' }, { n: 'Other', d: '1990-01-14' }, { n: 'Shared+Partner', d: '2000-01-13' });
    const expected = cutLines(eventListText(events, false, '01-13'), 4000);
    assert.equal(cutLines(localBellText(db, 11, '01-13'), 4000), expected);
});
