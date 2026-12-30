import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createExportPool } from '../tgcloud/lib/export-pool.cjs';
import { treeReadPageRows } from '../tgcloud/lib/tree-read-page.js';
import { viewerPageRows, viewerParts, viewerSize, writeViewerBlocks } from '../tgcloud/lib/viewer-io.js';
import test from 'node:test';
import { pollingRuntimeScenario } from './runtime-scenario.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { runBot } from '../lunarreturns-wb.js';

const token = 'test:secret';
const ok = result => Response.json({ ok: true, result });
const error = (status, parameters) => Response.json({ ok: false, error_code: status, description: token, parameters }, { status });
const message = (update_id, text, is_bot = false) => ({ update_id, message: { text, message_id: 33,
    from: { id: 11, is_bot }, chat: { id: 55, type: 'private' }, date: 1797552000 } });
const upload = (format = 'ged') => ({ update_id: 2, message: { ...message(2).message,
    document: { file_id: 'tree', file_name: 'tree.' + format } } });
function importPanel(message_id, _params, source = upload().message) {
    return { message_id, chat: source.chat, ...(source.message_thread_id ? { message_thread_id: source.message_thread_id } : {}) };
}
const allowedUpdates = ['message', 'my_chat_member', 'callback_query'];
import cards from '../tgcloud/lib/card-buttons.cjs';
import parse from '../tgcloud/lib/parse.cjs';
import localSqlite from '../tgcloud/lib/local-sqlite.cjs';
import localState from '../tgcloud/lib/local-state.cjs';
import exportPool from '../tgcloud/lib/export-pool.cjs';
import { addressedEvents, focusBell } from '../tgcloud/lib/local-focus.cjs';
import { focusEventPrefix, focusListKeys, focusListMessage, focusListText } from '../tgcloud/lib/tree.cjs';

async function setup(t) {
    const dir = await mkdtemp(join(tmpdir(), 'lr-wb-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const app = join(dir, 'app');
    await mkdir(join(app, 'dev'), { recursive: true });
    await cp(new URL('../lunarreturns-wb.js', import.meta.url), join(app, 'lunarreturns-wb.js'));
    await cp(new URL('./polling-handlers.mjs', import.meta.url), join(app, 'dev/polling-handlers.mjs'));
    await cp(new URL('../tgcloud/', import.meta.url), join(app, 'tgcloud'), { recursive: true });
    await cp(new URL('../runtime/', import.meta.url), join(app, 'runtime'), { recursive: true });
    await cp(new URL('./sdk-mock/', import.meta.url), join(app, 'node_modules/sdk'), { recursive: true });
    await cp(new URL('./tg-sqlite.mjs', import.meta.url), join(app, 'node_modules/sdk/db.js'));
    const { runBot } = await import(pathToFileURL(join(app, 'lunarreturns-wb.js')));
    const cursorFile = join(dir, 'updates.json');
    const logs = [];
    const log = { log: text => logs.push(text), warn: text => logs.push(text) };
    return { dir, logs, sdkDb: () => import(pathToFileURL(join(app, 'node_modules/sdk/db.js'))), cursor: async () => {
        const db = new DatabaseSync(join(dir, 'lunarreturns.db'), { readOnly: true });
        try {
            const { bot_id: botId, offset, ownerId } = db.prepare('SELECT * FROM lr_poll_state').get();
            const groups = Object.fromEntries(db.prepare('SELECT * FROM lr_group_access').all().map(row => [row.chat_id,
                { status: row.status, ...(row.message_id == null ? {} : { messageId: row.message_id }) }]));
            return { botId, offset, ...(ownerId == null ? {} : { ownerId }), ...(Object.keys(groups).length ? { groups } : {}) };
        } finally { db.close(); }
    },
        seed: state => writeFile(cursorFile, JSON.stringify(state)), legacy: () => readFile(cursorFile, 'utf8'),
        run(handler, { botId = 22, wait, fileContent, pool } = {}) {
        const stop = new AbortController();
        return runBot({ token, signal: stop.signal, cursorFile, wait, log, daily: false, pool, async fetchApi(url, options) {
            const base = 'https://chat.wb.ru/v3/api/bottest%3Asecret/';
            if (url === 'https://chat.wb.ru/v3/api/file/bottest%3Asecret/docs/tree.ged' && fileContent)
                return new Response(fileContent);
            assert.ok(url.startsWith(base));
            assert.equal(options.method, 'POST');
            if (!(options.body instanceof FormData)) assert.equal(options.headers['Content-Type'], 'application/json');
            const method = url.slice(base.length);
            if (method === 'getMe') return ok({ id: botId, is_bot: true, username: 'test_bot', first_name: token,
                can_join_groups: true, can_read_all_group_messages: false, pages_key: 'private-field' });
            const graceful = { abort: async () => {
                const db = new DatabaseSync(join(dir, 'lunarreturns.db'), { readOnly: true });
                try {
                    const pending = db.prepare('SELECT count(*) AS n FROM lr_inbox');
                    while (!options.signal.aborted && pending.get().n > 0) await delay(5);
                    if (!options.signal.aborted) stop.abort();
                } finally { db.close(); }
            } };
            let drain;
            const response = await handler(method, options.body instanceof FormData ? options.body : JSON.parse(options.body),
                { abort: () => { drain ??= graceful.abort(); } }, options.signal);
            await drain;
            return response;
        } });
    } };
}

test('WB addressed commands resolve in SQL, retain reply behavior and export a wedding branch', async t => {
    const s = await setup(t);
    const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'));
    t.after(() => db.close());
    localSqlite.ensureSchema(db, 'polling');
    localState.initState(db, 22);
    db.exec(`INSERT INTO indi(chat,xref,name,birt_d,sex) VALUES
        (55,'I1','Анна','1970-01-07','F'),(55,'I2','Борис','1972-02-08','M'),
        (55,'I3','Вера','2000-03-09','F'),(55,'I4','Галина','2002-04-10','F'),(55,'I5','Дальняя','2010-02-07','F'),
        (55,'I6','Тёзка','1991-01-01','F'),(55,'I7','Тёзка','1991-01-01','M'),(55,'I8','БезДата',NULL,'M'),
        (56,'I1','Анна','1970-01-07','F'),(55,'I9','Старый','1900-01-01','M'),(55,'I10','Л+Р','1988-11-01','M');
        INSERT INTO fam (chat,xref,husb,wife,marr_d) VALUES
        (55,'F1','I2','I1','1995-05-01'),(55,'F2','I2',NULL,NULL),(55,'F3','I8',NULL,NULL);
        INSERT INTO chil (chat,fam,indi) VALUES (55,'F1','I3'),(55,'F2','I4'),(55,'F3','I3');
        INSERT INTO links (chat,p,c) VALUES
        (55,'Анна 1970-01-07','Вера 2000-03-09'),(55,'Борис 1972-02-08','Вера 2000-03-09'),(55,'Борис 1972-02-08','Галина 2002-04-10');
        INSERT INTO settings (chat,config) VALUES (55,'{"bell":false}');
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2100)
        INSERT INTO indi (chat,xref,name,birt_d) SELECT 55,'Z'||i,'Noise '||i,'2000-05-11' FROM n;`);
    assert.deepEqual(addressedEvents(db, 55, 'Старый 1900_01_13').map(r => r.xref), ['I9']);
    assert.deepEqual(addressedEvents(db, 55, 'Л+Р 1988-11-01').map(r => r.xref), ['I10']);
    assert.deepEqual(addressedEvents(db, 55, 'Борис+Анна 1995-05-01').map(r => r.fx), ['F1']);
    assert.deepEqual(addressedEvents(db, 55, 'Борис+Анна 1995-05').map(r => r.fx), ['F1']);
    assert.deepEqual(addressedEvents(db, 55, 'Тёзка 1991').map(r => r.xref), ['I6', 'I7']);
    assert.deepEqual(addressedEvents(db, 55, 'Старый 1900-01').map(r => r.xref), ['I9']);
    const root = 'Анна 1970-01-07', spouse = 'Борис 1972-02-08', child = 'Вера 2000-03-09';
    const pairs = [[root, child], [spouse, child], [spouse, 'Галина 2002-04-10']];
    const spouses = [[spouse, root]], mmdd = '01-01', sexOf = k => k === spouse ? 'M' : 'F';
    const events = [{ n: 'Анна', d: '1970-01-07' }, { n: 'Борис', d: '1972-02-08' }, { n: 'Вера', d: '2000-03-09' },
        { n: 'Галина', d: '2002-04-10' }, { n: 'Борис+Анна', d: '1995-05-01' }];
    for (const want of [1, 2, 5]) for (const chain of [false, true]) {
        const streamed = focusBell(db, 55, root, want, { mmdd, chain, heading: { key: root } });
        const { head, radius, body, timing } = streamed;
        const keys = focusListKeys(pairs, spouses, root, radius, sexOf, true);
        assert.equal(focusListMessage(head, body), focusListMessage(head,
            focusListText(events, keys, root, pairs, spouses, sexOf, false, mmdd, radius, chain)));
        assert.ok(timing.read <= 5, 'No irrelevant event rows arrive from SQLite');
    }

    const card = (n, d, xref) => ({ text: `${n} ${d}`, from: { id: 22, is_bot: true }, chat: { id: 55, type: 'private' }, message_id: 39,
        reply_markup: cards.pollingMarkup({ inline_keyboard: [[{ text: '🔔', callback_data: 'focbell' }]] }, cards.cardRecord(55, { n, d, xref }, 1)) });
    const dated = card('Анна', '1970-01-07', 'I1');
    const dateless = cards.pollingMarkup({ inline_keyboard: [[{ text: '🔔', callback_data: 'dateless:bell' }]] },
        cards.cardRecord(55, { n: 'БезДата', d: null, xref: 'I8' }, 1));
    const seq = [message(1, '/bell@test_bot Анна 1970-01-07'), message(2, '/bell1'), message(3, '/Тёзка 1991-01-01'),
        message(4, '/csv Тёзка 1991-01-01'), message(5, '/links Анна 1970-01-07'), message(6, '/links Борис+Анна 1995-05-01'),
        message(7, '/csv Борис+Анна 1995-05-01'), message(8, '/gedcom1 Борис+Анна 1995-05-01'), message(9, '/bell2@other_bot Анна 1970-01-07'),
        message(10, '/bell2 Нет 1970-01-07'), message(11, '/csv2 Борис+Анна 1995-05-01'),
        message(12, '/pdf2 Борис+Анна 1995-05-01'), message(13, '/html2 Борис+Анна 1995-05-01'),
        message(14, '/epub2 Борис+Анна 1995-05-01'), message(15, '/bell2 Борис+Анна 1995-05-01'),
        message(16, '/bell2'), message(17, '/csv Анна 1970-01-07'), message(18, '/bell1 Тёзка ~p:I7 1991-01-01'),
        message(21, '/bell Анна 1970-01'), message(22, '/bell Борис+Анна 1995-05-01')];
    seq.forEach(row => { row.message.message_id = row.update_id; row.message.message_thread_id = 42; });
    seq[0].message.reply_to_message = card('Галина', '2002-04-10', 'I4');
    seq[1].message.reply_to_message = dated;
    const wedding = { text: 'Борис+Анна 1995-05-01', from: { id: 22, is_bot: true }, chat: dated.chat, message_id: 41,
        reply_markup: cards.pollingMarkup({ inline_keyboard: [[{ text: '👀', callback_data: 'det:F1' }]] },
            cards.cardRecord(55, { n: 'Борис+Анна', d: '1995-05-01', fx: 'F1' }, 1)) };
    seq[15].message.reply_to_message = wedding;
    seq.splice(18, 0, { update_id: 19, callback_query: { id: 'dated', from: { id: 11 }, message: dated, data: dated.reply_markup.inline_keyboard[0][0].callback_data } },
        { update_id: 20, callback_query: { id: 'dateless', from: { id: 11 }, message: { ...dated, message_id: 40 }, data: dateless.inline_keyboard[0][0].callback_data } });
    const sent = [], edited = [], files = [], answers = [], targets = new Map();
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok(seq);
            await stop.abort();
            return ok([]);
        }
        if (method === 'sendMessage') {
            sent.push(params);
            const id = 100 + sent.length;
            targets.set(id, params.reply_parameters?.message_id);
            return ok({ message_id: id });
        }
        if (method === 'editMessageText') edited.push(params);
        if (method === 'answerCallbackQuery') answers.push(params);
        if (method === 'editMessageMedia') {
            const file = params.get('file');
            files.push([file.name, await file.text(), targets.get(Number(params.get('message_id')))]);
            return ok({ message_id: Number(params.get('message_id')) });
        }
        return ok({ message_id: params.message_id ?? 999 });
    });
    const editedFor = id => edited.findLast(p => targets.get(p.message_id) === id)?.text;
    assert.match(editedFor(1), /^1 Анна 1970-01-07/);
    assert.equal(editedFor(1), editedFor(2));
    assert.match(editedFor(15), /Борис\+Анна 1995-05-01/);
    assert.equal(editedFor(15), editedFor(16));
    assert.equal(editedFor(15), editedFor(22));
    assert.match(editedFor(18), /^1 Тёзка 1991-01-01/);
    assert.equal(edited.findLast(p => p.message_id === 39)?.text, editedFor(1));
    assert.match(edited.findLast(p => p.message_id === 40)?.text, /БезДата[\s\S]*Вера/);
    assert.ok(answers.every(p => p.text?.trim()));
    assert.equal(JSON.parse(db.prepare('SELECT config FROM settings WHERE chat=55').get().config).bell, false);
    const replies = id => sent.find(p => p.reply_parameters?.message_id === id);
    assert.equal(replies(3)?.text, replies(4)?.text);
    assert.match(replies(4)?.text, /Найдено несколько/);
    assert.match(editedFor(5), /Вера/);
    assert.match(editedFor(6), /Вера/);
    assert.doesNotMatch(editedFor(6), /Галина/);
    assert.match(files.find(([name]) => name.endsWith('.ged.csv'))?.[1], /Вера/);
    assert.doesNotMatch(files.find(([name]) => name.endsWith('.ged.csv'))?.[1], /Галина/);
    assert.match(files.find(([name, , source]) => source === 17 && name.endsWith('.ged.csv'))?.[1], /Вера/);
    assert.match(files.find(([name]) => name.endsWith('.ged'))?.[1], /0 @I3@ INDI/);
    for (const [id, extension] of [[12, '.pdf'], [13, '.html'], [14, '.epub']])
        assert.ok(files.some(([name, content, source]) => source === id && name.endsWith(extension) && content.length));
    assert.equal(replies(9), undefined);
    assert.match(replies(10)?.text, /Ничего не найдено/);
    assert.equal(editedFor(21), editedFor(1));
    assert.ok(!files.some(([, , id]) => id === 11));
    assert.equal(replies(1)?.message_thread_id, 42);
    assert.ok(s.logs.some(line => line.startsWith('WB Chat: focus.bell ') && /"read":\d+,"retained":\d+/.test(line)));
});

test('focused Bell prefix keeps the late nearest event and respects the whole-line budget', () => {
    const root = 'Hero 1900-12-26';
    const rows = Array.from({ length: 128 }, (_, i) => ({ n: `Person ${i}`, d: '1990-08-01' }));
    rows.push({ n: 'Same', d: '1990-08-01', h: 1, m: 0 }, { n: 'Same', d: '1990-08-01', h: 2, m: 0 },
        { n: 'Approximate', d: '1990-01-07', abt: 3 }, { n: 'Nearest', d: '1990-01-07' });
    const keys = rows.map(r => r.n + ' ' + r.d), sex = () => null, mmdd = '01-07';
    const full = focusListText(rows, keys, root, [], [], sex, false, mmdd, 1, false);
    const line = full.split('\n')[0];
    assert.match(line, /^Nearest /);
    for (const width of [1, 4000 - line.length - 1, 4000 - line.length, 4000]) {
        const head = 'h'.repeat(width);
        const prefix = focusEventPrefix(keys, root, [], [], sex, mmdd, 1, false, 4000 - head.length - 1);
        for (const r of rows) if (prefix.contains(r)) prefix.add(r);
        assert.equal(focusListMessage(head, prefix.text()), focusListMessage(head, full));
    }
});

