import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { createStore } from '../vk/lib/sqlite.js';
import { createVoiceLibrary, encodeOgg, publicLookup } from '../vk/lib/vk_notify.js';
import { createUpdateRouter } from '../vk/updates.js';

const owner = 42;
const fileUrl = 'https://cs1.userapi.com/greeting.mp3';
const uploadUrl = 'https://pu.vk.com/upload';
const document = (url = fileUrl, ext = 'mp3') => ({ type: 'doc', doc: { id: 100, owner_id: owner, url, ext } });

function setup(t, opts = {}) {
    const store = createStore(':memory:');
    t.after(() => store.close());
    const { q1, qr } = store;
    const sent = [], calls = [];
    const vkApi = async (method, params) => {
        calls.push([method, params]);
        if (method === 'messages.delete') return [{ peer_id: params.peer_id, conversation_message_id: params.conversation_message_ids,
            ...((typeof opts.deleteError === 'function' ? opts.deleteError(params.conversation_message_ids) : opts.deleteError)
                ? { error: { code: 15 } } : { response: 1 }) }];
        if (method === 'messages.getByConversationMessageId') return opts.lookup?.(params);
        if (method === 'docs.getMessagesUploadServer') return { upload_url: opts.uploadServer?.(params) ?? uploadUrl };
        if (method === 'docs.save') return opts.save ?? { audio_message: { owner_id: -99, id: 3, access_key: 'key' } };
        return 1;
    };
    const messagesSend = async (...params) => {
        sent.push(params);
        if (params[6]) return [{ peer_id: params[0], conversation_message_id: 60 }];
    };
    const voiceLibrary = createVoiceLibrary({ qa: store.qa, q1, qr, vkApi, messagesSend,
        answerEvent: async () => {},
        fetchMedia: async (url, options) => {
            calls.push(['fetch', String(url)]);
            assert.equal(options.redirect, 'manual');
            return opts.download?.(options.signal) ?? new Response('input audio');
        },
        fetchUpload: async (url, options) => {
            calls.push(['fetch', url]);
            assert.equal(new URL(url).origin + new URL(url).pathname, uploadUrl);
            assert.equal(options.method, 'POST');
            const file = options.body.get('file');
            assert.equal(file.name, 'greeting.ogg');
            assert.equal(file.type, 'audio/ogg');
            assert.equal(await file.text(), 'OggS');
            return opts.upload?.(options.signal, url) ?? Response.json({ file: 'upload-ticket' });
        },
        encode: async (input, output, signal) => {
            const bytes = await readFile(input);
            calls.push(['encode', bytes.length > 100 ? bytes.length : bytes.toString()]);
            if (opts.encodeError === true || opts.encodeError?.(bytes)) throw new Error('ffmpeg');
            await opts.encodeWork?.(signal);
            await writeFile(output, 'OggS');
        },
        queueSend: async params => {
            calls.push(['messages.send', params]);
            if (params.forward) return 40;
            return opts.send ?? [{ peer_id: params.peer_ids, message_id: 40,
                conversation_message_id: 49 + calls.filter(c => c[0] === 'messages.send').length }];
        },
    });
    let tail = Promise.resolve();
    const router = createUpdateRouter({ ownerId: owner, groupId: 99, voiceLibrary, unpay: value => value && JSON.parse(value),
        resolveReply: (_peer, reply) => reply ? opts.person : null, personRows: () => opts.person ? [opts.person] : [],
        pkey: row => `${row.n} ${row.d}`, todayMessages: () => ({ anniversaries: opts.anniversaries ?? [], summary: 'Сейчас' }),
        splitText: text => [text], messagesSend,
    }, (_, fn, _trace, urgent) => {
        if (urgent) return fn();
        const next = tail.then(fn);
        tail = next.catch(() => {});
        return next;
    });
    const event = (payload, user_id = owner, conversation_message_id = 4, peer_id = owner) => ({
        peer_id, user_id, conversation_message_id, event_id: 'evt', payload });
    return { sent, calls, rows: () => store.qa('SELECT source_key, source_peer, source_cmid FROM voice_greetings ORDER BY rowid'),
        metadata: () => store.qa('SELECT person_key, media_kind, sent_count FROM voice_greetings ORDER BY rowid').map(row => ({ ...row })),
        seed: (key, peer, cmid, anchor = null) => qr('INSERT INTO voice_greetings(source_key, source_peer, source_cmid, anchor_cmid) VALUES(?,?,?,?)', key, peer, cmid, anchor),
        catchUp: () => router.catchUp({ text: '/today' }, owner),
        offer: (attachments, peer = owner, from = owner, extra = {}) => router.direct('message_new', {
            peer_id: peer, from_id: from, id: 1, conversation_message_id: 2, attachments, ...extra }),
        tap: (prompt, index = 0, user = owner, peer = owner) => router.longPoll({ type: 'message_event',
            object: event(JSON.parse(prompt[4]).buttons[0][index].action.payload, user, 4, peer) }),
        tapAudioDelete: (button, cmid, user = owner, peer = owner) => router.longPoll({ type: 'message_event',
            object: event(button.action.payload, user, cmid, peer) }),
        cancel: (user = owner, cmid = 4) => {
            const progress = calls.find(([method, params]) => method === 'messages.edit' && params.message.startsWith('⏳'))[1];
            const button = JSON.parse(progress.keyboard).buttons[0][0];
            assert.equal(button.color, 'secondary');
            assert.equal(button.action.label, '❌');
            return router.longPoll({ type: 'message_event', object: event(button.action.payload, user, cmid) });
        },
    };
}

