import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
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
    const cursorFile = join(dir, 'updates.json');
    const logs = [];
    const log = { log: text => logs.push(text), warn: text => logs.push(text) };
    return { logs, cursor: async () => JSON.parse(await readFile(cursorFile, 'utf8')),
        seed: state => writeFile(cursorFile, JSON.stringify(state)), run(handler, { botId = 22, wait } = {}) {
        const stop = new AbortController();
        return runBot({ token, signal: stop.signal, cursorFile, wait, log, async fetchApi(url, options) {
            const base = 'https://chat.wb.ru/v3/api/bottest%3Asecret/';
            assert.ok(url.startsWith(base));
            assert.equal(options.method, 'POST');
            assert.equal(options.headers['Content-Type'], 'application/json');
            const method = url.slice(base.length);
            return method === 'getMe' ? ok({ id: botId, is_bot: true, username: 'test_bot', first_name: token,
                can_join_groups: true, can_read_all_group_messages: false, pages_key: 'private-field' })
                : handler(method, JSON.parse(options.body), stop);
        } });
    } };
}

test('only standalone human slash and start get help; resumes the saved bot cursor', async t => {
    const s = await setup(t);
    const requests = [];
    await s.run((method, body, stop) => {
        requests.push([method, body]);
        if (method === 'sendMessage') return ok({ message_id: 88 });
        const command = message(3, '/');
        Object.assign(command.message, { message_thread_id: 9, reply_to_message: { message_id: 31, text: 'private' } });
        if (body.offset === 0) return ok([message(6, '/', true), command, message(4, '/start'),
            message(5, '/ foo'), { update_id: 7, edited_message: message(7, '/').message }]);
        stop.abort();
        return ok([]);
    });
    assert.deepEqual(requests, [
        ['getUpdates', { offset: 0, timeout: 30, allowed_updates: allowedUpdates }],
        ['sendMessage', { chat_id: 55, message_thread_id: 9, text: 'help' }],
        ['sendMessage', { chat_id: 55, text: 'help' }],
        ['getUpdates', { offset: 8, timeout: 30, allowed_updates: allowedUpdates }],
    ]);
    assert.deepEqual(await s.cursor(), { botId: 22, offset: 8 });
    assert.deepEqual(JSON.parse(s.logs[0].slice('WB Chat: getMe '.length)), {
        id: 22, username: 'test_bot', first_name: '[redacted]', is_bot: true,
        can_join_groups: true, can_read_all_group_messages: false,
    });
    for (const botId of [22, 23]) {
        let request;
        await s.run((method, body, stop) => { request = [method, body.offset]; stop.abort(); return ok([]); }, { botId });
        assert.deepEqual(request, ['getUpdates', botId === 22 ? 8 : 0]);
    }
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
    await run([privateStart(12, 3)], 23);
    assert.deepEqual(await s.cursor(), { botId: 23, offset: 4, ownerId: 12 });
    const unsetOwnerLog = 'WB Chat: polling started; ownerId: не задан. Чтобы назначить себя владельцем, отправьте боту /start в личке';
    assert.deepEqual(s.logs.filter(line => line.startsWith('WB Chat: polling started')), [
        unsetOwnerLog, 'WB Chat: polling started; ownerId: 11', unsetOwnerLog,
    ]);
});

test('a temporary send error does not advance the cursor; 429 respects retry_after', async t => {
    const s = await setup(t);
    let attempts = 0;
    const waits = [];
    await s.run((method, body, stop) => {
        if (method === 'sendMessage') return ++attempts === 1 ? error(429, { retry_after: 2 }) : ok({ message_id: 88 });
        if (body.offset === 0) return ok([message(3, '/other'), message(4, '/')]);
        stop.abort();
        return ok([]);
    }, { wait: async ms => waits.push([ms, await s.cursor()]) });
    assert.deepEqual(waits, [[2000, { botId: 22, offset: 4 }]]);
    assert.deepEqual(await s.cursor(), { botId: 22, offset: 5 });
    assert.equal(attempts, 2);
    assert.doesNotMatch(s.logs.join('\n'), /test:secret/);
});