for (const via of ['command', 'button', 'file button', 'legacy button'])
test(`WB updates focused Bell dots and can cancel while the worker is busy: ${via}`, { timeout: 16000 }, async t => {
    const s = await setup(t);
    const running = new Int32Array(new SharedArrayBuffer(4));
    const hook = 'data:text/javascript,' + encodeURIComponent(`
        import { parentPort, workerData } from 'node:worker_threads';
        const on = parentPort.on.bind(parentPort);
        parentPort.on = (type, cb) => on(type, type !== 'message' ? cb : message => {
            if (message.op === 'local_focus_bell') {
                const state = new Int32Array(workerData);
                Atomics.store(state, 0, 1);
                Atomics.wait(state, 0, 1, 12000);
            }
            cb(message);
        });
    `);
    const pool = createExportPool(undefined, { execArgv: ['--import', hook], workerData: running.buffer });
    t.after(() => pool.close());
    const dots = Promise.withResolvers(), replied = Promise.withResolvers(), removed = Promise.withResolvers();
    const editMethod = via === 'file button' ? 'editMessageCaption' : 'editMessageText';
    const markup = cards.pollingMarkup({ inline_keyboard: [[{ text: '🔔', callback_data: via === 'legacy button' ? 'focbell' : 'foc:export:bell' },
        { text: '❌', callback_data: 'close' }]] },
        cards.cardRecord(55, { n: 'Анна', d: '1970-01-07', xref: 'P1' }, 1, { focus: true }));
    const buttonTap = (id, index) => ({ id, from: { id: 11 }, data: markup.inline_keyboard[0][index].callback_data,
        message: { message_id: 88, chat: { id: 55, type: 'private' }, reply_markup: markup,
            ...(via === 'file button' ? { document: { file_id: 'previous' }, caption: 'Прежний результат' } : {}) } });
    let panel, otherChat = false, cancelled = false;
    await s.run(async (method, p, stop, signal) => {
        if (method === 'getUpdates') {
            if (p.offset === 0) return ok([message(1, 'Анна 1970-01-07'), via === 'command' ? message(2, '/bell5 Анна 1970-01')
                : { update_id: 2, callback_query: buttonTap('bell', 0) }]);
            if (p.offset === 3) {
                await dots.promise;
                signal.throwIfAborted();
                const other = message(3, '/');
                other.message.chat.id = 56;
                return ok([other]);
            }
            if (p.offset === 4) {
                await replied.promise;
                signal.throwIfAborted();
                return ok([{ update_id: 4, callback_query: via !== 'command' ? buttonTap('cancel-bell', 1) : { id: 'cancel-bell', from: { id: 11 },
                    data: panel.reply_markup.inline_keyboard[0][0].callback_data,
                    message: { message_id: 88, chat: { id: 55, type: 'private' } } } }]);
            }
            await removed.promise;
            stop.abort();
            return ok([]);
        }
        if (method === 'sendMessage' && p.text === '🔔⏳.') {
            assert.equal(via, 'command', 'A button edits the source instead of opening a reply panel');
            panel = p;
        }
        if (method === 'sendMessage' && p.chat_id === 56) {
            assert.equal(Atomics.load(running, 0), 1);
            otherChat = true;
            replied.resolve();
        }
        if (method === editMethod && p.message_id === 88) {
            if (via !== 'command') assert.deepEqual(p.reply_markup, markup);
            const label = p.text ?? p.caption;
            const base = via === 'command' ? '🔔⏳.' : '1 Анна 1970-01-07\n🔔⏳.';
            if (via !== 'command' && label === base) return ok({ message_id: 88 });
            assert.ok(label.startsWith(base) && /^\.+$/.test(label.slice(base.length)), 'Cancelled Bell must not publish its list');
            assert.equal(Atomics.load(running, 0), 1);
            if (via === 'command') assert.deepEqual(p.reply_markup, panel.reply_markup);
            dots.resolve();
        }
        if (method === 'answerCallbackQuery' && p.callback_query_id === 'cancel-bell') cancelled = p.text === '❌ Экспорт отменён';
        if (method === 'deleteMessage' && p.message_id === 88) { removed.resolve(); return ok(true); }
        return ok({ message_id: p.message_id ?? (panel && p.text === '🔔⏳.' ? 88 : 89) });
    }, { pool });
    assert.ok(cancelled);
    assert.ok(otherChat);
    assert.equal((await s.cursor()).offset, 5);
});

