import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pollingRuntimeScenario } from './runtime-scenario.mjs';
import cards from '../tgcloud/lib/card-buttons.cjs';
import { unzipSync, strFromU8 } from 'fflate';
import { packTableRows, packToCsv } from '../tgcloud/lib/parse.cjs';
import { tableXlsx } from '../tgcloud/lib/xlsx.cjs';
import { unlimitedFocusKeys } from '../tgcloud/lib/tree.cjs';

test('unlimited GEDCOM selection stops at cycles and does not expand spouses or other parents', () => {
    const pairs = [['ancestor', 'hero'], ['hero', 'ancestor'], ['hero', 'child'], ['otherParent', 'child'], ['hero', 'sibling'],
        ['sibling', 'nephew'], ['inLaw', 'spouse'], ['outsider', 'stranger']];
    const spouses = [['sibling', 'spouse'], ['spouse', 'secondSpouse']];
    assert.deepEqual(new Set(unlimitedFocusKeys(pairs, spouses, ['hero'])), new Set(['hero', 'ancestor', 'child', 'sibling', 'nephew', 'spouse']));
    assert.deepEqual(unlimitedFocusKeys(pairs, spouses, []), []);
});

test('installed Telegram handlers persist chat data and cursor in SQLite', { timeout: 15000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'lr-tg-local-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const app = join(dir, 'app'), sdk = join(app, 'node_modules/sdk');
    await mkdir(join(app, 'dev'), { recursive: true });
    await cp(new URL('./poll.mjs', import.meta.url), join(app, 'dev/poll.mjs'));
    await cp(new URL('./polling-handlers.mjs', import.meta.url), join(app, 'dev/polling-handlers.mjs'));
    await cp(new URL('../tgcloud/', import.meta.url), join(app, 'tgcloud'), { recursive: true });
    await cp(new URL('../runtime/', import.meta.url), join(app, 'runtime'), { recursive: true });
    await cp(new URL('./sdk-mock/', import.meta.url), sdk, { recursive: true });
    await cp(new URL('./tg-sqlite.mjs', import.meta.url), join(sdk, 'db.js'));
    const { poll, loadLocalHandlers } = await import(pathToFileURL(join(app, 'dev/poll.mjs')));
    const file = join(dir, 'tg.db');
    const token = '123:local-secret';
    const previous = process.env.TG_TOKEN;
    process.env.TG_TOKEN = token;
    t.after(() => { if (previous === undefined) delete process.env.TG_TOKEN; else process.env.TG_TOKEN = previous; });

    const replies = [], offsets = [], warnings = [], logs = [];
    let fileReads = 0;
    const ok = result => Response.json({ ok: true, result });
    const message = (update_id, chatId, text) => ({ update_id, message: { message_id: update_id,
        chat: { id: chatId, type: 'private' }, from: { id: chatId, is_bot: false }, text } });
    const button = { update_id: 3, callback_query: { id: 'press', from: { id: 11 }, data: 'rel:orth',
        message: { message_id: 8, chat: { id: 11, type: 'private' } } } };
    const run = async ({ updates = [], botId = 123, webhook = '', database = file, next, onReply, document, documents, daily = false, rejectPanel, sleep } = {}) => {
        const stop = new AbortController();
        let batch = updates;
        const mock = async (url, options) => {
            if (documents && url.includes('/file/')) {
                const part = documents.get(url.split('/').at(-1));
                return part ? new Response(part) : new Response(null, { status: 403 });
            }
            if (document && url.includes('/file/')) { fileReads++; return new Response(document); }
            const method = url.split('/').at(-1);
            const body = options.body instanceof FormData ? Object.fromEntries(options.body) : JSON.parse(options.body);
            if (method === 'getMe') return ok({ id: botId, username: 'test_bot' });
            if (method === 'getWebhookInfo') return ok({ url: webhook });
            if (method === 'getFile' && !documents) return ok({ file_path: 'import.ged' });
            if (method === 'getUpdates') {
                offsets.push(body.offset);
                if (!batch.length && next) {
                    const later = await next(body.offset);
                    if (later) return ok(later);
                }
                if (!batch.length) {
                    const reader = new DatabaseSync(database, { readOnly: true });
                    try {
                        const pending = reader.prepare('SELECT count(*) AS n FROM lr_inbox');
                        while (!options.signal.aborted && pending.get().n) await new Promise(resolve => setTimeout(resolve, 5));
                    } finally { reader.close(); }
                    if (!options.signal.aborted) stop.abort();
                }
                const result = batch;
                batch = [];
                return ok(result);
            }
            replies.push([method, body]);
            const injected = await onReply?.(method, body, options.signal);
            if (injected) return injected;
            if (method === 'sendMessage' && rejectPanel && body.text.includes(rejectPanel))
                return Response.json({ ok: false, error_code: 403, description: 'Panel refused' }, { status: 403 });
            return ok(method === 'deleteMessage' ? true : { message_id: method.startsWith('editMessage') ? Number(body.message_id) : 100 + replies.length });
        };
        t.mock.method(globalThis, 'fetch', mock);
        try {
            await poll({ token, signal: stop.signal, fetchApi: mock, daily, sleep, loadHandlers: id => loadLocalHandlers(id, database),
                log: { log: line => logs.push(line), warn: line => warnings.push(line) } });
        } finally { globalThis.fetch.mock.restore(); }
    };

    await run({ updates: [message(1, 11, 'Анна 2000-01-07'), message(2, 12, 'Борис 2001-09-05'), button] });
    assert.deepEqual(offsets, [0, 4]);
    const [, calendar] = replies.find(([method]) => method === 'editMessageText');
    button.update_id = 4;
    button.callback_query.data = calendar.reply_markup.inline_keyboard.flat().find(b => b.callback_data === 'rel:orth:shown').callback_data;
    await run({ updates: [button, message(5, 11, '/Анна'), message(6, 12, '/Анна')] });
    assert.deepEqual(offsets, [0, 4, 4, 7]);
    assert.deepEqual(warnings, []);
    assert.ok(replies.some(([method, args]) => method === 'answerCallbackQuery' && args.callback_query_id === 'press'));
    assert.ok(logs.includes('кнопка: ' + JSON.stringify({ platform: 'tg', chat: 11, message_id: button.callback_query.message.message_id,
        callback: 'press', payload: 'rel:orth' })));
    const searchReplies = replies.filter(([method]) => method === 'sendMessage').slice(-2).map(([, args]) => args);
    assert.match(searchReplies.find(args => args.chat_id === 11).text, /Анна/);
    assert.doesNotMatch(searchReplies.find(args => args.chat_id === 12).text, /Анна 2000/);
    const sqlite = new DatabaseSync(file, { readOnly: true });
    try {
        assert.deepEqual(sqlite.prepare('SELECT chat, name FROM indi ORDER BY chat').all().map(Object.values), [[11, 'Анна'], [12, 'Борис']]);
        assert.ok(JSON.parse(sqlite.prepare('SELECT config FROM settings WHERE chat=11').get().config).orth);
        assert.equal(sqlite.prepare('SELECT offset FROM lr_poll_state').get().offset, 7);
    } finally { sqlite.close(); }

    await assert.rejects(run({ webhook: 'https://example.test/' }), /webhook is active/);
    await assert.rejects(run({ botId: 234 }), /belongs to another bot/);
    const broken = join(dir, 'broken.db');
    await writeFile(broken, 'not sqlite');
    await assert.rejects(run({ database: broken }));
    assert.equal(await readFile(broken, 'utf8'), 'not sqlite');
    assert.deepEqual(offsets, [0, 4, 4, 7]);

    // Recreate the pre-creator metadata table to exercise the in-place upgrade.
    const legacy = new DatabaseSync(file);
    try { legacy.exec('ALTER TABLE lr_poll_state DROP COLUMN ownerId'); }
    finally { legacy.close(); }
    const groupStart = message(7, 99, '/start');
    groupStart.message.chat = { id: -99, type: 'supergroup' };
    const botStart = message(8, 77, '/start');
    botStart.message.from.is_bot = true;
    await run({ updates: [groupStart, botStart, message(10, 12, '/start'), message(9, 11, '/start')] });
    await run({ updates: [message(11, 12, '/start')] });
    assert.match(logs[0], /^Telegram local: polling started \(bot 123\); ownerId: не задан\..*\/start в личке$/);
    assert.equal(logs.at(-1), 'Telegram local: polling started (bot 123); ownerId: 11');
    const migrated = new DatabaseSync(file, { readOnly: true });
    try {
        const state = migrated.prepare('SELECT ownerId, offset FROM lr_poll_state').get();
        assert.equal(state.ownerId, 11);
        assert.equal(state.offset, 12);
        assert.equal(migrated.prepare('SELECT count(*) AS n FROM indi').get().n, 2);
    } finally { migrated.close(); }
    const withCreator = new DatabaseSync(file);
    try { withCreator.exec('ALTER TABLE lr_poll_state RENAME COLUMN ownerId TO creator_id'); }
    finally { withCreator.close(); }
    await run({ updates: [message(12, 12, '/start')] });
    const renamed = new DatabaseSync(file, { readOnly: true });
    try { assert.equal(renamed.prepare('SELECT ownerId FROM lr_poll_state').get().ownerId, 11); }
    finally { renamed.close(); }

    const grouped = (id, chatId) => {
        const event = message(id, chatId, '/');
        event.message.chat.type = 'supergroup';
        return event;
    };
    const old = new DatabaseSync(file);
    try { old.exec('DROP TABLE lr_group_access; INSERT INTO settings(chat) VALUES (-50)'); }
    finally { old.close(); }
    const joined = { update_id: 13, my_chat_member: { chat: { id: -51, type: 'group', title: 'New group', username: 'tg_group' }, from: { id: 19, username: 'tg_inviter' },
        old_chat_member: { status: 'left' }, new_chat_member: { status: 'member', user: { id: 123 } } } };
    const before = replies.length;
    await run({ updates: [joined, grouped(14, -51), grouped(15, -50)] });
    const promptIndex = replies.findIndex(([method, args], i) => i >= before && method === 'sendMessage' && args.chat_id === 11);
    assert.equal(replies[promptIndex][1].text,
        'Пользователь\n19 @tg_inviter\nпригласил бота\n123 @test_bot\nв группу\n-51 New group\n\nПринять приглашение?');
    const tap = (update_id, data, message_id, user = 11) => ({ update_id, callback_query: { id: String(update_id), data,
        from: { id: user, is_bot: false }, message: { message_id, text: replies[message_id - 101]?.[1].text,
            chat: { id: 11, type: 'private' } } } });
    await run({ updates: [tap(16, 'group:yes:-51', 101 + promptIndex, 12), grouped(17, -51),
        tap(18, 'group:yes:-51', 101 + promptIndex), grouped(19, -51)] });
    const beforeDenial = replies.length;
    await run({ updates: [grouped(20, -52)] });
    const deniedIndex = replies.findIndex(([method, args], i) => i >= beforeDenial && method === 'sendMessage' && args.chat_id === 11);
    await run({ updates: [tap(21, 'group:no:-52', 101 + deniedIndex), grouped(22, -52)] });
    assert.deepEqual(replies.slice(before).filter(([method, args]) => method !== 'getChat' && args.chat_id < 0).map(([method, args]) => [method, args.chat_id]),
        [['sendMessage', -50], ['sendMessage', -51], ['sendMessage', -51], ['leaveChat', -52]]);
    assert.deepEqual(replies.filter(([method, args]) => method === 'sendMessage' && args.chat_id === -51 && args.text === 'help'),
        [['sendMessage', { chat_id: -51, text: 'help' }]]);
    assert.deepEqual(replies.slice(before).filter(([method]) => method === 'editMessageText').map(([, args]) => args),
        [promptIndex, deniedIndex].map((i, n) => ({ chat_id: 11, message_id: 101 + i,
            text: `${replies[i][1].text}\n\n${n ? 'Нет' : 'Да'}`, reply_markup: { inline_keyboard: [] } })));
    const rejoinIndex = replies.length;
    await run({ updates: [{ ...joined, update_id: 23 }, tap(24, 'group:yes:-51', 101 + promptIndex), grouped(25, -51)] });
    assert.equal(replies[rejoinIndex][1].text, replies[promptIndex][1].text);
    assert.deepEqual(replies.slice(rejoinIndex + 1), [['answerCallbackQuery', { callback_query_id: '24',
        text: 'Запрос недоступен или уже обработан' }]]);
    const startExport = replies.length;
    await run({ updates: [message(26, 11, '-Иван 1970-01-07\n--Мария 2000-01-07'), message(27, 11, '/gedcom')] });
    const doc = replies.slice(startExport).find(([method]) => method === 'editMessageMedia')?.[1];
    assert.equal(doc?.chat_id, '11');
    assert.equal(JSON.parse(doc.media).media, 'attach://file');
    assert.match(await doc.file.text(), /0 HEAD/);

    const prompt = Promise.withResolvers(), publishing = Promise.withResolvers(), other = Promise.withResolvers();
    const ged = '0 HEAD\n0 @I1@ INDI\n1 NAME Импорт\n1 BIRT\n2 DATE 1 JAN 2000\n0 TRLR';
    const drop = (id, file_name) => ({ update_id: id, message: { ...message(id, 11, undefined).message,
        message_thread_id: 42, document: { file_id: 'file', file_name } } });
    const beforeImport = replies.length;
    await run({ updates: [drop(28, 'tree.ged'), drop(29, 'tree.gedcom')], document: ged });
    const prompts = replies.map(([method, args], i) => ({ method, args, id: 101 + i }))
        .slice(beforeImport).filter(({ method, args }) => method === 'sendMessage' && /Заменить/.test(args.text));
    assert.deepEqual(prompts.map(({ args }) => args.reply_markup.inline_keyboard[0].map(b => b.callback_data)),
        [['doc:no:28', 'doc:yes:28'], ['doc:no:29', 'doc:yes:29']]);
    assert.ok(prompts.every(({ args }) => args.message_thread_id === 42 && !args.text.includes('персон')));
    assert.equal(fileReads, 0);
    const panelTap = (id, panel, button) => tap(id, panel.args.reply_markup.inline_keyboard[0][button].callback_data, panel.id);
    await run({ updates: [panelTap(30, prompts[0], 1), panelTap(31, prompts[1], 0)], document: ged });
    assert.equal(fileReads, 0, 'Stale Yes and current No do not download');
    assert.ok(replies.some(([method, args]) => method === 'answerCallbackQuery' && args.callback_query_id === '30' && /устарел/.test(args.text)));
    assert.ok(replies.some(([method, args]) => method === 'deleteMessage' && args.message_id === prompts[1].id));

    const order = [];
    await run({ updates: [drop(32, 'tree.ged')], document: ged,
    async next(offset) {
        if (offset === 33) return [{ update_id: 33, callback_query: await prompt.promise }];
        if (offset === 34) { await publishing.promise; return [message(34, 11, 'После 2000-01-07'), message(35, 22, '/')]; }
    }, async onReply(method, body) {
        if (method === 'sendMessage' && body.text.startsWith('🧬 Файл tree.ged')) {
            assert.equal(fileReads, 0, 'Opening the import panel does not download');
            prompt.resolve({ id: 'replace', from: { id: 11 }, data: body.reply_markup.inline_keyboard[0][1].callback_data,
                message: { message_id: 100 + replies.length, chat: { id: 11, type: 'private' }, message_thread_id: 42 } });
        }
        if (method === 'editMessageMedia') { publishing.resolve(); await other.promise; }
        if (method === 'sendMessage' && body.chat_id === 22) { order.push('other chat'); other.resolve(); }
        if (method === 'editMessageText' && body.text.startsWith('✅')) order.push('replacement');
        if (method === 'sendMessage' && body.text.startsWith('После')) order.push('same chat');
    } });
    assert.deepEqual(order, ['other chat', 'replacement', 'same chat']);
    assert.equal(fileReads, 1);

    await run({ updates: [message(36, 33, 'Анна 1970-01-07')] });
    const scenario = pollingRuntimeScenario({ chat: 33, otherChat: 22, user: 33, firstId: 37, message,
        messageId: () => 100 + replies.length,
        contents: '0 HEAD\n0 @I1@ INDI\n1 NAME Импорт\n1 BIRT\n2 DATE 1 JAN 2000\n0 TRLR',
        people: () => {
            const db = new DatabaseSync(file, { readOnly: true });
            try { return db.prepare('SELECT name FROM indi WHERE chat=33 ORDER BY name').all().map(row => row.name); }
            finally { db.close(); }
        },
    });
    await run(scenario);
    await scenario.verify();

    const beforeRetry = fileReads, retryStart = replies.length;
    await run({ updates: [drop(900, 'retry.ged')], document: ged });
    const retryIndex = replies.findIndex(([method, args], i) => i >= retryStart && method === 'sendMessage' && args.text.includes('retry.ged'));
    assert.equal(fileReads, beforeRetry);
    const confirm = id => tap(id, 'doc:yes:900', 101 + retryIndex);
    await run({ updates: [confirm(901)], document: 'not a GEDCOM' });
    assert.equal(fileReads, beforeRetry + 1);
    const dbAfterError = new DatabaseSync(file, { readOnly: true });
    try {
        assert.equal(dbAfterError.prepare('SELECT source FROM lr_import_panel WHERE chat=11').get().source, 900);
        assert.deepEqual(dbAfterError.prepare('SELECT name FROM indi WHERE chat=11 ORDER BY name').all().map(row => row.name), ['Импорт', 'После']);
    } finally { dbAfterError.close(); }
    await run({ updates: [confirm(902), confirm(903)], document: ged });
    assert.equal(fileReads, beforeRetry + 2, 'Retry downloads once; repeat does not download');
    assert.ok(replies.some(([method, args]) => method === 'answerCallbackQuery' && args.callback_query_id === '903' && /устарел/.test(args.text)));
    const beforePanelFailure = replies.length;
    const known = fileReads;
    await run({ updates: [drop(904, 'keep.ged'), drop(905, 'rejected.ged')], document: ged, rejectPanel: 'rejected.ged' });
    const keepIndex = replies.findIndex(([method, args], i) => i >= beforePanelFailure && method === 'sendMessage' && args.text.includes('keep.ged'));
    assert.ok(replies.slice(beforePanelFailure).some(([method, args]) => method === 'sendMessage'
        && args.message_thread_id === 42 && /Не удалось сохранить заявку/.test(args.text)));
    await run({ updates: [tap(906, 'doc:no:904', 101 + keepIndex)], document: ged });
    assert.equal(fileReads, known);
    assert.ok(replies.some(([method, args]) => method === 'answerCallbackQuery' && args.callback_query_id === '906' && args.text === 'Файл не добавлен'));

    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T06:00:00Z') });
    const db = new DatabaseSync(file);
    try { db.exec("INSERT INTO indi (chat,xref,name,birt_d) VALUES (44,'P1','Юбиляр <&>','1980-12-28')"); }
    finally { db.close(); }
    const summary = Promise.withResolvers();
    const count = replies.length;
    await run({ daily: true, next: () => summary.promise, onReply(method, args) {
        if (method === 'sendMessage' && args.chat_id === 44 && args.text.startsWith('Сейчас ')) summary.resolve();
    } });
    const [annual, today] = replies.slice(count).filter(([method, args]) => method === 'sendMessage' && args.chat_id === 44).map(([, args]) => args);
    assert.equal(annual.parse_mode, 'HTML');
    assert.match(annual.text, /^Юбиляр &lt;&amp;&gt; 1980-12-28/);
    assert.match(annual.text, /#2026г[^\n]*\n<tg-spoiler>#2028г[^\n]*<\/tg-spoiler>$/);
    assert.equal(today.parse_mode, undefined);
    assert.match(today.text, /^Сейчас 2026-12-28 09:00/);

    const beforeFocus = replies.length;
    const focused = message(1000, 44, '/bell@test_bot Юбиляр <&> 1980-12');
    focused.message.message_thread_id = 42;
    await run({ updates: [focused, message(1001, 44, '/csv Юбиляр <&> 1980-12-28'),
        message(1002, 44, '/bell@another_bot Юбиляр <&> 1980-12-28')] });
    const checks = replies.slice(beforeFocus);
    const loading = checks.findIndex(([method, args]) => method === 'sendMessage' && args.text === '🔔⏳.');
    assert.equal(checks[loading][1].message_thread_id, 42);
    const focus = checks.find(([method, args]) => method === 'editMessageText' && args.message_id === 101 + beforeFocus + loading);
    assert.match(focus?.[1].text, /^1 Юбиляр <&> 1980-12-28/);
    const csv = checks.find(([method]) => method === 'editMessageMedia');
    assert.equal(csv?.[1].file.name, '1 Юбиляр & 1980-12-28.csv');
    assert.doesNotMatch(checks.map(([, args]) => args.reply_parameters?.message_id).join(','), /1002/);

    const slash = message(1003, 44, '/');
    slash.message.message_thread_id = 42;
    const exportTree = new DatabaseSync(file);
    try { exportTree.exec(`INSERT INTO indi(chat,xref,name,birt_d) VALUES(44,'P2','Ребёнок','2000-12-28');
        INSERT INTO fam(chat,xref,husb) VALUES(44,'F1','P1');
        INSERT INTO chil(chat,fam,indi) VALUES(44,'F1','P2');
        INSERT INTO links(chat,p,c) VALUES(44,'Юбиляр <&> 1980-12-28','Ребёнок 2000-12-28');`); }
    finally { exportTree.close(); }
    await run({ updates: [slash] });
    const menu = replies.at(-1)[1];
    const markup = menu.reply_markup;
    const source = { message_id: 10000, chat: slash.message.chat, message_thread_id: 42,
        text: menu.text, reply_markup: markup };
    assert.equal(menu.message_thread_id, 42);
    const media = (quote = true) => ({ ...source, text: undefined, document: { file_id: 'existing-file' }, caption: 'Earlier caption',
        reply_to_message: quote ? { message_id: 500, chat: source.chat } : undefined });
    let updateId = 1004;
    const originTap = (format, panel = source, from = 44) => ({ update_id: updateId++, callback_query: {
        id: `source-${updateId - 1}`, data: format === 'close' || format.includes(':') || format === 'bell' ? format : `export:${format}`,
        from: { id: from }, message: panel } });
    const sendFailure = (description, code = 400) => Response.json({ ok: false, error_code: code, description }, { status: code });
    function sourceCalls(start, ...taps) {
        const calls = replies.slice(start);
        const toasts = calls.filter(([method]) => method === 'answerCallbackQuery').map(([, args]) => args);
        assert.deepEqual(toasts.map(args => args.callback_query_id).sort(), taps.map(tap => tap.callback_query.id).sort());
        assert.ok(toasts.every(args => args.text.trim()));
        return calls.filter(([method]) => method !== 'answerCallbackQuery');
    }

    const radiusDb = new DatabaseSync(file);
    try { radiusDb.exec(`INSERT INTO indi(chat,xref,name,birt_d) VALUES(44,'R1','Внук','2020-12-28');
        INSERT INTO links(chat,p,c) VALUES(44,'Ребёнок 2000-12-28','Внук 2020-12-28');`); }
    finally { radiusDb.close(); }
    const radiusMarkup = cards.pollingMarkup({ inline_keyboard: [[{ text: '2', callback_data: 'foc2' }]] },
        { ...cards.cardRecord(44, { n: 'Юбиляр <&>', d: '1980-12-28', xref: 'P1' }, 1), focus: true });
    const radiusMessage = { ...media(), message_id: 10001, caption: '1 Юбиляр <&> 1980-12-28\nСтарый список', reply_markup: radiusMarkup };
    const radiusTap = () => {
        const update = originTap('close', radiusMessage);
        update.callback_query.data = radiusMarkup.inline_keyboard[0][0].callback_data;
        return update;
    };
    for (const refuse of [true, false]) {
        const change = radiusTap(), before = replies.length;
        await run({ updates: [change], onReply: method => refuse && method === 'editMessageCaption' && sendFailure("message can't be edited") });
        const [[method, args], ...extra] = sourceCalls(before, change);
        assert.equal(extra.length, 0, 'Do not send a new post if the radius caption is refused');
        assert.equal(method, 'editMessageCaption');
        assert.equal(args.message_id, radiusMessage.message_id);
        assert.equal(args.caption, '2 Юбиляр <&> 1980-12-28');
        assert.equal(cards.decodeCard(args.reply_markup.inline_keyboard.flat().find(button => button.text === '1').callback_data).radius, 2);
    }
    const removeRadiusFixture = new DatabaseSync(file);
    try { removeRadiusFixture.exec("DELETE FROM links WHERE chat=44 AND c='Внук 2020-12-28'; DELETE FROM indi WHERE chat=44 AND xref='R1'"); }
    finally { removeRadiusFixture.close(); }

    let start = replies.length;
    const exportTap = originTap('gedcom'), repeat = originTap('gedcom'), repeatProgress = originTap('gedcom', { ...source, text: '🧬⏳.' });
    const warningStart = warnings.length;
    await run({ updates: [exportTap, repeat, repeatProgress], onReply(method, args) {
        if (method === 'editMessageMedia') {
            assert.equal(args.file.name, 'Древо чата.ged');
            return ok({ message_id: source.message_id, document: { file_name: 'Древо_чата.ged' } });
        }
    } });
    assert.deepEqual(warnings.slice(warningStart), [`Telegram local: editMessageMedia returned a different document filename (message_id=${source.message_id})`]);
    let calls = sourceCalls(start, exportTap, repeat, repeatProgress);
    assert.ok(calls.every(([method, args]) => method.startsWith('editMessage') && Number(args.message_id) === source.message_id));
    assert.deepEqual(calls.slice(0, 2).map(([, args]) => args.text), ['🧬⏳.', '🧬⏳..']);
    assert.equal(calls.filter(([method]) => method === 'editMessageMedia').length, 1, JSON.stringify(calls));
    assert.match(await calls.at(-1)[1].file.text(), /0 HEAD/);
    assert.deepEqual(JSON.parse(calls.at(-1)[1].reply_markup), markup);

    for (const failure of ['refused', 'unconfirmed', 'cancelled']) {
        const button = originTap('csv', { ...source, message_id: source.message_id + 200 });
        const panel = button.callback_query.message;
        const start = replies.length;
        const uploading = Promise.withResolvers();
        const close = failure === 'cancelled' ? originTap('close', panel) : undefined;
        await run({ updates: [button], ...(close && { async next(offset) {
            if (offset !== close.update_id) return;
            await uploading.promise;
            return [close];
        } }), async onReply(method, args, signal) {
            if (method !== 'editMessageMedia') return;
            assert.equal(args.file.name, 'Древо чата.xlsx');
            assert.equal(args.file.type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            if (failure === 'refused') return sendFailure("message can't be edited");
            if (close) {
                uploading.resolve();
                if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            }
            return ok({});
        } });
        const events = sourceCalls(start, button, ...[close].filter(Boolean));
        assert.equal(events.filter(([method]) => method === 'editMessageMedia').length, 1);
        const separate = events.filter(([method]) => method === 'sendDocument');
        assert.equal(separate.length, Number(failure === 'refused'));
        if (separate.length) {
            assert.equal(separate[0][1].document.name, 'Древо чата.xlsx');
            assert.equal(JSON.parse(separate[0][1].reply_parameters).message_id, panel.message_id);
            assert.equal(Number(separate[0][1].message_thread_id), 42);
        }
    }

    const oversized = new DatabaseSync(file);
    try { oversized.prepare("UPDATE indi SET note=? WHERE chat=44 AND xref='P1'").run('я'.repeat(32768)); }
    finally { oversized.close(); }
    const xlsxLimit = originTap('csv');
    const limitStart = replies.length;
    await run({ updates: [xlsxLimit] });
    const limitEvents = sourceCalls(limitStart, xlsxLimit);
    assert.match(limitEvents.at(-1)[1].text, /XLSX: лимит длины ячейки/);
    assert.ok(!limitEvents.some(([method]) => ['editMessageMedia', 'sendDocument'].includes(method)));
    const restoreNote = new DatabaseSync(file);
    try { restoreNote.exec("UPDATE indi SET note=NULL WHERE chat=44 AND xref='P1'"); }
    finally { restoreNote.close(); }

    for (const quote of [true, false]) {
        start = replies.length;
        const bell = originTap(quote ? 'export:bell' : 'bell', media(quote));
        await run({ updates: [bell] });
        calls = sourceCalls(start, bell);
        assert.deepEqual(calls.slice(0, 2).map(([method, args]) => [method, args.caption, args.reply_markup]),
            [['editMessageCaption', '🔔⏳.', markup], ['editMessageCaption', '🔔⏳..', markup]]);
        const [method, list] = calls.at(-1);
        assert.equal(method, 'editMessageCaption');
        assert.match(list.caption, /Юбиляр/, JSON.stringify(calls));
        assert.deepEqual(list.reply_markup, markup);
        assert.ok(calls.every(([method, args]) => method === 'editMessageCaption' && args.message_id === source.message_id));
        source.message_id++;
    }

    start = replies.length;
    const photo = originTap('export:bell', { ...media(), document: undefined, photo: [{ file_id: 'existing-photo' }] });
    await run({ updates: [photo] });
    calls = sourceCalls(start, photo);
    assert.ok(calls.every(([method, args]) => method === 'editMessageCaption' && args.message_id === source.message_id));
    assert.match(calls.at(-1)[1].caption, /Юбиляр/);
    source.message_id++;

    start = replies.length;
    const refusedCaption = originTap('export:bell', media());
    await run({ updates: [refusedCaption], onReply: (method, args) => method === 'editMessageCaption' && args.caption === '🔔⏳.'
        && sendFailure("Bad Request: message can't be edited") });
    calls = sourceCalls(start, refusedCaption);
    assert.deepEqual(calls.map(([method]) => method), ['editMessageCaption']);
    source.message_id++;

    start = replies.length;
    const lost = originTap('export:bell', media());
    await run({ updates: [lost], onReply: (method, args) => method === 'editMessageCaption' && /Юбиляр/.test(args.caption) && ok({}) });
    calls = sourceCalls(start, lost);
    assert.equal(calls.filter(([method, args]) => method === 'editMessageCaption' && /Юбиляр/.test(args.caption)).length, 1);
    assert.ok(calls.every(([method]) => method === 'editMessageCaption'));
    assert.notEqual(calls.at(-1)[1].caption, 'Earlier caption');
    source.message_id++;

    start = replies.length;
    const missing = originTap('export:bell', media());
    await run({ updates: [missing], onReply: method => method === 'editMessageCaption' && sendFailure('Bad Request: message to edit not found') });
    assert.deepEqual(sourceCalls(start, missing).map(([method]) => method), ['editMessageCaption']);
    source.message_id++;

    start = replies.length;
    const removedWhileRendering = originTap('export:bell', media());
    let captionEdits = 0;
    await run({ updates: [removedWhileRendering], onReply: method => method === 'editMessageCaption' && ++captionEdits === 3
        && sendFailure('Bad Request: message to edit not found') });
    assert.deepEqual(sourceCalls(start, removedWhileRendering).map(([method]) => method), Array(3).fill('editMessageCaption'));
    source.message_id++;

    start = replies.length;
    const invalidMedia = originTap('gedcom');
    await run({ updates: [invalidMedia], onReply: method => method === 'editMessageMedia'
        && sendFailure('Bad Request: file is too big') });
    calls = sourceCalls(start, invalidMedia);
    assert.match(calls.at(-1)[1].text, /Не удалось выложить файл/);
    assert.deepEqual(calls.at(-1)[1].reply_markup, markup);
    assert.ok(!calls.some(([method]) => method === 'sendMessage'));
    source.message_id++;

    start = replies.length;
    const refusedMedia = originTap('gedcom');
    await run({ updates: [refusedMedia], onReply: (method, args) => method === 'editMessageMedia'
        && Number(args.message_id) === source.message_id && sendFailure("Bad Request: message can't be edited") });
    calls = sourceCalls(start, refusedMedia);
    assert.deepEqual(calls.map(([method]) => method),
        ['editMessageText', 'editMessageText', 'editMessageMedia', 'editMessageText', 'sendDocument', 'editMessageReplyMarkup']);
    const [, fallback] = calls.at(-2);
    assert.deepEqual(JSON.parse(fallback.reply_parameters), { message_id: source.message_id });
    assert.equal(fallback.message_thread_id, '42');
    assert.equal(await fallback.document.text(), await calls[2][1].file.text());
    assert.equal(fallback.reply_markup, undefined);
    assert.deepEqual(calls.at(-1)[1].reply_markup, markup);
    source.message_id++;

    start = replies.length;
    const lostUpload = originTap('gedcom');
    await run({ updates: [lostUpload], onReply: method => method === 'editMessageMedia' && ok(true) });
    calls = sourceCalls(start, lostUpload);
    assert.deepEqual(calls.map(([method]) => method), ['editMessageText', 'editMessageText', 'editMessageMedia']);
    source.message_id++;

    start = replies.length;
    const longTree = new DatabaseSync(file);
    try {
        const add = longTree.prepare("INSERT INTO indi(chat,xref,name,birt_d) VALUES(44,?,?, '1970-04-01')");
        for (let i = 0; i < 20; i++) add.run('long' + i, `Длинное имя ${i} ${'Ю'.repeat(75)}`);
    } finally { longTree.close(); }
    const longBell = originTap('export:bell', media());
    await run({ updates: [longBell] });
    calls = sourceCalls(start, longBell);
    assert.ok(calls.every(([method, args]) => method === 'editMessageCaption' && args.caption.length <= 1024 && args.caption.isWellFormed()));
    assert.match(calls.at(-1)[1].caption, /…$/);
    source.message_id++;

    for (const during of ['progress', 'upload']) {
        start = replies.length;
        const job = originTap('gedcom'), stranger = originTap('close', source, 55), owner = originTap('close');
        const entered = Promise.withResolvers(), deleted = Promise.withResolvers();
        await run({ updates: [job], async next(offset) {
            if (offset !== stranger.update_id) return;
            await entered.promise;
            return [stranger, owner];
        }, async onReply(method, args, callSignal) {
            if (method === 'deleteMessage') deleted.resolve();
            if (during === 'progress' ? method === 'editMessageText' && args.text === '🧬⏳..' : method === 'editMessageMedia') {
                entered.resolve();
                await deleted.promise;
                assert.ok(callSignal.aborted);
                // Simulate a provider response arriving late, despite the caller's abort.
                return ok({ message_id: source.message_id });
            }
        } });
        calls = sourceCalls(start, job, stranger, owner);
        assert.equal(calls.at(-1)[0], 'deleteMessage');
        assert.equal(calls.filter(([method]) => method === 'deleteMessage').length, 1);
        assert.equal(calls.filter(([method]) => method === 'editMessageMedia').length, during === 'upload' ? 1 : 0);
        assert.ok(!calls.some(([method]) => method === 'sendMessage'));
        assert.match(replies.find(([, args]) => args.callback_query_id === stranger.callback_query.id)[1].text, /инициатор/);
        source.message_id++;
    }

    const focusedMarkup = cards.pollingMarkup({ inline_keyboard: [[
        { text: '🧬', callback_data: 'foc:export:gedcom' }, { text: '❌', callback_data: 'close' },
        { text: '👀', callback_data: 'foc:det:P1' },
    ]] }, { ...cards.cardRecord(44, { n: 'Юбиляр <&>', d: '1980-12-28', xref: 'P1' }, 1), focus: true });
    const [focusedExport, focusedClose, focusedDetail] = focusedMarkup.inline_keyboard[0].map(btn => btn.callback_data);
    const focusedTap = (data, from) => {
        const update = originTap('close', { ...source, text: '1 Юбиляр <&> 1980-12-28', reply_markup: focusedMarkup }, from);
        update.callback_query.data = data;
        return update;
    };
    start = replies.length;
    const slowDetail = focusedTap(focusedDetail);
    await run({ updates: [slowDetail], async onReply(method) {
        if (method === 'editMessageText') await new Promise(resolve => setTimeout(resolve, 850));
    } });
    const [[detailEdit, detailPanel]] = sourceCalls(start, slowDetail);
    assert.equal(detailEdit, 'editMessageText');
    assert.match(detailPanel.text, /#\d{4}г/);
    assert.equal(replies.at(-1)[1].text, '👀 События подробно');
    for (const during of ['progress', 'fallback']) {
        start = replies.length;
        const job = focusedTap(focusedExport), stranger = focusedTap(focusedClose, 55), owner = focusedTap(focusedClose);
        const entered = Promise.withResolvers(), deleted = Promise.withResolvers();
        await run({ updates: [job], async next(offset) {
            if (offset !== stranger.update_id) return;
            await entered.promise;
            return [stranger, owner];
        }, async onReply(method, args, signal) {
            if (method === 'deleteMessage' && args.message_id === source.message_id) deleted.resolve();
            if (during === 'fallback' && method === 'editMessageMedia') return sendFailure("message can't be edited");
            if (during === 'progress' ? method === 'editMessageText' && /\n🧬⏳\.\.$/.test(args.text) : method === 'sendDocument') {
                entered.resolve();
                await deleted.promise;
                assert.equal(signal.aborted, during === 'progress');
                return ok({ message_id: during === 'progress' ? source.message_id : 99999 });
            }
        } });
        calls = sourceCalls(start, job, stranger, owner);
        assert.deepEqual(calls.filter(([method]) => method === 'deleteMessage').map(([, args]) => args.message_id),
            during === 'fallback' ? [source.message_id, 99999] : [source.message_id]);
        assert.ok(!calls.some(([method]) => method === 'editMessageReplyMarkup' || method === 'sendMessage'));
        assert.match(replies.find(([, args]) => args.callback_query_id === stranger.callback_query.id)[1].text, /инициатор/);
        source.message_id++;
    }

    start = replies.length;
    const throttled = focusedTap(focusedExport);
    let uploads = 0;
    const waits = [];
    await run({ updates: [throttled], sleep: async ms => { waits.push(ms); }, onReply: method => method === 'editMessageMedia'
        && ++uploads < 3 && Response.json({ ok: false, error_code: 429, parameters: { retry_after: 2 } }, { status: 429 }) });
    calls = sourceCalls(start, throttled);
    assert.deepEqual(waits, [2000, 2000]);
    assert.equal(calls.filter(([method]) => method === 'editMessageMedia').length, 3);
    assert.ok(calls.every(([method, args]) => method.startsWith('editMessage') && Number(args.message_id) === source.message_id));
    source.message_id++;

    start = replies.length;
    const refusedFocus = focusedTap(focusedExport);
    let replyId;
    await run({ updates: [refusedFocus], onReply(method) {
        if (method === 'editMessageText') return sendFailure("message can't be edited");
        if (method === 'sendDocument') replyId = 100 + replies.length;
    } });
    calls = sourceCalls(start, refusedFocus);
    assert.deepEqual(calls.map(([method]) => method), ['editMessageText', 'editMessageReplyMarkup', 'sendDocument', 'editMessageReplyMarkup']);
    assert.equal(calls[2][1].document.name, '1 Юбиляр & 1980-12-28.ged');
    assert.equal(calls.at(-1)[1].message_id, replyId);
    assert.deepEqual(calls.at(-1)[1].reply_markup, focusedMarkup);
    const retryOnReply = focusedTap(focusedExport);
    Object.assign(retryOnReply.callback_query.message, { message_id: replyId, text: undefined,
        caption: calls[2][1].caption, document: { file_id: 'fallback-document' } });
    start = replies.length;
    await run({ updates: [retryOnReply] });
    calls = sourceCalls(start, retryOnReply);
    assert.match(calls[0][1].caption, /^1 Юбиляр.*\n🧬⏳\.$/);
    assert.equal(calls.at(-1)[0], 'editMessageMedia');
    assert.equal(calls.at(-1)[1].message_id, String(replyId));

    start = replies.length;
    const replacing = originTap('export:bell', media()), closeDuringEdit = originTap('close', media());
    const enteredEdit = Promise.withResolvers(), removedOld = Promise.withResolvers();
    await run({ updates: [replacing], async next(offset) {
        if (offset !== closeDuringEdit.update_id) return;
        await enteredEdit.promise;
        return [closeDuringEdit];
    }, async onReply(method, args, signal) {
        if (method === 'deleteMessage' && args.message_id === source.message_id) removedOld.resolve();
        if (method === 'editMessageCaption' && !args.caption.startsWith('🔔⏳')) {
            enteredEdit.resolve();
            await removedOld.promise;
            assert.ok(signal.aborted);
            return ok({ message_id: source.message_id });
        }
    } });
    calls = sourceCalls(start, replacing, closeDuringEdit);
    assert.deepEqual(calls.filter(([method]) => method === 'deleteMessage').map(([, args]) => args.message_id), [source.message_id]);
    assert.ok(calls.every(([method]) => ['editMessageCaption', 'deleteMessage'].includes(method)));

    source.message_id++;
    start = replies.length;
    const rejectedCalendar = originTap('rel:orth', source, 55);
    const calendarInGroup = originTap('rel:orth', { ...source, chat: { id: 44, type: 'supergroup' } });
    const openCalendar = originTap('rel:orth');
    await run({ updates: [rejectedCalendar, calendarInGroup, openCalendar] });
    const [[calendarEdit, calendarPanel]] = sourceCalls(start, rejectedCalendar, calendarInGroup, openCalendar);
    assert.equal(calendarEdit, 'editMessageText');
    assert.equal(calendarPanel.message_id, source.message_id);
    assert.match(calendarPanel.text, /^☦️ Православные дни/);
    assert.equal(replies.find(([, args]) => args.callback_query_id === openCalendar.callback_query.id)[1].text, '☦️ Православный календарь');
    assert.match(replies.find(([, args]) => args.callback_query_id === rejectedCalendar.callback_query.id)[1].text, /только в личном чате/);
    const religion = calendarPanel.reply_markup.inline_keyboard.flat().find(button => button.callback_data === 'rel:orth:shown');
    start = replies.length;
    const unchanged = originTap(religion.callback_data, { ...source, text: calendarPanel.text, reply_markup: calendarPanel.reply_markup });
    await run({ updates: [unchanged], onReply: method => method === 'editMessageText' && sendFailure('Bad Request: message is not modified') });
    assert.deepEqual(sourceCalls(start, unchanged).map(([method]) => method), ['editMessageText']);
    assert.equal(replies.find(([, args]) => args.callback_query_id === unchanged.callback_query.id)[1].text, '☦️🔕 Подписка включена');

    for (const accept of [false, true]) {
        source.message_id++;
        start = replies.length;
        const trash = originTap('tree:delete');
        await run({ updates: [trash] });
        const [[edit, stats]] = sourceCalls(start, trash);
        assert.equal(edit, 'editMessageText');
        assert.equal(stats.message_id, source.message_id);
        assert.match(stats.text, /Удалить всё древо чата\?/);
        const confirm = stats.reply_markup.inline_keyboard[0][accept ? 0 : 1].callback_data;
        start = replies.length;
        const choice = originTap(confirm, { ...source, text: stats.text, reply_markup: stats.reply_markup });
        await run({ updates: [choice] });
        const [[resultEdit, report]] = sourceCalls(start, choice);
        assert.equal(resultEdit, 'editMessageText');
        assert.equal(report.message_id, source.message_id);
        assert.match(report.text, accept ? /Древо чата удалено/ : /Удаление отменено/);
        const db = new DatabaseSync(file, { readOnly: true });
        try { assert.equal(db.prepare('SELECT count(*) AS n FROM indi WHERE chat=44').get().n, accept ? 0 : 22); }
        finally { db.close(); }
    }

    const namedReply = (id, ref, name = 'branch.gedcom') => {
        const update = drop(id, name);
        update.message.reply_to_message = ref;
        return update;
    };
    const ref = message(20000, 11, 'Якорь 1971-04-03');
    const checkStart = replies.length;
    await run({ updates: [ref, namedReply(20001, ref.message, 'branch.ged')], document: ged });
    assert.ok(replies.slice(checkStart).some(([method, args]) => method === 'sendMessage' && /Файл branch\.ged\. Заменить/.test(args.text)));
    const graftStart = replies.length;
    await run({ updates: [namedReply(20002, ref.message)], document: '-Якорь 1971-04-03\n--Ребёнок 2020-01-01 ^Примечание\tпрививки' });
    assert.ok(replies.slice(graftStart).some(([method, args]) => method === 'sendMessage' && /ветвь (?:обновлена|срезана)/.test(args.text)),
        JSON.stringify(replies.slice(graftStart)));
    assert.ok(!replies.slice(graftStart).some(([, args]) => args.reply_markup?.inline_keyboard.flat().some(button => button.callback_data?.startsWith('doc:yes:'))));
    const graftDb = new DatabaseSync(file, { readOnly: true });
    try { assert.equal(graftDb.prepare("SELECT note FROM indi WHERE chat=11 AND name='Ребёнок'").get().note, 'Примечание прививки'); }
    finally { graftDb.close(); }

    const rejected = replies.length, reads = fileReads;
    await run({ updates: [drop(20003, 'branch.ged.txt'), drop(20004, 'branch ged.txt'), namedReply(20005, ref.message, 'branch_ged.txt')],
        document: '-Якорь 1971-04-03\n--Не импортировать 2021-01-01' });
    assert.equal(fileReads, reads);
    assert.equal(replies.length, rejected);

    t.mock.timers.reset(); // The stand runs in a worker with a real clock.
    for (const [id, name, payload, person] of [
        [20010, 'tabs.ged', ged.replace('0 TRLR', '1 NOTE GED\tTAB \\t\n0 TRLR'), 'Импорт'],
        [20013, 'tabs.gedcom', '-Корень 1971-04-03 ^Текст\tTAB \\t\n--Ребёнок 2020-01-01\n#' + 'x'.repeat(8200), 'Корень'],
    ]) {
        const from = replies.length;
        await run({ updates: [drop(id, name)], document: payload });
        const panel = replies.findIndex(([method, args], i) => i >= from && method === 'sendMessage' && /Заменить/.test(args.text));
        assert.ok(panel >= from);
        await run({ updates: [tap(id + 1, `doc:yes:${id}`, 101 + panel), message(id + 2, 11, '/csv')], document: payload });
        const db = new DatabaseSync(file, { readOnly: true });
        let note;
        try { note = db.prepare('SELECT note FROM indi WHERE chat=11 AND name=?').get(person).note; }
        finally { db.close(); }
        assert.match(note, / TAB \\t/);
        assert.ok(!note.includes('\t'));
        const csv = replies.slice(from).findLast(([method, args]) => method === 'editMessageMedia' && args.file.name.endsWith('.csv'));
        assert.match(await csv[1].file.text(), /\t(?:GED|Текст) TAB \\t/);
    }
    const standChat = 135;
    await run({ updates: [message(21000, standChat, '-Анна 1950-01-07\n--Борис 1970-01-07\n---Вера 2000-01-07')] });
    const full = message(21001, standChat, '/gedcom0@test_bot Анна 1950-01-07');
    full.message.message_thread_id = 42;
    const malformed = message(21002, standChat, '/gedcom0');
    malformed.message.reply_to_message = message(20900, standChat + 1, 'Анна 1950-01-07').message;
    const focusStart = replies.length;
    await run({ updates: [full, malformed] });
    const focusReplies = replies.slice(focusStart);
    const work = focusReplies.find(([method, args]) => method === 'sendMessage' && args.reply_parameters?.message_id === 21001);
    assert.equal(work[1].message_thread_id, 42);
    assert.match(work[1].text, /🧬⏳/);
    const uploadedFocus = focusReplies.filter(([method]) => method === 'editMessageMedia');
    assert.equal(uploadedFocus.length, 1);
    assert.equal(uploadedFocus[0][1].file.name, 'Анна 1950-01-07.ged');
    assert.match(await uploadedFocus[0][1].file.text(), /1 NAME Вера/);
    assert.ok(focusReplies.some(([method, args]) => method === 'sendMessage' && args.reply_parameters?.message_id === 21002));
    for (const [i, cmd, expected, fail] of [
        [1, '/chtml', ['ged', 'html']], [2, '/chtml1 Анна 1950-01-07', ['ged', 'html']],
        [3, '/cepub', ['ged', 'html', 'epub']], [4, '/cepub1 Анна 1950-01-07', ['ged', 'html', 'epub']],
        [5, '/cepub', ['ged', 'html'], 'download'], [6, '/cepub', ['ged', 'html'], 'unconfirmed'],
        [7, '/cepub', ['ged', 'html'], 'cancel'],
        [9, '/html0@test_bot Анна 1950-01-07', ['ged', 'html']],
        [10, '/html0 Анна 1950-01-07', ['ged'], 'ged-download'],
    ]) {
        const update = message(21002 + i, standChat, cmd);
        update.message.message_thread_id = 42;
        const begin = replies.length, logStart = logs.length, documents = new Map(), uploaded = new Map();
        const fetches = [];
        const entered = Promise.withResolvers();
        let htmlUpload;
        await run({ updates: [update], documents, ...(fail === 'cancel' && { async next(offset) {
            if (offset !== update.update_id + 1) return;
            await entered.promise;
            return [{ update_id: offset, callback_query: { id: 'stand-cancel',
                data: JSON.parse(htmlUpload.reply_markup).inline_keyboard[0][0].callback_data,
                from: { id: standChat }, message: { chat: update.message.chat, message_id: Number(htmlUpload.message_id) } } }];
        } }), async onReply(method, args, signal) {
            if (method === 'getFile') {
                assert.ok(uploaded.has(args.file_id));
                fetches.push(args.file_id);
                const reader = new DatabaseSync(file, { readOnly: true });
                try {
                    const kinds = reader.prepare('SELECT DISTINCT kind FROM lr_chtml_block').all().map(row => row.kind);
                    assert.ok(!kinds.includes('viewer-gedcom'));
                    if (args.file_id === 'html') assert.deepEqual(kinds, ['viewer-epub-meta']);
                } finally { reader.close(); }
                if (fail === 'download' && args.file_id === 'html') return ok({ file_path: 'missing' });
                if (fail === 'ged-download') return ok({ file_path: 'missing' });
                if (fail === 'cancel' && args.file_id === 'html') {
                    entered.resolve();
                    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
                }
                return ok({ file_path: args.file_id, file_size: uploaded.get(args.file_id).byteLength });
            }
            if (method !== 'editMessageMedia') return;
            const ext = args.file.name.split('.').at(-1);
            if (ext === 'html') htmlUpload = args;
            const bytes = new Uint8Array(await args.file.arrayBuffer());
            documents.set(ext, bytes);
            uploaded.set(ext, bytes);
            return ok({ message_id: Number(args.message_id), ...(fail === 'unconfirmed' && ext === 'html' ? {} : { document: { file_id: ext } }) });
        } });
        const calls = replies.slice(begin);
        const media = calls.filter(([method]) => method === 'editMessageMedia').map(([, args]) => args);
        assert.deepEqual([...uploaded.keys()], expected, JSON.stringify({ cmd, calls, logs: logs.slice(logStart), warnings: warnings.slice(-2) }));
        assert.equal(media.length, expected.length, 'No upload replay');
        const id = media[0].message_id;
        assert.ok(media.every(args => args.message_id === id));
        assert.ok(!calls.some(([method]) => method === 'deleteMessage' || method === 'sendDocument'));
        const [panel, notice] = calls.filter(([method]) => method === 'sendMessage').map(([, args]) => args);
        assert.deepEqual(panel.reply_parameters, { message_id: update.message.message_id, allow_sending_without_reply: true });
        assert.equal(panel.message_thread_id, 42);
        assert.deepEqual(fetches, expected.includes('epub') || ['download', 'cancel'].includes(fail) ? ['ged', 'html'] : ['ged']);
        const stages = logs.slice(logStart).filter(line => /^Telegram local: (?:chtml|cepub|html0) /.test(line)).map(line => JSON.parse(line.slice(line.indexOf('{'))));
        const gedSent = stages.findIndex(entry => entry.stage === 'sent' && entry.phase === 'publish-gedcom');
        assert.ok(gedSent >= 0 && stages.findIndex(entry => entry.stage === 'start' && entry.phase === 'model') > gedSent);
        const data = text => JSON.parse(text.match(/<script id="tree-data"[^>]*>(?:<!\[CDATA\[)?(\{[\s\S]*?\})(?:\]\]>)?<\/script>/)[1]);
        const gedcom = strFromU8(uploaded.get('ged'));
        const html = uploaded.has('html') && data(strFromU8(uploaded.get('html')));
        if (html) assert.equal(html.gedcom, gedcom);
        assert.equal(gedcom.includes('Вера'), !cmd.includes('Анна') || cmd.startsWith('/html0'));
        if (cmd.startsWith('/html0')) {
            assert.equal(gedcom, await uploadedFocus[0][1].file.text());
            assert.deepEqual(media.map(({ file }) => file.name), expected.map(ext => `Анна 1950-01-07.${ext}`));
        }
        if (uploaded.has('epub')) {
            const epub = unzipSync(uploaded.get('epub'));
            assert.equal(strFromU8(epub.mimetype), 'application/epub+zip');
            const xhtml = strFromU8(epub[Object.keys(epub).find(key => key.endsWith('.xhtml') && key !== 'EPUB/nav.xhtml')]);
            assert.deepEqual(data(xhtml), html);
            const htmlSent = stages.findIndex(entry => entry.stage === 'sent' && entry.phase === 'publish');
            assert.ok(htmlSent >= 0);
            assert.ok(!stages.slice(htmlSent + 1).some(entry => /^export\.viewer\.(snapshot|read\.|annotations)/.test(entry.stage)));
        }
        if (fail === 'cancel') {
            assert.equal(notice, undefined);
            assert.ok(calls.some(([method, args]) => method === 'answerCallbackQuery' && /Экспорт отменён/.test(args.text)));
            assert.ok(calls.some(([method, args]) => method === 'editMessageReplyMarkup' && args.message_id === Number(id)));
        } else if (fail) {
            assert.equal(notice.reply_parameters.message_id, Number(id));
            assert.equal(notice.message_thread_id, 42);
        } else assert.equal(notice, undefined);
        const db = new DatabaseSync(file, { readOnly: true });
        try {
            for (const table of ['lr_chtml_job', 'lr_chtml_block']) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
        } finally { db.close(); }
    }
});

test('XLSX encodes the existing table as text cells without treating data as delimiters or formulas', () => {
    const lines = ['-Анна 1736-03-04~ ^ =<>&\t🙂 _x0041_ \r \u0001 ', '+1760-03-04 ~F1',
        'Борис 1950-', '---Вера 2000-01-01'];
    const rows = [...packTableRows(() => lines)];
    assert.equal(packToCsv(lines.join('\n')), rows.map(r => r.join('\t')).join('\n'));
    const files = unzipSync(tableXlsx([...packTableRows(() => lines, undefined, { header: true }), ['1950-', '  первая\nвторая  ']]));
    assert.deepEqual(Object.keys(files), ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/worksheets/sheet1.xml']);
    assert.match(strFromU8(files['xl/_rels/workbook.xml.rels']), /Target="worksheets\/sheet1.xml"/);
    const sheet = strFromU8(files['xl/worksheets/sheet1.xml']);
    const [, header] = /<row r="1">(.*?)<\/row>/.exec(sheet);
    assert.deepEqual([...header.matchAll(/<t xml:space="preserve">(.*?)<\/t>/g)].map(([, value]) => value), [
        '00002', '00001', '00000', 'Имя', 'Дата рождения / свадьбы', 'Место рождения / свадьбы',
        'Дата смерти / развода', 'Место смерти / развода', 'Примечание', 'ID семьи',
    ]);
    assert.match(sheet, /<c r="I2" t="inlineStr"><is><t xml:space="preserve"> =&lt;&gt;&amp;\t🙂 _x005F_x0041_ _x000D_ _x0001_ <\/t>/);
    assert.match(sheet, /<\/sheetData><autoFilter ref="A1:J6"\/>/);
    assert.ok(strFromU8(files['xl/workbook.xml']).includes(`name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'Древо'!$A$1:$J$6`));
    assert.match(sheet, />1736-03-04~<\/t>/);
    assert.match(sheet, />1950-<\/t>/);
    assert.ok(sheet.includes('>  первая\nвторая  </t>'));
    assert.match(sheet, />~F1<\/t>/);
    assert.doesNotMatch(sheet, /<f[ >]/);
    assert.equal(tableXlsx(packTableRows(() => ['# нет данных'], undefined, { header: true })), null);
    const wide = unzipSync(tableXlsx(packTableRows(() => ['-'.repeat(27) + 'Анна 1950'], undefined, { header: true })));
    assert.match(strFromU8(wide['xl/worksheets/sheet1.xml']), /<autoFilter ref="A1:AH2"\/>/);
    assert.throws(() => tableXlsx([['a'.repeat(32768)]]), /лимит длины ячейки/);
    assert.throws(() => tableXlsx([Array(16385).fill('')]), /лимит столбцов/);
});

test('local attachment render resumes inside the saved GEDCOM and HTML byte streams', async () => {
    const { advanceViewer } = await import('../tgcloud/lib/viewer-relay.js');
    const { viewerOutput } = await import('../tgcloud/lib/viewer-io.js');
    const sql = new DatabaseSync(':memory:');
    try {
        sql.exec(`CREATE TABLE ged_export_part (job_key TEXT, kind TEXT, seq INTEGER, content TEXT, expires INTEGER,
            PRIMARY KEY(job_key,kind,seq));`);
        const storage = { all: (stmt, args) => sql.prepare(stmt).all(args),
            run: (stmt, args) => ({ rowsAffected: sql.prepare(stmt).run(args).changes }) };
        const key = 'stand', outputKey = 'output';
        const base = 'Древо чата', artifact = { base, title: base, name: base + '.html', type: 'text/html',
            heroXref: 'P1', chart: { model: null }, inputs: { births: {}, undatedDeaths: [], keys: {}, treeXrefs: ['P1'] } };
        const insert = sql.prepare('INSERT INTO ged_export_part VALUES (?,?,?,?,?)');
        insert.run(key, 'viewer-model', 0, JSON.stringify(artifact), Date.now() + 60000);
        insert.run(key, 'viewer-epub-meta', 0, JSON.stringify({ ...artifact, name: base + '.epub', type: 'application/epub+zip' }), Date.now() + 60000);
        const journal = { step() {}, checkpoint() {} }, options = { storage, key, outputKey, journal, check() {}, progress() {},
            owner: () => ({ sql: '1', args: {} }), readPages() { assert.fail('Rendering from an attachment must not read tree tables'); } };
        const gedcom = '0 HEAD\n0 @P1@ INDI\n1 NAME Анна\n1 NOTE ' + ('🙂 ]]> </script> Анна\n2 CONT '.repeat(2800)) + 'конец\n0 TRLR';
        const bytes = new TextEncoder().encode(gedcom);
        const render = async (initial, input, pauseStage) => {
            let viewer = initial, paused = false, steps = 0;
            for (; steps < 100; steps++) {
                // Force a yield inside the payload, never depending on the machine's speed.
                const deadline = Date.now() + 9000;
                let calls = 0;
                const now = () => !paused && ++calls > 9 ? deadline - 1800 : deadline - 9000;
                const result = await advanceViewer(1, viewer, { ...options, deadline, inputBytes: input, now });
                if (!result.viewer) { assert.ok(paused); return result.document; }
                viewer = result.viewer;
                if (viewer.renderCursor?.stage === pauseStage && viewer.renderCursor.at > 0) paused = true;
            }
            assert.fail(`Relay did not finish: ${JSON.stringify(viewer)}`);
        };
        const html = await render({ format: 'html', stage: 'render', annotationBlocks: 0, model: 1, gedFile: { id: 'ged' } }, bytes, 'gedcom');
        const htmlBytes = await viewerOutput(storage, outputKey, html.size, options.check);
        const data = text => JSON.parse(text.match(/<script id="tree-data"[^>]*>(?:<!\[CDATA\[)?(\{[\s\S]*?\})(?:\]\]>)?<\/script>/)[1]
            .replaceAll(']]]]><![CDATA[>', ']]>'));
        assert.equal(data(strFromU8(htmlBytes)).gedcom, gedcom);
        sql.prepare("DELETE FROM ged_export_part WHERE kind <> 'viewer-epub-meta'").run();
        const epub = await render({ format: 'epub', stage: 'render', htmlFile: { id: 'html' }, epubMeta: 1, epubTime: 0, epubId: 'stand' },
            htmlBytes, 'payload');
        const zip = unzipSync(await viewerOutput(storage, outputKey, epub.size, options.check));
        assert.equal(data(strFromU8(zip['EPUB/' + base + '.xhtml'])).gedcom, gedcom);
    } finally { sql.close(); }
});
