import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { focusListMessage } from '../tgcloud/lib/tree.cjs';
import localFocus from '../tgcloud/lib/local-focus.cjs';
import { ensureSchema } from '../tgcloud/lib/local-sqlite.cjs';

const sql = `
CREATE TABLE indi (id INTEGER PRIMARY KEY, chat_id INTEGER, xref TEXT, name TEXT, birt_d TEXT, birt_h INTEGER, birt_m INTEGER,
    src_h INTEGER, src_m INTEGER, birt_abt INTEGER, deat_abt INTEGER, deat_d TEXT, deat_h INTEGER, deat_m INTEGER,
    dsrc_h INTEGER, dsrc_m INTEGER, sex TEXT, plac TEXT, deat_plac TEXT, note TEXT, UNIQUE(chat_id,xref));
CREATE TABLE fam (id INTEGER PRIMARY KEY, chat_id INTEGER, xref TEXT, husb TEXT, wife TEXT, marr_d TEXT, marr_abt INTEGER,
    marr_plac TEXT, div_d TEXT, div_abt INTEGER, div_plac TEXT, note TEXT, adhoc INTEGER, UNIQUE(chat_id,xref));
CREATE TABLE chil (id INTEGER PRIMARY KEY, chat_id INTEGER, fam TEXT, indi TEXT, adopted INTEGER);
CREATE TABLE edges (id INTEGER PRIMARY KEY, chat_id INTEGER, parent TEXT, child TEXT, who TEXT, fam_xref TEXT, pair_cand TEXT);
CREATE TABLE settings (chat_id INTEGER PRIMARY KEY, config TEXT);
INSERT INTO indi (chat_id,xref,name,birt_d,sex) VALUES
    (55,'I1','Анна','1970-01-07','F'),(55,'I2','Борис','1972-02-08','M'),
    (55,'I3','Вера','2000-03-09','F'),(55,'I4','Галина','2000-03-09','F'),(55,'I5','Дальняя','2010-02-07','F'),
    (55,'I6','Тёзка','1991-01-01','F'),(55,'I7','Тёзка','1991-01-01','M'),(55,'I8','БезДата',NULL,'M'),
    (56,'I1','Чужая','1970-01-07','F'),(55,'I9','Старый','1918-01-31','M'),(55,'I10','Анна+Борис','1988-11-01','M'),
    (55,'I11','Анна+Чужая','1988-11-01','M'),(55,'I12','Анна','1974-01-07','F'),(55,'I13','Борис','1976-02-08','M'),
    (55,'I14','Дед','1930-01-01','M'),(55,'I#15','Муж','1897-01-01','M'),(55,'I16','Точность','1880-02-01','F');
UPDATE indi SET note='примечание',deat_d='2020-05-01',deat_h=18,deat_m=42,deat_plac='Пермь' WHERE xref='I8';
UPDATE indi SET birt_h=12,birt_m=2,deat_abt=20 WHERE xref='I1' AND chat_id=55;
UPDATE indi SET birt_abt=1 WHERE xref='I16';
INSERT INTO fam (chat_id,xref,husb,wife,marr_d,marr_abt) VALUES
    (55,'F1','I2','I1','1995-05-01',0),(55,'F2','I13','I12','1995-05-01',3),
    (55,'F3',NULL,'I1','1997-05-02',3),(55,'F4','I#15','I1','1997-05-02',0),
    (55,'F5','I8',NULL,NULL,NULL),(55,'F6','I14',NULL,NULL,NULL),(56,'F1',NULL,'I1','1995-05-01',0),
    (55,'F7','I1','I2','1999-06-01',3),(55,'F8','I1','I2','1999-06-01',0),
    (55,'F9','Unknown',NULL,'1999-06-01',0),(55,'F10','I2','I1','2001-07-01',0);
UPDATE fam SET div_d='2010-12-01',div_abt=3 WHERE xref='F10';
INSERT INTO chil (chat_id,fam,indi) VALUES (55,'F1','I3'),(55,'F1','I4'),(55,'F5','I1'),(55,'F5','I2'),(55,'F6','I8');
INSERT INTO edges (chat_id,parent,child) VALUES
    (55,'Анна 1970-01-07','Вера 2000-03-09'),(55,'Борис 1972-02-08','Вера 2000-03-09'),
    (55,'Анна 1970-01-07','Галина 2000-03-09'),(55,'Борис 1972-02-08','Галина 2000-03-09'),
    (55,'Вера 2000-03-09','Дальняя 2010-02-07'),(55,'Анна 1970-01-07','Тёзка 1991-01-01');
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2200)
INSERT INTO indi (chat_id,xref,name,birt_d) SELECT 55,'Z'||i,'Noise '||i,'2000-05-11' FROM n;
`;