test('WB /ctoday hands off paged reads and publications with SQLite marks and no blind replay', async t => {
    const s = await setup(t);
    const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'));
    t.after(() => db.close());
    localSqlite.ensureSchema(db, 'polling');
    localState.initState(db, 22);
    const mmdd = new Date(Date.now() + 3 * 3600000).toISOString().slice(5, 10);
    const count = 2 * treeReadPageRows + 5, spouse = 'spouse', birthday = `I${count}`;
    const oldDate = mmdd === '01-13' ? '1900-01-02' : '1900-01-01';
    const otherDay = mmdd === '01-01' ? '01-02' : '01-01';
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${count - 1})
        INSERT INTO indi (chat,xref,name,birt_d) SELECT 55, 'I'||i, 'Historical', '${oldDate}' FROM n;
        INSERT INTO indi (chat,xref,name) VALUES (55,'${spouse}','PRIVATE_SPOUSE'),(56,'${spouse}','OTHER_CHAT');
        INSERT INTO indi (chat,xref,name,birt_d) VALUES (55,'offdate','OTHER_DAY','1980-${otherDay}');`);
    db.prepare('INSERT INTO indi (chat,xref,name,birt_d) VALUES (55,?,?,?)').run(birthday, 'PRIVATE_BIRTHDAY', `1980-${mmdd}`);
    const insert = db.prepare('INSERT INTO fam (chat,xref,husb,wife,marr_d) VALUES (55,?,?,?,?)');
    insert.run('F1', birthday, spouse, `2010-${mmdd}`);
    insert.run('F2', birthday, spouse, `2010-${mmdd}`);
    insert.run('approx', birthday, spouse, `2012-${mmdd}`);
    insert.run('exact-after-approx', birthday, spouse, `2012-${mmdd}`);
    db.exec("UPDATE fam SET marr_abt=3 WHERE chat=55 AND xref='approx'");
    const input = (id, text) => ({ update_id: id, message: { ...message(id, text).message, message_id: 70 + id, message_thread_id: 42 } });
    const sequence = [input(1, '/ctoday@other_bot'), input(2, '/ctoday 0'), input(3, '/ctoday@test_bot 1'), input(4, '/today'),
        input(5, '/bell0'), input(6, '/ctoday'), input(7, '/ctoday 1')];
    const reads = [], sends = [];
    const readJob = source => db.prepare('SELECT * FROM lr_ctoday_job WHERE source=?').get(source);
    let retried = false, unknown = false;
    await s.run(async (method, p, stop, signal) => {
        if (method === 'getUpdates') {
            if (p.offset === 0) return ok(sequence);
            await stop.abort();
            return ok([]);
        }
        assert.equal(method, 'sendMessage');
        sends.push(p);
        const source = p.reply_parameters?.message_id;
        if ([73, 76, 77].includes(source)) {
            const row = readJob(source);
            assert.equal(row.status, 'running');
            assert.equal(row.publication, 'sending');
            assert.equal(row.thread, 42);
            assert.equal(p.message_thread_id, 42);
            reads.push(row);
            if (source === 73 && !retried) { retried = true; return error(429, { retry_after: 1 }); }
            if (source === 77 && !unknown) {
                unknown = true;
                await delay(2000, undefined, { signal });
            }
        }
        return ok({ message_id: sends.length + 100 });
    });
    assert.ok(retried && unknown);
    assert.equal(sends.filter(p => p.text.includes('положительное целое')).length, 1);
    const cToday = sends.filter(p => p.reply_parameters?.message_id === 73).map(p => p.text);
    const today = sends.filter(p => !p.reply_parameters && (/^PRIVATE_BIRTHDAY|^Сейчас /.test(p.text))).map(p => p.text);
    assert.equal(cToday.length, 4);
    assert.deepEqual(cToday.slice(1).map(text => text.replace(/Сейчас \S+ \S+/, 'Сейчас')), today.map(text => text.replace(/Сейчас \S+ \S+/, 'Сейчас')));
    assert.match(cToday[2], /PRIVATE_BIRTHDAY\+PRIVATE_SPOUSE/);
    assert.ok(!cToday.some(text => text.includes(`2012-${mmdd}`)));
    assert.equal(sends.filter(p => p.reply_parameters?.message_id === 76).length, 1);
    assert.equal(sends.filter(p => p.reply_parameters?.message_id === 77).length, 1);
    assert.equal(reads[0].part, reads[1].part);
    assert.equal(reads[1].attempts, 2);
    assert.ok(reads[1].step > reads[0].step && reads[1].not_before >= reads[0].not_before);
    assert.equal(readJob(73).status, 'done');
    assert.equal(readJob(73).confirmed, 3);
    assert.equal(readJob(76).confirmed, 1);
    assert.equal(readJob(77).status, 'unconfirmed');
    assert.equal(readJob(77).publication, 'unknown');
    assert.equal(db.prepare('SELECT count(*) AS total FROM lr_ctoday_part').get().total, 0);
    const logs = s.logs.filter(line => line.startsWith('WB Chat: ctoday '));
    assert.doesNotMatch(logs.join('\n'), /PRIVATE_BIRTHDAY|PRIVATE_SPOUSE|PRIVATE_NETWORK_ERROR|OTHER_CHAT|test:secret/);
    const marks = logs.map(line => JSON.parse(line.slice('WB Chat: ctoday '.length)));
    const pages = marks.filter(mark => mark.stage === 'today.page' && mark.phase === 'indi');
    assert.deepEqual(pages.map(mark => mark.rows), [treeReadPageRows, treeReadPageRows, 5]);
    assert.deepEqual(pages.map(mark => mark.matches), [0, 0, 1]);
    assert.ok(pages.every(mark => mark.budgetMs === 1000 && mark.limit === treeReadPageRows && mark.fetched === mark.rows && Number.isInteger(mark.sqlMs)));
    const readsBefore = marks.filter(mark => mark.stage === 'today.read' && mark.phase === 'indi');
    assert.deepEqual(readsBefore.map(mark => mark.cursor), pages.map(mark => mark.after));
    assert.equal(marks.filter(mark => mark.stage === 'today.start').length, 3);
    assert.equal(marks.filter(mark => mark.stage === 'today.end').length, 3);
    assert.ok(!marks.some(mark => ['today.enqueue', 'today.send'].includes(mark.stage)));
    assert.ok(marks.some(mark => mark.stage === 'today.retry' && mark.part === reads[0].part));
    assert.ok(marks.some(mark => mark.stage === 'today.end' && mark.outcome === 'unconfirmed' && mark.overBudget));
});

test('WB cloud viewer IO keeps byte budgets and resumes a split write without gaps', async () => {
    const data = new Map(), writes = [], reads = [];
    const blocks = ['Я📖"\\'.repeat(45), 'f0'.repeat(240), 'ёж'.repeat(120), 'last'];
    let lose = true;
    const storage = {
        run(_sql, args) {
            assert.ok(viewerSize(args) <= 850);
            const seq = args[':partSeq'], batch = JSON.parse(args[':blocks']);
            writes.push(seq);
            batch.forEach((content, i) => data.set(seq + i, content));
            if (lose && writes.length === 2) throw new Error('Lost write response');
            return { rowsAffected: batch.length };
        },
        all(_sql, args) {
            const from = args[':from'], size = args[':size'];
            reads.push([from, size]);
            if (size > 1) throw new Error('SQLITE_TOOBIG');
            return [{ seq: from, content: data.get(from) }];
        },
    };
    const options = { key: 'abc', kind: 'fixture', seq: 0, blocks, check() {}, owner: () => ({ sql: '1', args: {} }), maxBytes: 850 };
    await assert.rejects(writeViewerBlocks(storage, options), /Lost write response/);
    lose = false;
    await writeViewerBlocks(storage, options);
    assert.deepEqual([...data.entries()], blocks.map((text, seq) => [seq, text]));
    const output = [];
    for await (const text of viewerParts(storage, 'abc', 'fixture', blocks.length, () => {})) output.push(text);
    assert.deepEqual(output, blocks);
    assert.deepEqual(reads, [[0, 4], [0, 2], [0, 1], [1, 1], [2, 1], [3, 1]]);
    assert.equal(viewerPageRows(2049), 2048);
    await assert.rejects(writeViewerBlocks(storage, { ...options, maxBytes: 10 }), { code: 'VIEWER_DB_WRITE' });
    const oversized = { all() { throw new Error('SQLITE_TOOBIG'); } };
    await assert.rejects(viewerParts(oversized, 'abc', 'fixture', 1, () => {}).next(), { code: 'VIEWER_DB_READ' });
});

test('WB /chtml3 uses the cloud stages on disk and matches /html3', async t => {
    const s = await setup(t);
    const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'));
    t.after(() => db.close());
    localSqlite.ensureSchema(db, 'polling');
    localState.initState(db, 22);
    db.exec(`INSERT INTO indi(chat,xref,name,birt_d) VALUES
        (55,'I1','Анна','1950-01-07'),(55,'10','Борис','1970-01-07'),(55,'2','Вера','1990-01-07'),(55,'I4','Дарья','2010-01-07');
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4996)
        INSERT INTO indi(chat,xref,name,birt_d) SELECT 55,'N'||i,'Noise '||i,'1980-05-01' FROM n;
        INSERT INTO fam(chat,xref,husb) VALUES (55,'F1','I1'),(55,'F2','10'),(55,'F3','2');
        INSERT INTO chil(chat,fam,indi) VALUES (55,'F1','10'),(55,'F2','2'),(55,'F3','I4');
        INSERT INTO links(chat,p,c) VALUES (55,'Анна 1950-01-07','Борис 1970-01-07'),(55,'Борис 1970-01-07','Вера 1990-01-07'),(55,'Вера 1990-01-07','Дарья 2010-01-07');
        INSERT INTO fam(chat,xref,husb,wife) VALUES (55,'NOISE','N1','N2');
        INSERT INTO chil(chat,fam,indi) SELECT 55,'NOISE',xref FROM indi WHERE chat=55 AND rowid BETWEEN 7 AND 726;
        INSERT INTO links(chat,p,c) SELECT 55,'Noise 1 1980-05-01',name||' '||birt_d FROM indi WHERE chat=55 AND rowid BETWEEN 7 AND 726;
        INSERT INTO links(chat,p,c) SELECT 55,'Noise 2 1980-05-01',name||' '||birt_d FROM indi WHERE chat=55 AND rowid BETWEEN 7 AND 726;
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1800)
        INSERT INTO indi(chat,xref,name,birt_d,note) SELECT 56,'I'||i,'Member '||i||' '||hex(zeroblob(175)),
            '1950-01-07',replace(hex(zeroblob(105)),'00','annotation text') FROM n;
        INSERT INTO fam(chat,xref,husb) VALUES (56,'F1','I1');
        INSERT INTO chil(chat,fam,indi) SELECT 56,'F1',xref FROM indi WHERE chat=56 AND rowid > (SELECT rowid FROM indi WHERE chat=56 AND xref='I1')
            ORDER BY rowid LIMIT 90;
        INSERT INTO links(chat,p,c) SELECT 56, a.name||' 1950-01-07', b.name||' 1950-01-07'
            FROM indi a JOIN chil c ON c.chat=a.chat AND c.fam='F1' JOIN indi b ON b.chat=c.chat AND b.xref=c.indi
            WHERE a.chat=56 AND a.xref='I1';`);
    db.prepare("UPDATE indi SET note=? WHERE chat=55 AND xref='I1'").run('Text </script> \\ " \u2028 \u2029 \u{1F642}');
    const uploads = [], outputs = [];
    const refs = cards.pollingMarkup({ inline_keyboard: [[{ text: '🔔', callback_data: 'focbell' }]] },
        cards.cardRecord(55, { n: 'Анна', d: '1950-01-07', xref: 'I1' }, 1));
    const quoted = { message_id: 41, chat: { id: 55, type: 'private' }, from: { id: 22, is_bot: true }, text: 'Анна 1950-01-07', reply_markup: refs };
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, '/chtml3@another_bot Анна 1950-01-07'), message(2, '/chtml3@test_bot Анна 1950-01'),
                { update_id: 3, message: { ...message(3, '/chtml3').message, reply_to_message: quoted } }, message(4, '/html3 Анна 1950-01-07'),
                ...['/chtml', '/html'].map((command, i) => ({ update_id: 5 + i, message: { ...message(5 + i, command).message, chat: { id: 56, type: 'private' } } })),
                message(7, '/chtml3 Анна 1950-01-07 --profile=local')]);
            await stop.abort();
            return ok([]);
        }
        if (method === 'editMessageMedia' || method === 'sendDocument') {
            if (method === 'editMessageMedia') assert.equal(params.get('message_id'), '88');
            const bytes = Buffer.from(await params.get(method === 'editMessageMedia' ? 'file' : 'document').arrayBuffer());
            uploads.push({ chat: Number(params.get('chat_id')), bytes });
        }
        if (method === 'sendMessage' || method === 'editMessageText') outputs.push([params.chat_id, params.text]);
        return ok({ message_id: 88 });
    });
    assert.equal(uploads.length, 5, JSON.stringify({ chats: uploads.map(row => row.chat), outputs: outputs.filter(row => row[0] === 56),
        failures: s.logs.filter(line => /failed|limit/i.test(line)).slice(-15) }));
    const focused = uploads.filter(row => row.chat === 55).map(row => row.bytes);
    const whole = uploads.filter(row => row.chat === 56).map(row => row.bytes);
    assert.ok(focused.every(html => html.equals(focused[0])), 'Same bytes for both stand routes and the ordinary command');
    assert.ok(whole[0].equals(whole[1]), 'Same bytes for whole-tree exports');
    assert.ok(outputs.some(([, text]) => text === 'Стенд /chtml использует только облачный профиль и бюджет.'));
    assert.match(whole[0].toString(), /Member 1800/);
    assert.ok(whole[0].length > 4 * 1024 * 1024);
    assert.match(focused[0].toString(), /Дарья/);
    assert.doesNotMatch(focused[0].toString(), /Noise 1/);
    const json = /<script id="tree-data" type="application\/json">(.*?)<\/script>/s.exec(focused[0].toString())[1];
    assert.match(json, /\\u003c\/script>.*\\u2028.*\\u2029.*\u{1F642}/u);
    assert.deepEqual(Object.keys(JSON.parse(json).annotations), ['2', '10', 'I1', 'I4']);
    const marks = s.logs.filter(line => line.startsWith('WB Chat: chtml ')).map(line => JSON.parse(line.slice('WB Chat: chtml '.length)));
    assert.equal(marks.filter(mark => mark.phase === 'render' && mark.stage.startsWith('export.viewer.render.stream blocks=')).length, 3);
    assert.ok(!marks.some(mark => mark.phase === 'render' && mark.stage.startsWith('export.viewer.gedcom.restore')));
    assert.ok(marks.every(mark => mark.budgetMs === 9000));
    const first = marks.filter(mark => mark.operation === marks[0].operation);
    assert.equal(first.filter(mark => mark.stage === 'export.viewer.read.indi').length, 10);
    const large = marks.find(mark => mark.stage.startsWith('export.viewer.model.size') && mark.stage.includes('chart=skipped'));
    assert.ok(large);
    assert.match(large.stage, /chart=skipped chartUnits=0.*annotationUnits=0.*limitUnits=4194304$/);
    assert.ok(Number(/modelUnits=(\d+)/.exec(large.stage)[1]) < 4 * 1024 * 1024);
    const slices = marks.filter(mark => mark.operation === large.operation && mark.stage.startsWith('export.viewer.annotations.saved'));
    let cursor = 0, units = 0;
    for (const { stage, phase } of slices) {
        assert.equal(phase, 'annotations');
        const [, from, next, size] = /from=(\d+) cursor=(\d+).*units=(\d+)/.exec(stage);
        assert.equal(+from, cursor);
        assert.ok(+next > cursor && +next - cursor <= 256);
        cursor = +next;
        units = +size;
    }
    assert.equal(cursor, 1800);
    assert.ok(units > 4 * 1024 * 1024, `Fixture crosses the former annotation limit: ${units}`);
    for (const stage of ['export.viewer.model.selection', 'export.viewer.gedcom', 'export.viewer.gedcom.restore', 'export.viewer.model.chart', 'export.viewer.annotations', 'export.viewer.render'])
        assert.ok(first.some(mark => mark.stage === stage), stage);
    const yielded = marks.find(mark => mark.stage.startsWith('export.viewer.gedcom.yield from=0 cursor=2048'));
    assert.ok(yielded);
    assert.ok(!marks.some(mark => mark.stage.startsWith('export.viewer.gedcom.replay')));
    const positions = marks.filter(mark => mark.operation === yielded.operation && mark.stage.startsWith('export.viewer.gedcom.position'));
    let record = 0, line = 0, partial = false;
    assert.ok(positions.length > 2);
    for (const mark of positions) {
        const [, fromRecord, fromLine, nextRecord, nextLine] = /fromRecord=(\d+) fromLine=(\d+) record=(\d+) line=(\d+)/.exec(mark.stage);
        assert.deepEqual([+fromRecord, +fromLine], [record, line]);
        partial ||= +fromLine > 0;
        [record, line] = [+nextRecord, +nextLine];
    }
    assert.ok(partial, 'Fixture resumes inside a partially saved record');
    assert.equal(line, 0);
    assert.equal(marks.filter(mark => mark.stage === 'sent').length, 3);
    for (const table of ['lr_chtml_job', 'lr_chtml_block', 'ged_export_job']) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
});

test('WB /chtml cancellation or budget timeout stops worker and leaves no staging', async t => {
    for (const stopStage of ['timeout', 'read', 'annotations', 'render']) {
        const s = await setup(t);
        const abort = stopStage !== 'timeout';
        const entered = Promise.withResolvers();
        const hook = 'data:text/javascript,' + encodeURIComponent(`
            import { parentPort } from 'node:worker_threads';
            const stall = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12000);
            if (${stopStage === 'render'}) {
                const post = parentPort.postMessage.bind(parentPort);
                parentPort.postMessage = (...args) => {
                    post(...args);
                    if (args[0].stage === 'export.viewer.render.first-block') stall();
                };
            } else {
                const on = parentPort.on.bind(parentPort);
                parentPort.on = (type, cb) => on(type, type !== 'message' ? cb : message => {
                    if (message.op === 'wb_viewer_step' && message.input.step === ${stopStage === 'annotations' ? 7 : 0}) stall();
                    cb(message);
                });
            }
        `);
        const workers = createExportPool(undefined, { execArgv: ['--import', hook] });
        t.after(() => workers.close());
        const pool = { async open(...args) {
            if (stopStage === 'render') {
                const onProgress = args[4];
                args[4] = mark => {
                    onProgress(mark);
                    if (mark.stage === 'export.viewer.render.first-block') entered.resolve();
                };
                return workers.open(...args);
            }
            const lease = await workers.open(...args);
            return { ...lease, step(op, input) {
                if (input.step === (stopStage === 'annotations' ? 7 : 0)) entered.resolve();
                return lease.step(op, input);
            } };
        } };
        let cancel, failure, removed;
        await s.run(async (method, params, stop) => {
            if (method === 'getUpdates') {
                if (params.offset === 0) return ok([message(1, 'Анна 1950-01-07'), message(2, '/chtml3 Анна 1950-01-07')]);
                if (abort && params.offset === 3) {
                    await entered.promise;
                    if (stopStage === 'render') {
                        const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'), { readOnly: true });
                        try { assert.ok(db.prepare("SELECT count(*) AS n FROM lr_chtml_block WHERE kind='bytes'").get().n > 0); }
                        finally { db.close(); }
                    }
                    return ok([{ update_id: 3, callback_query: { id: 'cancel', from: { id: 11 }, data: cancel,
                        message: { chat: { id: 55, type: 'private' }, message_id: 88 } } }]);
                }
                await stop.abort(); return ok([]);
            }
            if (method === 'sendMessage' && params.text.endsWith('🌐⏳.')) cancel = params.reply_markup.inline_keyboard[0][0].callback_data;
            if (method === 'editMessageText' && params.text.startsWith('Не удалось завершить шаг')) failure = true;
            if (method === 'deleteMessage' && params.message_id === 88) { removed = true; return ok(true); }
            assert.notEqual(method, 'editMessageMedia');
            return ok({ message_id: 88 });
        }, { pool });
        assert.ok(abort ? removed : failure);
        if (stopStage === 'annotations') assert.ok(s.logs.some(line => /"stage":"start".*"phase":"annotations"/.test(line)));
        const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'), { readOnly: true });
        try { for (const table of ['lr_chtml_job', 'lr_chtml_block', 'ged_export_job']) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0); }
        finally { db.close(); }
    }
});

test('WB /cgedcom replays the stored line prefix and resumes across task calls', async t => {
    const s = await setup(t);
    const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'));
    t.after(() => db.close());
    localSqlite.ensureSchema(db, 'polling');
    localState.initState(db, 22);
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<4999)
        INSERT INTO indi (chat,xref,name,birt_d,note) SELECT 55,'I'||i,'Person '||i,'1990-02-07','private note' FROM n;
        INSERT INTO indi (chat,xref,name,birt_d) VALUES (56,'I0','Other chat','1990-02-07');
        WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<1699)
        INSERT INTO fam (chat,xref,husb) SELECT 55,'F'||i,'I'||i FROM n;
        WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<3599)
        INSERT INTO chil (chat,fam,indi) SELECT 55,'F'||(i%1700),'I'||(i+1000) FROM n;`);
    const schema = () => db.prepare("SELECT name,sql FROM sqlite_schema WHERE name IN ('indi','fam','chil','links','settings') ORDER BY name").all();
    const original = schema();
    const uploads = [];
    const panels = [];
    const workers = exportPool.createExportPool();
    const pool = { async open(...args) {
        const lease = await workers.open(...args);
        return { ...lease, step(op, input) {
            return lease.step(op, op === 'gedcom_slice' ? { ...input, maxLines: 12000 } : input);
        } };
    } };
    const pauses = [];
    const run = async (hide, failures = [], command = '/cgedcom@test_bot') => {
        db.prepare('INSERT INTO settings (chat,config) VALUES (55,?) ON CONFLICT(chat) DO UPDATE SET config=excluded.config').run(JSON.stringify({ hide }));
        let delivered = false;
        let attempts = 0;
        await s.run(async (method, params, stop) => {
            if (method === 'getUpdates') {
                if (delivered) { stop.abort(); return ok([]); }
                delivered = true;
                const update = message(params.offset || 1, command);
                update.message.message_thread_id = 42;
                return ok([update]);
            }
            if (method === 'sendMessage' && params.text === '🧬⏳.') {
                panels.push(params);
                return ok({ message_id: 88 });
            }
            if (method === 'editMessageMedia') {
                if (command.startsWith('/cgedcom')) {
                    const gate = db.prepare('SELECT progress,expires FROM ged_export_job WHERE job_key=?').get('chat:55');
                    assert.equal(JSON.parse(gate.progress).phase, 'publish');
                    assert.ok(gate.expires > Date.now());
                }
                assert.equal(params.get('message_id'), '88');
                assert.equal(params.get('chat_id'), '55');
                const file = params.get('file');
                assert.match(file.name, /\.ged$/);
                uploads.push(await file.text());
                const code = failures[attempts++];
                return code ? error(code) : ok({ message_id: 88 });
            }
            if (method === 'editMessageText' && params.text.startsWith('Не удалось выгрузить GEDCOM.')) {
                assert.equal(params.message_id, 88);
                assert.equal(params.text, 'Не удалось выгрузить GEDCOM.');
                assert.deepEqual(params.reply_markup, { inline_keyboard: [] });
            }
            assert.notEqual(method, 'sendDocument');
            return ok({ message_id: 88 });
        }, { pool, wait: async ms => { pauses.push(ms); } });
    };
    await run(false, [502, 502, 403]);
    await run(false);
    await run(true, [], '/cgedcom@test_bot 9');
    await run(false, [], '/gedcom');
    await run(true, [], '/gedcom');
    assert.equal(uploads.length, 7, 'Temporary errors are retried; a permanent refusal is not');
    assert.ok(uploads.slice(0, 4).every(file => file === uploads[5]));
    assert.equal(uploads[4], uploads[6]);
    assert.ok(panels.every(p => p.message_thread_id === 42 && p.reply_parameters.message_id === 33));
    const full = parse.parseGedcom(uploads[3]);
    assert.equal(full.indis.length, 5000);
    assert.equal(full.fams.length, 1700);
    assert.equal(full.fams.reduce((n, f) => n + f.chil.length, 0), 3600);
    assert.match(uploads[3], /private note|7 FEB 1990/);
    assert.doesNotMatch(uploads[3], /Other chat/);
    assert.doesNotMatch(uploads[4], /private note|7 FEB 1990/);
    assert.equal(parse.parseGedcom(uploads[4]).indis.length, 5000);
    assert.deepEqual(schema(), original);
    assert.equal(db.prepare('SELECT count(*) AS n FROM lr_cgedcom_output').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM indi').get().n, 5001);
    const logs = s.logs.filter(line => line.startsWith('WB Chat: cgedcom ')).map(line => JSON.parse(line.slice('WB Chat: cgedcom '.length)));
    assert.ok(logs.every(row => row.budgetMs === 9000));
    const first = logs.filter(row => row.operation === logs[0]?.operation);
    assert.equal(first.filter(row => row.stage === 'gedcom.start' && row.phase === 'prepare').length, 1);
    assert.equal(first.filter(row => row.stage === 'gedcom.start' && row.phase === 'publish').length, 3);
    assert.equal(first.filter(row => row.stage === 'gedcom.retry').length, 2);
    assert.equal(pauses.filter(ms => ms > 9000).length, 2);
    const yields = first.filter(row => row.stage === 'gedcom.yield');
    const replays = first.filter(row => row.stage === 'gedcom.replay');
    assert.ok(yields.length >= 2);
    assert.deepEqual(replays.map(row => row.skipped), [0, ...yields.map(row => row.cursor)]);
    assert.deepEqual(replays.map(row => row.cursor), replays.map(row => row.skipped));
    for (const row of first.filter(row => row.stage === 'gedcom.start' && row.step > 0)) {
        assert.ok(first.findIndex(event => event.stage === 'gedcom.end' && event.step === row.step - 1) < first.indexOf(row));
    }
    assert.equal(first.find(row => row.stage === 'gedcom.failed').code, 403);
    assert.equal(first[0].stage, 'gedcom.gate.acquired');
    assert.equal(first.at(-1).stage, 'gedcom.gate.released');
    assert.equal(db.prepare('SELECT count(*) AS n FROM ged_export_job').get().n, 0);
    assert.equal(logs.filter(row => row.stage === 'gedcom.sent').length, 2);
    assert.doesNotMatch(JSON.stringify(logs), /private note|Person 0|test:secret/);
});

