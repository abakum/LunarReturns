import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createStore, ensureSchema } from '../tgcloud/lib/local-sqlite.cjs';

const schema = db => db.prepare("SELECT name,type,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();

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
