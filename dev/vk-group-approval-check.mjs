import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createStore } from '../vk/lib/sqlite.js';

test('VK preserves existing groups and gates new groups, replay and daily delivery', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'lr-vk-groups-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'vk.db');
    const store = createStore(file);
    const old = 2000000050, fresh = 2000000051, denied = 2000000052, owner = 42, community = 99;
    store.qr('INSERT INTO settings(chat) VALUES (?)', old);
    store.close();
    const base = new DatabaseSync(file);
    base.exec(`DROP TABLE lr_group_access;
        CREATE TABLE group_access(peer INTEGER PRIMARY KEY, status TEXT NOT NULL, inviter_id INTEGER, prompt_cmid INTEGER);
        INSERT INTO group_access(peer,status) VALUES (${old},'approved');`);
    base.close();
    const requests = [];
    const warnings = t.mock.method(console, 'warn', () => {});
    const logs = t.mock.method(console, 'log', () => {});
    let nextPrompt = 8;
    let welcomed = false;
    const promptText = new Map();
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const method = String(url).split('/').at(-1);
        const params = Object.fromEntries(new URLSearchParams(options.body));
        delete params.access_token;
        requests.push([method, params]);
        if (method === 'messages.getConversationsById') return params.peer_ids === String(denied)
            ? Response.json({ error: { error_code: 15, error_msg: 'denied' } })
            : Response.json({ response: welcomed
                ? { count: 1, items: [{ chat_settings: { title: 'New VK chat' } }] } : { count: 0, items: [] } });
        if (method === 'users.get') return Response.json({ response: [{ id: Number(params.user_ids), screen_name: 'vk_inviter' }] });
        if (method === 'messages.removeChatUser') return Response.json({ error: { error_code: 15, error_msg: 'denied' } });
        if (method === 'messages.send' && params.peer_ids === String(fresh)) {
            welcomed = true;
            return Response.json({ response: [{ peer_id: fresh, message_id: 0, conversation_message_id: 16 }] });
        }
        if (method === 'messages.send' && params.peer_ids) {
            promptText.set(String(nextPrompt), params.message);
            return Response.json({ response: [{ peer_id: Number(params.peer_ids), conversation_message_id: nextPrompt++ }] });
        }
        if (method === 'messages.getByConversationMessageId') return Response.json({ response: { items: [
            { text: promptText.get(params.conversation_message_ids) },
        ] } });
        return Response.json({ response: 1 });
    });
    const previous = process.env.LR_DB;
    process.env.LR_DB = file;
    t.after(() => { if (previous === undefined) delete process.env.LR_DB; else process.env.LR_DB = previous; });
    const { default: { __test: bot } } = await import('../lunarreturns.js');
    const router = bot.enableGroupApprovalForTest(owner, community);
    const update = (type, payload) => router.longPoll({ group_id: community, type, object: payload }, community);
    const message = (peer_id, text, extra = {}) => update('message_new', { peer_id, from_id: 11, text, ...extra });
    const tap = (peer, approved, user_id = owner, cmid = 8) => update('message_event', { peer_id: owner, user_id,
        event_id: 'tap', conversation_message_id: cmid, payload: { c: 'group:approve', peer, approved } });
    await message(old, '/today');
    await message(old, '', { conversation_message_id: 12, attachments: [{ type: 'doc', doc: { ext: 'txt' } }] });
    assert.ok(logs.mock.calls.some(({ arguments: args }) => args[0] === 'VK: attachment received' && args[1] === JSON.stringify({
        peer: old, cmid: 12, types: ['doc'], documents: [{ ext: 'txt', hasUrl: false }], import: null,
    })));
    await message(fresh, '', { action: { type: 'chat_invite_user', member_id: -community } });
    await message(fresh, '/today');
    assert.equal(requests.find(([, p]) => p.peer_ids === String(owner))[1].message,
        'Пользователь\n11 @vk_inviter\nпригласил бота\n99 @club99\nв группу\n2000000051\n\nПринять приглашение?');
    await tap(fresh, true, 11);
    await tap(fresh, true, owner, 9);
    await message(fresh, '/today');
    assert.ok(!requests.some(([method, p]) => method === 'messages.send'
        && (p.peer_id === String(fresh) || p.peer_ids === String(fresh))));
    await tap(fresh, true);
    assert.ok(logs.mock.calls.some(({ arguments: args }) => args[0] === 'кнопка: ' + JSON.stringify({
        platform: 'vk', chat: owner, message_id: 8, callback: 'tap', payload: { c: 'group:approve', peer: fresh, approved: true },
    })));
    const welcome = requests.findIndex(([m, p]) => m === 'messages.send' && p.peer_ids === String(fresh)
        && p.message.startsWith('Отправьте событие'));
    assert.ok(welcome >= 0);
    assert.ok(!requests.slice(welcome + 1).some(([method, p]) => method === 'messages.getConversationsById'
        && p.peer_ids === String(fresh)));
    assert.ok(!warnings.mock.calls.some(({ arguments: args }) => args[0].includes('welcome not confirmed')));
    await message(fresh, '/today');
    assert.equal(requests.filter(([m, p]) => m === 'messages.send' && p.peer_id === String(fresh)).length, 1);
    await message(fresh, '', { action: { type: 'chat_invite_user', member_id: 123 } });
    assert.equal(bot.q1('SELECT status FROM lr_group_access WHERE chat_id=?', fresh).status, 'approved');
    await message(fresh, '', { action: { type: 'chat_invite_user', member_id: -community }, from_id: 12 });
    assert.deepEqual({ ...bot.q1('SELECT status, inviter_id, message_id AS prompt_cmid FROM lr_group_access WHERE chat_id=?', fresh) },
        { status: 'pending', inviter_id: 12, prompt_cmid: 9 });
    await tap(fresh, true);
    await message(fresh, '/today');
    assert.equal(requests.filter(([m, p]) => m === 'messages.send' && p.peer_id === String(fresh)).length, 2);
    await tap(fresh, true, owner, 9);
    await message(denied, '/today');
    await tap(denied, false, owner, 10);
    await message(denied, '/today');
    await router.catchUp({ peer_id: denied, text: '/today', from_id: 11 }, denied);
    bot.qr('INSERT INTO settings(chat) VALUES (?)', denied);
    bot.setReplDate([2026, 12, 21], 9);
    await bot.dailyCheck();
    assert.ok(!requests.some(([m, p]) => m === 'messages.send' && p.peer_id === String(denied)));
    assert.ok(requests.some(([m, p]) => m === 'messages.removeChatUser' && p.chat_id === '52' && p.member_id === '-99'));
    assert.deepEqual(requests.filter(([m, p]) => m === 'messages.getConversationsById' && p.peer_ids === String(fresh))
        .map(([, p]) => p.group_id), [undefined, undefined]);
    assert.match(promptText.get('9'), /2000000051 New VK chat/);
    assert.match(promptText.get('10'), /2000000052\n\nПринять приглашение\?/);
    assert.ok(!requests.some(([method]) => ['messages.getHistory', 'messages.getInviteLink'].includes(method)));
    assert.ok(warnings.mock.calls.some(({ arguments: args }) => args[0] ===
        `VK group approval: messages.getConversationsById ${denied}: 15`));
    assert.deepEqual(requests.filter(([m]) => m === 'messages.edit').map(([, p]) => [p.conversation_message_id, p.message, JSON.parse(p.keyboard)]),
        ['8', '9', '10'].map(cmid => [cmid, `${promptText.get(cmid)}\n\n${cmid === '10' ? 'Нет' : 'Да'}`, { inline: true, buttons: [] }]));
    assert.ok(requests.filter(([m]) => m === 'messages.sendMessageEventAnswer').every(([, p]) => JSON.parse(p.event_data).text));
    assert.deepEqual(bot.qa('SELECT status FROM lr_group_access ORDER BY chat_id').map(r => r.status), ['approved', 'approved', 'denied']);
    assert.equal(bot.q1("SELECT 1 FROM sqlite_schema WHERE name='group_access'"), undefined);
});