test('WB /cgedcom holds its chat but permits urgent cancellation and other chats', async t => {
    const s = await setup(t);
    const started = Promise.withResolvers(), otherChat = Promise.withResolvers(), cancelled = Promise.withResolvers();
    const toasts = [];
    let button, interrupted = false;
    const pool = { async open(_input, _context, signal) {
        started.resolve();
        await new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true }));
        interrupted = true;
        signal.throwIfAborted();
    } };
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, '-Анна 1970-01-07\n--Борис 2000-01-07'), message(2, '/cgedcom 3')]);
            if (params.offset === 3) {
                await started.promise;
                const other = message(4, '/');
                other.message.chat.id = 56;
                return ok([message(3, 'После 2000-01-07'), other]);
            }
            if (params.offset === 5) {
                await otherChat.promise;
                const tap = (update_id, user) => ({ update_id, callback_query: { id: String(update_id), from: { id: user }, data: button,
                    message: { message_id: 88, chat: { id: 55, type: 'private' } } } });
                return ok([tap(5, 99), tap(6, 11)]);
            }
            await cancelled.promise;
            stop.abort();
            return ok([]);
        }
        if (method === 'sendMessage' && params.text === '🧬⏳.') button = params.reply_markup.inline_keyboard[0][0].callback_data;
        if (method === 'sendMessage' && params.chat_id === 56) {
            const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'), { readOnly: true });
            try { assert.equal(db.prepare('SELECT count(*) AS n FROM indi WHERE chat=55').get().n, 2); }
            finally { db.close(); }
            otherChat.resolve();
        }
        if (method === 'answerCallbackQuery') toasts.push(params.text);
        if (method === 'deleteMessage') { cancelled.resolve(); return ok(true); }
        assert.notEqual(method, 'editMessageMedia');
        return ok({ message_id: 88 });
    }, { pool });
    assert.ok(interrupted);
    assert.deepEqual(toasts, ['❌ Запрос устарел или недоступен', '❌ Экспорт отменён']);
    assert.equal((await s.cursor()).offset, 7);
    const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'), { readOnly: true });
    try { assert.equal(db.prepare('SELECT count(*) AS n FROM indi WHERE chat=55').get().n, 3); }
    finally { db.close(); }
    assert.ok(s.logs.some(line => line.includes('"stage":"gedcom.cancelled"')));
    assert.ok(s.logs.some(line => line.includes('"budgetMs":3000')));
});

test('WB /cgedcom stop removes the output and releases its chat during a publication retry', async t => {
    const s = await setup(t);
    const retry = Promise.withResolvers(), cancelled = Promise.withResolvers();
    let button, attempts = 0;
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, '-Анна 1970-01-07\n--Борис 2000-01-07'), message(2, '/cgedcom')]);
            if (params.offset === 3) {
                await retry.promise;
                return ok([message(3, 'После 2000-01-07'), { update_id: 4, callback_query: { id: 'stop', from: { id: 11 }, data: button,
                    message: { message_id: 88, chat: { id: 55, type: 'private' } } } }]);
            }
            await cancelled.promise;
            stop.abort();
            return ok([]);
        }
        if (method === 'sendMessage' && params.text === '🧬⏳.') button = params.reply_markup.inline_keyboard[0][0].callback_data;
        if (method === 'editMessageMedia') { attempts++; return error(502); }
        if (method === 'deleteMessage') { cancelled.resolve(); return ok(true); }
        return ok({ message_id: 88 });
    }, { wait(ms, value, options) { if (ms > 9000) retry.resolve(); return delay(ms, value, options); } });
    assert.equal(attempts, 1);
    assert.ok(s.logs.some(line => line.includes('"stage":"gedcom.cancelled"')));
    const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'), { readOnly: true });
    try {
        assert.equal(db.prepare('SELECT count(*) AS n FROM lr_cgedcom_output').get().n, 0);
        assert.equal(db.prepare('SELECT count(*) AS n FROM ged_export_job').get().n, 0);
        assert.equal(db.prepare('SELECT count(*) AS n FROM indi WHERE chat=55 AND name=?').get('После').n, 1);
    }
    finally { db.close(); }
});

test('WB /cgedcom refuses an occupied SQLite semaphore but can reclaim an expired one', async t => {
    const s = await setup(t);
    let delivered = false, busy = false, panel = false;
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (delivered) { stop.abort(); return ok([]); }
            delivered = true;
            const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'));
            try {
                db.exec('CREATE TABLE ged_export_job (job_key TEXT PRIMARY KEY, progress TEXT NOT NULL, expires INTEGER NOT NULL)');
                db.prepare('INSERT INTO ged_export_job VALUES (?,?,?)').run('chat:55', '{}', Date.now() + 60000);
            } finally { db.close(); }
            return ok([message(1, '/cgedcom'), message(2, '/cgedcom')]);
        }
        if (method === 'sendMessage' && params.text.includes('Древо чата занято')) {
            busy = true;
            const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'));
            try {
                const row = db.prepare('SELECT progress FROM ged_export_job WHERE job_key=?').get('chat:55');
                assert.equal(row.progress, '{}');
                db.prepare('UPDATE ged_export_job SET expires=0 WHERE job_key=?').run('chat:55');
            } finally { db.close(); }
        }
        if (method === 'sendMessage' && params.text === '🧬⏳.') panel = true;
        return ok({ message_id: 88 });
    });
    assert.ok(busy && panel);
    assert.ok(s.logs.some(line => line.includes('"stage":"gedcom.gate.released"')));
});

test('WB rejects every stale card action and supports exact reply deletion without buttons', async t => {
    const s = await setup(t);
    const sent = [];
    const run = batch => s.run(async (method, params, stop, signal) => {
        if (method === 'getUpdates') {
            if (!batch.length && sent.some(([m, p]) => m === 'sendMessage' && /^(?:🧬|🌐|🖨️|📖)⏳\.$/.test(p.text))
                && !sent.some(([m]) => m === 'editMessageMedia')) {
                await new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true }));
                signal.throwIfAborted();
            }
            if (!batch.length) stop.abort();
            return ok(batch.splice(0));
        }
        sent.push([method, params]);
        if (method === 'editMessageMedia') return ok({ message_id: Number(params.get('message_id')) });
        return ok({ message_id: 100 + sent.length });
    });
    await run([message(1, 'Анна 2000-01-07')]);
    const original = sent.find(([m, p]) => m === 'sendMessage' && p.text.startsWith('Анна'))[1];
    const oldButtons = original.reply_markup.inline_keyboard.flat();
    assert.ok(oldButtons.length >= 6);
    assert.ok(oldButtons.every(btn => cards.decodeCard(btn.callback_data)?.radius === 1));
    const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'));
    t.after(() => db.close());
    db.prepare('UPDATE indi SET name=? WHERE chat=55').run('Мария');
    const start = sent.length;
    await run(oldButtons.map((btn, i) => ({ update_id: i + 2, callback_query: { id: String(i), data: btn.callback_data,
        from: { id: 11 }, message: { message_id: 101, chat: { id: 55, type: 'private' } } } })));
    const effects = sent.slice(start);
    assert.equal(effects.filter(([m, p]) => m === 'answerCallbackQuery' && p.text.endsWith(cards.STALE)).length, oldButtons.length - 1);
    assert.equal(effects.filter(([m, p]) => m === 'editMessageText' && p.text.startsWith('1 Мария')).length, oldButtons.length - 1);
    assert.deepEqual(effects.filter(([m]) => m === 'deleteMessage').map(([, p]) => p.message_id), [101]);
    assert.ok(!effects.some(([m, p]) => m === 'editMessageMedia' || m === 'editMessageText' && p.message_id === 101));
    assert.equal(db.prepare('SELECT name FROM indi WHERE chat=55').get().name, 'Мария');
    const xref = 'длинный-идентификатор-персоны';
    db.prepare('UPDATE indi SET xref=? WHERE chat=55').run(xref);
    let id = oldButtons.length + 2;
    await run([message(id++, '/Мария 2000-01-07')]);
    const fallback = sent.at(-1)[1];
    assert.deepEqual(fallback.reply_markup, { inline_keyboard: [] });
    assert.doesNotMatch(fallback.text, /LR:|длинный-идентификатор/);
    assert.match(fallback.text, /\/rm.*\/htmlN/);
    const exportCmd = message(id++, '/html1');
    exportCmd.message.reply_to_message = { from: { id: 22, is_bot: true }, chat: { id: 55 }, text: fallback.text };
    const exportStart = sent.length;
    await run([exportCmd]);
    const exported = sent.slice(exportStart).find(([m]) => m === 'editMessageMedia')?.[1];
    assert.ok(exported instanceof FormData);
    assert.match(exported.get('file').name, /\.html$/);
    const remove = message(id++, '/rm');
    remove.message.reply_to_message = { from: { id: 22, is_bot: true }, chat: { id: 55 }, text: fallback.text };
    db.prepare('INSERT INTO indi(chat,xref,name,birt_d) VALUES (55,?,?,?)').run('I999', 'Мария', '2000-01-07');
    await run([remove]);
    assert.match(sent.at(-1)[1].text, /Найдено несколько записей.*\n.*\n\/Мария ~p:I999 2000-01-07/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM indi WHERE chat=55').get().n, 2);
    db.prepare("DELETE FROM indi WHERE chat=55 AND xref='I999'").run();
    await run([{ ...remove, update_id: id++ }]);
    assert.match(sent.at(-1)[1].text, /Событие удалено: Мария/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM indi WHERE chat=55').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM focus_view').get().n, 0);
});

test('WB reports legacy duplicates at each startup and edits only the explicitly selected xref', async t => {
    const s = await setup(t);
    const sent = [];
    const run = batch => s.run((method, params, stop) => {
        if (method === 'getUpdates') {
            if (!batch.length) stop.abort();
            return ok(batch.splice(0));
        }
        sent.push([method, params]);
        return ok({ message_id: 100 + sent.length });
    });
    await run([message(1, 'Анна 2000-01-07')]);
    const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'));
    t.after(() => db.close());
    db.exec('UPDATE lr_poll_state SET ownerId=55');
    db.exec("INSERT INTO indi(chat,xref,name,birt_d) VALUES (55,'I2','Анна','2000-01-07'),(-88,'I1','Анна','2000-01-07'),(-88,'I2','Анна','2000-01-07')");
    await run([]);
    await run([message(2, '/Анна 2000-01-07'), message(3, '/Анна ~p:I2 2000-01-07')]);
    const lists = sent.filter(([m, p]) => m === 'sendMessage' && p.text.startsWith('Найдено несколько'));
    assert.equal(lists.length, 3);
    assert.ok(lists.every(([, p]) => p.chat_id === 55 && p.text.includes('/Анна ~p:P1 2000-01-07') && p.text.includes('/Анна ~p:I2 2000-01-07')));
    const card = sent.find(([m, p]) => m === 'editMessageText' && p.text === '1 Анна ~p:I2 2000-01-07')?.[1];
    assert.ok(card);
    const edit = message(4, 'Мария 2000-01-07');
    edit.message.reply_to_message = { from: { id: 22, is_bot: true }, chat: { id: 55 }, text: card.text };
    await run([edit]);
    assert.deepEqual(db.prepare('SELECT xref,name FROM indi WHERE chat=55 ORDER BY xref').all().map(Object.values), [['I2', 'Мария'], ['P1', 'Анна']]);
});

test('human slash and start use shared help; resumes the saved bot cursor', async t => {
    const s = await setup(t);
    const requests = [];
    await s.run((method, body, stop) => {
        requests.push([method, body]);
        if (method === 'sendMessage') return ok({ message_id: 88 });
        const command = message(3, '/');
        Object.assign(command.message, { message_thread_id: 9 });
        if (body.offset === 0) return ok([message(6, '/', true), command, message(4, '/start'),
            message(5, '/ foo'), { update_id: 7, edited_message: message(7, '/').message }]);
        stop.abort();
        return ok([]);
    });
    assert.deepEqual(requests.filter(([method]) => method === 'getUpdates'), [
        ['getUpdates', { offset: 0, timeout: 30, allowed_updates: allowedUpdates, limit: 100 }],
        ['getUpdates', { offset: 8, timeout: 30, allowed_updates: allowedUpdates, limit: 100 }],
    ]);
    const sent = requests.filter(([method]) => method === 'sendMessage').map(([, params]) => params);
    assert.match(sent[0].text, /Отправьте событие/);
    assert.match(sent[0].text, /^Блок «Сейчас» приходит ежедневно/m);
    assert.match(sent[0].text, /🧬 — GEDCOM, 🔗 — роспись, 🧾 — таблица CSV/);
    assert.equal(sent[0].message_thread_id, 9);
    assert.equal(sent[1].text, sent[0].text);
    assert.deepEqual(await s.cursor(), { botId: 22, offset: 8 });
    assert.deepEqual(JSON.parse(s.logs[0].slice('WB Chat: getMe '.length)), {
        id: 22, username: 'test_bot', first_name: '[redacted]', is_bot: true,
        can_join_groups: true, can_read_all_group_messages: false,
    });
    let request;
    await s.run((method, body, stop) => { request = [method, body.offset]; stop.abort(); return ok([]); });
    assert.deepEqual(request, ['getUpdates', 8]);
    await assert.rejects(s.run(() => assert.fail('unexpected poll'), { botId: 23 }), /belongs to another bot/);
});

test('the first private human start sets ownerId and later starts keep it', async t => {
    const s = await setup(t);
    const privateStart = (id, updateId, isBot = false) => {
        const update = message(updateId, '/start', isBot);
        update.message.from.id = id;
        update.message.chat = { id, type: 'private' };
        return update;
    };
    const run = (batch, botId = 22) => s.run((method, params, stop) => {
        if (method === 'sendMessage') return ok({ message_id: 88 });
        if (!batch.length) stop.abort();
        return ok(batch.splice(0));
    }, { botId });
    await run([message(3, '/start'), privateStart(77, 4, true), privateStart(12, 6), privateStart(11, 5)]);
    assert.deepEqual(await s.cursor(), { botId: 22, offset: 7, ownerId: 11 });
    await run([privateStart(12, 7)]);
    assert.deepEqual(await s.cursor(), { botId: 22, offset: 8, ownerId: 11 });
    const unsetOwnerLog = 'WB Chat: polling started; ownerId: не задан. Чтобы назначить себя владельцем, отправьте боту /start в личке';
    assert.deepEqual(s.logs.filter(line => line.startsWith('WB Chat: polling started')), [
        unsetOwnerLog, 'WB Chat: polling started; ownerId: 11',
    ]);
});

test('429 respects retry_after with the update already saved to the inbox', async t => {
    const s = await setup(t);
    let attempts = 0;
    const waits = [];
    await s.run((method, body, stop) => {
        if (method === 'sendMessage') return ++attempts === 1 ? error(429, { retry_after: 2 }) : ok({ message_id: 88 });
        if (body.offset === 0) return ok([message(3, 'ordinary post'), message(4, '/')]);
        stop.abort();
        return ok([]);
    }, { wait: async ms => waits.push([ms, await s.cursor()]) });
    assert.deepEqual(waits, [[2000, { botId: 22, offset: 5 }]]);
    assert.deepEqual(await s.cursor(), { botId: 22, offset: 5 });
    assert.equal(attempts, 2);
    assert.doesNotMatch(s.logs.join('\n'), /test:secret/);
});

test('legacy WB JSON imports into SQLite once without reviving pending keyboards', async t => {
    const s = await setup(t);
    const saved = { botId: 22, offset: 30, ownerId: 11, groups: {
        '-77': { status: 'approved', messageId: 81 }, '-88': { status: 'denied' }, '-99': { status: 'pending', messageId: 82 },
    } };
    await s.seed(saved);
    const run = () => s.run((method, params, stop) => {
        assert.equal(method, 'getUpdates');
        assert.equal(params.offset, 30);
        stop.abort();
        return ok([]);
    });
    await run();
    assert.deepEqual(await s.cursor(), { botId: 22, offset: 30, ownerId: 11, groups: {
        '-77': { status: 'approved' }, '-88': { status: 'denied' },
    } });
    assert.deepEqual(JSON.parse(await s.legacy()), saved);
    await writeFile(join(s.dir, 'updates.json'), 'invalid legacy JSON');
    await run();
});

test('WB lets another chat reply while an earlier chat waits and resumes the saved update after restart', { timeout: 10000 }, async t => {
    const s = await setup(t);
    const unblock = Promise.withResolvers();
    const sent = [];
    await assert.rejects(s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            const at = (id, peer) => {
                const update = message(id, '/');
                update.message.chat.id = peer;
                return update;
            };
            return ok([at(1, 55), at(3, 55), at(4, 66)]);
        }
        if (method === 'sendMessage') {
            sent.push(params.chat_id);
            if (params.chat_id === 55) { await unblock.promise; return error(401); }
            unblock.resolve();
        }
        return ok({ message_id: 88 });
    }), /401/);
    assert.deepEqual(sent, [55, 66]);
    assert.equal((await s.cursor()).offset, 5);
    const afterRestart = [];
    await s.run((method, params, stop) => {
        if (method === 'getUpdates') { assert.equal(params.offset, 5); stop.abort(); return ok([]); }
        if (method === 'sendMessage') afterRestart.push(params.chat_id);
        return ok({ message_id: 89 });
    });
    assert.deepEqual(afterRestart, [55, 55]);
});

