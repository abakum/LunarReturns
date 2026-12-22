import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runBot } from '../lunarreturns-wb.js';

const token = 'test:secret';
const ok = result => Response.json({ ok: true, result });
const error = (status, parameters) => Response.json({ ok: false, error_code: status, description: token, parameters }, { status });
const message = (update_id, text, is_bot = false) => ({ update_id, message: { text, message_id: 33,
    from: { id: 11, is_bot }, chat: { id: 55, type: 'private' }, date: 1797552000 } });
const allowedUpdates = ['message', 'my_chat_member', 'callback_query'];

async function setup(t) {
    const dir = await mkdtemp(join(tmpdir(), 'lr-wb-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const app = join(dir, 'app');
    await mkdir(join(app, 'dev'), { recursive: true });
    await cp(new URL('../lunarreturns-wb.js', import.meta.url), join(app, 'lunarreturns-wb.js'));
    await cp(new URL('./wb-handlers.mjs', import.meta.url), join(app, 'dev/wb-handlers.mjs'));
    await cp(new URL('../tgcloud/', import.meta.url), join(app, 'tgcloud'), { recursive: true });
    await cp(new URL('./sdk-mock/', import.meta.url), join(app, 'node_modules/sdk'), { recursive: true });
    await cp(new URL('./tg-sqlite.mjs', import.meta.url), join(app, 'node_modules/sdk/db.js'));
    const { runBot } = await import(pathToFileURL(join(app, 'lunarreturns-wb.js')));
    const cursorFile = join(dir, 'updates.json');
    const logs = [];
    const log = { log: text => logs.push(text), warn: text => logs.push(text) };
    return { dir, logs, cursor: async () => {
        const db = new DatabaseSync(join(dir, 'lunarreturns.db'), { readOnly: true });
        try {
            const { bot_id: botId, offset, ownerId } = db.prepare('SELECT * FROM lr_poll_state').get();
            const groups = Object.fromEntries(db.prepare('SELECT * FROM lr_group_access').all().map(row => [row.chat_id,
                { status: row.status, ...(row.message_id == null ? {} : { messageId: row.message_id }) }]));
            return { botId, offset, ...(ownerId == null ? {} : { ownerId }), ...(Object.keys(groups).length ? { groups } : {}) };
        } finally { db.close(); }
    },
        seed: state => writeFile(cursorFile, JSON.stringify(state)), legacy: () => readFile(cursorFile, 'utf8'),
        run(handler, { botId = 22, wait, fileContent } = {}) {
        const stop = new AbortController();
        return runBot({ token, signal: stop.signal, cursorFile, wait, log, daily: false, async fetchApi(url, options) {
            const base = 'https://chat.wb.ru/v3/api/bottest%3Asecret/';
            if (url === 'https://chat.wb.ru/v3/api/file/bottest%3Asecret/docs/tree.ged' && fileContent)
                return new Response(fileContent);
            assert.ok(url.startsWith(base));
            assert.equal(options.method, 'POST');
            if (!(options.body instanceof FormData)) assert.equal(options.headers['Content-Type'], 'application/json');
            const method = url.slice(base.length);
            return method === 'getMe' ? ok({ id: botId, is_bot: true, username: 'test_bot', first_name: token,
                can_join_groups: true, can_read_all_group_messages: false, pages_key: 'private-field' })
                : handler(method, options.body instanceof FormData ? options.body : JSON.parse(options.body), stop);
        } });
    } };
}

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
        ['getUpdates', { offset: 0, timeout: 30, allowed_updates: allowedUpdates }],
        ['getUpdates', { offset: 8, timeout: 30, allowed_updates: allowedUpdates }],
    ]);
    const sent = requests.filter(([method]) => method === 'sendMessage').map(([, params]) => params);
    assert.match(sent[0].text, /Отправьте событие/);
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

