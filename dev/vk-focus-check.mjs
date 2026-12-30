import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { unzipSync, strFromU8 } from 'fflate';
import { ensureSchema } from '../tgcloud/lib/local-sqlite.cjs';
import { encodeCard, fingerprint } from '../tgcloud/lib/card-buttons.cjs';
import { focusListMessage } from '../tgcloud/lib/tree.cjs';
import { createFlatAnnotationScope, datelessFocusList, datelessSearchLine } from '../tgcloud/lib/flat.cjs';
import { NOT_FOR_GRAFT } from '../tgcloud/lib/parse.cjs';

test('VK addressed exports and streamed bell use the real SQLite and VK handlers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-vk-focus-'));
    const file = path.join(dir, 'vk.db');
    process.env.LR_DB = file;
    process.env.VK_GROUP_ID = '99';
    process.env.VK_TOKEN = 'repl-token';
    const db = new DatabaseSync(file);
    ensureSchema(db);
    const peer = 1, other = 2;
    const add = db.prepare('INSERT INTO indi(chat,xref,name,birt_d,sex,birt_abt,note) VALUES (?,?,?,?,?,?,?)');
    const person = (id, name, d, sex, abt = 0, note = null) => add.run(peer, id, name, d, sex, abt, note);
    person('I1', 'Hero', '1963-09-27', 'M', 0, 'Private note');
    person('I2', 'Spouse', '1966-01-19', 'F');
    person('I3', 'Child', '1988-06-13', 'M');
    person('I4', 'Sibling', '1989-06-13', 'F');
    person('I5', 'Grandchild', '2015-01-22', 'F');
    person('I6', 'Dateless ~I6', null, 'F');
    person('I7', 'Other Partner', '1964-03-16', 'F');
    person('I8', 'Half Sibling', '1990-11-10', 'M');
    person('I9', 'Twin', '1991-01-03', 'F');
    person('I10', 'Twin', '1991-01-04', 'M');
    person('I11', 'Old', '1900-01-01', 'M');
    person('I12', 'Plus+Name', '2001-08-01', 'M');
    person('I13', 'Uncertain', '1993-08-01', 'F', 3);
    person('I14', 'Hero', '1963-09-27', 'F');
    add.run(other, 'I1', 'Only Elsewhere', '1963-09-27', 'M', 0, null);
    const addFamily = db.prepare('INSERT INTO fam(chat,xref,husb,wife,marr_d,marr_abt) VALUES (?,?,?,?,?,?)');
    addFamily.run(peer, 'F1', 'I1', 'I2', '1986-04-01', 0);
    addFamily.run(peer, 'F2', 'I3', 'I6', '2010-11-16', 0);
    addFamily.run(peer, 'F3', 'I1', 'I7', '1987-03-02', 0);
    addFamily.run(peer, 'F4', 'I1', 'I2', '1995-05-17', 3);
    addFamily.run(peer, 'F5', 'I1', 'I2', '1995-05-17', 0);
    const addChild = db.prepare('INSERT INTO chil(chat,fam,indi) VALUES (?,?,?)');
    const addLink = db.prepare('INSERT INTO links(chat,p,c) VALUES (?,?,?)');
    for (const [f, c, ...parents] of [['F1', 'I3', 'Hero 1963-09-27', 'Spouse 1966-01-19'],
        ['F1', 'I4', 'Hero 1963-09-27', 'Spouse 1966-01-19'], ['F2', 'I5', 'Child 1988-06-13'],
        ['F3', 'I8', 'Hero 1963-09-27', 'Other Partner 1964-03-16'], ['F1', 'I13', 'Hero 1963-09-27']]) {
        addChild.run(peer, f, c);
        const child = db.prepare("SELECT name||' '||birt_d AS k FROM indi WHERE chat=? AND xref=?").get(peer, c).k;
        for (const p of parents) addLink.run(peer, p, child);
    }
    db.exec('BEGIN');
    for (let i = 0; i < 2100; i++) person('P' + i, 'Unrelated ' + i, '1990-01-01', 'M');
    for (let i = 0; i < 120; i++) person('P' + (3000 + i), 'Many Identical Names For Overflow', '1991-01-02', 'F');
    const longHero = 'Long Hero ' + 'a'.repeat(1881), longest = 'Long Hero ' + 'b'.repeat(2070);
    person('I99', longHero, '1980-04-02', 'M');
    person('I100', longest, '1982-04-03', 'M');
    person('I101', 'Must not skip the blocking row', '1982-04-04', 'F');
    addLink.run(peer, longHero + ' 1980-04-02', longest + ' 1982-04-03');
    addLink.run(peer, longHero + ' 1980-04-02', 'Must not skip the blocking row 1982-04-04');
    db.exec('COMMIT');

    const events = [], uploads = [], logs = [];
    const realFetch = globalThis.fetch, realLog = console.log;
    let serial = 0, legacy, onEdit, searchPublication;
    console.log = (...args) => logs.push(args.join(' '));
    globalThis.fetch = async (url, options) => {
        if (String(url) === 'https://vk.test/upload') {
            const part = options.body.get('file');
            uploads.push({ name: part.name, bytes: new Uint8Array(await part.arrayBuffer()) });
            return Response.json({ file: 'uploaded' });
        }
        const method = new URL(url).pathname.split('/').at(-1);
        const params = Object.fromEntries(new URLSearchParams(options.body));
        events.push({ method, params });
        if (method === 'messages.edit') onEdit?.(params);
        if (method === 'messages.edit' && params.attachment && params.message?.endsWith('\n✂️')) searchPublication?.resolve();
        const result = method === 'docs.getMessagesUploadServer' ? { upload_url: 'https://vk.test/upload' }
            : method === 'docs.save' ? { doc: { owner_id: -7, id: 42 } }
                : method === 'messages.send' ? ++serial
                    : method === 'messages.delete' ? [{ peer_id: peer, conversation_message_id: 61, response: 1 }]
                        : method === 'messages.getByConversationMessageId' ? { items: legacy ? [legacy] : [] } : 1;
        return Response.json({ response: result });
    };
    const vk = (await import('../lunarreturns.js')).default.__test;
    vk.setReplDate([2026, 4, 2], 10);
    let seq = 100;
    const reply = (text, keyboard) => ({ from_id: keyboard ? -99 : 10, peer_id: peer, text, keyboard });
    const card = (xref, n, d, action, radius = 1, kind = 'person') => ({ card: encodeCard({ chat: peer, kind, xref,
        hash: fingerprint({ n, d }), action, radius }) });
    const send = async (text, quoted, chat = peer) => {
        const start = events.length, files = uploads.length;
        searchPublication = Promise.withResolvers();
        try {
            await vk.dispatch('message_new', { peer_id: chat, from_id: 10, text, id: ++seq, conversation_message_id: seq, reply_message: quoted });
            if (events.slice(start).some(row => row.method === 'messages.send' && row.params.message.endsWith('\n✂️⏳'))) {
                const limit = AbortSignal.timeout(1500);
                await Promise.race([searchPublication.promise, new Promise((_, reject) => limit.addEventListener('abort', () => reject(limit.reason), { once: true }))]);
            }
        } finally { searchPublication = undefined; }
        const output = events.slice(start).filter(({ method }) => ['messages.send', 'messages.edit'].includes(method)).map(({ params }) => params.message).filter(Boolean);
        return { output, text: output.at(-1), files: uploads.slice(files) };
    };
    const tap = async (payload, cmid = 50) => {
        const start = events.length;
        await vk.dispatch('message_event', { peer_id: peer, user_id: 10, payload, conversation_message_id: cmid, event_id: 'tap' + ++seq });
        const output = events.slice(start);
        assert.ok(output.some(row => row.method === 'messages.sendMessageEventAnswer' && JSON.parse(row.params.event_data).text));
        return output.filter(row => row.method === 'messages.edit').at(-1)?.params.message;
    };
    const hero = 'Hero 1963-09-27', selected = 'Hero ~p:I1 1963-09-27', wedding = 'Hero+Spouse 1986-04-01';
    const oldBell = (rec, radius, chain = false) => {
        const key = `${rec.n} ${rec.d}`;
        const pairs = vk.linkPairs(peer), spouses = vk.focusSpousePairs(peer), people = vk.personRows(peer);
        const sex = new Map(people.map(r => [`${r.n} ${r.d}`, r.sex ?? null]));
        const want = Math.max(1, vk.focusDepth(pairs, spouses, key, radius));
        const keys = vk.focusListKeys(pairs, spouses, key, want, k => sex.get(k), true);
        const list = vk.focusListText([...people, ...vk.weddingRows(peer)], keys, key, pairs, spouses,
            k => sex.get(k), false, '04-02', want, chain);
        return focusListMessage(vk.focusHead(key, want, rec.dd, rec.dabt), list || '(в радиусе нет событий)');
    };
    try {
        await send('/bell0');
        const heroCard = reply('1 edited heading', { buttons: [[{ action: { payload: card('I1', 'Hero', '1963-09-27', 'foc:bell') } }]] });
        const expected = oldBell({ n: 'Hero', d: '1963-09-27' }, 1);
        assert.equal((await send('/bell1 ' + selected, reply('Child 1988-06-13'))).text, expected);
        assert.equal((await send('/bell1', heroCard)).text, expected);
        assert.equal(await tap(card('I1', 'Hero', '1963-09-27', 'foc:bell')), expected);
        assert.match(expected, /Child 1988-06-13/);
        assert.doesNotMatch(expected, /Uncertain|Unrelated|1995-05-17/);
        assert.equal(vk.getSettings(peer).bell, false);
        await send('/bell1');
        assert.equal(vk.getSettings(peer).bell, true);
        await send('/bell0');
        await send('/fynny1');
        assert.equal((await send('/bell5 ' + selected)).text, oldBell({ n: 'Hero', d: '1963-09-27' }, 5, true));
        await send('/fynny0');
        assert.equal((await send('/bell ' + wedding)).text, (await send('/bell', reply(wedding))).text);
        assert.equal((await send('/bell@CLUB99 Plus+Name 2001')).text, '1 Plus+Name 2001-08-01\nPlus+Name 2001-08-01');
        assert.equal((await send('/bell@wrong Plus+Name 2001')).text, undefined);
        assert.equal((await send('/bell Old 1900_01_13')).text, (await send('/bell1 Old 1900-01')).text);
        assert.equal((await send('/bell Only Elsewhere 1963-09-27', heroCard)).text, 'Ничего не найдено');
        assert.equal((await send('/bell1 Chi 1988-06-13')).text, (await send('/Chi 1988-06-13')).text);
        assert.equal((await send('/bell1 Twin 1991')).text, (await send('/Twin 1991')).text);
        assert.match((await send('/bell ' + hero)).text, /~p:I14/);
        assert.match((await send('/bell Hero+Spouse 1995-05-17')).text, /~f:F5/);
        assert.equal(vk.getSettings(peer).bell, false);
        const oversized = (await send('/bell1 ' + longHero + ' 1980-04-02')).text;
        assert.equal(oversized, oldBell({ n: longHero, d: '1980-04-02' }, 1));
        assert.equal(oversized.split('\n').length, 2);

        const longAddress = 'Many Identical Names For Overflow 1991-01-02';
        const long = await send('/bell ' + longAddress), plain = await send('/' + longAddress);
        assert.equal(long.text, plain.text);
        assert.deepEqual(long.files, plain.files);
        assert.match(strFromU8(long.files[0].bytes), /~p:P3119/);

        const dateless = { n: 'Dateless ~I6', d: null, xref: 'I6' };
        const snapshot = vk.flatRows(peer), scope = createFlatAnnotationScope(snapshot, vk.linkPairs(peer), vk.focusSpousePairs(peer));
        const radius = Math.min(2, Math.max(1, scope.depthOf(dateless.xref)));
        const datelessHead = NOT_FOR_GRAFT + '\n' + datelessSearchLine(snapshot, dateless.xref)
            + (radius === 1 ? '' : '\n' + vk.focusLabel(radius));
        const datelessBody = datelessFocusList(snapshot, scope, dateless.xref, radius, '04-02', false);
        assert.equal(await tap(card(dateless.xref, dateless.n, null, 'dateless:bell', 2, 'dateless')),
            focusListMessage(datelessHead, datelessBody || '(в радиусе нет событий)'));
        const datelessCard = reply('edited heading', { buttons: [[{ action: { payload: card(dateless.xref, dateless.n, null, 'dateless:bell', 1, 'dateless') } }]] });
        assert.match((await send('/bell1', datelessCard)).text, /^1 Dateless ~I6\n/);
        const legacyPayload = { c: 'foc:bell', r: 1, k: 'Child 1988-06-13' };
        legacy = { peer_id: peer, from_id: -99, conversation_message_id: 50, text: '1 ' + legacyPayload.k,
            keyboard: { buttons: [[{ action: { payload: legacyPayload } }]] } };
        assert.equal(await tap(legacyPayload), oldBell({ n: 'Child', d: '1988-06-13' }, 1));
        assert.equal(await tap({ ...legacyPayload, k: hero }), undefined);

        assert.match((await send('/links ' + wedding)).text, /Grandchild/);
        const lastBranch = (await send('/links', reply(wedding))).text;
        assert.equal((await send('/links ' + wedding)).text, lastBranch);
        assert.doesNotMatch(lastBranch, /Other Partner|Half Sibling/);
        const csv = (await send('/csv ' + wedding)).files[0];
        assert.deepEqual(csv, (await send('/csv', reply(wedding))).files[0]);
        assert.match(strFromU8(csv.bytes), /Grandchild/);
        assert.doesNotMatch(strFromU8(csv.bytes), /Other Partner|Half Sibling/);
        for (const command of ['/links2 ', '/csv2 ']) assert.equal((await send(command + wedding)).files.length, 0);

        await send('/hide1');
        for (const target of [selected, wedding]) {
            const quote = target === selected ? heroCard : reply(wedding);
            for (const format of ['gedcom', 'html', 'epub', 'pdf']) {
                const addressed = await send('/' + format + '2 ' + target, reply('Child 1988-06-13'));
                const quoted = await send('/' + format + '2', quote);
                assert.equal(addressed.text, quoted.text);
                assert.equal(addressed.files.length, 1, format);
                const [left] = addressed.files, [right] = quoted.files;
                assert.equal(left.name, right.name);
                assert.doesNotMatch(left.name, /1963-09-27|1986-04-01/);
                if (left.name.endsWith('.ged')) {
                    assert.deepEqual(left.bytes, right.bytes);
                    const ged = strFromU8(left.bytes);
                    assert.match(ged, /0 @I3@ INDI/);
                    assert.doesNotMatch(ged, /Private note|Unrelated/);
                } else if (left.name.endsWith('.zip') || left.name.endsWith('.epub')) {
                    const l = unzipSync(left.bytes), r = unzipSync(right.bytes);
                    assert.deepEqual(Object.keys(l), Object.keys(r));
                    const html = Object.keys(l).find(name => name.endsWith('.html'));
                    assert.doesNotMatch(strFromU8(l[html]), /Private note|Unrelated/);
                } else assert.match(strFromU8(left.bytes.slice(0, 8)), /^%PDF/);
            }
        }
        const reads = logs.filter(line => line.startsWith('VK: focus.bell ')).map(line => JSON.parse(line.slice('VK: focus.bell '.length)));
        assert.ok(reads.length >= 10);
        assert.ok(reads.every(entry => entry.read < 30 && entry.graphMs >= 0 && entry.scanMs >= 0));

        vk.closeExportPool();
        const workerHook = 'data:text/javascript,' + encodeURIComponent(`
            import { parentPort } from 'node:worker_threads';
            const on = parentPort.on.bind(parentPort);
            parentPort.on = (event, callback) => on(event, event === 'message'
                ? message => { if (message.op !== 'local_focus_bell') callback(message); } : callback);
        `);
        vk.setWorkerTestOptions({ execArgv: ['--import', workerHook] });
        const active = Promise.withResolvers(), dot = Promise.withResolvers();
        let cancel;
        onEdit = params => {
            if (params.conversation_message_id !== '61' || !params.message.includes('🔔⏳')) return;
            const close = JSON.parse(params.keyboard).buttons.flat().find(button => button.action.label === '❌');
            cancel = close.action.payload;
            active.resolve();
            if (params.message.endsWith('⏳..')) dot.resolve();
        };
        const work = tap(card('I1', 'Hero', '1963-09-27', 'foc:bell'), 61);
        try {
            const timeout = AbortSignal.timeout(9000);
            const bound = new Promise((_, reject) => timeout.addEventListener('abort', () => reject(timeout.reason), { once: true }));
            await Promise.race([active.promise, bound]);
            assert.ok((await send('/bell', null, other)).text.includes('Only Elsewhere'));
            await Promise.race([dot.promise, bound]);
            await tap(cancel, 61);
            assert.match(await work, /⏳\.{2,}$/);
            assert.ok(!events.some(({ method, params }) => method === 'messages.edit'
                && params.conversation_message_id === '61' && !params.message.includes('⏳')));
        } finally {
            vk.closeExportPool();
            await work.catch(() => {});
        }
    } finally {
        vk.closeExportPool();
        globalThis.fetch = realFetch;
        console.log = realLog;
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
