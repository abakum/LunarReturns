import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createStore } from '../tgcloud/lib/local-sqlite.cjs';

const chat = 2000000001, author = 123, initial = '-Old Parent 1950-01-01\n--Old Child 1980-01-01';
const ged = '0 HEAD\n0 @I1@ INDI\n1 NAME New Parent\n1 BIRT\n2 DATE 1 JAN 1950\n0 @I2@ INDI\n1 NAME New Child\n1 BIRT\n2 DATE 1 JAN 1980\n0 @F1@ FAM\n1 HUSB @I1@\n1 CHIL @I2@\n0 TRLR';
const fixture = async t => {
    const dir = await mkdtemp(join(tmpdir(), 'lr-vk-import-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
};

test('VK defers document I/O, validates stored references after restart and retries without changing the tree', async t => {
    const dir = await fixture(t), file = join(dir, 'vk.db');
    const store = createStore(file);
    store.sq();
    store.close();
    const db = new DatabaseSync(file);
    t.after(() => db.close());
    const read = (sql, ...params) => db.prepare(sql).all(...params).map(row => ({ ...row }));
    const pending = () => read('SELECT * FROM lr_import_panel');
    const snapshot = () => ['indi', 'fam', 'chil', 'links'].map(table => read(`SELECT * FROM ${table} ORDER BY rowid`));

    const run = (actions, options = {}) => {
        const script = `
            const options = ${JSON.stringify(options)};
            const calls = [];
            const say = console.log;
            console.log = (...args) => {
                if (args[0] === 'import timing:') calls.push({ method: 'timing', ...JSON.parse(args[1]) });
            };
            globalThis.fetch = async (url, init) => {
                const address = new URL(url);
                if (address.hostname === 'vk.test') {
                    if (address.pathname === '/upload') {
                        calls.push({ method: 'upload', text: await init.body.get('file').text() });
                        return Response.json({ file: 'backup' });
                    }
                    calls.push({ method: 'download', path: address.pathname });
                    return new Response(options.files?.[address.pathname] ?? '', { status: options.downloadError || 200 });
                }
                if (address.hostname !== 'api.vk.com') throw new Error('Unexpected network call ' + address);
                const method = address.pathname.split('/').at(-1), params = Object.fromEntries(init.body);
                calls.push({ method, params });
                const fail = (error_code, error_msg) => Response.json({ error: { error_code, error_msg } });
                let response = 1;
                if (method === 'messages.send' && params.peer_ids) {
                    if (options.sendFailure) return fail(15, 'injected send failure');
                    response = [{ peer_id: Number(params.peer_ids), conversation_message_id: options.panel }];
                }
                if (method === 'messages.getByConversationMessageId') {
                    if (options.lookupFailure) return fail(15, 'injected source failure');
                    response = { items: options.sources || [] };
                }
                if (method === 'docs.getById') response = options.docs || [];
                if (method === 'docs.getMessagesUploadServer') response = { upload_url: 'https://vk.test/upload' };
                if (method === 'docs.save') response = { doc: { owner_id: -99, id: 777 } };
                if (options.deleteFailure && (method === 'messages.delete' || options.editFailure && method === 'messages.edit')) {
                    const id = Number(params.conversation_message_id ?? params.conversation_message_ids);
                    if (id === options.deleteFailure) return fail(15, 'injected delete failure');
                }
                if (options.backupFailure && method === 'messages.send' && params.attachment) return fail(15, 'injected backup publish failure');
                return Response.json({ response });
            };
            const vk = require('./lunarreturns.js').__test;
            (async () => {
                for (const [type, data] of ${JSON.stringify(actions)}) await vk.dispatch(type, data);
                await vk.closeExportPool();
                say(JSON.stringify(calls));
            })().catch(error => { console.error(error); process.exitCode = 1; });
        `;
        return JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: new URL('../', import.meta.url), encoding: 'utf8', stdio: 'pipe',
            env: { ...process.env, VK_TOKEN: 'offline', VK_GROUP_ID: '99', LR_DB: file, LOG_VK: '', LOG_VK_TIMINGS: '' } }));
    };
    const post = (id, rest) => ({ peer_id: chat, conversation_message_id: id, from_id: author, id: 0, ...rest });
    const filePost = (source, title, payload, rest) => post(source, {
        attachments: [{ type: 'doc', doc: { title, ext: title.split('.').at(-1), ...payload } }], ...rest,
    });
    const tap = (panel, payload, rest) => ['message_event', { peer_id: chat, conversation_message_id: panel, user_id: author,
        event_id: 'import-test', payload, ...rest }];
    const drop = (source, options) => run([['message_new', source]], options);
    const yes = source => ({ c: 'doc:yes', source }), no = source => ({ c: 'doc:no', source });
    const presses = (rows, text) => {
        const answers = rows.filter(({ method }) => method === 'messages.sendMessageEventAnswer');
        assert.equal(answers.length, 1);
        assert.match(JSON.parse(answers[0].params.event_data).text, text);
    };
    const noReads = rows => assert.ok(!rows.some(({ method, stage }) => ['download', 'messages.getByConversationMessageId', 'docs.getById'].includes(method)
        || stage === 'parse' || stage === 'download'), JSON.stringify(rows));
    const original = filePost(10, 'old.ged', { url: 'https://vk.test/old' });
    run([['message_new', post(1, { text: initial })]]);
    const before = snapshot();
    const offered = drop(original, { panel: 11 });
    noReads(offered);
    const prompt = offered.find(({ method }) => method === 'messages.send').params;
    assert.doesNotMatch(prompt.message, /персон|семей|детей/);
    assert.deepEqual(JSON.parse(prompt.keyboard).buttons[0].map(button => [button.action.label, JSON.parse(button.action.payload)]),
        [['Нет', no(10)], ['Да', yes(10)]]);
    assert.deepEqual(pending(), [{ chat, panel: 11, source: 10, from_id: author, file_id: '{"id":null,"url":"https://vk.test/old"}', file_name: 'old.ged' }]);
    assert.equal(read('SELECT * FROM lr_import').length, 0);

    const next = filePost(20, 'next.gedcom', { owner_id: -9, id: 20, url: 'https://vk.test/expired' });
    noReads(drop(next, { panel: 21, sendFailure: true }));
    assert.equal(pending()[0].panel, 11);
    db.exec(`CREATE TRIGGER block_panel BEFORE INSERT ON lr_import_panel BEGIN SELECT RAISE(ABORT,'blocked panel'); END`);
    const failedWrite = drop(next, { panel: 21 });
    noReads(failedWrite);
    assert.ok(failedWrite.some(row => row.method === 'messages.delete' && row.params.conversation_message_ids === '21'));
    assert.equal(pending()[0].panel, 11);
    db.exec('DROP TRIGGER block_panel');

    const superseded = drop(next, { panel: 22, deleteFailure: 11, editFailure: true });
    noReads(superseded);
    assert.deepEqual(superseded.filter(row => row.method === 'messages.delete').map(row => row.params.conversation_message_ids), ['11']);
    assert.deepEqual(pending().map(row => row.panel), [22]);
    for (const [event, toast] of [[tap(11, yes(10)), /устарел/], [tap(11, no(10)), /устарел/],
        [tap(22, yes(10)), /устарел/], [tap(22, yes(20), { peer_id: chat + 1 }), /устарел/],
        [tap(22, yes(20), { user_id: author + 1 }), /только отправивший/], [tap(22, no(20), { user_id: author + 1 }), /только отправивший/]]) {
        const reply = run([event]);
        presses(reply, toast);
        noReads(reply);
    }
    for (const options of [{}, { sources: [next], lookupFailure: true }, { sources: [{ ...next, from_id: author + 1 }] },
        { sources: [filePost(20, 'next.gedcom', { owner_id: -9, id: 777, url: 'https://vk.test/other' })] }]) {
        const reply = run([tap(22, yes(20))], options);
        presses(reply, /Начинаю замену древа/);
        assert.ok(!reply.some(row => row.method === 'download' || row.method === 'upload'));
        assert.match(reply.findLast(row => row.method === 'messages.edit').params.message, /Не удалось скачать/);
        assert.deepEqual(snapshot(), before);
        assert.equal(pending()[0].panel, 22);
    }

    const fresh = filePost(20, 'next.gedcom', { owner_id: -9, id: 20, url: 'https://vk.test/current' });
    const tree = '-New Parent 1950-01-01\n--New Child 1980-01-01';
    const options = { sources: [fresh], files: { '/current': tree } };
    const cannotShowProgress = run([tap(22, yes(20))], { ...options, deleteFailure: 22, editFailure: true });
    noReads(cannotShowProgress);
    assert.ok(cannotShowProgress.some(row => row.method === 'messages.send' && /Не удалось обновить панель/.test(row.params.message)));
    assert.deepEqual(snapshot(), before);
    assert.equal(pending()[0].panel, 22);
    const assertAttempt = (rows, parse = true, path = '/current') => {
        presses(rows, /Начинаю замену древа/);
        assert.ok(rows.findIndex(row => row.method === 'messages.sendMessageEventAnswer') < rows.findIndex(row => row.method === 'messages.getByConversationMessageId'));
        const progress = rows.find(row => row.method === 'messages.edit' && row.params.message.startsWith('Идёт замена'));
        assert.deepEqual(JSON.parse(progress.params.keyboard).buttons.flat().map(button => button.action.label), ['❌']);
        assert.deepEqual(rows.filter(row => row.method === 'download').map(row => row.path), [path]);
        assert.equal(rows.filter(row => row.method === 'timing' && row.stage === 'parse').length, Number(parse));
    };
    for (const [failure, explanation] of [[{ downloadError: 403 }, /Не удалось скачать/],
        [{ files: { '/current': 'not a flat tree' } }, /Не удалось разобрать/], [{ backupFailure: true }, /Не удалось выложить резерв/]]) {
        const reply = run([tap(22, yes(20))], { ...options, ...failure });
        assertAttempt(reply, !failure.downloadError);
        const edit = reply.findLast(row => row.method === 'messages.edit');
        assert.match(edit.params.message, explanation);
        assert.deepEqual(JSON.parse(edit.params.keyboard).buttons[0].map(button => JSON.parse(button.action.payload)), [no(20), yes(20)]);
        assert.deepEqual(snapshot(), before);
        assert.equal(pending()[0].panel, 22);
    }
    db.exec(`CREATE TRIGGER fail_links BEFORE INSERT ON links BEGIN SELECT RAISE(ABORT,'rollback test'); END`);
    const rolledBack = run([tap(22, yes(20))], options);
    assertAttempt(rolledBack);
    assert.match(rolledBack.findLast(row => row.method === 'messages.edit').params.message, /прежнее древо сохранено/);
    assert.deepEqual(snapshot(), before);
    assert.equal(pending()[0].panel, 22);
    db.exec('DROP TRIGGER fail_links');

    const success = run([tap(22, yes(20))], options);
    assertAttempt(success);
    assert.ok(success.some(row => row.method === 'upload' && /Old Parent/.test(row.text)));
    assert.deepEqual(snapshot().map(table => table.length), [2, 1, 1, 1]);
    assert.deepEqual(read('SELECT name FROM indi ORDER BY name').map(row => row.name), ['New Child', 'New Parent']);
    assert.deepEqual(pending(), []);
    noReads(run([tap(22, yes(20))]));

    noReads(drop(original, { panel: 30 }));
    const denied = run([tap(30, no(10))]);
    noReads(denied);
    presses(denied, /^Файл не добавлен$/);
    assert.deepEqual(denied.filter(row => row.method === 'messages.delete').map(row => row.params.conversation_message_ids), ['30']);
    assert.ok(!denied.some(row => row.method === 'messages.edit'));
    assert.deepEqual(pending(), []);
    noReads(drop(original, { panel: 31 }));
    const denyNotDeleted = run([tap(31, no(10))], { deleteFailure: 31 });
    noReads(denyNotDeleted);
    presses(denyNotDeleted, /^Файл не добавлен$/);
    assert.match(denyNotDeleted.find(row => row.method === 'messages.edit').params.message, /Файл не добавлен/);
    assert.deepEqual(pending(), []);

    const idOnly = filePost(40, 'resolve.ged', { owner_id: -9, id: 40 });
    noReads(drop(idOnly, { panel: 41 }));
    const resolved = run([tap(41, yes(40))], { sources: [idOnly], docs: [{ owner_id: -9, id: 40, url: 'https://vk.test/ged' }], files: { '/ged': ged } });
    assertAttempt(resolved, true, '/ged');
    assert.equal(resolved.find(row => row.method === 'docs.getById').params.docs, '-9_40');
    assert.deepEqual(snapshot().map(table => table.length), [2, 1, 1, 1]);
    assert.deepEqual(pending(), []);

    const quoted = filePost(45, 'quoted.ged', { url: 'https://vk.test/ged' },
        { reply_message: { text: 'New Parent 1950-01-01', from_id: author } });
    const offeredGedcom = drop(quoted, { panel: 46, files: { '/ged': ged } });
    assert.ok(offeredGedcom.some(row => row.method === 'messages.send' && /Заменить/.test(row.params.message)));
    assert.equal(pending()[0].source, 45);
    noReads(run([tap(46, no(45))]));

    const legacy = 'legacy-id';
    db.prepare('INSERT INTO lr_import(chat,id,from_id,name,content,ts,message_id) VALUES (?,?,?,?,?,?,?)')
        .run(chat, legacy, author, 'legacy.ged', ged.replace('New Parent', 'Legacy Parent'), Date.now(), 50);
    const confirmed = run([tap(50, { c: 'ged:bak', id: legacy })]);
    presses(confirmed, /Начинаю замену древа/);
    assert.ok(!confirmed.some(row => row.method === 'download' || row.method === 'messages.getByConversationMessageId'));
    assert.equal(read('SELECT * FROM lr_import').length, 0);
    assert.deepEqual(read('SELECT name FROM indi ORDER BY name').map(row => row.name), ['Legacy Parent', 'New Child']);
});

test('VK quoted .gedcom register grafts without an import panel', async t => {
    const dir = await fixture(t), dbPath = join(dir, 'vk.db'), flat = join(dir, 'branch.gedcom');
    await writeFile(flat, '-Old Parent 1950-01-01\n--Grafted Child 1990-01-01');
    const output = execFileSync(process.execPath, ['dev/vk-repl.mjs', '--fresh'], { cwd: new URL('../', import.meta.url),
        input: `${initial.replaceAll('\n', '\\n')}\nOld Parent 1950-01-01\n!txt ${flat} >4\n/bell\n`, encoding: 'utf8',
        env: { ...process.env, LR_DB: dbPath, LR_VKOFF: '693' } });
    assert.match(output, /txt tree: срезано/);
    assert.match(output, /🔔⏳[\s\S]*Grafted Child/);
    assert.doesNotMatch(output, /Заменить этим древо|ERROR:/);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { assert.equal(db.prepare('SELECT count(*) AS n FROM lr_import_panel').get().n, 0); }
    finally { db.close(); }
});
