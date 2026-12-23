import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createStore, ensureSchema } from '../tgcloud/lib/local-sqlite.cjs';
import { importStore } from '../tgcloud/lib/local-state.cjs';
import { pollingInbox, runPollingInbox } from '../tgcloud/lib/local-inbox.cjs';

test('polling leaves room for urgent updates and does not lose accepted work at capacity', { timeout: 2000 }, async () => {
    const store = createStore(':memory:');
    try {
        store.qr('INSERT INTO lr_poll_state(id,bot_id,offset) VALUES(1,99,0)');
        const inbox = pollingInbox(store.sq());
        const first = { update_id: 1, message: { chat: { id: 11 } } };
        const second = { update_id: 2, message: { chat: { id: 11 } } };
        const cancel = { update_id: 3, callback_query: { data: 'work:cancel:9', message: { chat: { id: 11 } } } };
        const stop = new AbortController(), release = Promise.withResolvers();
        const limits = [], handled = [];
        const state = { isolated: fn => fn(), async cancelWork() { handled.push('cancel'); release.resolve(); return true; } };
        await runPollingInbox({ state, inbox, signal: stop.signal, buffer: 2, reserve: 1, logCancel() {},
            async receive(signal, limit) {
                limits.push(limit);
                if (limits.length === 1) inbox.receive([first, second], 0);
                else if (limits.length === 2) inbox.receive([cancel], 3);
                else if (limits.length === 3) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
                else assert.fail('poller requested more than available');
            },
            async dispatch(update) {
                handled.push(update.update_id);
                if (update.update_id === 1) {
                    const end = state.watchWork();
                    await release.promise;
                    end();
                } else stop.abort();
            },
        });
        assert.equal(limits[0], 2);
        assert.equal(limits[1], 1);
        assert.deepEqual(handled, [1, 'cancel', 2]);
        assert.equal(inbox.count(), 1);
        assert.deepEqual(inbox.update(2), second);
        assert.equal(store.q1('SELECT offset FROM lr_poll_state').offset, 4);
    } finally { store.close(); }
});

test('legacy inbox keeps pending updates and the cursor while indexing group decisions', () => {
    const store = createStore(':memory:');
    try {
        const db = store.sq();
        db.exec('INSERT INTO lr_poll_state(id,bot_id,offset) VALUES(1,99,12)');
        const decision = { update_id: 11, callback_query: { data: 'group:yes:-44', message: { chat: { id: 7 } } } };
        db.prepare('INSERT INTO lr_inbox(update_id,payload) VALUES (?,?)').run(11, JSON.stringify(decision));
        const inbox = pollingInbox(db);
        assert.equal(inbox.receive([], 12), 12);
        assert.deepEqual(inbox.update(11), decision);
        assert.deepEqual(inbox.ready(-1, 0).map(Object.values), [[11, -44]]);
        assert.equal(pollingInbox(db).count(), 1);
    } finally { store.close(); }
});