test('WB saves a plain event, searches without writing and routes replies to the same thread', async t => {
    const s = await setup(t);
    await s.seed({ botId: 22, offset: 0, groups: { '-77': { status: 'approved' } } });
    const input = 'Имя 1963-09-27 12:30 (Пермь)';
    const replies = [];
    await s.run((method, params, stop) => {
        if (method === 'sendMessage') { replies.push(params); return ok({ message_id: 80 + replies.length }); }
        if (params.offset > 0) { stop.abort(); return ok([]); }
        const groupMessage = (...args) => {
            const update = message(...args);
            update.message.chat = { id: -77, type: 'supergroup' };
            return update;
        };
        const update = groupMessage(3, input);
        update.message.message_thread_id = 9;
        return ok([update, message(4, '/Имя 1963-09-27'), groupMessage(5, '/Имя 1963-09-27'),
            groupMessage(6, '/jubilee ' + input), groupMessage(7, input), groupMessage(9, '/today')]);
    });
    const firstCard = replies.find(p => p.chat_id === -77 && p.message_thread_id === 9);
    assert.match(firstCard.text, /Имя 1963-09-27 10:30\b/);
    assert.match(firstCard.text, /Пермь 12:30 → МСК 10:30/);
    assert.deepEqual(replies.find(p => p.chat_id === 55), {
        chat_id: 55, text: 'Ничего не найдено', reply_parameters: { message_id: 33, allow_sending_without_reply: true },
    });
    assert.ok(replies.some(p => /^Сейчас/.test(p.text)));
    const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'), { readOnly: true });
    try { assert.deepEqual(db.prepare('SELECT chat,name FROM indi').all().map(Object.values), [[-77, 'Имя']]); }
    finally { db.close(); }
    assert.deepEqual(await s.cursor(), { botId: 22, offset: 10, groups: { '-77': { status: 'approved' } } });
    const dislike = firstCard.reply_markup.inline_keyboard.flat().find(button => button.text === '👎');
    assert.ok(dislike);
    const afterRestart = [];
    await s.run((method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 10) {
                const command = message(10, '/Имя 1963-09-27');
                command.message.chat = { id: -77, type: 'supergroup' };
                return ok([command, { update_id: 11, callback_query: { id: 'tap', data: dislike.callback_data,
                    from: { id: 11, is_bot: false }, message: { message_id: 81, chat: command.message.chat } } }]);
            }
            stop.abort();
            return ok([]);
        }
        afterRestart.push([method, params]);
        return ok(method === 'deleteMessage' ? true : { message_id: 100 });
    });
    assert.ok(afterRestart.some(([method, p]) => method === 'sendMessage' && /Имя 1963-09-27/.test(p.text)));
    assert.ok(afterRestart.some(([method, p]) => method === 'answerCallbackQuery' && p.callback_query_id === 'tap' && p.text));
    assert.ok(afterRestart.some(([method, p]) => method === 'editMessageText' && p.text === '1 Имя 1963-09-27'
        && p.reply_markup.inline_keyboard.flat().some(button => button.text === '👀')));
    assert.deepEqual(afterRestart.find(([method, p]) => method === 'editMessageText' && p.message_id === 81), ['editMessageText', {
        chat_id: -77, message_id: 81, text: '🗑 Событие удалено: Имя 1963-09-27', reply_markup: { inline_keyboard: [] },
    }]);
    const afterDelete = new DatabaseSync(join(s.dir, 'lunarreturns.db'), { readOnly: true });
    try { assert.equal(afterDelete.prepare('SELECT count(*) AS count FROM indi').get().count, 0); }
    finally { afterDelete.close(); }
    assert.equal((await s.cursor()).offset, 12);
});

test('WB confirms a large GEDCOM replacement, backs up and resumes queued commands', { timeout: 60000 }, async t => {
    const s = await setup(t);
    const fileContent = ['0 HEAD', '1 GEDC', '2 VERS 5.5.1', '1 CHAR UTF-8', ...Array.from({ length: 4993 }, (_, i) =>
        `0 @I${i + 1}@ INDI\n1 NAME Person${i + 1}\n1 BIRT\n2 DATE 1 JAN 2000`),
        ...Array.from({ length: 1720 }, (_, i) => `0 @F${i + 1}@ FAM\n1 HUSB @I1@\n1 CHIL @I${i * 2 + 2}@\n1 CHIL @I${i * 2 + 3}@`),
        '0 TRLR'].join('\n');
    const sent = [];
    const otherChat = Promise.withResolvers();
    const promptReady = Promise.withResolvers(), uploadStarted = Promise.withResolvers();
    const targets = [];
    const waits = [];
    await s.run(async (method, params, stop) => {
        if (method !== 'getUpdates') {
            sent.push([method, params]);
            if (method === 'sendMessage' && params.text.startsWith('🧬 Файл')) promptReady.resolve();
            if (method === 'sendMessage' && params.chat_id === 66) otherChat.resolve();
            if (method === 'editMessageReplyMarkup') return ok({ message_id: params.message_id });
            if (method === 'editMessageMedia') {
                uploadStarted.resolve();
                await otherChat.promise;
                targets.push(Number(params.get('message_id')));
                if (targets.length < 5) return error(502);
                return ok({ message_id: targets.at(-1) });
            }
            return ok(method === 'getFile' ? { file_path: 'docs/tree.ged' } : { message_id: 80 + sent.length });
        }
        if (params.offset === 0) return ok([message(1, 'Анна 1970-01-07'), { update_id: 2, message: {
            ...message(2, undefined).message, document: { file_id: 'tree', file_name: 'tree.ged' },
        } }]);
        if (params.offset === 3) {
            await promptReady.promise;
            const prompt = sent.findIndex(([m, p]) => m === 'sendMessage' && p.text.startsWith('🧬 Файл tree.ged'));
            assert.ok(prompt >= 0);
            assert.ok(!sent.some(([method]) => method === 'getFile'));
            const panel = importPanel(81 + prompt, sent[prompt][1]);
            const data = sent[prompt][1].reply_markup.inline_keyboard[0][1].callback_data;
            const tap = (update_id, selected) => ({ update_id, callback_query: { id: update_id === 4 ? 'replace' : 'stale', data,
                from: { id: 11 }, message: selected } });
            return ok([tap(3, { ...panel, message_id: 999 }), tap(4, panel)]);
        }
        if (params.offset === 5) {
            await uploadStarted.promise;
            const other = message(6, '/');
            other.message.chat.id = 66;
            return ok([message(5, '/Person4993 2000-01-01'), other]);
        }
        stop.abort();
        return ok([]);
    }, { fileContent, wait: async ms => waits.push(ms) });
    const toast = sent.findIndex(([method, p]) => method === 'answerCallbackQuery' && p.callback_query_id === 'replace');
    assert.ok(sent.some(([method, p]) => method === 'answerCallbackQuery' && p.callback_query_id === 'stale' && /устарел/.test(p.text)));
    assert.equal(sent.filter(([method]) => method === 'getFile').length, 1);
    const progress = sent.findIndex(([method, p]) => method === 'editMessageText' && p.text === '🧬 Идёт замена древа ⏳');
    const backup = sent.findIndex(([method]) => method === 'editMessageMedia');
    assert.ok(toast >= 0 && toast < progress && progress < backup);
    assert.equal(sent[progress][1].reply_markup.inline_keyboard[0][0].text, '❌');
    assert.ok(sent.some(([method, p]) => method === 'editMessageText' && p.message_id === sent[progress][1].message_id
        && p.text === '🧬 Идёт замена древа ⏳.'));
    assert.match(await sent[backup][1].get('file').text(), /Анна/);
    assert.deepEqual(waits, [10000, 10000, 10000, 10000]);
    assert.equal(targets.length, 5);
    assert.equal(new Set(targets).size, 1);
    assert.match(sent.filter(([method, p]) => method === 'editMessageText' && p.message_id === sent[progress][1].message_id).at(-1)[1].text, /4993/);
    assert.ok(sent.some(([method, p]) => method === 'editMessageText' && /^1 Person4993 2000-01-01/.test(p.text)));
    assert.equal((await s.cursor()).offset, 7);
});

test('WB keeps only the latest file reference across restart', { timeout: 15000 }, async t => {
    const s = await setup(t);
    const source = upload('ged.txt');
    source.message.chat = { id: -77, type: 'supergroup' };
    source.message.message_thread_id = 42;
    await s.seed({ offset: 0, botId: 22, groups: { '-77': { status: 'approved' } } });
    const fileContent = '-Первая 1950-01-01\r\n' + ('# ' + 'ы'.repeat(100) + '\r\n').repeat(10600) + '-Последняя 2000-01-01\r\n';
    const sent = [], panels = [];
    const uploads = [source, ...[34, 35].map(message_id => ({ update_id: message_id - 31,
        message: { ...source.message, message_id, document: { ...source.message.document, file_id: 'file-' + message_id } } }))];
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok(uploads);
            stop.abort();
            return ok([]);
        }
        sent.push([method, params]);
        if (method === 'sendMessage' && params.text.startsWith('📄 Файл')) {
            assert.equal(params.message_thread_id, 42);
            const original = uploads[panels.length].message;
            assert.deepEqual(params.reply_parameters, { message_id: original.message_id, allow_sending_without_reply: false });
            assert.doesNotMatch(params.text, /персон \d/);
            const panel = importPanel(80 + panels.length, params, original);
            panels.push(panel);
            return ok(panel);
        }
        if (method === 'deleteMessage') return params.message_id === 80 ? error(403) : ok(true);
        throw new Error('Unexpected API call: ' + method);
    });
    assert.equal(panels.length, 3);
    const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'), { readOnly: true });
    t.after(() => db.close());
    assert.deepEqual(db.prepare('SELECT panel, source, file_id FROM lr_import_panel ORDER BY panel').all().map(Object.values),
        [[82, 35, 'file-35']]);
    assert.ok(!sent.some(([method]) => method === 'getFile'));
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset !== 5) { stop.abort(); return ok([]); }
            const tap = (update_id, message, data, user = 11) => ({ update_id, callback_query: {
                id: String(update_id), from: { id: user }, message, data,
            } });
            return ok([tap(5, panels[0], 'doc:yes:33'), tap(6, panels[2], 'doc:yes:35', 99),
                tap(7, panels[2], 'doc:yes:34'), tap(8, panels[1], 'doc:no:34'),
                tap(9, panels[2], 'doc:yes:35'), tap(10, panels[2], 'doc:yes:35')]);
        }
        sent.push([method, params]);
        if (method === 'getFile') return ok({ file_path: 'docs/tree.ged' });
        if (method === 'deleteMessage') return ok(true);
        if (method === 'editMessageReplyMarkup') return ok({ message_id: params.message_id });
        return ok({ message_id: 200 + sent.length });
    }, { fileContent });
    const panelIds = new Set(panels.map(panel => panel.message_id));
    assert.deepEqual(sent.filter(([method, p]) => method === 'deleteMessage' && panelIds.has(p.message_id))
        .map(([, p]) => p.message_id), [80, 81]);
    assert.deepEqual(sent.filter(([method]) => method === 'getFile').map(([, p]) => p.file_id), ['file-35']);
    assert.deepEqual(sent.filter(([method]) => method === 'answerCallbackQuery').map(([, params]) => params.text), [
        'запрос устарел или недоступен', 'только отправивший файл', 'запрос устарел или недоступен',
        'запрос устарел или недоступен', 'Начинаю замену древа', 'запрос устарел или недоступен',
    ]);
    assert.ok(sent.some(([m, p]) => m === 'editMessageText' && p.message_id === 82 && /^✅ древо: персон 2/.test(p.text)));
    assert.ok(s.logs.some(line => line.includes('"stage":"import.decode"') && line.includes(String(Buffer.byteLength(fileContent)))));
    assert.ok(!s.logs.some(line => line.includes('tree.ged.txt') || line.includes('Первая') || line.includes('Последняя')));
    assert.deepEqual(db.prepare('SELECT name FROM indi WHERE chat=-77 ORDER BY birt_d').all().map(row => row.name), ['Первая', 'Последняя']);
    for (const table of ['lr_import_panel', 'lr_import', 'ged_drops']) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
});

test('WB keeps the old panel when sending or storing a new one fails', { timeout: 15000 }, async t => {
    const s = await setup(t);
    await s.run((method, params, stop) => { stop.abort(); return ok([]); });
    const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'));
    t.after(() => db.close());
    db.exec(`INSERT INTO lr_import_panel VALUES (55,80,32,11,'old','old.ged');
        CREATE TRIGGER reject_new_panel BEFORE INSERT ON lr_import_panel WHEN NEW.panel = 82
        BEGIN SELECT RAISE(ABORT,'injected insert failure'); END`);
    let panels = 0;
    const sent = [];
    await s.run((method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([upload(), { ...upload(), update_id: 3 }]);
            stop.abort();
            return ok([]);
        }
        sent.push([method, params]);
        if (method === 'sendMessage') return ++panels === 1 ? error(403) : ok({ message_id: 82 });
        if (method === 'deleteMessage') return ok(true);
        throw new Error('Unexpected API call: ' + method);
    });
    assert.equal(panels, 2);
    assert.deepEqual(sent.filter(([method]) => method === 'deleteMessage').map(([, p]) => p.message_id), [82]);
    assert.deepEqual(db.prepare('SELECT panel, file_id FROM lr_import_panel WHERE chat=55').all().map(Object.values), [[80, 'old']]);
});

test('WB keeps the old tree and the button when reading or parsing the deferred file fails', { timeout: 15000 }, async t => {
    const s = await setup(t);
    const source = upload('ged.txt');
    const ready = Promise.withResolvers(), sent = [];
    let panel, attempts = 0;
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, 'Анна 1970-01-07'), source]);
            if (params.offset === 3) {
                await ready.promise;
                const tap = update_id => ({ update_id, callback_query: {
                    id: String(update_id), from: { id: 11 }, message: panel, data: 'doc:yes:33',
                } });
                return ok([tap(3), tap(4)]);
            }
            stop.abort();
            return ok([]);
        }
        sent.push([method, params]);
        if (method === 'sendMessage' && params.text.startsWith('📄 Файл')) {
            panel = importPanel(80, params, source.message);
            ready.resolve();
            return ok(panel);
        }
        if (method === 'getFile') return ++attempts === 1 ? error(400) : ok({ file_path: 'docs/tree.ged' });
        return ok({ message_id: 90 });
    }, { fileContent: '# no people' });
    assert.equal(attempts, 2);
    assert.ok(sent.some(([m, p]) => m === 'editMessageText' && p.message_id === 80 && /Не удалось скачать файл/.test(p.text)));
    assert.ok(sent.some(([m, p]) => m === 'editMessageText' && p.message_id === 80 && /Не удалось разобрать файл/.test(p.text)));
    assert.ok(!sent.some(([m]) => ['editMessageReplyMarkup', 'editMessageMedia'].includes(m)));
    const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'), { readOnly: true });
    try {
        assert.deepEqual(db.prepare('SELECT name FROM indi').all().map(row => row.name), ['Анна']);
        assert.equal(db.prepare('SELECT file_id FROM lr_import_panel WHERE panel=80').get().file_id, 'tree');
    }
    finally { db.close(); }
});

