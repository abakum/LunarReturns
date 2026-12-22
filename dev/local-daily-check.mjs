import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore } from '../tgcloud/lib/local-sqlite.cjs';
import { sendDaily, startPollingDaily, untilNextDaily } from '../tgcloud/lib/local-daily.cjs';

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