test('a temporary send error does not advance the cursor; 429 respects retry_after', async t => {
    const s = await setup(t);
    let attempts = 0;
    const waits = [];
    await s.run((method, body, stop) => {
        if (method === 'sendMessage') return ++attempts === 1 ? error(429, { retry_after: 2 }) : ok({ message_id: 88 });
        if (body.offset === 0) return ok([message(3, 'ordinary post'), message(4, '/')]);
        stop.abort();
        return ok([]);
    }, { wait: async ms => waits.push([ms, await s.cursor()]) });
    assert.deepEqual(waits, [[2000, { botId: 22, offset: 4 }]]);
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
    assert.match(replies[0].text, /Имя 1963-09-27 10:30\b/);
    assert.match(replies[0].text, /Пермь 12:30 → МСК 10:30/);
    assert.equal(replies[0].message_thread_id, 9);
    assert.deepEqual(replies.find(p => p.chat_id === 55), {
        chat_id: 55, text: 'Ничего не найдено', reply_parameters: { message_id: 33, allow_sending_without_reply: true },
    });
    assert.ok(replies.some(p => /^Сейчас/.test(p.text)));
    const db = new DatabaseSync(join(s.dir, 'lunarreturns.db'), { readOnly: true });
    try { assert.deepEqual(db.prepare('SELECT chat,name FROM indi').all().map(Object.values), [[-77, 'Имя']]); }
    finally { db.close(); }
    assert.deepEqual(await s.cursor(), { botId: 22, offset: 10, groups: { '-77': { status: 'approved' } } });
    const dislike = replies[0].reply_markup.inline_keyboard.flat().find(button => button.text === '👎');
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
        return ok({ message_id: 100 });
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
    await s.run(async (method, params, stop) => {
        if (method !== 'getUpdates') {
            sent.push([method, params]);
            return ok(method === 'getFile' ? { file_path: 'docs/tree.ged' } : { message_id: 80 + sent.length });
        }
        if (params.offset === 0) return ok([message(1, 'Анна 1970-01-07'), { update_id: 2, message: {
            ...message(2, undefined).message, document: { file_id: 'tree', file_name: 'tree.ged' },
        } }]);
        if (params.offset === 3) return ok([{ update_id: 3, callback_query: { id: 'replace', data: 'ged:rep',
            from: { id: 11 }, message: { message_id: 90, chat: { id: 55, type: 'private' } } } }, message(4, '/Person4993 2000-01-01')]);
        stop.abort();
        return ok([]);
    }, { fileContent });
    const toast = sent.findIndex(([method]) => method === 'answerCallbackQuery');
    const progress = sent.findIndex(([method, p]) => method === 'editMessageText' && p.text === 'Идёт замена древа: tree.ged');
    const backup = sent.findIndex(([method]) => method === 'sendDocument');
    assert.ok(toast >= 0 && toast < progress && progress < backup);
    assert.deepEqual(sent[progress][1].reply_markup, { inline_keyboard: [] });
    assert.match(await sent[backup][1].get('document').text(), /Анна/);
    assert.match(sent.filter(([method, p]) => method === 'editMessageText' && p.message_id === 90).at(-1)[1].text, /4993/);
    assert.ok(sent.some(([method, p]) => method === 'editMessageText' && /^1 Person4993 2000-01-01/.test(p.text)));
    assert.equal((await s.cursor()).offset, 5);
});