test('WB does not read or import a confirmed file a second time', { timeout: 15000 }, async t => {
    const s = await setup(t);
    const source = upload();
    const ready = Promise.withResolvers(), sent = [];
    let panel, removals = 0;
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([source]);
            if (params.offset === 3) {
                await ready.promise;
                return ok([3, 4].map(update_id => ({ update_id, callback_query: {
                    id: String(update_id), from: { id: 11 }, message: panel, data: 'doc:yes:33',
                } })));
            }
            stop.abort();
            return ok([]);
        }
        sent.push([method, params]);
        if (method === 'sendMessage' && params.text.startsWith('🧬 Файл')) {
            panel = importPanel(80, params, source.message);
            ready.resolve();
            return ok(panel);
        }
        if (method === 'getFile') return ok({ file_path: 'docs/tree.ged' });
        if (method === 'editMessageReplyMarkup') return ++removals === 1 ? ok({ message_id: 80 })
            : Response.json({ ok: false, error_code: 400, description: 'message is not modified' }, { status: 400 });
        return ok({ message_id: 80 });
    }, { fileContent: '0 HEAD\n0 @I1@ INDI\n1 NAME Импорт\n1 BIRT\n2 DATE 1 JAN 2000\n0 TRLR' });
    assert.equal(removals, 0);
    assert.equal(sent.filter(([m]) => m === 'getFile').length, 1);
    assert.equal(sent.filter(([m, p]) => m === 'editMessageText' && /^✅ древо:/.test(p.text)).length, 1);
    assert.equal(sent.filter(([m, p]) => m === 'answerCallbackQuery' && p.text).length, 2);
    assert.ok(sent.some(([m, p]) => m === 'answerCallbackQuery' && p.callback_query_id === '4' && /устарел/.test(p.text)));
});

test('WB keeps chat order while accepting urgent backup cancellation from a later poll', { timeout: 15000 }, async t => {
    const s = await setup(t);
    let id = 100;
    const scenario = pollingRuntimeScenario({ chat: 55, otherChat: 66, user: 11, firstId: 2,
        message(update, chat, text) { const item = message(update, text); item.message.chat.id = chat; return item; },
        messageId: () => id, importPanel,
        contents: '0 HEAD\n0 @I1@ INDI\n1 NAME Импорт\n1 BIRT\n2 DATE 1 JAN 2000\n0 TRLR',
        people: () => {
            const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'), { readOnly: true });
            try { return db.prepare('SELECT name FROM indi WHERE chat=55 ORDER BY name').all().map(row => row.name); }
            finally { db.close(); }
        },
    });
    await s.run(async (method, params, stop, signal) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, 'Анна 1970-01-07'), ...scenario.updates]);
            const batch = await scenario.next(params.offset);
            if (batch) return ok(batch);
            stop.abort();
            return ok([]);
        }
        if (method === 'getFile') return ok({ file_path: 'docs/tree.ged' });
        if (method === 'editMessageReplyMarkup') return ok({ message_id: params.message_id });
        id++;
        await scenario.onReply(method, params, signal);
        return ok({ message_id: id });
    }, { fileContent: scenario.document });
    await scenario.verify();
});

test('WB accepts backup cancellation from the next poll while upload waits', { timeout: 15000 }, async t => {
    const s = await setup(t);
    const started = Promise.withResolvers();
    const promptReady = Promise.withResolvers();
    const finished = Promise.withResolvers();
    let prompt, backup, nextId = 100, done = false, uploads = 0;
    const fileContent = '0 HEAD\n0 @I1@ INDI\n1 NAME New person\n1 BIRT\n2 DATE 1 JAN 2000\n0 TRLR';
    const tap = (update_id, panel, from = 11) => ({ update_id, callback_query: {
        id: String(update_id), from: { id: from, is_bot: false }, data: panel.data,
        message: panel.message ?? { message_id: panel.id, chat: { id: 55, type: 'private' } },
    } });
    const toasts = [];
    await s.run(async (method, params, stop, signal) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, 'Анна 1970-01-07'), { update_id: 2, message: {
                ...message(2).message, document: { file_id: 'tree', file_name: 'tree.ged' },
            } }]);
            if (params.offset === 3) { await promptReady.promise; return ok([tap(3, prompt)]); }
            if (params.offset === 4) { await started.promise; return ok([tap(4, backup, 99), tap(5, backup)]); }
            await finished.promise;
            stop.abort();
            return ok([]);
        }
        if (method === 'getFile') return ok({ file_path: 'docs/tree.ged' });
        if (method === 'sendMessage' && params.text.startsWith('🧬 Файл')) {
            prompt = { message: importPanel(++nextId, params), data: params.reply_markup.inline_keyboard[0][1].callback_data };
            promptReady.resolve();
        } else if (method === 'sendMessage' && params.text.endsWith('⏳'))
            backup = { id: ++nextId, data: params.reply_markup.inline_keyboard[0][0].callback_data };
        if (method === 'editMessageMedia') {
            uploads++;
            started.resolve();
            await new Promise(resolve => {
                if (signal.aborted) resolve();
                else signal.addEventListener('abort', resolve, { once: true });
            });
            signal.throwIfAborted();
        }
        if (method === 'answerCallbackQuery') toasts.push([params.callback_query_id, params.text]);
        if (method === 'editMessageText' && params.text === 'Замена отменена, прежнее древо цело') { done = true; finished.resolve(); }
        return ok({ message_id: method === 'editMessageReplyMarkup' ? params.message_id : nextId });
    }, { fileContent });
    const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'), { readOnly: true });
    try { assert.equal(db.prepare('SELECT name FROM indi WHERE chat=55').get().name, 'Анна'); }
    finally { db.close(); }
    assert.ok(done);
    assert.equal(uploads, 1);
    assert.deepEqual(toasts.slice(-2), [['4', '❌ Запрос устарел или недоступен'], ['5', '❌ Замена древа отменена']]);
    assert.equal((await s.cursor()).offset, 6);
});

for (const format of ['ged', 'ged.txt']) test(`WB cancels a ${format} write from the original panel and rolls back without acknowledging pending updates`, { timeout: 15000 }, async t => {
    const s = await setup(t);
    const { db: sdk } = await s.sdkDb();
    const wrote = Promise.withResolvers(), cancelSeen = Promise.withResolvers();
    const panelReady = Promise.withResolvers(), finished = Promise.withResolvers();
    const insert = sdk.insert.bind(sdk);
    sdk.insert = table => {
        const query = insert(table);
        return { values(row) {
            const statement = query.values(row);
            if (row.name !== 'New person') return statement;
            return { ...statement, async run() {
                const result = await statement.run();
                wrote.resolve();
                await cancelSeen.promise;
                return result;
            } };
        } };
    };
    const sent = [];
    let offered, button, pollsWhileWriting = 0;
    const tap = (update_id, data) => ({ update_id, callback_query: { id: String(update_id), from: { id: 11 }, data,
        message: { chat: { id: 55, type: 'private' }, message_id: 80 } } });
    const later = message(4, 'После 2000-01-07');
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, 'Анна 1970-01-07'), upload(format)]);
            if (params.offset === 3) { await panelReady.promise; return ok([tap(3, offered)]); }
            if (params.offset === 4) {
                await wrote.promise;
                assert.equal((await s.cursor()).offset, 4);
                return ok(++pollsWhileWriting === 1 ? [later] : [later, tap(5, button)]);
            }
            if (params.offset === 6) {
                await finished.promise;
                return ok([tap(6, button)]);
            }
            assert.equal(params.offset, 7);
            stop.abort();
            return ok([]);
        }
        sent.push([method, params]);
        if (method === 'getFile') return ok({ file_path: 'docs/tree.ged' });
        if (method === 'sendMessage' && /^(?:🧬|📄) Файл/.test(params.text)) {
            offered = params.reply_markup.inline_keyboard[0][1].callback_data;
            panelReady.resolve();
            return ok({ message_id: 80 });
        }
        if (method === 'editMessageText' && params.text === '🧬 Идёт замена древа ⏳')
            button = params.reply_markup.inline_keyboard[0][0].callback_data;
        if (method === 'answerCallbackQuery' && params.callback_query_id === '5') {
            assert.equal(params.text, '❌ Замена древа отменена');
            assert.equal((await s.cursor()).offset, 4);
            cancelSeen.resolve();
        }
        if (method === 'sendMessage' && params.text.startsWith('После')) finished.resolve();
        if (method === 'editMessageMedia') return ok({ message_id: Number(params.get('message_id')) });
        return ok({ message_id: params.message_id ?? 81 });
    }, { fileContent: format === 'ged' ? '0 HEAD\n0 @I1@ INDI\n1 NAME New person\n1 BIRT\n2 DATE 1 JAN 2000\n0 TRLR'
        : '-New person 2000-01-01' });
    assert.ok(pollsWhileWriting >= 2);
    assert.equal(sent.filter(([method, p]) => method === 'answerCallbackQuery' && p.callback_query_id === '5').length, 1);
    assert.ok(sent.some(([method, p]) => method === 'answerCallbackQuery' && p.callback_query_id === '6'
        && /устарел/.test(p.text)));
    const cancellation = sent.findIndex(([method, p]) => method === 'editMessageText' && p.message_id === 80
        && p.text === 'Замена отменена, прежнее древо цело');
    assert.ok(cancellation > 0);
    assert.deepEqual(sent[cancellation][1].reply_markup, { inline_keyboard: [] });
    assert.ok(sent.findIndex(([method, p]) => method === 'sendMessage' && p.text.startsWith('После')) > cancellation);
    assert.ok(!sent.some(([method, p]) => method === 'editMessageText' && /^✅ древо:/.test(p.text)));
    const database = new DatabaseSync(join(s.dir, 'lunarreturns.db'), { readOnly: true });
    try { assert.deepEqual(database.prepare('SELECT name FROM indi WHERE chat=55 ORDER BY name').all().map(row => row.name), ['Анна', 'После']); }
    finally { database.close(); }
});

for (const [format, extension, icon, name] of [['gedcom', 'ged', '🧬', 'древа'],
    ['links', 'ged.txt', '🔗', 'родословной росписи'], ['csv', 'ged.csv', '🧾', 'таблицы родословной росписи']])
test(`WB cancels a ${format} button export from the next poll`, { timeout: 15000 }, async t => {
    const s = await setup(t);
    const publishing = Promise.withResolvers();
    const toasts = [], files = [], removed = [];
    let sawProgress = false, abortedUpload = false;
    const markup = { inline_keyboard: [[{ text: icon, callback_data: 'export:' + format }, { text: '❌', callback_data: 'close' }]] };
    const closedSignal = Promise.withResolvers();
    const tap = (update_id, data, from = 11, message_id = 90) => ({ update_id, callback_query: {
        id: String(update_id), data, from: { id: from, is_bot: false },
        message: { message_id, chat: { id: 55, type: 'private' }, reply_markup: markup,
            ...(format === 'csv' && { document: { file_id: 'previous' }, caption: 'Прежний результат' }) },
    } });
    await s.run(async (method, params, stop, signal) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, '-Анна 1970-01-07\n--Борис 2000-01-07'), tap(2, 'export:' + format)]);
            if (params.offset === 3) { await publishing.promise; return ok([tap(3, 'close', 12)]); }
            await closedSignal.promise;
            stop.abort();
            return ok([]);
        }
        if (method === 'sendMessage') assert.doesNotMatch(params.text, /⏳\.$/, 'No separate progress panel for a button');
        if (method === (format === 'csv' ? 'editMessageCaption' : 'editMessageText') && params.message_id === 90) {
            assert.equal(params.text ?? params.caption, icon + '⏳.');
            assert.deepEqual(params.reply_markup, markup);
            sawProgress = true;
        }
        if (method === 'editMessageMedia') {
            assert.equal(Number(params.get('message_id')), 90);
            files.push(params.get('file').name);
            publishing.resolve();
            await new Promise(resolve => {
                if (signal.aborted) resolve();
                else signal.addEventListener('abort', resolve, { once: true });
            });
            abortedUpload = signal.aborted;
            signal.throwIfAborted();
        }
        if (method === 'answerCallbackQuery') toasts.push([params.callback_query_id, params.text]);
        if (method === 'deleteMessage') { removed.push(params.message_id); closedSignal.resolve(); }
        return ok(method === 'deleteMessage' ? true : { message_id: params.message_id ?? 100 });
    });
    assert.ok(sawProgress && abortedUpload);
    assert.equal(files.length, 1);
    assert.equal(files[0], 'Древо чата.' + extension);
    assert.deepEqual(removed, [90]);
    assert.deepEqual(toasts.slice(-2), [['2', `${icon} Экспорт ${name}`], ['3', '❌ Экспорт отменён']]);
    assert.equal((await s.cursor()).offset, 4);
});

test('WB interrupts standalone export while retry waits', { timeout: 15000 }, async t => {
    const s = await setup(t);
    const retrying = Promise.withResolvers();
    let panel, closed = false, uploads = 0;
    const closedSignal = Promise.withResolvers();
    const toasts = [];
    await s.run(async (method, params, stop, signal) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, '-Анна 1970-01-07\n--Борис 2000-01-07'), message(2, '/gedcom')]);
            if (params.offset === 3) {
                await retrying.promise;
                return ok([{ update_id: 3, callback_query: { id: 'cancel-export', from: { id: 11 },
                    data: panel.reply_markup.inline_keyboard[0][0].callback_data,
                    message: { message_id: 88, chat: { id: 55, type: 'private' } } } }]);
            }
            await closedSignal.promise;
            stop.abort();
            return ok([]);
        }
        if (method === 'sendMessage' && params.text === '🧬⏳.') panel = params;
        if (method === 'editMessageMedia') { uploads++; return error(502); }
        if (method === 'deleteMessage') { assert.equal(params.message_id, 88); closedSignal.resolve(); }
        if (method === 'answerCallbackQuery') toasts.push(params.text);
        return ok({ message_id: 88 });
    }, { wait: async (ms, _, { signal }) => {
        assert.equal(ms, 10000);
        retrying.resolve();
        await new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true }));
        signal.throwIfAborted();
    } });
    assert.deepEqual(toasts, ['❌ Экспорт отменён']);
    assert.equal(uploads, 1);
    assert.equal((await s.cursor()).offset, 4);
});

test('WB reads a confirmed document after restart and rolls back a failing replacement without storing its request', async t => {
    const s = await setup(t);
    const fileContent = '0 HEAD\n1 GEDC\n2 VERS 5.5.1\n1 CHAR UTF-8\n0 @I1@ INDI\n1 NAME New person\n1 BIRT\n2 DATE 1 JAN 2000\n0 TRLR';
    const sent = [];
    const run = (offset, batch) => s.run((method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === offset) return ok(batch);
            stop.abort();
            return ok([]);
        }
        sent.push([method, params]);
        if (method === 'editMessageMedia') return ok({ message_id: Number(params.get('message_id')) });
        if (method === 'editMessageReplyMarkup') return ok({ message_id: params.message_id });
        return ok(method === 'getFile' ? { file_path: 'docs/tree.ged' } : { message_id: 100 + sent.length });
    }, { fileContent });
    await run(0, [message(1, 'Анна 1970-01-07'), { update_id: 2, message: {
        ...message(2).message, document: { file_id: 'tree', file_name: 'tree.ged' },
    } }]);
    const i = sent.findIndex(([m, p]) => m === 'sendMessage' && p.text.startsWith('🧬 Файл tree.ged'));
    assert.ok(i >= 0);
    assert.ok(!sent.some(([method]) => method === 'getFile'));
    const database = new DatabaseSync(join(s.dir, 'lunarreturns.db'));
    try {
        database.exec("CREATE TRIGGER test_reject BEFORE INSERT ON indi WHEN NEW.name='New person' BEGIN SELECT RAISE(ABORT, 'test fault'); END");
        await run(3, [{ update_id: 3, callback_query: { id: 'replace',
            data: sent[i][1].reply_markup.inline_keyboard[0][1].callback_data,
            from: { id: 11 }, message: importPanel(101 + i, sent[i][1]) } }]);
        assert.equal(database.prepare('SELECT name FROM indi WHERE chat=55').get().name, 'Анна');
        assert.equal(database.prepare('SELECT count(*) AS n FROM lr_import WHERE chat=55').get().n, 0);
        assert.equal(sent.filter(([method]) => method === 'getFile').length, 1);
        assert.ok(sent.some(([m, p]) => m === 'editMessageText' && /прежнее древо сохранено/.test(p.text)));
    } finally { database.close(); }
});