const schema = db => db.prepare("SELECT name,type,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();

test('import requests reject stale or foreign taps, and rollback restores request and tree', () => {
    const store = createStore(':memory:');
    try {
        const db = store.sq(), imports = importStore(db);
        store.qr("INSERT INTO indi(chat,xref,name) VALUES (11,'P1','Old')");
        const first = imports.offer(11, 42, 'first.ged', 'old payload');
        imports.bind(11, first, 90);
        const second = imports.offer(11, 42, 'second.ged', 'new payload');
        imports.bind(11, second, 91);
        const match = (id, messageId, userId, chat = 11) => imports.match(chat, id, messageId, userId, 3600000);
        assert.equal(match(first, 90, 42), undefined);
        assert.equal(match(second, 90, 42), undefined);
        assert.equal(match(second, 91, 43), undefined);
        assert.equal(match(second, 91, 42, 12), undefined);
        assert.equal(match(second, 91, 42).text, 'new payload');
        db.exec('BEGIN');
        assert.equal(imports.consume(11, second), true);
        db.exec('DELETE FROM indi; ROLLBACK');
        assert.equal(store.q1('SELECT name FROM indi').name, 'Old');
        assert.ok(match(second, 91, 42));
        assert.equal(imports.consume(11, second), true);
        assert.equal(match(second, 91, 42), undefined);
    } finally { store.close(); }
});

test('fresh VK and polling databases have identical physical schemas', () => {
    const vk = createStore(':memory:');
    const polling = new DatabaseSync(':memory:');
    try {
        ensureSchema(polling, 'polling');
        assert.deepEqual(schema(polling), schema(vk.sq()));
    } finally { polling.close(); vk.close(); }
});

test('legacy polling tables move to the common schema without losing row IDs or relationships', () => {
    const db = new DatabaseSync(':memory:');
    try {
        db.exec(`CREATE TABLE indi(id INTEGER PRIMARY KEY, chat_id INTEGER, xref TEXT, name TEXT, birt_d TEXT,
                birt_h INTEGER, birt_m INTEGER, src_h INTEGER, src_m INTEGER, deat_d TEXT, deat_h INTEGER, deat_m INTEGER,
                dsrc_h INTEGER, dsrc_m INTEGER, sex TEXT, plac TEXT, deat_plac TEXT, note TEXT, birt_abt INTEGER, deat_abt INTEGER);
            CREATE TABLE fam(id INTEGER PRIMARY KEY, chat_id INTEGER, xref TEXT, adhoc INTEGER, husb TEXT, wife TEXT,
                marr_d TEXT, marr_plac TEXT, div_d TEXT, div_plac TEXT, note TEXT, marr_abt INTEGER, div_abt INTEGER);
            CREATE TABLE chil(id INTEGER PRIMARY KEY, chat_id INTEGER, fam TEXT, indi TEXT, adopted INTEGER);
            CREATE TABLE edges(id INTEGER PRIMARY KEY, chat_id INTEGER, parent TEXT, child TEXT, who TEXT, fam_xref TEXT, pair_cand TEXT);
            CREATE TABLE settings(chat_id INTEGER PRIMARY KEY, config TEXT);
            INSERT INTO indi(id,chat_id,xref,name,birt_d,note) VALUES (21,-10,'P1','Parent','1980-01-01','note'), (22,-10,'P2','Child','2000-01-01',NULL);
            INSERT INTO fam(id,chat_id,xref,husb) VALUES (31,-10,'F1','P1');
            INSERT INTO chil VALUES (41,-10,'F1','P2',1);
            INSERT INTO edges VALUES (51,-10,'Parent 1980-01-01','Child 2000-01-01','p','F1','[]');
            INSERT INTO settings VALUES (-10,'{"bell":false}');`);
        ensureSchema(db, 'polling');
        const migrated = schema(db);
        ensureSchema(db, 'polling');
        assert.deepEqual(schema(db), migrated);
        const fresh = createStore(':memory:');
        try { assert.deepEqual(migrated, schema(fresh.sq())); }
        finally { fresh.close(); }
        assert.deepEqual(db.prepare('SELECT rowid,xref,note FROM indi ORDER BY rowid').all().map(Object.values), [[21, 'P1', 'note'], [22, 'P2', null]]);
        assert.deepEqual(Object.values(db.prepare('SELECT rowid,adhoc,husb FROM fam').get()), [31, 0, 'P1']);
        assert.deepEqual(Object.values(db.prepare('SELECT rowid,fam,indi,adopted FROM chil').get()), [41, 'F1', 'P2', 1]);
        assert.deepEqual(Object.values(db.prepare('SELECT id,fam,cmid,pairCand FROM links').get()), [51, 'F1', 0, '[]']);
        assert.equal(db.prepare('SELECT config FROM settings WHERE chat=-10').get().config, '{"bell":false}');
        assert.equal(db.prepare('SELECT status FROM lr_group_access WHERE chat_id=-10').get().status, 'approved');
    } finally { db.close(); }
});