test('today no longer touches saved circles even on an anniversary', async t => {
    const s = setup(t, { anniversaries: ['Юбилей'] });
    s.seed('video_message:42:7', owner, 7);
    s.seed('video_message:42:8', owner, 8);
    s.seed('audio_message:42:9', owner, 9);
    s.seed('video_message:43:10', 43, 10);
    await s.offer([], owner, owner, { text: '/today@LunarReturnsBot' });
    assert.deepEqual(s.sent, [[owner, 'Юбилей'], [owner, 'Сейчас']]);
    await s.catchUp();
    assert.deepEqual(s.calls, []);
    assert.deepEqual(s.rows().map(row => row.source_cmid), [7, 8, 9, 10]);
});

test('today without anniversaries does not look up circles; owner ls checks saved messages', async t => {
    const s = setup(t, { lookup: ({ conversation_message_ids: ids }) => ({ items: [
        { conversation_message_id: 7 }, { conversation_message_id: 10, deleted: true },
    ].filter(msg => ids.split(',').includes(String(msg.conversation_message_id))) }) });
    await s.offer([], owner, owner, { text: '/ls' });
    assert.deepEqual(s.sent, [[owner, 'Медиатека пуста.', 1, 2]]);
    s.seed('video_message:42:7', owner, 7);
    s.seed('audio_message:42:9', owner, 9);
    s.seed('doc:42:100:archive:0', owner, 10);
    s.seed('video_message:43:11', 43, 11);
    await s.offer([], owner, owner, { text: '/today' });
    await s.offer([], 2000000001, 43, { text: '/ls' });
    assert.deepEqual(s.calls, []);
    await s.offer([], owner, owner, { text: '/ls@LunarReturnsBot' });
    assert.deepEqual(s.sent.slice(1), [[owner, 'Сейчас'], [owner,
        'Поздравления в медиатеке:\n1. #Видеозапись7', 1, 2]]);
    assert.deepEqual(s.calls, [['messages.getByConversationMessageId', { peer_id: owner, conversation_message_ids: '7,9,10' }]]);
    assert.deepEqual(s.rows().map(r => r.source_cmid), [7, 11]);
    await s.offer([], owner, owner, { text: '/ls' });
    assert.deepEqual(s.calls.at(-1), ['messages.getByConversationMessageId', { peer_id: owner, conversation_message_ids: '7' }]);
    assert.match(s.sent.at(-1)[1], /#Видеозапись7$/);
});

test('ls with an anchor forwards only the matching original in the current private chat', async t => {
    const log = t.mock.method(console, 'log', () => {});
    const response = { count: 1, items: [{ conversation_message_id: 4248, deleted: 0, is_hidden: false,
        attachments: [{ type: 'audio_message', audio_message: { link_ogg: 'https://cdn.example/sample.ogg' } }] }] };
    const s = setup(t, { lookup: ({ conversation_message_ids: id }) => id === '4248' ? response : { items: [] } });
    s.seed('doc:42:100', owner, 4248);
    s.seed('doc:42:101', owner, 4249);
    s.seed('doc:43:100', 43, 4250);
    await s.offer([], 2000000001, owner, { text: '/ls #Аудиофайл4248' });
    assert.deepEqual(s.calls, []);
    await s.offer([], owner, owner, { text: '/ls #Аудиофайл4250' });
    assert.deepEqual(s.calls, []);
    assert.match(s.sent.at(-1)[1], /не найдена/);
    await s.offer([], owner, owner, { text: '/ls #Звукозапись4248' });
    assert.ok(!s.calls.some(([method]) => method === 'messages.send'));
    await s.offer([], owner, owner, { text: '/ls #Аудиофайл4249' });
    assert.deepEqual(s.rows().map(row => row.source_cmid), [4248, 4250]);
    const before = s.sent.length;
    await s.offer([], owner, owner, { text: '/ls@LunarReturnsBot #АУДИОФАЙЛ4248' });
    assert.equal(s.sent.length, before);
    const [method, params] = s.calls.at(-1);
    assert.equal(method, 'messages.send');
    assert.equal(params.peer_id, owner);
    assert.deepEqual(params.forward, { peer_id: owner, conversation_message_ids: [4248] });
    assert.doesNotMatch(JSON.stringify(log.mock.calls.map(c => c.arguments)), /ls lookup response|cdn\.example\/sample\.ogg/);
});

test('rm with an anchor deletes the original and saved reply only in the current private chat', async t => {
    const s = setup(t);
    s.seed('doc:42:100', owner, 4278, 4279);
    s.seed('doc:43:100', 43, 4278);
    await s.offer([], 2000000001, owner, { text: '/rm #Аудиофайл4278' });
    assert.deepEqual(s.sent, []);
    await s.offer([], owner, owner, { text: '/rm #Звукозапись4278' });
    assert.equal(s.rows().length, 2);
    await s.offer([], owner, owner, { text: '/rm #Аудиофайл4278' });
    assert.equal(s.sent.at(-1)[1], 'Запись удалена из медиатеки.');
    await s.offer([], owner, owner, { text: '/ls #Аудиофайл4278' });
    assert.match(s.sent.at(-1)[1], /не найдена/);
    assert.deepEqual(s.rows().map(row => row.source_peer), [43]);
    assert.deepEqual(s.calls, [4278, 4279].map(id => ['messages.delete', {
        peer_id: owner, conversation_message_ids: id, delete_for_all: 1,
    }]));
});

test('rm star deletes each saved original once and reports VK refusals without touching other chats', async t => {
    const s = setup(t, { deleteError: id => id === 10 || id === 20 });
    s.seed('doc:42:10', owner, 10, 20);
    s.seed('audio_message:42:10', owner, 10);
    s.seed('video_message:42:11', owner, 11, 21);
    s.seed('doc:42:12', owner, 0);
    s.seed('doc:43:10', 43, 10, 20);
    await s.offer([], 2000000001, owner, { text: '/rm *' });
    assert.deepEqual(s.calls, []);
    await s.offer([], owner, owner, { text: '/rm@LunarReturnsBot *' });
    assert.deepEqual(s.calls, [10, 20, 21].map(id => ['messages.delete', {
        peer_id: owner, conversation_message_ids: id, delete_for_all: 1,
    }]));
    assert.deepEqual(s.rows().map(r => [r.source_peer, r.source_cmid]), [[43, 10]]);
    assert.match(s.sent.at(-1)[1], /Удалено записей из медиатеки: 4.*исходных сообщений: 1.*реплик с хештегом: 1/);
});

test('reply cross attempts both deletions and clears SQLite even when VK refuses', async t => {
    for (const deleteError of [false, true]) {
        const s = setup(t, { deleteError, lookup: () => ({ items: [{ peer_id: owner, conversation_message_id: 60,
            reply_message: { peer_id: owner, conversation_message_id: 50 } }] }) });
        await s.offer([document()]);
        await s.tap(s.sent[0]);
        s.seed('doc:43:100', 43, 50);
        const send = s.calls.find(([method]) => method === 'messages.send')[1];
        assert.equal(send.keyboard, undefined);
        assert.ok(!s.calls.some(([method, params]) => method === 'messages.edit' && params.conversation_message_id === 50));
        const [peer, text, , quoted, keyboard, , withCmid] = s.sent.at(-1);
        assert.deepEqual([peer, text, quoted, withCmid], [owner, '#Аудиофайл50', 50, true]);
        const button = JSON.parse(keyboard).buttons[0][0];
        assert.equal(button.action.label, '❌');
        assert.equal(button.color, 'secondary');
        await s.tapAudioDelete(button, 60, 43);
        await s.tapAudioDelete(button, 60, owner, 2000000001);
        await s.tapAudioDelete(button, 49);
        assert.ok(!s.calls.some(([method]) => method === 'messages.delete'));
        await s.tapAudioDelete(button, 60);
        assert.deepEqual(s.calls.filter(([method]) => method === 'messages.delete').map(([, params]) => params),
            [50, 60].map(cmid => ({ peer_id: owner, conversation_message_ids: cmid, delete_for_all: 1 })));
        assert.deepEqual(s.rows().map(r => r.source_peer), [43]);
    }
});

test('delete button refuses a quote that does not match the saved audio', async t => {
    const s = setup(t, { lookup: () => ({ items: [{ peer_id: owner, conversation_message_id: 60,
        reply_message: { peer_id: owner, conversation_message_id: 51 } }] }) });
    await s.offer([document()]);
    await s.tap(s.sent[0]);
    const [button] = JSON.parse(s.sent.at(-1)[4]).buttons[0];
    await s.tapAudioDelete(button, 60);
    assert.ok(!s.calls.some(([method]) => method === 'messages.delete'));
    assert.equal(s.rows()[0].source_cmid, 50);
});

test('ls batches checks and does not mark messages missing when the API fails', async t => {
    const s = setup(t, { lookup: ({ conversation_message_ids: ids }) => {
        if (ids === '51') throw new Error('VK unavailable');
        return { items: ids.split(',').map(id => ({ conversation_message_id: Number(id) })) };
    } });
    for (let i = 1; i <= 51; i++) s.seed(`audio_message:42:${i}`, owner, i);
    await s.offer([], owner, owner, { text: '/ls' });
    assert.deepEqual(s.calls.map(([, params]) => params.conversation_message_ids.split(',').length), [50, 1]);
    assert.match(s.sent[0][1], /#Звукозапись50\n51\. #Звукозапись51 \(не удалось проверить\)$/);
    assert.equal(s.rows().length, 51);
});

test('a native voice saves the incoming CMID without fetching, encoding or re-sending', async t => {
    const s = setup(t);
    const voice = { type: 'audio_message', audio_message: { owner_id: owner, id: 9 } };
    await s.offer([voice]);
    assert.match(s.sent[0][1], /в других чатах ВК/);
    assert.equal(s.calls.length, 0);
    await s.tap(s.sent[0], 0, 11);
    await s.tap(s.sent[0], 0, owner, 2000000001);
    assert.deepEqual(s.rows(), []);
    await s.tap(s.sent[0]);
    await s.tap(s.sent[0]);
    await s.offer([voice]);
    assert.equal(s.sent.at(-1)[1], '#Звукозапись2');
    assert.equal(s.calls.at(-1)[1].message, '#Звукозапись2');
    assert.deepEqual(s.rows().map(r => ({ ...r })), [{ source_key: 'audio_message:42:9', source_peer: 42, source_cmid: 2 }]);
    assert.deepEqual(s.calls.map(c => c[0]), ['messages.edit']);
});

test('native video messages are saved by incoming CMID without downloading or transcoding', async t => {
    const s = setup(t);
    const media = { owner_id: owner, id: 10 };
    const video = { type: 'video_message', video_message: media };
    await s.offer([video], 2000000001);
    assert.deepEqual(s.sent, []);
    await s.offer([video]);
    assert.match(s.sent[0][1], /Видеозапись/);
    await s.tap(s.sent[0], 1);
    assert.deepEqual(s.rows(), []);
    await s.offer([video]);
    await s.tap(s.sent[1]);
    assert.deepEqual(s.rows().map(r => ({ ...r })), [{ source_key: 'video_message:42:10', source_peer: 42, source_cmid: 2 }]);
    assert.deepEqual(s.calls.map(c => c[0]), ['messages.delete', 'messages.edit']);
    assert.equal(s.calls.at(-1)[1].message, '#Видеозапись2');
});

test('native media confirmation keeps the original quote and its cross removes the entry', async t => {
    for (const [type, tag] of [['audio_message', 'Звукозапись'], ['video_message', 'Видеозапись'],
        ['video', 'Видеофайл'], ['photo', 'Фотофайл']]) {
        const s = setup(t, { lookup: () => ({ items: [{ peer_id: owner, conversation_message_id: 4,
            reply_message: { conversation_message_id: 2 } }] }) });
        await s.offer([{ type, [type]: { id: 9, owner_id: owner } }]);
        await s.tap(s.sent[0]);
        const [method, params] = s.calls.at(-1);
        assert.equal(method, 'messages.edit');
        assert.equal(params.conversation_message_id, 4);
        assert.equal(params.keep_forward_messages, 1);
        assert.equal(params.message, `#${tag}2`);
        assert.equal(s.sent.length, 1);
        const [button] = JSON.parse(params.keyboard).buttons[0];
        assert.equal(button.color, 'secondary');
        await s.tapAudioDelete(button, 4);
        assert.deepEqual(s.rows(), []);
        assert.deepEqual(s.calls.filter(([method]) => method === 'messages.delete').map(([, params]) => params.conversation_message_ids), [4]);
    }
});

test('multiple files in one message use one files anchor and one saved original', async t => {
    const s = setup(t, { lookup: () => ({ items: [{ peer_id: owner, conversation_message_id: 4,
        reply_message: { conversation_message_id: 2 } }] }) });
    await s.offer([document(), { type: 'photo', photo: { id: 9, owner_id: owner } }]);
    assert.equal(s.sent.length, 1);
    await s.tap(s.sent[0]);
    const reply = s.calls.at(-1)[1];
    assert.equal(reply.message, '#Файлы2');
    assert.deepEqual(s.metadata(), [{ media_kind: 'files', person_key: '', sent_count: 0 }]);
    assert.ok(!s.calls.some(([method]) => method === 'encode'));
    const [button] = JSON.parse(reply.keyboard).buttons[0];
    await s.tapAudioDelete(button, 4);
    assert.deepEqual(s.rows(), []);
    assert.deepEqual(s.calls.filter(([method]) => method === 'messages.delete').map(([, params]) => params.conversation_message_ids), [4]);
});

test('only the owner can add common greetings and refusal does not download', async t => {
    const s = setup(t);
    await s.offer([document()], 43, 43);
    await s.offer([document()], 2000000001);
    await s.offer([document()], owner, owner, { out: 1 });
    await s.offer([document(fileUrl, 'pdf')]);
    assert.deepEqual(s.sent, []);
    await s.offer([{ type: 'audio', audio: { id: 7 } }]);
    assert.match(s.sent[0][1], /пришлите его аудиофайлом/);
    await s.offer([document()]);
    await s.tap(s.sent[1], 1);
    await s.tap(s.sent[1]);
    assert.deepEqual(s.rows(), []);
    assert.deepEqual(s.calls.map(c => c[0]), ['messages.delete']);
});

test('personal greetings bind to a bot jubilee in the sender own dialog; media files get typed anchors', async t => {
    const person = { n: 'Анна', d: '2000-01-07' };
    const s = setup(t, { person, lookup: () => ({ items: [3, 5, 50, 51].map(conversation_message_id => ({ conversation_message_id })) }) });
    const reply = { from_id: -99, text: 'Анна 2000-01-07\n#2000г test' };
    const photo = { type: 'photo', photo: { id: 88, owner_id: 43 } };
    const video = document(fileUrl, 'mp4');
    video.doc.id = 101;
    await s.offer([photo], 43, 43, { reply_message: { ...reply, from_id: 43 } });
    await s.offer([photo], 2000000001, 43, { reply_message: reply });
    assert.deepEqual(s.sent, []);
    for (const [i, file] of [photo, video, document()].entries()) {
        await s.offer([file], 43, 43, { reply_message: reply, conversation_message_id: i === 0 ? 3 : i + 4 });
        assert.match(s.sent[i][1], /персональное поздравление для «Анна 2000-01-07»/);
        await s.tap(s.sent[i], 0, 43, 43);
        assert.equal(s.calls.at(-1)[1].message, ['#Фотофайл3', '#Видеофайл5', '#Аудиофайл50'][i]);
    }
    await s.offer([document()]);
    await s.tap(s.sent.at(-1));
    assert.deepEqual(s.metadata(), ['photo_file', 'video_file', 'audio_file', 'audio_file'].map((media_kind, i) => ({
        media_kind, person_key: i === 3 ? '' : 'Анна 2000-01-07', sent_count: 0,
    })));
    await s.offer([], 43, 43, { text: '/ls' });
    assert.match(s.sent.at(-1)[1], /#Фотофайл3.*\n.*#Видеофайл5.*\n.*#Аудиофайл50/);
    assert.doesNotMatch(s.sent.at(-1)[1], /#Аудиофайл51/);
    assert.deepEqual(s.calls.at(-1), ['messages.getByConversationMessageId',
        { peer_id: 43, conversation_message_ids: '3,5,50' }]);
});

test('consented audio file is uploaded as voice and saves the returned CMID', async t => {
    const log = t.mock.method(console, 'log', () => {});
    const source = fileUrl + '?signature=source';
    const monoOgg = 'https://cdn.example/mono.ogg';
    const s = setup(t, { save: {
        audio_message: { owner_id: -99, id: 3, access_key: 'key', link_ogg: monoOgg, link_mp3: 'https://cdn.example/voice.mp3' },
    } });
    const attachment = document(source);
    attachment.doc.title = '🎵 Original Track.mp3';
    await s.offer([attachment]);
    assert.deepEqual(s.calls, []);
    assert.equal(log.mock.calls.length, 0);
    await s.tap(s.sent[0]);
    assert.deepEqual(s.calls.slice(1, 6), [
        ['fetch', source], ['encode', 'input audio'],
        ['docs.getMessagesUploadServer', { peer_id: owner, type: 'audio_message' }],
        ['fetch', uploadUrl], ['docs.save', { file: 'upload-ticket', title: 'greeting.ogg' }],
    ]);
    const { random_id, ...send } = s.calls[6][1];
    assert.ok(random_id > 0);
    const { format_data, ...plainSend } = send;
    assert.deepEqual(plainSend, { peer_ids: owner, attachment: 'audio_message-99_3_key', message: '🎵 Original Track' });
    assert.deepEqual(JSON.parse(format_data), { version: 1, items: [{ type: 'url', offset: 0, length: 17, url: monoOgg }] });
    assert.equal(s.calls.filter(c => c[0] === 'messages.send').length, 1);
    assert.deepEqual(s.rows().map(r => ({ ...r })), [{ source_key: 'doc:42:100', source_peer: 42, source_cmid: 50 }]);
    const records = new Map(log.mock.calls.map(call => call.arguments));
    assert.ok(!records.has('VK voice library: source'));
    assert.doesNotMatch(JSON.stringify(log.mock.calls.map(call => call.arguments)), /signature=source/);
    const versions = log.mock.calls.map(call => call.arguments).filter(([event]) => event === 'VK voice library: uploaded');
    assert.deepEqual(versions.map(([, json]) => {
        const { cmid, profile, type, link_tgz, link_ogg, link_mp3, access_key } = JSON.parse(json);
        assert.equal(link_mp3, undefined);
        assert.equal(access_key, undefined);
        return [cmid, profile, type, link_tgz, link_ogg];
    }), [[50, 'mono', 'audio_message', undefined, monoOgg]]);
});

test('rejects private redirects, bad audio and unconfirmed uploads/sends', async t => {
    for (const [opts, absent] of [
        [{ download: () => Response.redirect('https://127.0.0.1/file') }, 'encode'],
        [{ encodeError: true }, 'docs.getMessagesUploadServer'],
        [{ save: {} }, 'messages.send'],
        [{ send: [{ peer_id: owner, error: { error_code: 15 }, conversation_message_id: 7 }] }, 'never-called'],
    ]) {
        const s = setup(t, opts);
        await s.offer([document()]);
        await s.tap(s.sent[0]);
        assert.deepEqual(s.rows(), []);
        assert.match(s.sent.at(-1)[1], /Не удалось/);
        assert.ok(!s.calls.some(c => c[0] === absent));
    }
});

test('permanent upload rejection does not retry and does not block the next archive track', async t => {
    const log = t.mock.method(console, 'error', () => {});
    let uploads = 0;
    const s = setup(t, { download: () => new Response(tgz(['first.flac', 'source'], ['next.flac', 'next'])),
        upload: () => ++uploads === 1 ? Response.json({ error: 'invalid_file' }) : undefined });
    await s.offer([document(fileUrl, 'tgz')]);
    await s.tap(s.sent[0]);
    assert.deepEqual(log.mock.calls[0].arguments, ['VK voice library: archive track', 1, 'upload', 'VK did not accept the file: invalid_file']);
    assert.deepEqual(s.calls.filter(c => c[0] === 'messages.send').map(c => c[1].attachment), ['audio_message-99_3_key']);
    assert.equal(s.rows()[0].source_cmid, 50);
    assert.equal(uploads, 2);
    assert.equal(s.sent.at(-1)[1], 'Архив:\n• first.flac (не удалось добавить)\n• next.flac\n#Аудиофайл50');
});

test('mono upload retries beyond three attempts with fresh URLs', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let ticket = 0;
    const retries = Array.from({ length: 3 }, () => Promise.withResolvers());
    let wait = 0;
    t.mock.method(console, 'warn', () => retries[wait++].resolve());
    const s = setup(t, { uploadServer: () => `${uploadUrl}?ticket=${++ticket}`,
        upload: () => ticket <= 3 ? new Response(null, { status: [500, 429, 408][ticket - 1] }) : undefined });
    await s.offer([document()]);
    const work = s.tap(s.sent[0]);
    for (const [i, retry] of retries.entries()) {
        await retry.promise;
        t.mock.timers.tick((i + 1) * 1000);
    }
    await work;
    assert.deepEqual(s.calls.filter(c => c[0] === 'fetch' && c[1].startsWith(uploadUrl)).map(c => c[1]),
        [1, 2, 3, 4].map(n => `${uploadUrl}?ticket=${n}`));
    assert.deepEqual(s.calls.filter(c => c[0] === 'docs.save').map(c => c[1].title), ['greeting.ogg']);
    assert.equal(s.rows()[0].source_cmid, 50);
});

test('cancel stops an upload during the retry pause', { timeout: 5000 }, async t => {
    const retry = Promise.withResolvers();
    t.mock.method(console, 'warn', () => retry.resolve());
    const s = setup(t, { upload: () => new Response(null, { status: 500 }) });
    await s.offer([document()]);
    const work = s.tap(s.sent[0]);
    await retry.promise;
    await s.cancel();
    await work;
    assert.equal(s.calls.filter(c => c[0] === 'docs.getMessagesUploadServer').length, 1);
    assert.deepEqual(s.rows(), []);
    assert.match(s.calls.at(-1)[1].message, /отменена/);
});

test('download diagnostics distinguish HTTP, blocked hosts and network failures', async t => {
    const secret = 'signed-path?access_key=do-not-log';
    const errorLog = t.mock.method(console, 'error', () => {});
    for (const [download, reason, text, details] of [
        [() => new Response(null, { status: 403, headers: { 'Content-Length': '10500000' } }), 'http', /HTTP 403/, /"status":403/],
        [() => Response.redirect('https://127.0.0.1/' + secret), 'source', /публичные HTTPS-адреса/, /"host":"127.0.0.1"/],
        [() => { throw Object.assign(new Error(secret), { code: 'VK_DOWNLOAD_PRIVATE_IP' }); }, 'source', /публичные HTTPS-адреса/, /"code":"VK_DOWNLOAD_PRIVATE_IP"/],
        [() => { throw new Error(secret, { cause: { code: 'ENOTFOUND' } }); }, 'network', /Сетевой сбой/, /"code":"ENOTFOUND"/],
        [() => { throw new DOMException(secret, 'TimeoutError'); }, 'timeout', /Истекло время/, /"host":"cs1.userapi.com"/],
        [() => new Response(null), 'empty', /пустое вложение/, /"status":200/],
    ]) {
        const s = setup(t, { download });
        await s.offer([document()]);
        await s.tap(s.sent[0]);
        assert.match(s.sent.at(-1)[1], text);
        assert.deepEqual(s.rows(), []);
        const log = errorLog.mock.calls.at(-1).arguments.join(' ');
        assert.match(log, new RegExp('download ' + reason));
        assert.match(log, details);
        assert.doesNotMatch(log, /signed-path|do-not-log/);
    }
});

test('follows a new public HTTPS CDN but not private IP literals or HTTP', async t => {
    const location = 'https://new-cdn.example/greeting.tgz';
    for (const [url, allowed] of [[location, true], ['https://[::ffff:127.0.0.1]/a', false],
        ['https://169.254.169.254/a', false], ['http://new-cdn.example/a', false]]) {
        let first = true;
        const s = setup(t, { download: () => {
            if (!first) return new Response(tgz(['track.mp3', 'input audio']));
            first = false;
            return Response.redirect(url);
        } });
        await s.offer([document(fileUrl, 'tgz')]);
        await s.tap(s.sent[0]);
        assert.equal(s.calls.some(c => c[0] === 'fetch' && c[1] === url), allowed);
        assert.equal(s.rows().length, Number(allowed));
    }
});

test('connection lookup returns only checked DNS addresses and rejects mixed public/private answers', async () => {
    const lookup = (addresses, all) => new Promise((resolve, reject) => {
        publicLookup('new-cdn.example', { all }, (err, address, family) => {
            if (err) reject(err);
            else resolve(all ? address : { address, family });
        }, (host, options, done) => {
            assert.equal(host, 'new-cdn.example');
            assert.deepEqual(options, { all: true });
            done(null, addresses);
        });
    });
    const ipv4 = { address: '8.8.8.8', family: 4 };
    const ipv6 = { address: '2606:4700::1111', family: 6 };
    assert.deepEqual(await lookup([ipv4, ipv6], true), [ipv4, ipv6]);
    assert.deepEqual(await lookup([ipv4, ipv6], false), ipv4);
    for (const address of ['127.0.0.1', '10.0.0.1', '100.100.100.200', '169.254.169.254',
        '::1', 'fc00::1', 'fe80::1', '::ffff:8.8.8.8', '2002:7f00:1::1']) {
        await assert.rejects(lookup([ipv4, { address, family: address.includes(':') ? 6 : 4 }], true),
            { code: 'VK_DOWNLOAD_PRIVATE_IP' });
    }
});

function tgz(...entries) {
    const blocks = entries.flatMap(([name, contents = '', type = '0']) => {
        const data = Buffer.from(contents);
        const header = Buffer.alloc(512);
        header.write(name);
        header.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
        header.fill(32, 148, 156);
        header.write(type, 156);
        header.write('ustar\0', 257);
        header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
        return [header, data, Buffer.alloc((512 - data.length % 512) % 512)];
    });
    return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

test('TGZ and tar.gz extract one audio file only after confirmation', async t => {
    const archive = tgz(['folder/', '', '5'], ['folder/track.mp3', 'input audio']);
    for (const [ext, title] of [['tgz', ''], ['gz', 'Greeting.TAR.GZ']]) {
        const s = setup(t, { download: () => new Response(archive) });
        const attachment = document(fileUrl, ext);
        attachment.doc.title = title;
        await s.offer([attachment]);
        assert.deepEqual(s.calls, []);
        await s.tap(s.sent[0], 1);
        assert.deepEqual(s.calls.map(c => c[0]), ['messages.delete']);
        await s.offer([attachment]);
        await s.tap(s.sent[1]);
        assert.deepEqual(s.calls.find(c => c[0] === 'encode'), ['encode', 'input audio']);
        assert.equal(s.calls.find(c => c[0] === 'messages.send')[1].message, 'track');
        assert.equal(s.calls.find(c => c[0] === 'messages.send')[1].format_data, undefined);
        assert.equal(s.sent.at(-1)[1], `${title || 'Архив'}:\n• track.mp3\n#Аудиофайл50`);
        assert.equal(s.sent.at(-1)[3], 50);
        assert.deepEqual(s.calls.at(-1), ['messages.delete', { peer_id: owner, conversation_message_ids: 4, delete_for_all: 1 }]);
        assert.equal(JSON.parse(s.sent.at(-1)[4]).buttons[0][0].color, 'secondary');
        assert.equal(s.rows()[0].source_cmid, 50);
    }
});

test('archive tracks are sent separately; a failed track does not block later tracks or duplicate others on retry', async t => {
    const archive = tgz(['first.mp3', 'first'], ['readme.txt', 'ignored'], ['bad.mp3', 'retry'], ['last.wav', 'last']);
    let fail = true;
    const s = setup(t, { download: () => new Response(archive), encodeError: bytes => fail && bytes.toString() === 'retry' });
    await s.offer([{ type: 'video_message', video_message: { owner_id: owner, id: 10 } }]);
    await s.tap(s.sent[0]);
    assert.equal(s.calls.at(-1)[1].message, '#Видеозапись2');
    await s.offer([document(fileUrl, 'tgz')]);
    await s.tap(s.sent[1]);
    assert.deepEqual(s.rows().filter(r => r.source_key.startsWith('doc:')).map(r => [r.source_key, r.source_cmid]), [
        ['doc:42:100:archive:0', 50], ['doc:42:100:archive:2', 51],
    ]);
    assert.equal(s.sent.at(-1)[1], 'Архив:\n• first.mp3\n• readme.txt\n• bad.mp3 (не удалось добавить)\n• last.wav\n#Аудиофайл50');
    assert.equal(s.sent.at(-1)[3], 50);
    fail = false;
    await s.offer([document(fileUrl, 'tgz')]);
    await s.tap(s.sent.at(-1));
    assert.deepEqual(s.calls.filter(c => c[0] === 'encode').map(c => c[1]), ['first', 'retry', 'last', 'retry']);
    assert.equal(s.rows().find(r => r.source_key.endsWith(':1')).source_cmid, 52);
    assert.equal(s.sent.at(-1)[1], 'Архив:\n• first.mp3\n• readme.txt\n• bad.mp3\n• last.wav\n#Аудиофайл52');
});

test('malformed or unsupported TGZ never reaches the encoder', async t => {
    for (const archive of [Buffer.from('bad archive'), gzipSync(Buffer.alloc(21 * 1024 ** 2)),
        tgz(['link.mp3', '', '2'])]) {
        const s = setup(t, { download: () => new Response(archive) });
        await s.offer([document(fileUrl, 'tgz')]);
        await s.tap(s.sent[0]);
        assert.deepEqual(s.rows(), []);
        assert.match(s.sent.at(-1)[1], /не удалось распаковать/i);
        assert.ok(!s.calls.some(c => c[0] === 'encode'));
    }
});

test('an archive with only non-audio files lists them without sending voice', async t => {
    const s = setup(t, { download: () => new Response(tgz(['readme.txt', 'not audio'])) });
    await s.offer([document(fileUrl, 'tgz')]);
    await s.tap(s.sent[0]);
    assert.equal(s.calls.at(-1)[1].message, 'Архив:\n• readme.txt');
    assert.deepEqual(s.rows(), []);
    assert.ok(!s.calls.some(c => c[0] === 'encode'));
});

test('an archive larger than 20 MiB with more than ten tracks is accepted', async t => {
    const bytes = 21 * 1024 ** 2;
    const archive = tgz(['large.mp3', randomBytes(bytes)], ...Array.from({ length: 10 }, (_, i) => [`${i}.mp3`, 'audio']));
    assert.ok(archive.length > 20 * 1024 ** 2);
    const s = setup(t, { download: () => new Response(archive, { headers: { 'content-length': String(archive.length) } }) });
    await s.offer([document(fileUrl, 'tgz')]);
    await s.tap(s.sent[0]);
    assert.deepEqual(s.calls.find(c => c[0] === 'encode'), ['encode', bytes]);
    assert.equal(s.rows().length, 11);
});

test('owner can cancel downloads, conversion and uploads ahead of the queued work', { timeout: 5000 }, async t => {
    for (const stage of ['download', 'encodeWork', 'upload']) {
        const reached = Promise.withResolvers();
        let signal;
        const s = setup(t, { [stage]: current => {
            signal = current;
            reached.resolve();
            return new Promise((_, reject) => current.addEventListener('abort', () => reject(current.reason), { once: true }));
        } });
        await s.offer([document()]);
        const work = s.tap(s.sent[0]);
        await reached.promise;
        await s.cancel(11);
        await s.cancel(owner, 9);
        assert.equal(signal.aborted, false);
        await s.cancel();
        await work;
        assert.equal(signal.aborted, true);
        assert.deepEqual(s.rows(), []);
        assert.ok(!s.calls.some(c => c[0] === 'messages.send'));
        assert.match(s.calls.at(-1)[1].message, /отменена/);
        assert.deepEqual(JSON.parse(s.calls.at(-1)[1].keyboard).buttons, []);
    }
});

test('cancelling an archive preserves confirmed sends and skips the remaining tracks', { timeout: 5000 }, async t => {
    const archive = tgz(['first.mp3', 'first'], ['second.mp3', 'second'], ['last.mp3', 'last']);
    const reached = Promise.withResolvers();
    let attempts = 0;
    const s = setup(t, { download: () => new Response(archive), encodeWork: signal => {
        if (++attempts !== 2) return;
        reached.resolve();
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    } });
    await s.offer([document(fileUrl, 'tgz')]);
    const work = s.tap(s.sent[0]);
    await reached.promise;
    await s.cancel();
    await work;
    assert.equal(attempts, 2);
    assert.deepEqual(s.rows().map(r => r.source_cmid), [50]);
    assert.match(s.calls.at(-1)[1].message, /отменена.*Добавлено записей: 1/);
});

test('FFmpeg emits 48 kHz mono Opus with VBR without trimming long audio', { skip: !process.argv.includes('--ffmpeg') }, async t => {
    function wav(seconds) {
        const data = 32000 * seconds;
        const buf = Buffer.alloc(44 + data);
        buf.write('RIFF'); buf.writeUInt32LE(36 + data, 4); buf.write('WAVEfmt ', 8);
        buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22);
        buf.writeUInt32LE(8000, 24); buf.writeUInt32LE(32000, 28); buf.writeUInt16LE(4, 32);
        buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(data, 40);
        for (let i = 0; i < 8000; i++) buf.writeInt16LE(Math.round(12000 * Math.sin(i * Math.PI * 440 / 4000)), 44 + i * 4);
        return buf;
    }
    const dir = await mkdtemp(join(tmpdir(), 'lr-voice-check-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const input = join(dir, 'source'), mono = join(dir, 'mono.ogg');
    const signal = new AbortController().signal;
    await writeFile(input, wav(183));
    await encodeOgg(input, mono, signal);
    const ogg = await readFile(mono);
    assert.equal(ogg.toString('ascii', 0, 4), 'OggS');
    const opusHead = ogg.indexOf('OpusHead');
    assert.ok(opusHead >= 0);
    assert.equal(ogg[opusHead + 9], 1);
    assert.equal(ogg.readUInt32LE(opusHead + 12), 48000);
    const lastPage = ogg.lastIndexOf('OggS');
    assert.ok(ogg.readBigUInt64LE(lastPage + 6) > 182n * 48000n);
    const packets = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-read_intervals', '%+#100',
        '-show_entries', 'packet=size', '-of', 'json', mono], { encoding: 'utf8' })).packets;
    assert.equal(packets.length, 100);
    assert.ok(new Set(packets.map(p => p.size)).size > 1);
});

test('SQLite migration keeps existing mono references', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'lr-voice-migration-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'voice.db');
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE voice_greetings(source_key TEXT PRIMARY KEY, source_peer INTEGER NOT NULL, source_cmid INTEGER NOT NULL);
        INSERT INTO voice_greetings VALUES('doc:42:100', 42, 50);`);
    old.close();
    const store = createStore(path);
    try {
        assert.deepEqual({ ...store.q1('SELECT * FROM voice_greetings') }, {
            source_key: 'doc:42:100', source_peer: 42, source_cmid: 50, stereo_cmid: null, stereo_url: null,
            media_kind: '', person_key: '', sent_count: 0, anchor_cmid: null,
        });
    } finally { store.close(); }
});