test('WB still consumes a legacy stored import through its original button', async t => {
    const s = await setup(t);
    await s.run((method, params, stop) => { stop.abort(); return ok([]); });
    const database = new DatabaseSync(join(s.dir, 'lunarreturns.db'));
    t.after(() => database.close());
    const id = 'a'.repeat(24);
    database.prepare('INSERT INTO lr_import(chat,id,from_id,name,content,ts,message_id) VALUES (?,?,?,?,?,?,?)')
        .run(55, id, 11, 'legacy.ged.txt', '-Предыдущая заявка 1950-01-01', Date.now(), 80);
    const sent = [];
    await s.run((method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([{ update_id: 1, callback_query: { id: 'legacy', data: 'ged:rep:' + id,
                from: { id: 11 }, message: { message_id: 80, chat: { id: 55, type: 'private' } } } }]);
            stop.abort();
            return ok([]);
        }
        sent.push([method, params]);
        return ok({ message_id: 80 });
    });
    assert.ok(!sent.some(([method]) => method === 'getFile'));
    assert.ok(sent.some(([method, params]) => method === 'editMessageText' && /^✅ древо: персон 1/.test(params.text)));
    assert.equal(database.prepare('SELECT count(*) AS n FROM lr_import').get().n, 0);
    assert.equal(database.prepare('SELECT name FROM indi WHERE chat=55').get().name, 'Предыдущая заявка');
});

test('WB updates progress and cancels /html while its worker is computing', { timeout: 18000 }, async t => {
    const s = await setup(t);
    const running = new Int32Array(new SharedArrayBuffer(4));
    // A busy worker emits no points until it reports actual progress.
    const hook = 'data:text/javascript,' + encodeURIComponent(`
        import { parentPort, workerData } from 'node:worker_threads';
        const on = parentPort.on.bind(parentPort);
        parentPort.on = (event, callback) => on(event, event !== 'message' ? callback : message => {
            if (message.op === 'html') {
                const state = new Int32Array(workerData);
                Atomics.store(state, 0, 1);
                Atomics.wait(state, 0, 1, 5400);
                Atomics.store(state, 0, 2);
                parentPort.postMessage({ progress: { phase: 'annotations', done: 1, total: 2 } });
                Atomics.wait(state, 0, 2, 8000);
            }
            callback(message);
        });
    `);
    const pool = createExportPool(undefined, { execArgv: ['--import', hook], workerData: running.buffer });
    t.after(() => pool.close());
    const progress = Promise.withResolvers();
    let prompt, closed = false;
    const closedSignal = Promise.withResolvers();
    const toasts = [];
    let duringSilence = 0;
    await s.run(async (method, params, stop, signal) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, '-Анна 1970-01-07\n--Борис 2000-01-07'), message(2, '/html')]);
            if (params.offset === 3) {
                await Promise.race([progress.promise, new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))]);
                signal.throwIfAborted();
                return ok([{ update_id: 3, callback_query: { id: 'cancel-worker', from: { id: 11 },
                    data: prompt.reply_markup.inline_keyboard[0][0].callback_data,
                    message: { message_id: 88, chat: { id: 55, type: 'private' } } } }]);
            }
            await closedSignal.promise;
            stop.abort();
            return ok([]);
        }
        if (method === 'sendMessage' && params.text === '🌐⏳.') prompt = params;
        if (method === 'editMessageText' && /^🌐⏳\.{2,}$/.test(params.text) && Atomics.load(running, 0) === 1) duringSilence++;
        if (method === 'editMessageText' && /^🌐⏳\.{2,}$/.test(params.text) && Atomics.load(running, 0) === 2) {
            assert.equal(params.message_id, 88);
            assert.deepEqual(params.reply_markup, prompt.reply_markup);
            progress.resolve();
        }
        if (method === 'answerCallbackQuery') toasts.push(params.text);
        if (method === 'deleteMessage') { assert.equal(params.message_id, 88); closed = true; closedSignal.resolve(); }
        assert.notEqual(method, 'editMessageMedia', 'Cancelled computation must not publish a file');
        return ok({ message_id: 88 });
    }, { pool });
    assert.equal(closed, true);
    assert.equal(duringSilence, 0);
    assert.deepEqual(toasts, ['❌ Экспорт отменён']);
    assert.equal((await s.cursor()).offset, 4);
});

for (const progressError of [null, 429, 502]) test(`WB retries standalone GEDCOM${progressError ? ` without dots after a progress ${progressError}` : ' against the same message'}`, async t => {
    const s = await setup(t);
    let exported;
    const seen = [];
    const targets = [];
    const waits = [];
    await s.run(async (method, params, stop, signal) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, '-Анна 1970-01-07\n--Борис 2000-01-07'), message(2, '/gedcom')]);
            stop.abort();
            return ok([]);
        }
        seen.push([method, params]);
        if (progressError && method === 'editMessageText' && /^🧬⏳\.{2,}$/.test(params.text)) return error(progressError);
        if (method === 'editMessageMedia') {
            assert.ok(params instanceof FormData);
            assert.equal(params.get('chat_id'), '55');
            assert.equal(JSON.parse(params.get('media')).media, 'attach://file');
            targets.push(params.get('message_id'));
            if (targets.length < 5) return error(502);
            const file = params.get('file');
            assert.match(file.name, /\.ged$/);
            exported = await file.text();
            return ok({ message_id: Number(targets.at(-1)) });
        }
        return ok({ message_id: method === 'sendDocument' ? 89 : 88 });
    }, { wait: async ms => waits.push(ms) });
    assert.equal(typeof exported, 'string', JSON.stringify(seen));
    assert.match(exported, /0 HEAD/);
    assert.match(exported, /Анна/);
    assert.deepEqual(targets, Array(5).fill('88'));
    assert.deepEqual(waits, Array(4).fill(10000));
    const dots = seen.filter(([method, params]) => method === 'editMessageText' && /^🧬⏳\.{2,}$/.test(params.text));
    const counts = progressError ? [1] : [1, 2, 3, 4, 5];
    assert.equal(dots.length, counts.length);
    assert.deepEqual(dots.map(([, params]) => [params.message_id, params.text, params.reply_markup.inline_keyboard[0][0].text]),
        counts.map(count => [88, '🧬⏳.' + '.'.repeat(count), '❌']));
});

test('WB publishes one HTML from a button and one full register from /links', async t => {
    const s = await setup(t);
    const log = t.mock.method(console, 'log', () => {});
    const documents = [], progress = [];
    const markup = { inline_keyboard: [[{ text: '🌐', callback_data: 'export:html' }]] };
    const tree = ['-Анна 1970-01-07', ...Array.from({ length: 110 }, (_, i) =>
        `--Длинное тестовое имя для страницы ${i + 1} 2000-01-07`)].join('\n');
    await s.run(async (method, params, stop, signal) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, tree), message(2, '/links'), { update_id: 3,
                callback_query: { id: 'dna-timing', data: 'export:html', from: { id: 11 }, message: {
                    message_id: 91, chat: { id: 55, type: 'private' }, reply_markup: markup,
                } } }]);
            stop.abort();
            return ok([]);
        }
        if (['sendMessage', 'editMessageText'].includes(method) && params.text.endsWith('⏳.')) progress.push([method, params.text, params.message_id]);
        if (method === 'editMessageMedia') {
            documents.push(params.get('file').name);
            if (documents.at(-1).endsWith('.html')) {
                assert.match(await params.get('file').text(), /^<!doctype html>/i);
                assert.equal(Number(params.get('message_id')), 91);
                assert.deepEqual(JSON.parse(params.get('reply_markup')), markup);
            }
            return ok({ message_id: Number(params.get('message_id')) });
        }
        return ok({ message_id: params.message_id ?? 90 });
    });
    assert.deepEqual(documents.map(name => name.match(/(?:\.ged\.txt|\.html)$/)?.[0]), ['.ged.txt', '.html']);
    assert.deepEqual(progress.filter(([, label]) => /^(?:🔗|🌐)⏳\.$/.test(label)),
        [['sendMessage', '🔗⏳.', undefined], ['editMessageText', '🌐⏳.', 91]]);
    const stages = log.mock.calls.filter(({ arguments: args }) => args[0] === 'DNA export timing:')
        .map(({ arguments: args }) => {
            assert.match(args[1], /^chat:55 /);
            return JSON.parse(args[1].slice('chat:55 '.length));
        });
    assert.ok(stages.every(row => row.ms >= 0));
    assert.deepEqual(s.logs.filter(line => line.startsWith('кнопка: ')),
        ['кнопка: chat:55 ' + JSON.stringify({ message_id: 91, callback: 'dna-timing', payload: 'export:html' })]);
    assert.ok(stages.filter(row => row.bytes !== undefined).every(row => row.bytes > 0));
    assert.doesNotMatch(JSON.stringify(stages), /Анна|Длинное тестовое имя/);
});

for (const scenario of ['success', 'caption refused', 'no original reply', 'unconfirmed send', 'delete refused'])
test(`WB Bell replaces a file post only after text delivery is confirmed: ${scenario}`, async t => {
    const s = await setup(t);
    const source = 90, quoted = 80, caption = 'Прежний экспорт', content = 'Анна 1970-01-07';
    const markup = { inline_keyboard: [[{ text: '🔔', callback_data: 'export:bell' }, { text: '❌', callback_data: 'close' }]] };
    const calls = [];
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, content), { update_id: 2, callback_query: {
                id: 'file-bell', data: 'export:bell', from: { id: 11 }, message: { message_id: source, message_thread_id: 42,
                    chat: { id: 55, type: 'private' }, document: { file_id: 'previous' }, caption, reply_markup: markup,
                    ...(scenario !== 'no original reply' && { reply_to_message: { message_id: quoted, chat: { id: 55 } } }) },
            } }]);
            await stop.abort();
            return ok([]);
        }
        calls.push([method, params]);
        if (method === 'editMessageCaption' && scenario === 'caption refused')
            return Response.json({ ok: false, error_code: 400, description: 'there is no caption in the message to edit' }, { status: 400 });
        if (method === 'editMessageText' && params.message_id === source)
            return Response.json({ ok: false, error_code: 400, description: 'there is no text in the message to edit' }, { status: 400 });
        if (method === 'sendMessage' && params.text === content && scenario === 'unconfirmed send')
            throw new Error('lost response after text send');
        if (method === 'deleteMessage') {
            if (scenario === 'delete refused') return error(403);
            return ok(true);
        }
        return ok({ message_id: params.message_id ?? 100 });
    }, { wait: async () => {} });
    const changes = calls.filter(([method]) => method === 'editMessageCaption').map(([, params]) => params);
    assert.deepEqual(changes.map(p => p.caption), ['delete refused', 'unconfirmed send'].includes(scenario) ? ['🔔⏳.', caption] : ['🔔⏳.']);
    assert.ok(changes.every(p => p.message_id === source && JSON.stringify(p.reply_markup) === JSON.stringify(markup)));
    assert.equal(calls.filter(([method, params]) => method === 'editMessageText' && params.message_id === source).length,
        scenario === 'caption refused' ? 0 : 1);
    assert.ok(!calls.some(([method]) => ['editMessageMedia', 'sendDocument'].includes(method)));
    const result = calls.filter(([method, params]) => method === (scenario === 'caption refused' ? 'editMessageText' : 'sendMessage') && params.text === content);
    assert.equal(result.length, 1);
    assert.deepEqual(result[0][1].reply_markup, markup);
    const panel = calls.find(([method, params]) => method === 'sendMessage' && params.text === '🔔⏳.');
    const sent = scenario === 'caption refused' ? panel[1] : result[0][1];
    assert.equal(sent.message_thread_id, 42);
    assert.deepEqual(sent.reply_parameters, scenario === 'no original reply' ? undefined : { message_id: quoted });
    const deleted = calls.filter(([method]) => method === 'deleteMessage');
    assert.deepEqual(deleted.map(([, params]) => params.message_id), scenario === 'unconfirmed send' ? [] : [source]);
    if (deleted.length) assert.ok(calls.indexOf(deleted[0]) > calls.indexOf(result[0]));
});

for (const scenario of ['success', 'refused', 'unconfirmed', 'old pixel'])
test(`WB focused Bell tries a text edit on the same media post: ${scenario}`, async t => {
    const s = await setup(t);
    const source = 90, name = 'Анна 1970-01-07', head = `1 ${name}`;
    const markup = cards.pollingMarkup({ inline_keyboard: [[{ text: '🧬', callback_data: 'foc:export:gedcom' },
        { text: '🔔', callback_data: 'foc:export:bell' }, { text: '❌', callback_data: 'close' }]] },
    cards.cardRecord(55, { n: 'Анна', d: '1970-01-07', xref: 'P1' }, 1, { focus: true }));
    let media = {}, status = 0;
    const documentReady = Promise.withResolvers(), textReady = Promise.withResolvers();
    const calls = [];
    const tap = (id, index) => ({ update_id: id, callback_query: { id: `media-${id}`, from: { id: 11 },
        data: markup.inline_keyboard[0][index].callback_data, message: { message_id: source, message_thread_id: 42,
            chat: { id: 55, type: 'private' }, reply_to_message: { message_id: 80 }, reply_markup: markup, ...media } } });
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, '-Анна 1970-01-07\n--Борис 2000-01-07'), tap(2, 0)]);
            if (params.offset === 3) {
                await documentReady.promise;
                if (scenario === 'old pixel') media = { photo: [{ file_id: 'pixel', width: 1, height: 1 }], caption: media.caption };
                return ok([tap(3, 1)]);
            }
            if (params.offset === 4 && scenario === 'success') { await textReady.promise; return ok([tap(4, 1)]); }
            await stop.abort();
            return ok([]);
        }
        if (method === 'editMessageMedia') {
            assert.equal(Number(params.get('message_id')), source);
            assert.deepEqual(JSON.parse(params.get('reply_markup')), markup);
            const input = JSON.parse(params.get('media'));
            calls.push([method, input.type]);
            assert.equal(input.type, 'document');
            media = { document: { file_id: 'gedcom' }, caption: input.caption };
            documentReady.resolve();
            return ok({ message_id: source, ...media });
        }
        calls.push([method, params]);
        if (method === 'editMessageText' && params.message_id === source && params.text.includes('Борис') && (media.document || media.photo)) {
            status++;
            assert.deepEqual(params.reply_markup, markup);
            if (scenario === 'refused') return Response.json({ ok: false, error_code: 400, description: 'there is no text in the message to edit' }, { status: 400 });
            if (scenario === 'unconfirmed') throw new Error('lost edit acknowledgement');
            media = { text: params.text };
            textReady.resolve();
        }
        return ok(method === 'deleteMessage' ? true : { message_id: params.message_id ?? 100 });
    }, { wait: async () => {} });
    assert.equal(status, 1, JSON.stringify({ calls, logs: s.logs }));
    const stages = s.logs.filter(line => line.startsWith('WB Chat: bell ')).map(line => JSON.parse(line.slice('WB Chat: bell '.length)));
    assert.deepEqual(stages.map(({ stage, panel }) => [stage, panel]), [['text.edit', source], [scenario === 'refused' ? 'text.refused'
        : scenario === 'unconfirmed' ? 'text.unconfirmed' : 'text.confirmed', source]]);
    assert.deepEqual(calls.filter(([method]) => method === 'editMessageMedia').map(([, kind]) => kind), ['document']);
    const edits = calls.filter(([method]) => method === 'editMessageText' || method === 'editMessageCaption').map(([, params]) => params);
    assert.ok(edits.some(p => p.text === `${head}\n🧬⏳.` && p.message_id === source));
    assert.ok(edits.some(p => p.caption === `${head}\n🔔⏳.` && p.message_id === source));
    if (scenario === 'success' || scenario === 'old pixel') {
        assert.match(media.text, /^1 Анна 1970-01-07[\s\S]+Борис/);
        assert.equal(edits.filter(p => p.text?.includes('Борис') && p.message_id === source).length, scenario === 'success' ? 2 : 1);
    }
    const sent = calls.filter(([method, p]) => method === 'sendMessage' && p.text.startsWith(head));
    const removed = calls.filter(([method]) => method === 'deleteMessage');
    assert.equal(sent.length, scenario === 'refused' ? 1 : 0);
    assert.equal(removed.length, sent.length);
    if (sent.length) {
        assert.equal(sent[0][1].reply_parameters.message_id, 80);
        assert.equal(sent[0][1].message_thread_id, 42);
        assert.ok(calls.indexOf(removed[0]) > calls.indexOf(sent[0]));
    }
});