test('jubilee preview renders the VK calculation in the same thread without saving an event', async t => {
    const s = await setup(t);
    await s.seed({ botId: 22, offset: 0, groups: { '-77': { status: 'approved' } } });
    const input = 'Имя 1963-09-27 12:30 (Пермь)';
    const vk = execFileSync(process.execPath, ['lunarreturns.js', 'test', input], {
        cwd: new URL('../', import.meta.url), env: { ...process.env, LR_DB: ':memory:' }, encoding: 'utf8',
    }).split('\n---\n')[1].trimEnd();
    const replies = [];
    await s.run((method, params, stop) => {
        if (method === 'sendMessage') { replies.push(params); return ok({ message_id: 88 }); }
        if (params.offset > 0) { stop.abort(); return ok([]); }
        const groupMessage = (...args) => {
            const update = message(...args);
            update.message.chat = { id: -77, type: 'supergroup' };
            return update;
        };
        const update = groupMessage(3, '/jubilee ' + input);
        update.message.message_thread_id = 9;
        return ok([update, message(4, input), message(5, '/jubilee'), message(6, '/jubilee Имя 2000-13-01'),
            message(7, '/jubilee Имя * 2000-01-07'), message(8, '/jubilee ' + input, true),
            message(9, '/jubilee ' + input + '\nАнна 2000-01-07')]);
    });
    assert.deepEqual(replies[0], { chat_id: -77, message_thread_id: 9, text: vk });
    assert.equal(replies.length, 5);
    assert.match(replies[1].text, /^Укажите имя и дату/);
    assert.match(replies[2].text, /некорректная дата/);
    assert.match(replies[3].text, /^Укажите имя и дату/);
    assert.match(replies[4].text, /^Укажите имя и дату/);
    assert.deepEqual(await s.cursor(), { botId: 22, offset: 10, groups: { '-77': { status: 'approved' } } });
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
            text: requests.filter(([method, p]) => method === 'sendMessage' && p.reply_markup)[message_id === 83 ? 1 : 0]?.[1].text,
            chat: { id: 11, type: 'private' } },
    } });
    await run([join(1, -77), post(2, -77, 'blocked post'), post(3, -77, '/')]);
    assert.deepEqual(requests, []);
    assert.equal((await s.cursor()).groups['-77'].status, 'pending');
    const start = message(4, '/start');
    start.message.chat.id = 11;
    await run([start, post(6, -88, '/')]);
    const prompts = requests.filter(([, params]) => params.reply_markup).map(([, params]) => params);
    assert.deepEqual(prompts.map(p => p.chat_id), [11, 11]);
    assert.equal(prompts[0].text,
        'Пользователь\n19 @wb_inviter\nпригласил бота\n22 @test_bot\nв группу\n-77 Test group\n\nПринять приглашение?');
    assert.equal(prompts[1].text, 'Бот\n22 @test_bot\nв группе\n-88 Fetched group\n\nПринять приглашение?');
    const [[yes]] = prompts[0].reply_markup.inline_keyboard;
    const [[, no]] = prompts[1].reply_markup.inline_keyboard;
    await run([tap(7, yes.callback_data, 81, 99), tap(8, yes.callback_data, 999), post(9, -77, '/'),
        tap(10, yes.callback_data, 81), tap(11, no.callback_data, 83), tap(12, yes.callback_data, 81)]);
    await run([post(13, -77, '/'), post(14, -88, 'blocked after denial'), post(15, -88, '/')]);
    assert.deepEqual(requests.filter(([method, p]) => method === 'sendMessage' && p.chat_id < 0),
        Array.from({ length: 2 }, () => ['sendMessage', { chat_id: -77, text: 'help' }]));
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
        return ok([message(3, '/other'), post]);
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