test('cloud focus uses bounded SQL with WB address, Bell and family parity', async t => {
    const cloud = new DatabaseSync(':memory:'), local = new DatabaseSync(':memory:');
    t.after(() => { cloud.close(); local.close(); });
    cloud.exec(sql);
    local.exec(sql);
    ensureSchema(local, 'polling');

    const calls = [];
    const db = {
        async get(query, args) {
            calls.push({ query, args });
            return cloud.prepare(query).get(args);
        },
        async all(query, args) {
            const rows = cloud.prepare(query).all(args);
            const max = query.includes('birt_abt AS birtAbt') ? 4 : 1024;
            if (rows.length > max) throw new Error('SQLITE_TOOBIG');
            calls.push({ query, args, rows });
            return rows;
        },
    };
    globalThis.cloudFocusTestDb = db;
    const sdk = 'data:text/javascript,' + encodeURIComponent(`export const db=globalThis.cloudFocusTestDb, api={}; export class InputFile{}; export class BotApiError{}`);
    const sdkDb = new URL('./sdk-mock/db.js', import.meta.url).href;
    const prefix = new URL('../tgcloud/', import.meta.url).href;
    const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
        if (context.parentURL?.startsWith(prefix) && specifier === 'sdk') return { url: sdk, shortCircuit: true };
        if (context.parentURL?.startsWith(prefix) && specifier === 'sdk/db') return { url: sdkDb, shortCircuit: true };
        return nextResolve(specifier, context);
    } });
    t.after(() => { hooks.deregister(); delete globalThis.cloudFocusTestDb; });
    const { addressedEvents, eventAt, focusBell, focusSelection, familyFocusSelection } = await import('../tgcloud/lib/cloud-focus.js');

    for (const [target, ids] of [
        ['Старый 1918_02_13', ['I9']], ['Старый 1918.02.13', ['I9']], ['Старый 1918-02', ['I9']],
        ['Анна+Борис 1988-11-01', ['I10']], ['Борис+Анна 1995-05', ['F1', 'F2']], ['Муж+Анна 1997-05-02', ['F3', 'F4']],
        ['Тёзка 1991', ['I6', 'I7']], ['Тёзка ~p:I7 1991-01-01', ['I7']], ['Муж ~p:I%2315 1897-01-01', ['I#15']],
        ['Борис+Анна ~f:F2 1995-05-01', ['F2']], ['Борис+Анна 1995-05-01?', ['F2']],
        ['Точность 1880-02', ['I16']], ['Тёзка ~p:% 1991-01-01', []], ['Тёзка ~p:I6 1991-01-02', []],
    ]) {
        const found = await addressedEvents(55, target);
        assert.deepEqual(found, localFocus.addressedEvents(local, 55, target), target);
        assert.deepEqual(found.map(r => r.xref ?? r.fx), ids, target);
    }
    assert.deepEqual(await addressedEvents(56, 'Анна 1970'), []);
    for (const [xref, kind] of [['I8', 'dateless'], ['I8', 'person'], ['I1', 'person'], ['I1', 'dateless'], ['F3', 'family'], ['F9', 'family']]) {
        assert.deepEqual(await eventAt(55, xref, kind), localFocus.eventAt(local, 55, xref, kind));
    }
    assert.equal((await eventAt(56, 'I1', 'person')).n, 'Чужая');
    assert.ok(calls.filter(({ rows }) => rows).every(({ query }) => query.includes('id>:after') && query.includes('LIMIT :size')));

    const root = 'Анна 1970-01-07', mmdd = '02-01';
    for (const want of [1, 2, 5]) for (const chain of [false, true]) {
        calls.length = 0;
        const options = { mmdd, chain, heading: { key: root } };
        const { timing, ...result } = await focusBell(55, root, want, options);
        const { timing: localTiming, ...expected } = localFocus.focusBell(local, 55, root, want, options);
        assert.deepEqual(result, expected);
        assert.equal(timing.read, localTiming.read);
        assert.ok(timing.read < 20);
        assert.match(result.body, /Борис\+Анна 1995-05-01/);
        assert.doesNotMatch(result.body, /1997-05-02|1999-06-01|Noise|Анна\+Чужая/);
        assert.ok(calls.filter(({ rows, query }) => rows?.length && /birt_abt AS birtAbt/.test(query)).length > 1);
        assert.ok(calls.every(({ query }) => !/\b(?:note|deat_plac|marr_plac)\b/.test(query)));
    }
    const smallHeading = { key: '.'.repeat(3996) };
    const cropped = await focusBell(55, root, 5, { mmdd, heading: smallHeading });
    assert.equal(cropped.hasEvents, true);
    assert.equal(focusListMessage(cropped.head, cropped.body), cropped.head);
    const empty = await focusBell(56, 'Неизвестная 1970-01-07', 1, { mmdd });
    assert.equal(empty.hasEvents, false);
    assert.equal(empty.body, '');
    const firstSex = { mmdd, firstSex: true, heading: { key: root } };
    assert.equal((await focusBell(55, root, 1, firstSex)).body, localFocus.focusBell(local, 55, root, 1, firstSex).body);

    const dateless = { expected: JSON.stringify(['I8', 8, 'БезДата']) };
    const options = { mmdd, heading: { prefix: 'Роспись', rangeLabels: ['', '', '\n2'] }, dateless };
    for (const radius of [1, 2]) {
        const { timing, person, ...result } = await focusBell(55, 'I8', radius, options);
        const { timing: localTiming, person: localPerson, ...expected } = localFocus.focusBell(local, 55, 'I8', radius, options);
        assert.deepEqual(result, expected);
        assert.equal(person.key, localPerson.key);
        assert.ok(timing.read <= localTiming.read);
        assert.match(result.label, /^--БезДата .*примечание/);
        assert.match(result.body, /Вера|Анна/);
        assert.match(result.body, /Борис\+Анна 2001-07-01 2010-12-01\?/);
        assert.doesNotMatch(result.body, /1995-05-01|1999-06-01/);
    }
    assert.equal(await focusBell(55, 'I8', 1, { ...options, dateless: { expected: 'wrong' } }), null);
    assert.equal(await focusBell(55, 'I1', 1, { ...options, dateless: {} }), null);

    for (const family of ['F1', 'F3', 'F5', 'F9', 'missing']) for (const radius of [1, 2, 5]) {
        assert.deepEqual(await familyFocusSelection(55, family, radius), localFocus.familyFocusSelection(local, 55, family, radius));
    }
    const selected = await focusSelection(55, root, 2);
    assert.equal(selected.radius, 2);
    assert.ok(selected.keys.includes(root) && selected.keys.includes('Галина 2000-03-09'));
    assert.ok(!selected.keys.some(key => key.startsWith('Noise')));
    await assert.rejects(focusBell(55, root, 1, { deadline: Date.now() - 1 }), /GEDCOM step deadline/);
});
