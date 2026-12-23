import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createStore } from '../vk/lib/sqlite.js';
import { createVoiceLibrary, encodeOgg, publicLookup } from '../vk/lib/vk_notify.js';
import { createUpdateRouter } from '../vk/updates.js';

const owner = 42;
const fileUrl = 'https://cs1.userapi.com/greeting.mp3';
const uploadUrl = 'https://pu.vk.com/upload';
const day = '2026-01-07';
const document = (url = fileUrl, ext = 'mp3') => ({ type: 'doc', doc: { id: 100, owner_id: owner, url, ext } });

function setup(t, opts = {}) {
    const store = createStore(opts.db ?? ':memory:');
    t.after(() => store.close());
    const { q1, qr } = store;
    const sent = [], calls = [];
    const vkApi = async (method, params) => {
        calls.push([method, params]);
        if (method === 'messages.delete') return [{ peer_id: params.peer_id, conversation_message_id: params.conversation_message_ids,
            ...((typeof opts.deleteError === 'function' ? opts.deleteError(params.conversation_message_ids) : opts.deleteError)
                ? { error: { code: 15 } } : { response: 1 }) }];
        if (method === 'messages.getByConversationMessageId') {
            const message = opts.listMessages?.get(Number(params.conversation_message_ids));
            return message ? { items: [message] } : opts.lookup?.({ ...params, conversation_message_ids: String(params.conversation_message_ids) });
        }
        if (method === 'docs.getMessagesUploadServer') return { upload_url: opts.uploadServer?.(params) ?? uploadUrl };
        if (method === 'docs.save') return opts.save ?? { audio_message: { owner_id: -99, id: 3, access_key: 'key' } };
        return 1;
    };
    const messagesSend = async (...params) => {
        sent.push(params);
        opts.onSend?.(params);
        calls.push(...(opts.trace ? [['text', params]] : []));
        if (params[6]) {
            const cmid = opts.cmid?.() ?? 60;
            if (params[4]?.includes('voice:list')) opts.listMessages?.set(cmid, {
                peer_id: params[0], conversation_message_id: cmid, from_id: -99, keyboard: params[4],
            });
            return [{ peer_id: params[0], conversation_message_id: cmid }];
        }
        return 40;
    };
    const voiceLibrary = createVoiceLibrary({ qa: store.qa, q1, qr, vkApi, messagesSend,
        pickGiftIndex: opts.pickGiftIndex ?? (start => start),
        answerEvent: async (...args) => opts.onAnswer?.(...args),
        fetchMedia: async (url, options) => {
            calls.push(['fetch', String(url)]);
            assert.equal(options.redirect, 'manual');
            return opts.download?.(options.signal, url) ?? new Response('input audio');
        },
        fetchUpload: async (url, options) => {
            calls.push(['fetch', url]);
            assert.equal(new URL(url).origin + new URL(url).pathname, uploadUrl);
            assert.equal(options.method, 'POST');
            const file = options.body.get('file');
            if (opts.inspectUpload) await opts.inspectUpload(file);
            else {
                assert.equal(file.name, 'greeting.ogg');
                assert.equal(file.type, 'audio/ogg');
                assert.equal(await file.text(), 'OggS');
            }
            return opts.upload?.(options.signal, url) ?? Response.json({ file: 'upload-ticket' });
        },
        encode: opts.encode ?? (async (input, output, signal) => {
            const bytes = await readFile(input);
            calls.push(['encode', bytes.length > 100 ? bytes.length : bytes.toString()]);
            if (opts.encodeError === true || opts.encodeError?.(bytes)) throw new Error('ffmpeg');
            await opts.encodeWork?.(signal);
            await writeFile(output, 'OggS');
        }),
        queueSend: async params => {
            calls.push(['messages.send', params]);
            if (params.peer_id) return opts.giftSend ? opts.giftSend(params) : 40;
            return opts.send ?? [{ peer_id: params.peer_ids, message_id: 40,
                conversation_message_id: 49 + calls.filter(c => c[0] === 'messages.send').length }];
        },
    });
    let tail = Promise.resolve();
    const router = createUpdateRouter({ ownerId: owner, groupId: 99, voiceLibrary, unpay: value => value && JSON.parse(value),
        resolveReply: (_peer, reply) => reply?.from_id === -99 ? opts.wedding ?? opts.person : null,
        personRows: () => opts.people ?? (opts.person ? [opts.person] : []), weddingRows: () => opts.wedding ? [opts.wedding] : [],
        parseImport: async () => null,
        upsertPerson: (...args) => calls.push(['upsertPerson', args]), sendJubileeMsg: async () => {},
        editTrigger: (...args) => { calls.push(['editTrigger', args]); },
        pkey: row => `${row.n} ${row.d}`, todayMessages: () => ({ day, anniversaries: opts.anniversaries ?? [], summary: 'Сейчас' }),
        splitText: opts.splitText ?? (text => [text]), messagesSend,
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
        stereoCmids: () => store.qa('SELECT stereo_cmid FROM voice_greetings ORDER BY rowid').map(row => row.stereo_cmid),
        seed: (key, peer, cmid, anchor = null, personKey = '', count = 0, stereo = null) => qr(`INSERT INTO voice_greetings
            (source_key, source_peer, source_cmid, anchor_cmid, person_key, sent_count, stereo_cmid) VALUES(?,?,?,?,?,?,?)`,
        key, peer, cmid, anchor, personKey, count, stereo),
        sendGift: (peer, key, date = day) => voiceLibrary.sendGift(peer, key, date),
        rebind: (reply, key, peer = owner) => voiceLibrary.rebind(peer, peer, 99, owner, reply, () => key),
        close: () => store.close(),
        unseed: key => qr('DELETE FROM voice_greetings WHERE source_key=?', key),
        catchUp: (extra = {}) => router.catchUp({ text: '/today', ...extra }, owner),
        offer: (attachments, peer = owner, from = owner, extra = {}) => router.direct('message_new', {
            peer_id: peer, from_id: from, id: 1, conversation_message_id: 2, attachments, ...extra }),
        tap: (prompt, mode = 'Да', user = owner, peer = owner) => router.longPoll({ type: 'message_event',
            object: event(JSON.parse(prompt[4]).buttons[0].find(b => b.action.label === mode).action.payload, user, 4, peer) }),
        voice: prompt => router.longPoll({ type: 'message_event',
            object: event(JSON.parse(prompt[4]).buttons[0].find(b => b.action.label === 'Как звукозапись').action.payload) }),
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

const present = ({ peer_id, conversation_message_ids }) => ({ items: conversation_message_ids.split(',')
    .map(id => ({ peer_id, conversation_message_id: Number(id), text: 'Private caption', reply_message: { text: 'Private quote' },
        attachments: [{ type: 'photo', photo: { owner_id: peer_id, id: Number(id) } }] })) });
const forwarded = ({ peer_id, peer_ids, attachment }) => [peer_id ?? peer_ids, attachment];

test('formatted text and link previews with years do not enter the tree', async t => {
    const s = setup(t);
    const text = 'Сергей Крава • Трек • 2018';
    const format_data = { version: 1, items: [{ type: 'bold', offset: 0, length: text.length }] };
    await s.offer([], owner, owner, { text, format_data });
    assert.match(s.sent.at(-1)[1], /Добавить в медиатеку/);
    await s.offer([{ type: 'link', link: { url: 'https://music.yandex.ru/example' } }], owner, owner, { text });
    assert.match(s.sent.at(-1)[1], /Добавить в медиатеку/);
    await s.offer([], 2000000001, owner, { text, format_data });
    assert.equal(s.sent.length, 2);
    assert.ok(!s.calls.some(([method]) => method === 'upsertPerson' || method === 'editTrigger'));
    await s.offer([], owner, owner, { text: 'Анна 2000-01-07' });
    assert.ok(s.calls.some(([method]) => method === 'upsertPerson'));
});

test('catch-up never runs slash commands that were sent as replies', async t => {
    const s = setup(t);
    const reply_message = { from_id: owner, conversation_message_id: 7 };
    s.seed('a', owner, 7);
    for (const text of ['/', '/Анна 2000-01-07', '/today', '# заметка\n /bell0']) {
        await s.catchUp({ text, reply_message });
    }
    assert.deepEqual(s.sent, []);
    assert.deepEqual(s.calls, []);
    assert.equal(s.metadata()[0].person_key, '');
    await s.catchUp({ text: '/today' });
    assert.deepEqual(s.sent, [[owner, 'Сейчас']]);
});

test('formatted commands are ignored before dispatch, including gift replies and catch-up', async t => {
    const s = setup(t, { person: { n: 'Анна', d: '2000-01-07' } });
    s.seed('a', owner, 7);
    const format_data = { items: [{ type: 'bold', offset: 0, length: 1 }] };
    const reply_message = { from_id: owner, conversation_message_id: 7 };
    for (const text of ['/today', '/ls', '/rm *', '/bell0', '/', '/Анна 2000-01-07', '# заметка\n/today']) {
        await s.offer([], owner, owner, { text, format_data, reply_message });
        await s.offer([], 2000000001, owner, { text, format_data });
    }
    await s.catchUp({ format_data });
    await s.offer([], owner, owner, { text: '/today', format_data, payload: '{"command":"start"}' });
    assert.deepEqual(s.sent, []);
    assert.deepEqual(s.calls, []);
    assert.equal(s.metadata()[0].person_key, '');
    await s.offer([], owner, owner, { text: '/today' });
    assert.equal(s.sent[0][1], 'Сейчас');
});

test('only a bare HTTPS URL becomes a clickable preview label, without a photo', async t => {
    const person = { n: 'Анна', d: '2000-01-07' };
    const reply = { from_id: -99, text: 'Анна 2000-01-07\n#2026г Юбилей' };
    const format_data = { version: 1, items: [{ type: 'bold', offset: 0, length: 6 }] };
    const link = { type: 'link', link: { url: 'https://example.org/', title: 'Альбом', description: 'Альбом', caption: 'example.org', photo: { owner_id: -99, id: 3,
        sizes: [{ width: 480, url: 'https://cs1.userapi.com/preview.jpg' }] } } };
    const originals = new Map([[2, { text: 'https://example.org/ Привет', attachments: [link],
        format_data: { version: 1, items: [{ type: 'bold', offset: 21, length: 6 }] } }],
        [3, { text: 'Привет', format_data: JSON.stringify(format_data), reply_message: reply }],
        [4, { text: link.link.url, attachments: [link] }],
        [5, { text: 'Привет', format_data: { items: [{ type: 'url', offset: 0, length: 6, url: link.link.url }] } }],
        [6, { text: link.link.url, attachments: [link], format_data }],
        [7, { text: 'Привет ' + link.link.url, attachments: [link] }],
        [8, { attachments: [link] }],
        [9, { text: 'https://example.net' }]]);
    const s = setup(t, { person,
        lookup: ({ peer_id, conversation_message_ids }) => ({ items: conversation_message_ids.split(',')
        .map(Number).flatMap(id => originals.has(id) ? [{ peer_id, conversation_message_id: id, ...originals.get(id) }] : []) }) });
    for (const text of ['http://example.org/', 'Привет']) await s.offer([], owner, owner, { text });
    await s.offer([], owner, owner, { text: '/today', format_data });
    assert.equal(s.sent.length, 0);
    for (const [id, original] of originals) {
        const peer = id === 3 ? 43 : owner;
        await s.offer(original.attachments || [], peer, peer, { ...original, conversation_message_id: id });
        assert.deepEqual(JSON.parse(s.sent.at(-1)[4]).buttons[0].map(b => b.action.label), ['Да', 'Нет']);
        await s.tap(s.sent.at(-1), 'Да', peer, peer);
    }
    await s.offer([link], owner, owner, { ...originals.get(2), conversation_message_id: 2 });
    assert.equal(s.sent.at(-1)[1], '#Ссылка2');
    assert.deepEqual(s.metadata().map(r => r.media_kind), ['link', 'text', ...Array(6).fill('link')]);
    await s.offer([], 43, 43, { text: '/ls #Текст3' });
    await s.offer([], owner, owner, { text: '/ls #Ссылка4' });
    await s.offer([], owner, owner, { text: '/ls #Ссылка5' });
    await s.sendGift(2000000001, '');
    for (const id of [6, 7, 8, 9]) await s.offer([], owner, owner, { text: `/ls #Ссылка${id}` });
    const sends = s.calls.filter(([name]) => name === 'messages.send').map(([, { random_id, keyboard, ...params }]) => params);
    const label = 'Альбом\nexample.org';
    const clickable = JSON.stringify({ version: 1, items: [{ type: 'url', offset: 0, length: label.length, url: link.link.url }] });
    assert.deepEqual(sends, [{ peer_ids: 43, message: 'Привет', format_data: JSON.stringify(format_data) },
        { peer_ids: owner, message: label, format_data: clickable },
        { peer_ids: owner, message: 'Привет', format_data: originals.get(5).format_data },
        { peer_id: 2000000001, message: originals.get(2).text, format_data: originals.get(2).format_data },
        { peer_ids: owner, message: link.link.url, format_data },
        { peer_ids: owner, message: originals.get(7).text },
        { peer_ids: owner, message: link.link.url },
        { peer_ids: owner, message: originals.get(9).text }]);
    assert.ok(!s.calls.some(([method]) => method === 'fetch' || method.startsWith('photos.')));
    await s.offer([], owner, owner, { text: '/rm #Ссылка4' });
    await s.offer([], 43, 43, { text: '/rm #Текст3' });
    assert.deepEqual(s.rows().map(r => r.source_cmid), [2, 5, 6, 7, 8, 9]);
});

test('plain reply commands can offer a previously declined formatted original and save it only once', async t => {
    const person = { n: 'Анна', d: '1900-01-01' };
    const wedding = { n: 'Иван+Анна', d: '2000-01-07', fx: 'F1' };
    const post = { from_id: owner, peer_id: owner, id: 100, conversation_message_id: 7, text: 'Поздравляю!',
        format_data: { items: [{ type: 'bold', offset: 0, length: 11 }] } };
    const s = setup(t, { person, wedding, lookup: () => ({ items: [post] }) });
    await s.offer([], owner, owner, post);
    await s.tap(s.sent.at(-1), 'Нет');
    assert.deepEqual(s.rows(), []);
    const command = (text, reply_message = post) => s.offer([], owner, owner, { text, reply_message });
    await command('/', { ...post, format_data: undefined });
    assert.deepEqual(s.calls.at(-1), ['messages.getByConversationMessageId', { peer_id: owner, conversation_message_ids: '7' }]);
    const common = s.sent.at(-1);
    assert.match(common[1], /для общих поздравлений/);
    assert.deepEqual(common.slice(2, 4), [100, 7]);
    assert.deepEqual(JSON.parse(common[4]).buttons[0].map(btn => btn.action.label), ['Да', 'Нет']);
    await command('/Несуществующий 2000-01-07');
    assert.match(s.sent.at(-1)[1], /Не найдена единственная запись/);
    await command('/Анна 1900_01_13');
    assert.match(s.sent.at(-1)[1], /«Анна 1900-01-01»/);
    const personal = s.sent.at(-1);
    assert.deepEqual(s.rows(), []);
    await s.tap(personal);
    await s.tap(common);
    assert.deepEqual(s.rows().map(row => row.source_cmid), [7]);
    assert.equal(s.metadata()[0].person_key, 'Анна 1900-01-01');
    await command('/Иван+Анна 2000-01-07', { ...post, conversation_message_id: 8 });
    assert.match(s.sent.at(-1)[1], /Добавить.*«Иван\+Анна 2000-01-07»/);
    await command('/Иван+Анна 2000-01-07');
    assert.equal(s.sent.at(-1)[1], 'Получатель подарка «Иван+Анна 2000-01-07».');
    assert.equal(s.rows().length, 1);
    const foreign = { ...post, peer_id: 43, from_id: 43 };
    await s.offer([], 43, 43, { text: '/', reply_message: foreign });
    assert.match(s.sent.at(-1)[1], /только создатель/);
    assert.equal(s.sent.at(-1)[4], undefined);
    assert.equal(s.rows().length, 1);
});

test('reply commands offer native video without format_data, including a shortened quote', async t => {
    const person = { n: 'Анна', d: '2000-01-07' };
    const post = { from_id: owner, peer_id: owner, id: 100, conversation_message_id: 7, text: '#Classical #y2020',
        attachments: [{ type: 'video', video: { id: 101, owner_id: owner } }] };
    const s = setup(t, { person, lookup: ({ conversation_message_ids }) => ({ items: conversation_message_ids === '7' ? [post] : [] }) });
    await s.offer([], owner, owner, { text: '/', reply_message: post });
    assert.match(s.sent.at(-1)[1], /для общих поздравлений/);
    assert.deepEqual(JSON.parse(s.sent.at(-1)[4]).buttons[0].map(btn => btn.action.label), ['Да', 'Нет']);
    await s.tap(s.sent.at(-1), 'Нет');
    await s.offer([], owner, owner, { text: '/Анна 2000-01-07', reply_message: { ...post, attachments: [] } });
    assert.match(s.sent.at(-1)[1], /«Анна 2000-01-07»/);
    assert.deepEqual(s.rows(), []);
    await s.tap(s.sent.at(-1));
    assert.deepEqual(s.rows().map(row => row.source_cmid), [7]);
    assert.equal(s.metadata()[0].media_kind, 'video_file');
    await s.offer([], owner, owner, { text: '/', reply_message: { ...post, conversation_message_id: 8, attachments: [] } });
    assert.match(s.sent.at(-1)[1], /Не удалось найти цитируемую запись/);
    assert.equal(s.rows().length, 1);
});

test('reply commands accept photos, native tracks and HTTPS previews without format_data', async t => {
    const s = setup(t);
    const attachments = [
        { type: 'photo', photo: { id: 101, owner_id: owner } },
        { type: 'audio', audio: { id: 102, owner_id: owner } },
        { type: 'link', link: { url: 'https://example.org/' } },
    ];
    for (const [index, attachment] of attachments.entries()) {
        await s.offer([], owner, owner, { text: '/', reply_message: {
            from_id: owner, peer_id: owner, id: 100 + index, conversation_message_id: 7 + index, attachments: [attachment],
        } });
        assert.match(s.sent.at(-1)[1], /для общих поздравлений/);
        await s.tap(s.sent.at(-1));
    }
    assert.deepEqual(s.metadata().map(row => row.media_kind), ['photo_file', 'audio', 'link']);
});

test('rebinds original, anchor and persistent private copies without reviving the day choice', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'lr-gift-snapshots-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const db = join(dir, 'bot.db'), person = { n: 'Анна', d: '1900-01-01' };
    const wedding = { n: 'Иван+Анна', d: '2000-01-07', fx: 'F1' };
    const s = setup(t, { db, lookup: present, person, wedding });
    s.seed('a', owner, 7, 16, '', 1);
    s.seed('b', owner, 8, 17, '', 3);
    const group = 2000000001;
    await s.sendGift(group, '');
    await s.offer([], owner, owner, { text: '/ls #Звукозапись7' }); // copy CMID 51
    s.close();
    const r = setup(t, { db, lookup: present, person, wedding });
    await r.sendGift(group, '');
    assert.equal(r.metadata()[0].sent_count, 2);
    const command = (text, from_id, cmid) => r.offer([], owner, owner, { text, reply_message: { from_id, conversation_message_id: cmid } });
    await command('/Анна 1900_01_13', -99, 51);
    assert.equal(r.sent.at(-1)[1], 'Получатель подарка «Анна 1900-01-01».');
    assert.deepEqual(r.metadata()[0], { person_key: 'Анна 1900-01-01', media_kind: '', sent_count: 0 });
    await r.sendGift(group, 'Анна 1900-01-01');
    await command('/Анна 1900-01-01', owner, 7);
    assert.deepEqual(r.sent.at(-1).slice(0, 4), [owner, '#Звукозапись7 · Анна 1900-01-01', 0, 7]);
    assert.equal(r.metadata()[0].sent_count, 1);
    await command('/Иван+Анна 2000-01-07', -99, 16);
    assert.equal(r.metadata()[0].person_key, 'Иван+Анна 2000-01-07');
    await command('/', -99, 51);
    assert.equal(r.metadata()[0].person_key, '');
    const before = r.calls.length;
    await r.sendGift(group, '');
    assert.equal(r.calls.length, before);
    await r.sendGift(group, '', '2026-01-08');
    assert.equal(r.metadata()[0].sent_count, 1);
    r.unseed('a');
    r.seed('a', owner, 7, 16);
    assert.equal(await r.rebind({ from_id: -99, conversation_message_id: 51 }, 'Анна 1900-01-01'), undefined);
});

test('a frozen empty pool stays empty; a failed send only retries the selected gift', async t => {
    let fail = true;
    const s = setup(t, { lookup: present, giftSend: () => fail ? 0 : 40 });
    const group = 2000000001, key = 'Анна 2000-01-07';
    await s.sendGift(group, key);
    s.seed('new', owner, 7, null, key);
    s.seed('a', owner, 8);
    s.seed('b', owner, 9);
    await s.sendGift(group, key);
    await s.sendGift(group, '');
    assert.deepEqual(s.metadata().map(r => r.sent_count), [0, 0, 0]);
    fail = false;
    await s.sendGift(group, '');
    await s.sendGift(group, key, '2026-01-08');
    assert.deepEqual(s.calls.filter(([name]) => name === 'messages.send').map(([, p]) => p.attachment), ['photo42_8', 'photo42_8', 'photo42_7']);
    assert.deepEqual(s.metadata().map(r => r.sent_count), [1, 1, 0]);
});

test('rebind checks owner and reply identity, and waits for an in-flight delivery', async t => {
    const sendStarted = Promise.withResolvers(), sendFinished = Promise.withResolvers();
    const s = setup(t, { lookup: present, giftSend: () => { sendStarted.resolve(); return sendFinished.promise; } });
    const key = 'Анна 2000-01-07', reply = { from_id: owner, conversation_message_id: 7 };
    s.seed('a', owner, 7);
    s.seed('b', 43, 7, null, key, 5);
    assert.equal(await s.rebind({ ...reply, peer_id: 43 }, key), undefined);
    assert.match(await s.rebind({ ...reply, from_id: 43 }, '', 43), /только создатель/);
    s.seed('duplicate', owner, 7);
    assert.match(await s.rebind(reply, key), /нескольким подаркам/);
    s.unseed('duplicate');
    assert.match(await s.rebind(reply, null), /Не найдена единственная запись/);
    const delivery = s.sendGift(2000000001, '');
    await sendStarted.promise;
    const rebind = s.rebind(reply, key);
    const repeat = s.sendGift(2000000002, '');
    sendFinished.resolve(40);
    await delivery;
    assert.equal(await rebind, `Получатель подарка «${key}».`);
    await repeat;
    assert.deepEqual(s.metadata().map(r => r.sent_count), [0, 5]);
    assert.equal(s.calls.filter(([name]) => name === 'messages.send').length, 1);
});

test('today delivers exact-key gifts after each anniversary and one common gift after the summary', async t => {
    const person = 'Анна 1900-01-01', wedding = 'Иван+Анна 2000-01-07';
    const s = setup(t, { lookup: present, trace: true, anniversaries: [
        { text: 'Анна 1900_01_13', giftKey: person }, { text: wedding, giftKey: wedding },
    ] });
    s.seed('a', owner, 7, null, person);
    s.seed('b', 43, 7, 16, person);
    s.seed('c', 43, 8, null, person, 2);
    s.seed('d', 43, 9, null, wedding);
    s.seed('e', 43, 10, null, 'Анна 1900-01-13');
    s.seed('f', owner, 11, null, '', 1);
    s.seed('g', 43, 11);
    s.seed('h', 2000000001, 12);
    const group = 2000000001;
    const output = () => s.calls.flatMap(([method, args]) => method === 'text' ? [[args[0], args[1]]]
        : method === 'messages.send' ? [forwarded(args)] : []);
    await s.offer([], group, 44, { text: '/today@LunarReturnsBot' });
    assert.deepEqual(output(), [[group, 'Анна 1900_01_13'], [group, 'photo42_7'], [group, 'photo43_7'],
        [group, wedding], [group, 'photo43_9'], [group, 'Сейчас'], [group, 'photo43_11']]);
    const giftSends = () => s.calls.filter(([method]) => method === 'messages.send').map(([, args]) => args);
    assert.ok(giftSends().every(({ keyboard }) => keyboard === undefined));
    s.calls.length = 0;
    await s.offer([], owner, owner, { text: '/today' });
    assert.deepEqual(output(), [[owner, 'Анна 1900_01_13'], [owner, 'photo42_7'], [owner, wedding], [owner, 'Сейчас'], [owner, 'photo42_11']]);
    s.calls.length = 0;
    await s.offer([], 44, 44, { text: '/today' });
    await s.catchUp();
    assert.equal(s.calls.length, 6);
    assert.ok(s.calls.every(([method]) => method === 'text'));
    assert.deepEqual(s.metadata().map(row => row.sent_count), [2, 1, 2, 1, 0, 2, 1, 0]);
});

test('rotation samples among equal counts once per day without changing list order', async t => {
    const draws = [];
    const s = setup(t, { lookup: present, pickGiftIndex: (start, end) => { draws.push([start, end]); return end - 1; } });
    s.seed('a', owner, 7);
    s.seed('b', owner, 8);
    s.seed('c', owner, 9, null, '', 2);
    await s.sendGift(2000000001, '');
    await s.sendGift(2000000002, '');
    await s.sendGift(2000000001, '', '2026-01-08');
    assert.deepEqual(draws, [[0, 2]]);
    assert.deepEqual(s.calls.filter(([method]) => method === 'messages.send').map(([, p]) => p.attachment),
        ['photo42_8', 'photo42_8', 'photo42_7']);
    await s.offer([], owner, owner, { text: '/ls' });
    assert.deepEqual(s.sent.at(-1)[1].split('\n').slice(1),
        ['001 · #Звукозапись7 · 1', '002 · #Звукозапись8 · 1', '003 · #Звукозапись9 · 2']);
});

test('concurrent group deliveries pick the same gift, advancing rotation on the next day', async t => {
    let s;
    s = setup(t, { lookup: params => {
        if (params.peer_id === 40) return { items: [] };
        if (params.peer_id === 41) throw new Error('lookup failed');
        if (params.peer_id === 44) s.unseed('e');
        return present(params);
    } });
    for (const [i, key] of [...'abcde'].entries()) s.seed(key, 40 + i, 7);
    await Promise.all([s.sendGift(2000000051, ''), s.sendGift(2000000052, ''), s.sendGift(2000000053, '')]);
    await s.sendGift(2000000051, '', '2026-01-08');
    assert.deepEqual(s.calls.filter(([method]) => method === 'messages.send').map(([, args]) => forwarded(args)),
        [[2000000051, 'photo42_7'], [2000000052, 'photo42_7'], [2000000053, 'photo42_7'], [2000000051, 'photo43_7']]);
    assert.deepEqual(s.rows().map(r => r.source_key), ['b', 'c', 'd', 'e']);
    assert.deepEqual(s.metadata().map(r => r.sent_count), [0, 1, 1, 0]);
});

test('VK REPL sends group gifts from all sources and private gifts only from their own library', async t => {
    const dir = await mkdtemp(join('/tmp/kilo', 'lr-vk-gifts-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const db = join(dir, 'bot.db'), trace = join(dir, 'trace.jsonl');
    const store = createStore(db);
    const { qr } = store;
    const wedding = 'Иван+Анна 2000-01-07', birth = 'Лев 1900-01-01';
    for (const [key, peer, cmid, event] of [['a', 42, 1, wedding], ['b', 43, 2, wedding],
        ['c', 43, 2, ''], ['d', 42, 1, birth], ['e', 44, 3, birth]]) {
        qr('INSERT INTO voice_greetings(source_key,source_peer,source_cmid,person_key) VALUES(?,?,?,?)', key, peer, cmid, event);
    }
    store.close();
    const input = [
        '!chat 42', '!photo 1', '!chat 43', '!photo 2',
        '!chat 44', '!photo 3', wedding, 'Лев 1900-01-01', 'Пётр+Мария 1900-01-01',
        '/' + wedding, '/Пётр+Мария 1900_01_13', '/Анна+Иван 2000-01-07', '/Иван+Анна 2000-01-08', '/Лев',
        '!chat 45', '/' + wedding, wedding,
        '!chat 2000000001', wedding,
        '!date 2026-01-07 8', '/today', '!date 2026-01-07 9', '!daily', '!daily', '/today',
        '!chat 44', '/today', '/bell0', '/today',
        '!date 2026-01-08 9', '!daily', '/bell1', '!date 2026-01-13 9', '!daily', '!daily',
    ].join('\n') + '\n';
    const run = spawnSync(process.execPath, ['dev/vk-repl.mjs', '--user', '44'], {
        cwd: new URL('../', import.meta.url), env: { ...process.env, LR_DB: db, LR_VK_TRACE: trace,
            LR_VKOFF: String(22000 + process.pid % 17000) }, input, encoding: 'utf8', timeout: 45000,
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.doesNotMatch(run.stdout + run.stderr, /ERROR:|TypeError|ReferenceError|gift processing failed/);
    const entries = (await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse);
    const sent = entries.filter(row => row.method === 'messages.send').map(row => row.params);
    const kind = (params) => {
        const f = params.forward && JSON.parse(params.forward);
        return params.attachment ?? (f && !f.is_reply ? `${f.peer_id}:${f.conversation_message_ids.join(',')}` : params.message?.split('\n')[0]);
    };
    const inPeer = peer => sent.filter(p => Number(p.peer_id ?? p.peer_ids) === peer).map(kind);
    const main = inPeer(44), other = inPeer(45), group = inPeer(2000000001);
    assert.match(main[3], /^1 Иван\+Анна 2000-01-07/);
    assert.match(main[4], /^1 Пётр\+Мария 1900-01-01/);
    assert.deepEqual(main.slice(5, 7), ['Ничего не найдено', 'Ничего не найдено']);
    assert.match(main[7], /^1 Лев 1900-01-01/);
    assert.equal(other[0], 'Ничего не найдено');
    const giftsAndSummary = rows => rows.filter(s => /^(?:photo\d+_\d+|Сейчас )/.test(s));
    assert.deepEqual(giftsAndSummary(other), ['Сейчас 2026-01-07 09:00', 'Сейчас 2026-01-08 09:00', 'Сейчас 2026-01-13 09:00']);
    assert.deepEqual(giftsAndSummary(group), [
        ...['08:00', '09:00', '09:00'].flatMap(time => ['photo42_1', 'photo43_2', `Сейчас 2026-01-07 ${time}`, 'photo43_2']),
        'Сейчас 2026-01-08 09:00', 'Сейчас 2026-01-13 09:00']);
    assert.deepEqual(main.filter(s => s.startsWith('Сейчас ')), [...Array(3).fill('Сейчас 2026-01-07 09:00'), 'Сейчас 2026-01-13 09:00']);
    assert.match(main.at(-4), /^Лев 1900_01_13/);
    assert.equal(main.at(-3), 'photo44_3');
    assert.match(main.at(-2), /^Пётр\+Мария 1900_01_13/);
    assert.equal(main.at(-1), 'Сейчас 2026-01-13 09:00');
    assert.deepEqual(main.filter(s => /^photo/.test(s)), ['photo44_3']);
    const live = new DatabaseSync(db);
    try {
        assert.deepEqual(live.prepare('SELECT sent_count FROM voice_greetings ORDER BY source_key').all()
            .map(r => r.sent_count), [1, 1, 1, 0, 1]);
        assert.deepEqual(live.prepare('SELECT peer, source_key FROM voice_gift_copies').all()
            .map(row => [row.peer, row.source_key]), [[44, 'e']]);
    } finally { live.close(); }
});

test('unconfirmed gifts do not increment counters or cause duplicate single-gift attempts', async t => {
    const s = setup(t, { lookup: present, giftSend: params => params.attachment.startsWith('photo42_') ? 0 : 40 });
    const key = 'Анна 2000-01-07';
    s.seed('a', owner, 7);
    s.seed('b', 43, 7);
    s.seed('c', owner, 8, null, key);
    s.seed('d', 43, 8, null, key);
    await s.sendGift(2000000001, '');
    await s.sendGift(2000000001, key);
    assert.deepEqual(s.calls.filter(([method]) => method === 'messages.send').map(([, args]) => forwarded(args)),
        [[2000000001, 'photo42_7'], [2000000001, 'photo42_8'], [2000000001, 'photo43_8']]);
    assert.deepEqual(s.metadata().map(r => r.sent_count), [0, 0, 0, 1]);
});

test('common and personal gifts copy formatted text and attachments without the quote or forwards', async t => {
    const key = 'Анна 2000-01-07';
    const format_data = { version: 1, items: [{ type: 'url', offset: 2, length: 8, url: 'https://example.org/gift' }] };
    const s = setup(t, { lookup: params => ({ items: present(params).items.map(msg => ({ ...msg,
        text: 'С юбилеем!\nВсего доброго.', format_data, fwd_messages: [{ text: 'Not part of the greeting' }],
        attachments: msg.conversation_message_id === 7 ? [
            { type: 'audio_message', audio_message: { owner_id: -99, id: 3, access_key: 'voice-key' } },
            { type: 'video_message', video_message: { owner_id: 43, id: 4 } },
            { type: 'doc', doc: { owner_id: 43, id: 5 } },
        ] : [...msg.attachments, { type: 'video', video: { id: 4 } }],
    })) }) });
    s.seed('valid', 43, 7, null, key);
    s.seed('invalid', 43, 8, null, key);
    s.seed('common', 43, 7);
    await s.sendGift(43, key);
    await s.sendGift(43, '');
    const expected = { peer_ids: 43, message: 'С юбилеем!\nВсего доброго.', format_data, attachment: 'audio_message-99_3_voice-key,video43_4,doc43_5' };
    assert.deepEqual(s.calls.filter(([method]) => method === 'messages.send').map(([, { random_id, ...args }]) => args),
        [expected, expected]);
    assert.deepEqual(s.metadata().map(r => r.sent_count), [1, 0, 1]);
});

test('a reply to a complete wedding card saves a keyed gift; partial/approximate weddings do not', async t => {
    const wedding = { n: 'Иван+Анна', d: '2000-01-07', fx: 'F1' };
    const reply_message = { from_id: -99, text: 'Иван+Анна 2000-01-07\n#2026г Юбилей' };
    const photo = { type: 'photo', photo: { id: 12, owner_id: 43 } };
    const s = setup(t, { wedding });
    await s.offer([photo], 43, 43, { reply_message });
    assert.match(s.sent[0][1], /Добавить в медиатеку как персональное поздравление для «Иван\+Анна 2000-01-07»\?$/);
    await s.tap(s.sent[0], 'Да', 43, 43);
    assert.deepEqual(s.metadata(), [{ person_key: 'Иван+Анна 2000-01-07', media_kind: 'photo_file', sent_count: 0 }]);
    for (const partial of [{ partialWedding: true }, { mabt: 3 }]) {
        const bad = setup(t, { wedding: { ...wedding, ...partial } });
        await bad.offer([photo], owner, owner, { reply_message });
        assert.match(bad.sent[0][1], /нужны оба имени и точная дата/);
        assert.equal(bad.sent[0][4], undefined);
        assert.deepEqual(bad.rows(), []);
    }
});

test('today without anniversaries does not look up circles; owner ls checks saved messages', async t => {
    const s = setup(t, { lookup: ({ conversation_message_ids: ids }) => ({ items: [
        { conversation_message_id: 7 }, { conversation_message_id: 10, deleted: true },
    ].filter(msg => ids.split(',').includes(String(msg.conversation_message_id))) }) });
    await s.offer([], owner, owner, { text: '/ls' });
    assert.deepEqual(s.sent, [[owner, 'Медиатека пуста.', 1, 2]]);
    s.seed('video_message:42:7', owner, 7, null, '', 3);
    s.seed('audio_message:42:9', owner, 9);
    s.seed('doc:42:100:archive:0', owner, 10);
    s.seed('video_message:43:11', 43, 11);
    await s.offer([], owner, owner, { text: '/today' });
    await s.offer([], 2000000001, 43, { text: '/ls' });
    assert.deepEqual(s.calls, []);
    await s.offer([], owner, owner, { text: '/ls@LunarReturnsBot' });
    assert.deepEqual(s.sent[1], [owner, 'Сейчас']);
    assert.deepEqual(s.sent[2].slice(0, 4), [owner, 'Поздравления в медиатеке:\n001 · #Видеозапись7 · 3', 1, 2]);
    assert.deepEqual(s.sent[2][7], { version: 1, items: [{ type: 'url', offset: s.sent[2][1].indexOf('001 ·'),
        length: 3, url: 'https://vk.ru/im?sel=-99&cmid=7' }] });
    assert.deepEqual(s.calls, [['messages.getByConversationMessageId', { peer_id: owner, conversation_message_ids: '7,9,10' }]]);
    assert.deepEqual(s.rows().map(r => r.source_cmid), [7, 11]);
    await s.offer([], owner, owner, { text: '/ls' });
    assert.deepEqual(s.calls.at(-1), ['messages.getByConversationMessageId', { peer_id: owner, conversation_message_ids: '7' }]);
    assert.match(s.sent.at(-1)[1], /001 · #Видеозапись7 · 3$/);
});

test('headphones use the saved original selection without reading the bot post in either chat', async t => {
    const group = 2000000001;
    let sourceAvailable = true, sourceLookups = 0;
    const s = setup(t, { lookup: ({ peer_id: peer, conversation_message_ids: ids }) => {
        assert.ok(![50, 52, 53].includes(Number(ids)), 'do not read the button message');
        if (Number(ids) === 5) {
            sourceLookups++;
            return { items: sourceAvailable ? [{ peer_id: owner, conversation_message_id: 5,
                text: 'private caption', attachments: [{ type: 'doc', doc: { owner_id: owner, id: 101, access_key: 'archive', ext: 'tgz', title: 'Private caption.tgz' } }] }] : [] };
        }
        return present({ peer_id: peer, conversation_message_ids: ids });
    } });
    const key = 'Анна 2000-01-07';
    s.seed('audio_message:42:7', owner, 7, null, key, 0, 5);
    s.seed('audio_message:42:8', owner, 8, null, key, 0, 5);
    s.seed('audio_message:42:9', owner, 9, null, key);
    const sends = () => s.calls.filter(([method]) => method === 'messages.send').map(([, params]) => params);
    const tap = { action: { payload: JSON.stringify({ c: 'voice:original', bound: true }) } };
    await s.offer([], owner, owner, { text: '/ls #Звукозапись7' });
    const keyboard = sends().at(-1).keyboard;
    assert.equal(JSON.parse(keyboard).buttons[0][0].action.label, '🎧');
    await s.tapAudioDelete(tap, 50);
    assert.deepEqual([sends().at(-1).peer_id, sends().at(-1).attachment, sends().at(-1).message], [owner, 'doc42_101_archive', undefined]);
    sourceLookups = 0;
    const before = sends().length;
    await s.sendGift(group, key);
    const gifts = sends().slice(before);
    assert.equal(sourceLookups, 1);
    assert.deepEqual(gifts.map(gift => Boolean(gift.keyboard)), [true, true, false]);
    await s.tapAudioDelete(tap, 53, 43, group);
    assert.deepEqual([sends().at(-1).peer_id, sends().at(-1).attachment], [group, 'doc42_101_archive']);
    const delivered = sends().length;
    await s.tapAudioDelete(tap, 53, owner, owner);
    await s.tapAudioDelete(tap, 90, 43, group);
    sourceAvailable = false;
    await s.tapAudioDelete(tap, 53, 43, group);
    assert.equal(sends().length, delivered);
    assert.deepEqual(s.metadata().map(row => row.sent_count), [1, 1, 1]);
});

test('ls with an anchor shows only the matching gift in its private chat', async t => {
    const log = t.mock.method(console, 'log', () => {});
    const response = { count: 1, items: [{ conversation_message_id: 4248, deleted: 0, is_hidden: false,
        attachments: [{ type: 'audio_message', audio_message: { owner_id: -99, id: 4, link_ogg: 'https://cdn.example/sample.ogg' } }] }] };
    const s = setup(t, { lookup: ({ conversation_message_ids: id }) => id === '4248' ? response : { items: [] } });
    s.seed('doc:42:100', owner, 4248);
    s.seed('doc:42:101', owner, 4249);
    s.seed('doc:43:100', 43, 4250);
    await s.offer([], 2000000001, 43, { text: '/ls #Аудиофайл4248' });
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
    assert.equal(params.peer_ids, owner);
    assert.equal(params.attachment, 'audio_message-99_4');
    assert.equal(params.forward, undefined);
    assert.equal(params.reply_to, undefined);
    await s.offer([], 2000000001, owner, { text: '/ls #Аудиофайл4248' });
    assert.equal(s.calls.at(-1)[1], params);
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

test('ls keeps number links across parts and past 999 within the VK format limit', async t => {
    const s = setup(t, { lookup: present, splitText: text => {
        const lines = text.split('\n');
        return [lines.slice(0, 500).join('\n'), lines.slice(500).join('\n')];
    } });
    for (let i = 1; i <= 1000; i++) s.seed(`gift:${i}`, owner, 4900 + i);
    await s.offer([], owner, owner, { text: '/ls' });
    assert.ok(s.sent.length > 1);
    let index = 0;
    for (const [i, [, message, , , keyboard, , , format]] of s.sent.entries()) {
        assert.equal(Boolean(keyboard), i === s.sent.length - 1);
        assert.ok(new URLSearchParams({ format_data: JSON.stringify(format) }).toString().length <= 8700);
        for (const { offset, length, url } of format.items) {
            assert.equal(message.slice(offset, offset + length), String(++index).padStart(3, '0'));
            assert.equal(url, `https://vk.ru/im?sel=-99&cmid=${4900 + index}`);
        }
    }
    assert.equal(index, 1000);
    const [heading, ...rows] = s.sent.flatMap(args => args[1].split('\n'));
    assert.equal(heading, 'Поздравления в медиатеке:');
    assert.deepEqual(rows, Array.from({ length: 1000 }, (_, i) => `${String(i + 1).padStart(3, '0')} · #Звукозапись${4901 + i}`));
});

test('ls keeps links and replies to the first part after VK rejects combined formatting', async t => {
    let cmid = 60;
    const s = setup(t, { lookup: present, cmid: () => ++cmid, onSend: args => {
        if (args[7]?.items.length > 1) throw new Error('messages.send 100: invalid format_data');
    } });
    s.seed('audio_message:42:7', owner, 7);
    s.seed('audio_message:42:11', owner, 11);
    await s.offer([], owner, owner, { text: '/ls' });
    const [, first, last] = s.sent;
    assert.equal(first[4], undefined);
    assert.equal(first[1].slice(first[7].items[0].offset, first[7].items[0].offset + 3), '001');
    assert.equal(last[7].items[0].offset, 0);
    assert.equal(last[1], '002 · #Звукозапись11');
    assert.deepEqual(last.slice(2, 4), [undefined, 61]);
    assert.ok(last[4]);
});

test('ls closes and refreshes new lists but does not act on legacy buttons', async t => {
    let cmid = 60;
    const s = setup(t, { lookup: present, listMessages: new Map(), cmid: () => ++cmid, splitText: text => text.split('\n') });
    s.seed('doc:42:100', owner, 7, 20);
    s.seed('audio_message:42:11', owner, 11, 21);
    s.seed('doc:43:100', 43, 7, 20);
    const open = async () => {
        await s.offer([], owner, owner, { text: '/ls' });
        assert.ok(s.sent.slice(-3, -1).every(args => !args[4]));
        const buttons = JSON.parse(s.sent.at(-1)[4]).buttons[0];
        assert.deepEqual(buttons.map(b => b.action.label), ['👎', '❌']);
        return buttons;
    };
    const deletions = () => s.calls.filter(([method]) => method === 'messages.delete').map(([, p]) => [p.peer_id, p.conversation_message_ids]);
    const [dislike, close] = await open();
    await s.tapAudioDelete(dislike, cmid, 43, 43);
    await s.tapAudioDelete(dislike, cmid, owner, 2000000001);
    await s.tapAudioDelete(dislike, cmid - 1);
    assert.deepEqual(deletions(), []);
    await s.tapAudioDelete(close, cmid);
    assert.equal(s.rows().length, 3);
    assert.deepEqual(deletions(), [61, 62, 63].map(id => [owner, id]));
    const stale = button => ({ action: { payload: JSON.stringify({ c: 'voice:list', clear: JSON.parse(button.action.payload).clear, id: 'stale' }) } });
    const replies = s.sent.length;
    await s.tapAudioDelete(stale(close), 70);
    assert.equal(s.sent.length, replies);
    await s.tapAudioDelete(stale(dislike), 71);
    assert.equal(s.sent.length, replies);
    assert.equal(deletions().length, 3);
    await open();
    await s.tapAudioDelete(JSON.parse(s.sent.at(-1)[4]).buttons[0][0], cmid);
    assert.deepEqual(deletions().slice(3), [64, 65, 66].map(id => [owner, id]));
    const refreshed = replies + 3;
    assert.equal(s.sent[refreshed][1], 'Поздравления в медиатеке:');
    assert.deepEqual(s.sent.slice(refreshed + 1, refreshed + 3).map(args => args[1]), ['001 · #Аудиофайл7', '002 · #Звукозапись11']);
    assert.deepEqual(s.sent.slice(refreshed, refreshed + 3).map(args => args[7]?.items[0]?.url),
        [undefined, 'https://vk.ru/im?sel=-99&cmid=7', 'https://vk.ru/im?sel=-99&cmid=11']);
    await s.tapAudioDelete(JSON.parse(s.sent.at(-1)[4]).buttons[0][0], cmid);
    assert.deepEqual(deletions().slice(6), [67, 68, 69].map(id => [owner, id]));
    assert.equal(s.rows().length, 3);
});

test('ls closes persisted exact parts after restart without reading the list post', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'lr-vk-list-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const db = join(dir, 'list.db');
    let cmid = 59;
    const s = setup(t, { db, lookup: present, cmid: () => cmid += 2, splitText: text => text.split('\n') });
    s.seed('audio_message:42:7', owner, 7);
    s.seed('audio_message:42:11', owner, 11);
    await s.offer([], owner, owner, { text: '/ls' });
    const close = JSON.parse(s.sent.at(-1)[4]).buttons[0][1];
    assert.deepEqual(s.sent.map(args => args.slice(2, 4)), [[1, 2], [1, 2], [undefined, 61]]);
    s.close();

    const restarted = setup(t, { db, lookup: () => assert.fail('button must not read the list') });
    await restarted.tapAudioDelete(close, cmid, 43, 43);
    await restarted.tapAudioDelete(close, cmid - 1);
    assert.ok(restarted.calls.every(([method]) => method !== 'messages.delete'));
    const tampered = { action: { payload: JSON.stringify({ c: 'voice:list', clear: false, parts: [62, 64] }) } };
    await restarted.tapAudioDelete(tampered, cmid);
    assert.deepEqual(restarted.calls.filter(([method]) => method === 'messages.delete'), [61, 63, 65].map(id => ['messages.delete', {
        peer_id: owner, conversation_message_ids: id, delete_for_all: 1,
    }]));
    restarted.close();
});

test('ls splits oversized callback payloads into independent blocks', async t => {
    let cmid = Number.MAX_SAFE_INTEGER - 100;
    const s = setup(t, { lookup: present, cmid: () => ++cmid, splitText: text => text.split('\n') });
    for (let i = 1; i <= 30; i++) s.seed(`track:${i}`, owner, i);
    await s.offer([], owner, owner, { text: '/ls' });
    let previous = [];
    let blocks = 0;
    for (const [i, args] of s.sent.entries()) {
        const partCmid = Number.MAX_SAFE_INTEGER - 99 + i;
        if (!args[4]) { previous.push(partCmid); continue; }
        blocks++;
        for (const { action } of JSON.parse(args[4]).buttons[0]) {
            assert.ok(Buffer.byteLength(action.payload) <= 255);
            assert.deepEqual(JSON.parse(action.payload).parts, previous);
        }
        previous = [];
    }
    assert.ok(blocks > 1);
    assert.deepEqual(previous, []);
});

test('existing binding shows a quoted gift row with play and dislike controls', async t => {
    let panelCmid = 60;
    const toasts = [];
    const s = setup(t, { lookup: present, cmid: () => panelCmid++, onAnswer: (_, __, ___, text) => toasts.push(text) });
    s.seed('a', owner, 7, 20, '', 3);
    const repeat = () => s.offer([], owner, owner, { text: '/', reply_message: { from_id: owner, conversation_message_id: 7 } });
    await repeat();
    assert.deepEqual(s.sent.at(-1).slice(0, 4), [owner, '#Звукозапись7', 0, 7]);
    const buttons = JSON.parse(s.sent.at(-1)[4]).buttons[0];
    assert.deepEqual(buttons.map(btn => btn.action.label), ['▶️', '👎']);
    const [play, dislike] = buttons;
    await s.tapAudioDelete(dislike, 60, 43, owner);
    assert.equal(s.rows().length, 1);
    await s.tapAudioDelete(play, 60);
    assert.deepEqual(toasts, ['Показываю подарок']);
    assert.ok(s.calls.some(([method, params]) => method === 'messages.send' && params.attachment === 'photo42_7'));
    assert.equal(s.metadata()[0].sent_count, 3);
    const deleted = () => s.calls.filter(([method]) => method === 'messages.delete').map(([, params]) => params.conversation_message_ids);
    assert.deepEqual(deleted(), []);
    await s.tapAudioDelete(dislike, 60);
    assert.deepEqual(s.rows(), []);
    assert.deepEqual(deleted(), [20, 60]);
});

test('anchor play shows the same gift as ls without advancing rotation', async t => {
    const toasts = [];
    const s = setup(t, { lookup: present, onAnswer: (_, __, ___, text) => toasts.push(text) });
    await s.offer([{ type: 'photo', photo: { id: 101, owner_id: owner } }]);
    await s.tap(s.sent[0]);
    const edit = s.calls.find(([method, params]) => method === 'messages.edit' && params.message === '#Фотофайл2')[1];
    const [dislike, play] = JSON.parse(edit.keyboard).buttons[0];
    assert.deepEqual([dislike.action.label, play.action.label], ['👎', '▶️']);
    const sends = () => s.calls.filter(([method]) => method === 'messages.send').map(([, { random_id, ...params }]) => params);
    await s.tapAudioDelete(play, 4, 43, owner);
    await s.tapAudioDelete(play, 4, owner, 2000000001);
    await s.tapAudioDelete(play, 5);
    assert.deepEqual(sends(), []);
    await s.tapAudioDelete(play, 4);
    assert.equal(toasts.at(-1), 'Показываю подарок');
    await s.offer([], owner, owner, { text: '/ls #Фотофайл2' });
    const expected = { peer_ids: owner, attachment: 'photo42_2', message: 'Private caption' };
    assert.deepEqual(sends(), [expected, expected]);
    assert.equal(s.metadata()[0].sent_count, 0);
    assert.ok(!s.calls.some(([method]) => method === 'messages.delete'));
});

test('reply dislike attempts both deletions and clears SQLite even when VK refuses', async t => {
    for (const deleteError of [false, true]) {
        const s = setup(t, { deleteError, lookup: () => ({ items: [{ peer_id: owner, conversation_message_id: 60,
            reply_message: { peer_id: owner, conversation_message_id: 50 } }] }) });
        await s.offer([document()]);
        await s.voice(s.sent[0]);
        s.seed('doc:43:100', 43, 50);
        const send = s.calls.find(([method]) => method === 'messages.send')[1];
        assert.equal(send.keyboard, undefined);
        assert.ok(!s.calls.some(([method, params]) => method === 'messages.edit' && params.conversation_message_id === 50));
        const [peer, text, , quoted, keyboard, , withCmid] = s.sent.at(-1);
        assert.deepEqual([peer, text, quoted, withCmid], [owner, '#Аудиофайл50', 50, true]);
        const button = JSON.parse(keyboard).buttons[0][0];
        assert.equal(button.action.label, '👎');
        assert.equal(button.color, 'secondary');
        const afterConversion = s.calls.length;
        await s.tapAudioDelete(button, 60, 43);
        await s.tapAudioDelete(button, 60, owner, 2000000001);
        await s.tapAudioDelete(button, 49);
        assert.ok(!s.calls.slice(afterConversion).some(([method]) => method === 'messages.delete'));
        await s.tapAudioDelete(button, 60);
        assert.deepEqual(s.calls.slice(afterConversion).filter(([method]) => method === 'messages.delete').map(([, params]) => params),
            [50, 60].map(cmid => ({ peer_id: owner, conversation_message_ids: cmid, delete_for_all: 1 })));
        assert.deepEqual(s.rows().map(r => r.source_peer), [43]);
    }
});

test('delete button refuses a quote that does not match the saved audio', async t => {
    const s = setup(t, { lookup: () => ({ items: [{ peer_id: owner, conversation_message_id: 60,
        reply_message: { peer_id: owner, conversation_message_id: 51 } }] }) });
    await s.offer([document()]);
    await s.voice(s.sent[0]);
    const [button] = JSON.parse(s.sent.at(-1)[4]).buttons[0];
    const afterConversion = s.calls.length;
    await s.tapAudioDelete(button, 60);
    assert.ok(!s.calls.slice(afterConversion).some(([method]) => method === 'messages.delete'));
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
    assert.match(s.sent[0][1], /050 · #Звукозапись50\n051 · #Звукозапись51$/);
    const { items } = s.sent[0][7];
    assert.equal(items.length, 50);
    assert.ok(items.every(({ offset, length }, i) => s.sent[0][1].slice(offset, offset + length) === String(i + 1).padStart(3, '0')));
    assert.equal(s.rows().length, 51);
});

test('a native voice saves the incoming CMID without fetching, encoding or re-sending', async t => {
    const s = setup(t);
    const voice = { type: 'audio_message', audio_message: { owner_id: owner, id: 9 } };
    await s.offer([voice]);
    assert.equal(s.sent[0][1].split('\n').at(-1), 'Добавить в медиатеку для общих поздравлений?');
    assert.equal(s.calls.length, 0);
    await s.tap(s.sent[0], 'Да', 11);
    await s.tap(s.sent[0], 'Да', owner, 2000000001);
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
    assert.deepEqual(JSON.parse(s.sent[0][4]).buttons[0].map(b => b.action.label), ['Да', 'Нет']);
    await s.tap(s.sent[0], 'Нет');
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
    await s.offer([document()]);
    await s.tap(s.sent[0], 'Нет');
    await s.tap(s.sent[0]);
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
        await s.tap(s.sent.at(-1), i === 2 ? 'Как звукозапись' : 'Да', 43, 43);
        const anchor = i === 2 ? s.sent.at(-1)[1] : s.calls.at(-1)[1].message;
        assert.equal(anchor, ['#Фотофайл3', '#Видеофайл5', '#Аудиофайл50'][i]);
    }
    await s.offer([document()]);
    await s.voice(s.sent.at(-1));
    assert.deepEqual(s.metadata(), ['photo_file', 'video_file', 'audio_file', 'audio_file'].map((media_kind, i) => ({
        media_kind, person_key: i === 3 ? '' : 'Анна 2000-01-07', sent_count: 0,
    })));
    await s.offer([], 43, 43, { text: '/ls' });
    assert.match(s.sent.at(-1)[1], /#Фотофайл3.*\n.*#Видеофайл5.*\n.*#Аудиофайл50/);
    assert.doesNotMatch(s.sent.at(-1)[1], /#Аудиофайл51/);
    assert.deepEqual(s.calls.at(-1), ['messages.getByConversationMessageId',
        { peer_id: 43, conversation_message_ids: '3,5,50' }]);
});

test('VK Music is saved and delivered as a native track without downloading it', async t => {
    const track = { type: 'audio', audio: { owner_id: owner, id: 101, title: 'Track', url: fileUrl, access_key: 'track-key' } };
    const format_data = { version: 1, items: [{ type: 'url', offset: 0, length: 5, url: 'https://example.org' }] };
    const s = setup(t, { lookup: () => ({ items: [{ peer_id: owner, conversation_message_id: 2, attachments: [track],
        text: 'Песня', format_data, reply_message: { text: 'Not included' } }] }) });
    await s.offer([track]);
    assert.match(s.sent[0][1], /Добавить в медиатеку для общих поздравлений\?$/);
    assert.deepEqual(JSON.parse(s.sent[0][4]).buttons[0].map(b => b.action.label), ['Да', 'Нет']);
    await s.tap(s.sent[0], 'Нет');
    assert.deepEqual(s.rows(), []);
    await s.offer([track]);
    await s.tap(s.sent.at(-1));
    assert.equal(s.metadata()[0].media_kind, 'audio');
    await s.offer([], owner, owner, { text: '/ls' });
    assert.match(s.sent.at(-1)[1], /#Трек2/);
    await s.offer([], owner, owner, { text: '/ls #Трек2' });
    assert.equal(s.metadata()[0].sent_count, 0);
    await s.sendGift(2000000001, '');
    const sends = s.calls.filter(([method]) => method === 'messages.send').map(([, { random_id, keyboard, ...args }]) => args);
    assert.deepEqual(sends, [{ peer_ids: owner }, { peer_id: 2000000001 }].map(peer => ({ ...peer, attachment: 'audio42_101_track-key', message: 'Песня', format_data })));
    assert.ok(!s.calls.some(([method]) => method === 'fetch' || method === 'encode'));
});

test('only video documents offer conversion; native video can still be saved', async t => {
    const s = setup(t);
    await s.offer([document(fileUrl, 'mpg')]);
    assert.deepEqual(JSON.parse(s.sent[0][4]).buttons[0].map(b => b.action.label), ['Да', 'Как звукозапись', 'Нет']);
    await s.tap(s.sent[0]);
    await s.offer([{ type: 'video', video: { owner_id: owner, id: 101 } }], owner, owner, { conversation_message_id: 3 });
    assert.deepEqual(JSON.parse(s.sent.at(-1)[4]).buttons[0].map(b => b.action.label), ['Да', 'Нет']);
    await s.tap(s.sent.at(-1));
    assert.deepEqual(s.rows().map(r => r.source_cmid), [2, 3]);
    assert.ok(!s.calls.some(([method]) => ['fetch', 'encode', 'messages.send'].includes(method)));
});

test('consented audio file is uploaded as voice and saves the returned CMID', async t => {
    const log = t.mock.method(console, 'log', () => {});
    const source = fileUrl + '?signature=source';
    const monoOgg = 'https://cdn.example/mono.ogg';
    const s = setup(t, { save: {
        audio_message: { owner_id: -99, id: 3, access_key: 'key', link_ogg: monoOgg, duration: 150 },
    } });
    const attachment = document(source);
    attachment.doc.title = '🎵 Original Track.mp3';
    await s.offer([attachment]);
    assert.deepEqual(s.calls, []);
    await s.voice(s.sent[0]);
    assert.deepEqual(s.calls.slice(1, 6), [
        ['fetch', source], ['encode', 'input audio'],
        ['docs.getMessagesUploadServer', { peer_id: owner, type: 'audio_message' }],
        ['fetch', uploadUrl], ['docs.save', { file: 'upload-ticket', title: 'greeting.ogg' }],
    ]);
    const { random_id, ...send } = s.calls[6][1];
    assert.ok(random_id > 0);
    const { format_data, ...plainSend } = send;
    assert.deepEqual(plainSend, { peer_ids: owner, attachment: 'audio_message-99_3_key', message: '🎵 Original Track',
        forward: JSON.stringify({ peer_id: owner, conversation_message_ids: [2], is_reply: true }) });
    assert.deepEqual(s.stereoCmids(), [2]);
    assert.deepEqual(JSON.parse(format_data), { version: 1, items: [{ type: 'url', offset: 0, length: 17, url: monoOgg }] });
    assert.equal(s.calls.filter(c => c[0] === 'messages.send').length, 1);
    assert.equal(s.sent.filter(([, text]) => text === '#Аудиофайл50').length, 1);
    assert.ok(!s.calls.some(([method, params]) => method === 'messages.edit' && params.message === '#Аудиофайл50'));
    assert.deepEqual(s.calls.at(-1), ['messages.delete', { peer_id: owner, conversation_message_ids: 4, delete_for_all: 1 }]);
    assert.deepEqual(s.rows().map(r => ({ ...r })), [{ source_key: 'doc:42:100', source_peer: 42, source_cmid: 50 }]);
    const records = log.mock.calls.map(call => call.arguments);
    assert.deepEqual(records
        .filter(([event]) => event === 'VK voice library: confirmation')
        .map(([, data]) => JSON.parse(data)), [{ stage: 'saved-voice', peer: owner, cmid: 4,
        sourceCmid: 2, voiceCmid: 50, viaPreview: false, duration: 150 }]);
    assert.doesNotMatch(JSON.stringify(records), /signature=source|https:\/\/cdn\.example/);
});

test('voice conversion keeps the progress message as the anchor if the reply is unconfirmed', async t => {
    const s = setup(t, { cmid: () => 50 });
    await s.offer([document()]);
    await s.voice(s.sent[0]);
    assert.equal(s.rows()[0].source_cmid, 50);
    assert.ok(!s.calls.some(([method]) => method === 'messages.delete'));
    assert.equal(s.calls.at(-1)[0], 'messages.edit');
    assert.equal(s.calls.at(-1)[1].message, '#Аудиофайл50');
});

test('unexpected HTML is detected without logging page content', async t => {
    const log = t.mock.method(console, 'log', () => {});
    for (const type of ['text/html', 'application/octet-stream']) {
        const s = setup(t, { download: () => new Response('<!doctype html><title>private response</title>',
            { headers: { 'content-type': type } }) });
        await s.offer([document(fileUrl, 'mp4')]);
        await s.voice(s.sent[0]);
        assert.ok(!s.calls.some(([method]) => method === 'encode'));
    }
    assert.doesNotMatch(JSON.stringify(log.mock.calls.map(call => call.arguments)), /private response/);
});

test('VK document preview resolves only the matching document to complete CDN media', async t => {
    const fixture = await readFile(new URL('./vk-doc-preview-4690.html', import.meta.url), 'utf8');
    const preview = 'https://vk.ru/doc229928246_710676206';
    const cdn = 'https://psv4.vkuserphoto.ru/s/v1/d2/REDACTED/WhatsApp_Video_2021-12-31_at_17_14_05.mp4';
    const publicMedia = 'https://example.com/media';
    const html = fixture.replace('12552338', '11');
    const log = t.mock.method(console, 'log', () => {});
    for (const [page, second, expected, reason] of [
        [html, () => new Response('input audio'), [preview, cdn]],
        [html.replace('Docs.initDoc', 'Docs.other'), null, [preview], 'missing-init-doc'],
        [html.replace('"docSize":11', '"docSize":invalid'), null, [preview], 'invalid-init-doc-json'],
        [html.replace('710676206', '710676207'), null, [preview], 'document-identity-mismatch'],
        [html.replaceAll('psv4.vkuserphoto.ru', '127.0.0.1'), null, [preview], 'document-download-source'],
        [html, url => url.href === cdn ? Response.redirect(publicMedia) : new Response('input audio'), [preview, cdn, publicMedia]],
        [html, () => Response.redirect('https://127.0.0.1/media'), [preview, cdn], 'document-download-source'],
        [html, () => new Response('input audio', { status: 206, headers: { 'content-range': 'bytes 0-10/22' } }),
            [preview, cdn], 'partial-document'],
        [html, () => new Response('short'), [preview, cdn], 'document-size-mismatch'],
    ]) {
        const from = log.mock.calls.length;
        const s = setup(t, { download: (_signal, url) => url.href === preview
            ? new Response(Buffer.from(page, 'latin1'), { headers: { 'content-type': 'text/html; charset=windows-1251' } }) : second(url) });
        const attachment = document(preview, 'mp4');
        Object.assign(attachment.doc, { owner_id: 229928246, id: 710676206 });
        await s.offer([attachment]);
        await s.voice(s.sent[0]);
        assert.deepEqual(s.calls.filter(([method, url]) => method === 'fetch' && url !== uploadUrl).map(([, url]) => url), expected);
        assert.deepEqual(s.calls.filter(([method]) => method === 'encode'), reason ? [] : [['encode', 'input audio']]);
        assert.equal(s.metadata()[0].media_kind, reason ? 'video_file' : 'audio_file');
        const events = log.mock.calls.slice(from).map(call => call.arguments)
            .filter(([event]) => event === 'VK voice library: confirmation')
            .map(([, data]) => JSON.parse(data));
        if (!reason) assert.deepEqual(events, [{ stage: 'saved-voice', peer: owner, cmid: 4,
            sourceCmid: 2, voiceCmid: 50, viaPreview: true, duration: null }]);
        const failures = events.filter(data => data.stage === 'doc-preview-failed');
        assert.deepEqual(failures.map(data => data.reason), reason ? [reason] : []);
        if (reason === 'partial-document') assert.equal(failures[0].contentRange, 'bytes 0-10/22');
        if (reason === 'document-size-mismatch') assert.deepEqual(failures[0], {
            stage: 'doc-preview-failed', peer: owner, cmid: 4, reason, status: 200, bytes: 5, expectedBytes: 11,
        });
    }
    assert.doesNotMatch(JSON.stringify(log.mock.calls.map(call => call.arguments)), /REDACTED/);
});

test('failed voice conversion keeps the original without unsafe downloads or retries', async t => {
    for (const [opts, absent] of [
        [{ download: () => Response.redirect('https://127.0.0.1/file') }, 'encode'],
        [{ encodeError: true }, 'docs.getMessagesUploadServer'],
        [{ save: {} }, 'messages.send'],
        [{ send: [{ peer_id: owner, error: { error_code: 15 }, conversation_message_id: 7 }] }, 'never-called'],
    ]) {
        const s = setup(t, opts);
        await s.offer([document()]);
        await s.voice(s.sent[0]);
        assert.equal(s.rows()[0].source_cmid, 2);
        assert.equal(s.metadata()[0].media_kind, 'files');
        assert.match(s.calls.at(-1)[1].message, /Сохранён оригинал/);
        assert.ok(!s.calls.some(c => c[0] === absent));
    }
});

test('permanent upload rejection does not retry and does not block the next archive track', async t => {
    const log = t.mock.method(console, 'error', () => {});
    let uploads = 0;
    const s = setup(t, { download: () => new Response(tgz(['first.flac', 'source'], ['next.flac', 'next'])),
        upload: () => ++uploads === 1 ? Response.json({ error: 'invalid_file' }) : undefined });
    await s.offer([document(fileUrl, 'tgz')]);
    await s.voice(s.sent[0]);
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
    const work = s.voice(s.sent[0]);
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
    const work = s.voice(s.sent[0]);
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
    for (const [download, reason, , details] of [
        [() => new Response(null, { status: 403, headers: { 'Content-Length': '10500000' } }), 'http', /HTTP 403/, /"status":403/],
        [() => Response.redirect('https://127.0.0.1/' + secret), 'source', /публичные HTTPS-адреса/, /"host":"127.0.0.1"/],
        [() => { throw Object.assign(new Error(secret), { code: 'VK_DOWNLOAD_PRIVATE_IP' }); }, 'source', /публичные HTTPS-адреса/, /"code":"VK_DOWNLOAD_PRIVATE_IP"/],
        [() => { throw new Error(secret, { cause: { code: 'ENOTFOUND' } }); }, 'network', /Сетевой сбой/, /"code":"ENOTFOUND"/],
        [() => { throw new DOMException(secret, 'TimeoutError'); }, 'timeout', /Истекло время/, /"host":"cs1.userapi.com"/],
        [() => new Response(null), 'empty', /пустое вложение/, /"status":200/],
    ]) {
        const s = setup(t, { download });
        await s.offer([document()]);
        await s.voice(s.sent[0]);
        assert.match(s.calls.at(-1)[1].message, /Сохранён оригинал/);
        assert.equal(s.rows()[0].source_cmid, 2);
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
        await s.voice(s.sent[0]);
        assert.equal(s.calls.some(c => c[0] === 'fetch' && c[1] === url), allowed);
        assert.equal(s.rows()[0].source_cmid, allowed ? 50 : 2);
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
        Buffer.from(name).copy(header, 0, 0, 100);
        header.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
        header.fill(32, 148, 156);
        header.write(type, 156);
        header.write('ustar\0', 257);
        header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
        return [header, data, Buffer.alloc((512 - data.length % 512) % 512)];
    });
    return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

test('headphones repack only the matching track without transcoding it', async t => {
    const group = 2000000001;
    const archive = tgz(['folder/Песня.mp3', 'original stereo'], ['Первый.flac', 'other data']);
    const payload = { c: 'voice:original', source_peer: owner, source_cmid: 7, stereo_cmid: 5 };
    const button = { action: { type: 'callback', payload: JSON.stringify(payload) } };
    let title = 'Песня', name = 'Подборка.tgz';
    const uploads = [], uploadUrls = [];
    const toasts = [];
    let rejectUpload = false, cancelUpload = false;
    const s = setup(t, {
        download: () => new Response(archive), save: { doc: { owner_id: -99, id: 51 } },
        lookup: ({ peer_id: peer, conversation_message_ids: cmid }) => {
            assert.equal(toasts.at(-1), 'Готовлю исходное вложение…');
            return { items: Number(cmid) === 90
                ? [{ peer_id: peer, conversation_message_id: 90, from_id: -99, text: title, keyboard: JSON.stringify({ buttons: [[button]] }) }]
                : [{ peer_id: peer, conversation_message_id: 5, attachments: [{ type: 'doc', doc: { id: 100, owner_id: owner, title: name, url: fileUrl, ext: 'tgz' } }] }] };
        },
        inspectUpload: async file => uploads.push([file.name, Buffer.from(await file.arrayBuffer())]),
        onAnswer: (_, __, ___, text) => toasts.push(text),
        uploadServer: () => `${uploadUrl}?attempt=${uploadUrls.length + 1}`,
        upload: async (signal, url) => {
            uploadUrls.push(url);
            if (cancelUpload) {
                const cross = JSON.parse(s.sent.at(-1)[4]).buttons[0][0];
                assert.equal(cross.color, 'secondary');
                await s.tapAudioDelete(cross, 60, 44, group);
                assert.equal(signal.aborted, false);
                await s.tapAudioDelete(cross, 60, 43, group);
                signal.throwIfAborted();
            }
            if (rejectUpload) return new Response(null, { status: 415 });
            if (uploadUrls.length === 1) return new Response(null, { status: 404 });
            if (uploadUrls.length === 2) return Response.json({ error: 'no_file' });
            if (uploadUrls.length === 3) return new Response('<html>upload preview</html>');
            if (uploadUrls.length === 4) return new Response(null, { status: 504 });
            return Response.json({ file: 'upload-ticket' });
        },
    });
    s.seed('mono', owner, 7, null, '', 0, 5);
    await s.tapAudioDelete(button, 90, 43, group);
    const sends = () => s.calls.filter(([method]) => method === 'messages.send').map(([, args]) => [args.peer_id, args.attachment]);
    assert.deepEqual(sends(), [[group, 'doc-99_51']]);
    const [[filename, input]] = uploads;
    assert.equal(filename, 'Песня.tgz');
    assert.equal(execFileSync('tar', ['--quoting-style=literal', '-tzf', '-'], { input, encoding: 'utf8' }).trim(), 'Песня.mp3');
    assert.equal(execFileSync('tar', ['-xOzf', '-'], { input, encoding: 'utf8' }), 'original stereo');
    title = 'Нет совпадения';
    await s.tapAudioDelete(button, 90, 43, group);
    assert.equal(sends().length, 1);
    title = 'Пе';
    await s.tapAudioDelete(button, 90, 43, group);
    assert.equal(sends().length, 1);
    title = 'Песня';
    name = 'Песня (оригинал).tgz';
    await s.tapAudioDelete(button, 90, 43, group);
    assert.deepEqual(sends().at(-1), [group, 'doc42_100']);
    assert.deepEqual(uploadUrls, [1, 2, 3, 4, 5].map(attempt => `${uploadUrl}?attempt=${attempt}`));
    assert.deepEqual(uploads, Array(5).fill(uploads[0]));
    name = 'Подборка.tgz';
    rejectUpload = true;
    await s.tapAudioDelete(button, 90, 43, group);
    assert.deepEqual(sends().at(-1), [group, 'doc42_100']);
    assert.equal(s.sent.at(-1)[1], 'Не удалось загрузить дорожку. Отправлен весь исходный архив.');
    assert.ok(toasts.every(text => text === 'Готовлю исходное вложение…'));
    const delivered = sends().length;
    cancelUpload = true;
    await s.tapAudioDelete(button, 90, 43, group);
    assert.equal(sends().length, delivered);
    assert.equal(toasts.at(-1), 'Останавливаю обработку');
    assert.equal(s.calls.at(-1)[1].conversation_message_ids, 60);
});

test('TGZ and tar.gz extract one audio file only after confirmation', async t => {
    const archive = tgz(['folder/', '', '5'], ['folder/track.mp3', 'input audio']);
    for (const [ext, title] of [['tgz', ''], ['gz', 'Greeting.TAR.GZ']]) {
        const s = setup(t, { download: () => new Response(archive) });
        const attachment = document(fileUrl, ext);
        attachment.doc.title = title;
        await s.offer([attachment]);
        assert.deepEqual(s.calls, []);
        await s.tap(s.sent[0], 'Нет');
        assert.deepEqual(s.calls.map(c => c[0]), ['messages.delete']);
        await s.offer([attachment]);
        await s.voice(s.sent[1]);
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

test('GNU and PAX TAR archives preserve long Cyrillic MP3 and FLAC names with spaces', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'lr-archive-names-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const names = ['Длинное название песни '.repeat(3) + 'один.mp3', 'Длинное название записи '.repeat(3) + 'два.flac'];
    for (const name of names) await writeFile(join(dir, name), name.slice(-4));
    for (const format of ['gnu', 'pax']) {
        const archive = execFileSync('tar', ['--format=' + format, '-czf', '-', '--', ...names], { cwd: dir });
        const s = setup(t, { download: () => new Response(archive) });
        await s.offer([document(fileUrl, 'tgz')]);
        await s.voice(s.sent[0]);
        assert.deepEqual(s.calls.filter(c => c[0] === 'encode').map(c => c[1]), ['.mp3', 'flac']);
        assert.equal(s.sent.at(-1)[1], `Архив:\n• ${names.join('\n• ')}\n#Аудиофайл50`);
    }
});

test('legacy TAR accepts one zero block and decodes a Windows-1251 filename', async t => {
    const raw = gunzipSync(tgz([Buffer.from('d2e5f1f220312e666c6163', 'hex'), 'flac']));
    const s = setup(t, { download: () => new Response(gzipSync(raw.subarray(0, -512))) });
    await s.offer([document(fileUrl, 'tgz')]);
    await s.voice(s.sent[0]);
    assert.deepEqual(s.calls.find(c => c[0] === 'encode'), ['encode', 'flac']);
    assert.equal(s.sent.at(-1)[1], 'Архив:\n• Тест 1.flac\n#Аудиофайл50');
});

test('archive tracks are sent separately; a failed track does not block later tracks or duplicate others on retry', async t => {
    const archive = tgz(['first.mp3', 'first'], ['readme.txt', 'ignored'], ['bad.mp3', 'retry'], ['last.wav', 'last']);
    let fail = true;
    const s = setup(t, { download: () => new Response(archive), encodeError: bytes => fail && bytes.toString() === 'retry' });
    await s.offer([{ type: 'video_message', video_message: { owner_id: owner, id: 10 } }]);
    await s.tap(s.sent[0]);
    assert.equal(s.calls.at(-1)[1].message, '#Видеозапись2');
    await s.offer([document(fileUrl, 'tgz')]);
    await s.voice(s.sent[1]);
    assert.deepEqual(s.rows().filter(r => r.source_key.startsWith('doc:')).map(r => [r.source_key, r.source_cmid]), [
        ['doc:42:100:archive:0', 50], ['doc:42:100:archive:2', 51],
    ]);
    assert.equal(s.sent.at(-1)[1], 'Архив:\n• first.mp3\n• readme.txt\n• bad.mp3 (не удалось добавить)\n• last.wav\n#Аудиофайл50');
    assert.equal(s.sent.at(-1)[3], 50);
    fail = false;
    await s.offer([document(fileUrl, 'tgz')]);
    await s.voice(s.sent.at(-1));
    assert.deepEqual(s.calls.filter(c => c[0] === 'encode').map(c => c[1]), ['first', 'retry', 'last', 'retry']);
    assert.equal(s.rows().find(r => r.source_key.endsWith(':1')).source_cmid, 52);
    assert.equal(s.sent.at(-1)[1], 'Архив:\n• first.mp3\n• readme.txt\n• bad.mp3\n• last.wav\n#Аудиофайл52');
});

test('malformed or unsupported TGZ never reaches the encoder', async t => {
    for (const archive of [Buffer.from('bad archive'), gzipSync(Buffer.alloc(21 * 1024 ** 2)),
        tgz(['link.mp3', '', '2'])]) {
        const s = setup(t, { download: () => new Response(archive) });
        await s.offer([document(fileUrl, 'tgz')]);
        await s.voice(s.sent[0]);
        assert.equal(s.rows()[0].source_cmid, 2);
        assert.match(s.calls.at(-1)[1].message, /Сохранён оригинал/);
        assert.ok(!s.calls.some(c => c[0] === 'encode'));
    }
});

test('an archive with only non-audio files lists them without sending voice', async t => {
    const s = setup(t, { download: () => new Response(tgz(['readme.txt', 'not audio'])) });
    await s.offer([document(fileUrl, 'tgz')]);
    await s.voice(s.sent[0]);
    assert.match(s.calls.at(-1)[1].message, /Сохранён оригинал/);
    assert.equal(s.rows()[0].source_cmid, 2);
    assert.ok(!s.calls.some(c => c[0] === 'encode'));
});

test('an archive larger than 20 MiB with more than ten tracks is accepted', async t => {
    const bytes = 21 * 1024 ** 2;
    const archive = tgz(['large.mp3', randomBytes(bytes)], ...Array.from({ length: 10 }, (_, i) => [`${i}.mp3`, 'audio']));
    assert.ok(archive.length > 20 * 1024 ** 2);
    const s = setup(t, { download: () => new Response(archive, { headers: { 'content-length': String(archive.length) } }) });
    await s.offer([document(fileUrl, 'tgz')]);
    await s.voice(s.sent[0]);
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
        const work = s.voice(s.sent[0]);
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
    const work = s.voice(s.sent[0]);
    await reached.promise;
    await s.cancel();
    await work;
    assert.equal(attempts, 2);
    assert.deepEqual(s.rows().map(r => r.source_cmid), [50]);
    assert.match(s.calls.at(-1)[1].message, /отменена.*Добавлено записей: 1/);
});

test('MPEG documents can convert renamed MP3 and fall back for video without audio', { skip: !process.argv.includes('--ffmpeg') }, async t => {
    const mp3 = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.2', '-f', 'mp3', '-']);
    const video = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:d=0.2', '-c:v', 'mpeg1video', '-f', 'mpeg', '-']);
    for (const ext of ['mpg', 'mpeg']) {
        const s = setup(t, { download: () => new Response(mp3) });
        const file = document(fileUrl, ext === 'mpg' ? 'bin' : ext);
        file.doc.title = `Запись.${ext}`;
        await s.offer([file]);
        await s.tap(s.sent[0], 'Нет');
        assert.ok(!s.calls.some(([method]) => method === 'fetch'));
        await s.offer([file]);
        await s.voice(s.sent.at(-1));
        assert.equal(s.calls.find(([method]) => method === 'messages.send')[1].message, 'Запись');
        assert.equal(s.metadata()[0].media_kind, 'audio_file');
        await s.offer([file]);
        assert.match(s.sent.at(-1)[1], /^#Аудиофайл/);
    }
    const errors = t.mock.method(console, 'error', () => {});
    const s = setup(t, { download: () => new Response(video), encode: encodeOgg });
    await s.offer([document(fileUrl, 'mpeg')]);
    await s.voice(s.sent[0]);
    const failure = errors.mock.calls.find(({ arguments: [message] }) => message === 'VK voice library: ffmpeg failed');
    assert.ok(failure);
    const { args, code, signal, stdout, stderr } = JSON.parse(failure.arguments[1]);
    assert.deepEqual(args.slice(args.indexOf('-map'), args.indexOf('-map') + 2), ['-map', '0:a:0']);
    assert.equal(code, 1);
    assert.equal(signal, null);
    assert.equal(stdout, '');
    assert.match(stderr, /0:a:0/);
    assert.ok(!s.calls.some(([method]) => method === 'messages.send'));
    assert.equal(s.metadata()[0].media_kind, 'video_file');
    assert.equal(s.rows()[0].source_cmid, 2);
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
            source_key: 'doc:42:100', source_peer: 42, source_cmid: 50, stereo_cmid: null,
            media_kind: '', person_key: '', sent_count: 0, anchor_cmid: null,
        });
    } finally { store.close(); }
});

test('SQLite drops obsolete media schema without losing gift data on reopening', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'lr-voice-cleanup-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'voice.db');
    const store = createStore(path);
    try {
        assert.equal(store.q1("SELECT name FROM sqlite_schema WHERE name='voice_list_panels'"), undefined);
        assert.ok(!store.qa('PRAGMA table_info(voice_greetings)').some(col => col.name === 'stereo_url'));
        store.sq().exec(`ALTER TABLE voice_greetings ADD COLUMN stereo_url TEXT;
            CREATE TABLE voice_list_panels(id TEXT, parts TEXT);
            INSERT INTO voice_list_panels VALUES('legacy', '[50]');
            INSERT INTO voice_greetings(source_key,source_peer,source_cmid,stereo_cmid,stereo_url,person_key,sent_count,anchor_cmid)
            VALUES('doc:42:100',42,50,7,'obsolete','Анна 2000-01-07',3,51);`);
        store.close();
        for (let i = 0; i < 2; i++) {
            assert.equal(store.q1("SELECT name FROM sqlite_schema WHERE name='voice_list_panels'"), undefined);
            assert.deepEqual({ ...store.q1('SELECT * FROM voice_greetings') }, {
                source_key: 'doc:42:100', source_peer: 42, source_cmid: 50, stereo_cmid: 7,
                media_kind: '', person_key: 'Анна 2000-01-07', sent_count: 3, anchor_cmid: 51,
            });
            store.close();
        }
    } finally { store.close(); }
});