test('WB exports GEDCOM through multipart using the shared Telegram handler', async t => {
    const s = await setup(t);
    let exported;
    const seen = [];
    await s.run(async (method, params, stop) => {
        if (method === 'getUpdates') {
            if (params.offset === 0) return ok([message(1, '-Анна 1970-01-07\n--Борис 2000-01-07'), message(2, '/gedcom')]);
            stop.abort();
            return ok([]);
        }
        seen.push([method, params]);
        if (method === 'editMessageMedia') {
            assert.ok(params instanceof FormData);
            assert.equal(params.get('chat_id'), '55');
            assert.equal(JSON.parse(params.get('media')).media, 'attach://file');
            const file = params.get('file');
            assert.match(file.name, /\.ged$/);
            exported = await file.text();
        }
        return ok({ message_id: method === 'sendDocument' ? 89 : 88 });
    });
    assert.equal(typeof exported, 'string', JSON.stringify(seen));
    assert.match(exported, /0 HEAD/);
    assert.match(exported, /Анна/);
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
        id: String(update_id), data, from: { id: user, is_bot: false }, message: { message_id,
            text: requests.filter(([method, p]) => method === 'sendMessage' && p.text.endsWith('Принять приглашение?'))[message_id === 83 ? 1 : 0]?.[1].text,
            chat: { id: 11, type: 'private' } },
    } });
    await run([join(1, -77), post(2, -77, 'blocked post'), post(3, -77, '/')]);
    assert.deepEqual(requests, []);
    assert.equal((await s.cursor()).groups['-77'].status, 'pending');
    const start = message(4, '/start');
    start.message.chat.id = 11;
    await run([start, post(6, -88, '/')]);
    const prompts = requests.filter(([method, params]) => method === 'sendMessage' && params.text.endsWith('Принять приглашение?')).map(([, params]) => params);
    assert.deepEqual(prompts.map(p => p.chat_id), [11, 11]);
    assert.equal(prompts[0].text,
        'Пользователь\n19 @wb_inviter\nпригласил бота\n22 @test_bot\nв группу\n-77 Test group\n\nПринять приглашение?');
    assert.equal(prompts[1].text, 'Бот\n22 @test_bot\nв группе\n-88 Fetched group\n\nПринять приглашение?');
    const [[yes]] = prompts[0].reply_markup.inline_keyboard;
    const [[, no]] = prompts[1].reply_markup.inline_keyboard;
    await run([tap(7, yes.callback_data, 81, 99), tap(8, yes.callback_data, 999), post(9, -77, '/'),
        tap(10, yes.callback_data, 81), tap(11, no.callback_data, 83), tap(12, yes.callback_data, 81)]);
    await run([post(13, -77, '/'), post(14, -88, 'blocked after denial'), post(15, -88, '/')]);
    const groupReplies = requests.filter(([method, p]) => method === 'sendMessage' && p.chat_id < 0);
    assert.deepEqual(groupReplies.map(([, p]) => p.chat_id), [-77, -77]);
    assert.match(groupReplies[0][1].text, /Отправьте событие/);
    assert.equal(groupReplies[0][1].text, groupReplies[1][1].text);
    assert.ok(requests.some(([method, p]) => method === 'leaveChat' && p.chat_id === -88));
    assert.equal(requests.filter(([method, params]) => method === 'answerCallbackQuery' && params.text).length, 5);
    assert.deepEqual(requests.filter(([method]) => method === 'editMessageText').map(([, params]) => params),
        [81, 83].map((message_id, i) => ({ chat_id: 11, message_id, text: `${prompts[i].text}\n\n${i ? 'Нет' : 'Да'}`,
            reply_markup: { inline_keyboard: [] } })));
    assert.equal((await s.cursor()).groups['-88'].status, 'denied');
    await run([join(16, -77), join(17, -88), tap(18, yes.callback_data, 81), post(19, -77, '/'), post(20, -88, '/')]);
    assert.equal(requests.filter(([method, params]) => method === 'sendMessage' && params.chat_id < 0).length, 2);
    const pending = (await s.cursor()).groups;
    assert.equal(pending['-77'].status, 'pending');
    assert.equal(pending['-88'].status, 'pending');
    assert.notEqual(pending['-77'].messageId, 81);
    const joins = s.logs.filter(line => line.startsWith('WB Chat: group joined '))
        .map(line => JSON.parse(line.slice('WB Chat: group joined '.length)));
    assert.deepEqual(joins.map(event => [event.update_id, event.chat_id]), [[1, -77], [16, -77], [17, -88]]);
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