for (const scenario of ['unsupported media', 'unconfirmed edit', 'deleted source'])
test(`WB only falls back to a reply panel after a definitive refusal: ${scenario}`, async t => {
    const s = await setup(t);
    const markup = { inline_keyboard: [[{ text: '🧬', callback_data: 'export:gedcom' }]] };
    const calls = [], targets = [], files = [];
    const source = 90;
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, '-Анна 1970-01-07\n--Борис 2000-01-07'), { update_id: 2, callback_query: {
                id: 'origin', data: 'export:gedcom', from: { id: 11 }, message: { message_id: source, message_thread_id: 42,
                    chat: { id: 55, type: 'private' }, text: 'Меню', reply_markup: markup },
            } }]);
            await stop.abort();
            return ok([]);
        }
        calls.push([method, params]);
        if (method === 'editMessageText' && scenario === 'deleted source' && params.message_id === source)
            return Response.json({ ok: false, error_code: 400, description: 'message to edit not found' }, { status: 400 });
        if (method === 'editMessageMedia') {
            const target = Number(params.get('message_id'));
            targets.push(target);
            files.push(await params.get('file').text());
            if (target === source) {
                if (scenario === 'unconfirmed edit' && targets.length === 1) throw new Error('lost response after edit');
                return Response.json({ ok: false, error_code: 400, description: 'there is no media in the message to edit' }, { status: 400 });
            }
            return ok({ message_id: target });
        }
        return ok({ message_id: params.message_id ?? 100 });
    }, { wait: async () => {} });
    const extra = calls.filter(([method, params]) => method === 'sendMessage' && params.text === '🧬⏳.');
    if (scenario === 'unsupported media') {
        assert.deepEqual(targets, [90, 100]);
        assert.equal(files[1], files[0]);
        assert.equal(extra.length, 1);
        assert.equal(extra[0][1].message_thread_id, 42);
        assert.equal(extra[0][1].reply_parameters.message_id, source);
        assert.ok(calls.some(([method, params]) => method === 'editMessageText' && params.message_id === source
            && params.text === 'Меню' && JSON.stringify(params.reply_markup) === JSON.stringify(markup)));
    } else {
        assert.deepEqual(targets, scenario === 'unconfirmed edit' ? [90, 90] : []);
        assert.equal(extra.length, 0);
    }
    assert.ok(!calls.some(([method]) => method === 'sendDocument' || method === 'deleteMessage'));
});

test('WB cancels one standalone format during retry without losing the other files', { timeout: 15000 }, async t => {
    const s = await setup(t);
    const retry = Promise.withResolvers(), published = Promise.withResolvers();
    const panels = [], uploads = [], calls = [], waits = [];
    let id = 100, applied = false;
    const tap = (update_id, panel, from = 11) => ({ update_id, callback_query: { id: String(update_id),
        data: panel.reply_markup.inline_keyboard[0][0].callback_data, from: { id: from },
        message: { message_id: panel.id, chat: { id: 55, type: 'private' }, reply_markup: panel.reply_markup } } });
    await s.run(async (method, params, stop, signal) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, '-Анна 1970-01-07\n--Борис 2000-01-07'), ...['gedcom', 'epub', 'html'].map((format, i) => ({ update_id: 3 + i,
                callback_query: { id: 'file-' + format, data: 'export:' + format, from: { id: 11 },
                message: { message_id: 90, message_thread_id: 42, chat: { id: 55, type: 'private' } } } }))]);
            if (params.offset === 6) {
                await retry.promise;
                return ok([tap(6, panels[1], 99), tap(7, panels[1]), tap(8, panels[0])]);
            }
            await published.promise;
            stop.abort();
            return ok([]);
        }
        calls.push([method, params]);
        if (method === 'editMessageText' && params.message_id === 90)
            return Response.json({ ok: false, error_code: 400, description: "message can't be edited" }, { status: 400 });
        if (method === 'sendMessage' && /^(?:🧬|📖|🌐)⏳\.$/.test(params.text)) panels.push({ ...params, id: ++id });
        if (method === 'editMessageMedia') {
            const target = Number(params.get('message_id'));
            const name = params.get('file').name;
            if (name.endsWith('.ged')) assert.equal(JSON.parse(params.get('media')).caption, undefined);
            uploads.push([target, name]);
            if (name.endsWith('.ged') && !applied) { applied = true; throw new Error('lost response after applying edit'); }
            if (name.endsWith('.ged') && uploads.length === 2) return Response.json({ ok: false, error_code: 400,
                description: 'message is not modified' }, { status: 400 });
            if (name.endsWith('.epub')) return error(429, { retry_after: 17 });
            if (name.endsWith('.html')) published.resolve();
            return ok({ message_id: target });
        }
        if (method === 'deleteMessage') return ok(true);
        return ok({ message_id: id });
    }, { wait(ms, value, { signal } = {}) {
        waits.push(ms);
        if (ms < 17000) return Promise.resolve();
        retry.resolve();
        return delay(ms, value, { signal });
    } });
    assert.deepEqual(panels.map(panel => panel.text), ['🧬⏳.', '📖⏳.', '🌐⏳.']);
    assert.ok(panels.every(p => p.reply_parameters.message_id === 90 && p.message_thread_id === 42));
    const buttons = panels.map(p => p.reply_markup.inline_keyboard[0][0].callback_data);
    assert.equal(new Set(buttons).size, 3);
    assert.ok(buttons.every(button => Buffer.byteLength(button) <= 64));
    assert.deepEqual(uploads.map(([id, name]) => [id, name.split('.').at(-1)]), [
        [panels[0].id, 'ged'], [panels[0].id, 'ged'], [panels[0].id, 'ged'], [panels[1].id, 'epub'], [panels[2].id, 'html'],
    ]);
    assert.deepEqual(waits, [10000, 10000, 17000]);
    assert.deepEqual(calls.filter(([m]) => m === 'deleteMessage').map(([, p]) => p.message_id), [panels[1].id]);
    assert.ok(calls.some(([m, p]) => m === 'editMessageReplyMarkup' && p.message_id === panels[0].id));
    const toast = id => calls.find(([m, p]) => m === 'answerCallbackQuery' && p.callback_query_id === id)?.[1].text;
    assert.equal(toast('6'), '❌ Запрос устарел или недоступен');
    assert.equal(toast('7'), '❌ Экспорт отменён');
    assert.equal(toast('8'), '❌ Запрос устарел или недоступен');
    assert.ok(!calls.some(([m]) => m === 'sendDocument'));
});

test('WB /links does not recreate a file panel with an unknown ID; /csv is independent', async t => {
    const s = await setup(t);
    let attempts = 0;
    const files = [], statuses = [];
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, '-Анна 1970-01-07\n--Борис 2000-01-07'), message(2, '/links'), message(3, '/csv')]);
            stop.abort();
            return ok([]);
        }
        if (method === 'sendMessage' && /^(?:🔗|🧾)⏳\.$/.test(params.text)) {
            assert.equal(params.text, attempts === 0 ? '🔗⏳.' : '🧾⏳.');
            if (++attempts === 1) throw new Error('panel creation response lost');
            assert.equal(params.reply_parameters.message_id, message(3, '/csv').message.message_id);
            return ok({ message_id: 91 });
        }
        if (method === 'editMessageMedia') {
            files.push(params.get('file').name);
            return ok({ message_id: 91 });
        }
        if (method === 'editMessageText' || method === 'sendMessage') statuses.push(params.text);
        assert.notEqual(method, 'sendDocument');
        return ok({ message_id: 90 });
    });
    assert.equal(attempts, 2);
    assert.deepEqual(files, ['Древо чата.ged.csv']);
    assert.ok(statuses.includes('Не удалось подготовить файл.'));
});

test('groups stay silent until the owner decides in private and decisions survive restart', async t => {
    const s = await setup(t);
    const requests = [];
    let messageId = 80;
    const run = batch => s.run((method, params, stop) => {
        if (method !== 'getUpdates') {
            requests.push([method, params]);
            if (method === 'getChat') return ok({ title: 'Fetched group', username: 'wb_group' });
            if (method === 'getChatMember') return ok({ user: { username: 'wb_inviter' } });
            return ok(method === 'sendMessage' ? { message_id: ++messageId } : true);
        }
        if (!batch.length) stop.abort();
        return ok(batch.splice(0));
    });
    const join = (update_id, id) => ({ update_id, my_chat_member: {
        chat: { id, type: 'supergroup', title: 'Test group' }, from: { id: 19 },
        old_chat_member: { status: 'left' }, new_chat_member: { status: 'member', user: { id: 22 } },
    } });
    const post = (updateId, id, text) => {
        const update = message(updateId, text);
        update.message.chat = { id, type: 'supergroup' };
        return update;
    };
    const tap = (update_id, data, message_id, user = 11) => ({ update_id, callback_query: {
        id: String(update_id), data, from: { id: user, is_bot: false }, message: { message_id, chat: { id: 11, type: 'private' } },
    } });
    await run([join(1, -77), post(2, -77, 'blocked post'), post(3, -77, '/')]);
    assert.deepEqual(requests, []);
    assert.equal((await s.cursor()).groups['-77'].status, 'pending');
    const start = message(4, '/start');
    start.message.chat.id = 11;
    await run([start, post(6, -88, '/')]);
    const prompts = requests.filter(([method, params]) => method === 'sendMessage' && params.text.endsWith('Принять приглашение?'))
        .map(([, params]) => params).sort((a, b) => Number(a.text.includes('-88')) - Number(b.text.includes('-88')));
    assert.deepEqual(prompts.map(p => p.chat_id), [11, 11]);
    assert.equal(prompts[0].text,
        'Пользователь\n19 @wb_inviter\nпригласил бота\n22 @test_bot\nв группу\n-77 Test group\n\nПринять приглашение?');
    assert.equal(prompts[1].text, 'Бот\n22 @test_bot\nв группе\n-88 Fetched group\n\nПринять приглашение?');
    const [[yes]] = prompts[0].reply_markup.inline_keyboard;
    const [[, no]] = prompts[1].reply_markup.inline_keyboard;
    const groups = (await s.cursor()).groups;
    const yesId = groups['-77'].messageId, noId = groups['-88'].messageId;
    await run([tap(7, yes.callback_data, yesId, 99), tap(8, yes.callback_data, 999), post(9, -77, '/'),
        tap(10, yes.callback_data, yesId), tap(11, no.callback_data, noId), tap(12, yes.callback_data, yesId)]);
    await run([post(13, -77, '/'), post(14, -88, 'blocked after denial'), post(15, -88, '/')]);
    const groupReplies = requests.filter(([method, p]) => method === 'sendMessage' && p.chat_id < 0);
    assert.deepEqual(groupReplies.map(([, p]) => p.chat_id), [-77, -77]);
    assert.match(groupReplies[0][1].text, /Отправьте событие/);
    assert.equal(groupReplies[0][1].text, groupReplies[1][1].text);
    assert.ok(requests.some(([method, p]) => method === 'leaveChat' && p.chat_id === -88));
    assert.equal(requests.filter(([method, params]) => method === 'answerCallbackQuery' && params.text).length, 5);
    assert.deepEqual(requests.filter(([method]) => method === 'editMessageText').map(([, params]) => params)
        .sort((a, b) => Number(a.message_id === noId) - Number(b.message_id === noId)),
        [yesId, noId].map((message_id, i) => ({ chat_id: 11, message_id, text: `${prompts[i].text}\n\n${i ? 'Нет' : 'Да'}`,
            reply_markup: { inline_keyboard: [] } })));
    assert.equal((await s.cursor()).groups['-88'].status, 'denied');
    await run([join(16, -77), join(17, -88), tap(18, yes.callback_data, yesId), post(19, -77, '/'), post(20, -88, '/')]);
    assert.equal(requests.filter(([method, params]) => method === 'sendMessage' && params.chat_id < 0).length, 2);
    const pending = (await s.cursor()).groups;
    assert.equal(pending['-77'].status, 'pending');
    assert.equal(pending['-88'].status, 'pending');
    assert.notEqual(pending['-77'].messageId, yesId);
    const joins = s.logs.filter(line => line.startsWith('WB Chat: group joined '))
        .map(line => JSON.parse(line.slice('WB Chat: group joined '.length)));
    assert.deepEqual(joins.sort((a, b) => a.update_id - b.update_id).map(event => [event.update_id, event.chat_id]), [[1, -77], [16, -77], [17, -88]]);
    assert.deepEqual(joins[0], { update_id: 1, chat_id: -77, title: 'Test group', inviter_id: 19,
        old_status: 'left', new_status: 'member' });
    assert.doesNotMatch(s.logs.join('\n'), /blocked post|blocked after denial/);
});

test('the journal distinguishes slash commands from posts without logging the token or quoted text', async t => {
    const s = await setup(t);
    await s.run((method, body, stop) => {
        assert.equal(method, 'getUpdates');
        if (body.offset > 0) { stop.abort(); return ok([]); }
        const post = message(4, `post\n${token} ${encodeURIComponent(token)} ${'x'.repeat(512)}`);
        Object.assign(post.message, { photo: [{ file_id: 'photo-secret' }], caption: 'caption',
            reply_to_message: { message_id: 31, text: 'quoted text' } });
        return ok([message(3, '/other', true), post]);
    });
    assert.ok(s.logs.some(line => line.startsWith('WB Chat: command ') && line.includes('"text":"/other"')));
    const raw = s.logs.find(line => line.startsWith('WB Chat: post '));
    assert.ok(raw);
    const post = JSON.parse(raw.slice('WB Chat: post '.length));
    assert.equal(post.text.length, 512);
    assert.match(post.text, /^post\n\[redacted\] \[redacted\]/);
    assert.equal(post.caption, 'caption');
    assert.equal(post.reply_to_message_id, 31);
    assert.ok(post.fields.includes('photo'));
    assert.doesNotMatch(raw, /test(?::|%3A)secret|quoted text|photo-secret/);
});

test('API retries distinguish an HTML gateway error, a network error and a timeout', async t => {
    const s = await setup(t);
    const waits = [];
    let attempts = 0;
    await s.run((method, body, stop) => {
        assert.equal(method, 'getUpdates');
        switch (++attempts) {
            case 1: return new Response(`<html>${token}</html>`, { status: 502 });
            case 2: throw new Error(token, { cause: { code: 'ECONNRESET' } });
            case 3: throw new DOMException(token, 'TimeoutError');
            default: stop.abort(); return ok([]);
        }
    }, { wait: async ms => waits.push(ms) });
    assert.deepEqual(waits, [1000, 2000, 4000]);
    const retries = s.logs.filter(line => line.includes('temporarily unavailable'));
    assert.match(retries[0], /HTTP 502, unreadable JSON response/);
    assert.match(retries[1], /network error \(ECONNRESET\)/);
    assert.match(retries[2], /\(timeout\)/);
    assert.doesNotMatch(s.logs.join('\n'), /test:secret/);
});

test('a rejected chat is skipped and poll conflict exits without exposing the token', async t => {
    const s = await setup(t);
    await assert.rejects(s.run((method, body) => {
        if (method === 'sendMessage') return error(403);
        return body.offset === 0 ? ok([message(3, '/')]) : error(409);
    }), { message: 'WB Chat: getUpdates failed (409): check for another poller or an active webhook' });
    assert.deepEqual(await s.cursor(), { botId: 22, offset: 4 });
    assert.doesNotMatch(s.logs.join('\n'), /test:secret/);
});

test('a missing token fails before making any request', async () => {
    let called = false;
    await assert.rejects(runBot({ token: ' ', signal: new AbortController().signal, fetchApi: () => { called = true; } }),
        /WBCHAT_BOT_TOKEN is not set/);
    assert.equal(called, false);
});
