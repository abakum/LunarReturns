"use strict";

const { execFile } = require('node:child_process');
const { randomBytes, randomInt } = require('node:crypto');
const dns = require('node:dns');
const { createReadStream, createWriteStream, openAsBlob } = require('node:fs');
const { mkdtemp, open, rm, stat } = require('node:fs/promises');
const https = require('node:https');
const { BlockList, isIP } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { createGunzip } = require('node:zlib');
const exec = promisify(execFile);

const TTL = 30 * 60 * 1000;
const EMPTY_KEYBOARD = JSON.stringify({ inline: true, buttons: [] });
const AUDIO_EXT = /^(?:aac|ac3|aif|aiff|alac|amr|ape|au|caf|flac|m4a|m4b|mp3|oga|ogg|opus|wav|webm|wma|wv)$/i;
const TGZ_EXT = /^(?:tgz|tar\.gz)$/i;
const AUDIO_FORMATS = 'aac,ac3,aiff,amr,ape,asf,au,caf,flac,matroska,webm,mov,mp3,ogg,wav,wv';
const DOWNLOAD_ERRORS = {
    url: 'ВК передал некорректную ссылку на вложение.',
    source: 'Для скачивания вложения разрешены только публичные HTTPS-адреса.',
    redirect: 'Сервер ВК не вернул рабочую ссылку для скачивания.',
    empty: 'Сервер ВК вернул пустое вложение.',
    timeout: 'Истекло время скачивания вложения из ВК.',
    network: 'Сетевой сбой при скачивании вложения из ВК.',
    disk: 'Не удалось записать вложение во временный каталог.',
};

const blocked = new BlockList();
for (const [base, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
    ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]])
    blocked.addSubnet(base, prefix);
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [base, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]])
    blocked.addSubnet(base, prefix, 'ipv6');

function publicAddress(address, family) {
    return isIP(address) === family && (family === 4 ? !blocked.check(address)
        : globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6'));
}

function publicLookup(host, options, done, resolve = dns.lookup) {
    resolve(host, { all: true }, (err, addresses) => {
        if (err) return done(err);
        if (!addresses.length || addresses.some(({ address, family }) => !publicAddress(address, family)))
            return done(Object.assign(new Error('Non-public download address'), { code: 'VK_DOWNLOAD_PRIVATE_IP' }));
        if (options.all) return done(null, addresses);
        done(null, addresses[0].address, addresses[0].family);
    });
}

function fetchPublicMedia(url, { signal }) {
    // Resolve inside the connection's lookup, so it cannot resolve again after the check.
    return new Promise((resolve, reject) => {
        https.get(url, { signal, agent: false, lookup: publicLookup, rejectUnauthorized: true }, res => {
            const status = res.statusCode;
            resolve({ status, ok: status >= 200 && status < 300,
                headers: new Headers(res.headers), body: Readable.toWeb(res) });
        }).once('error', reject);
    });
}

class DownloadError extends Error {
    constructor(reason, details) {
        super(reason === 'http' ? `Сервер скачивания ВК ответил HTTP ${details.status}.` : DOWNLOAD_ERRORS[reason]);
        this.reason = reason;
        this.details = details;
    }
}

function audioError(stage, err) {
    const message = err?.message || '';
    const transport = err?.cause?.code || err?.code;
    const detail = /^(?:docs\.\w+|messages\.(?:send|edit)) (?:HTTP )?\d+/.exec(message)?.[0]
        || (/^[A-Z][A-Z_0-9]{1,49}$/.test(transport || '') ? transport : 'request failed');
    return Object.assign(new Error(detail), { stage });
}

async function download(url, fetchMedia, destination, signal) {
    const parseUrl = (value, base, details) => {
        try { return new URL(value, base); }
        catch { throw new DownloadError('url', details); }
    };
    for (let redirects = 0; redirects <= 4; redirects++) {
        const target = parseUrl(url, undefined, { redirects });
        const details = { host: target.hostname, redirects };
        const address = target.hostname.replace(/^\[|\]$/g, '');
        const family = isIP(address);
        if (target.protocol !== 'https:' || target.port || target.username || target.password || (family && !publicAddress(address, family)))
            throw new DownloadError('source', details);
        try {
            const res = await fetchMedia(target, { redirect: 'manual', signal });
            details.status = res.status;
            if ([301, 302, 303, 307, 308].includes(res.status)) {
                await res.body?.cancel().catch(() => {});
                const location = res.headers.get('location');
                if (!location || redirects === 4) throw new DownloadError('redirect', details);
                url = parseUrl(location, target, details);
                continue;
            }
            if (!res.ok) {
                await res.body?.cancel().catch(() => {});
                throw new DownloadError('http', details);
            }
            if (!res.body) throw new DownloadError('empty', details);
            await pipeline(res.body, createWriteStream(destination), { signal });
            if (!(await stat(destination)).size) throw new DownloadError('empty', details);
            return;
        } catch (err) {
            signal.throwIfAborted();
            if (err instanceof DownloadError) throw err;
            const code = err?.cause?.code || err?.code;
            if (typeof code === 'string' && /^[A-Z][A-Z_0-9]{1,49}$/.test(code)) details.code = code;
            if (code === 'VK_DOWNLOAD_PRIVATE_IP') throw new DownloadError('source', details);
            if (['ENOSPC', 'EDQUOT', 'EFBIG', 'EACCES', 'EROFS'].includes(code)) throw new DownloadError('disk', details);
            const timeout = err?.name === 'TimeoutError' || /TIME(?:DOUT|OUT)/.test(details.code || '');
            throw new DownloadError(timeout ? 'timeout' : 'network', details);
        }
    }
}

async function encodeOgg(input, output, signal) {
    signal.throwIfAborted();
    await exec('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-y', '-filter_threads', '1', '-protocol_whitelist', 'file',
        '-format_whitelist', AUDIO_FORMATS, '-threads', '1', '-i', input,
        '-map', '0:a:0', '-vn', '-map_metadata', '-1', '-ac', '1', '-ar', '48000',
        '-c:a', 'libopus', '-b:a', '256k', '-vbr', 'on', '-f', 'ogg', output],
    { signal, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
    signal.throwIfAborted();
    const file = await open(output);
    try {
        const header = Buffer.alloc(64);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        const opusHead = header.subarray(0, bytesRead).indexOf('OpusHead');
        if (opusHead < 0 || header[opusHead + 9] !== 1) throw new Error('Unexpected local Opus channel count');
        console.log('VK voice library: encoded', JSON.stringify({ profile: 'mono', channels: 1 }));
    } finally { await file.close(); }
}

async function* filesFromTar(path, signal) {
    const field = (buffer, start, end) => buffer.subarray(start, end).toString('utf8').split('\0', 1)[0].trim();
    const octal = (buffer, start, end) => {
        const value = field(buffer, start, end);
        return /^[0-7]+$/.test(value) ? Number.parseInt(value, 8) : NaN;
    };
    const archive = await open(path);
    try {
        const { size: length } = await archive.stat();
        const header = Buffer.alloc(512);
        for (let offset = 0; offset + 512 <= length;) {
            signal.throwIfAborted();
            if ((await archive.read(header, 0, 512, offset)).bytesRead !== 512) break;
            if (header.every(byte => byte === 0)) {
                if (offset + 1024 <= length) {
                    for await (const chunk of createReadStream(path, { start: offset + 512, signal }))
                        if (chunk.some(byte => byte !== 0)) throw new Error('Invalid tar trailer');
                    return;
                }
                break;
            }
            const checksum = header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0);
            const type = header[156];
            const size = octal(header, 124, 136);
            const start = offset + 512;
            offset = start + Math.ceil(size / 512) * 512;
            if (checksum !== octal(header, 148, 156) || !Number.isSafeInteger(offset) || offset > length) break;
            if (type === 53 && size === 0) continue; // Directory records do not yield files.
            if (type !== 0 && type !== 48) break;
            const name = field(header, 0, 100).split('/').pop();
            const audio = size > 0 && name.includes('.') && AUDIO_EXT.test(name.split('.').pop());
            yield { name, audio, start, end: start + size - 1 };
        }
        throw new Error('Invalid audio archive');
    } finally { await archive.close(); }
}

const MEDIA_TAGS = { audio_message: 'Звукозапись', video_message: 'Видеозапись', audio_file: 'Аудиофайл',
    video_file: 'Видеофайл', photo_file: 'Фотофайл', files: 'Файлы' };
const mediaAnchor = (kind, cmid) => `#${MEDIA_TAGS[kind]}${cmid}`;
function greetingAnchor({ source_key, source_cmid, media_kind }) {
    const kind = media_kind || (source_key.startsWith('doc:') ? 'audio_file' : source_key.split(':', 1)[0]);
    return mediaAnchor(Object.hasOwn(MEDIA_TAGS, kind) ? kind : 'audio_message', source_cmid);
}

function anchorCmid(tag) {
    const cmid = Number(/^#[а-яё]+([1-9]\d*)$/i.exec(tag)?.[1]);
    return Number.isSafeInteger(cmid) && Object.keys(MEDIA_TAGS).some(kind => mediaAnchor(kind, cmid).toLowerCase() === tag)
        ? cmid : null;
}

function createVoiceLibrary({ qa, q1, qr, vkApi, queueSend, messagesSend, answerEvent,
    fetchMedia = fetchPublicMedia, fetchUpload = fetch, encode = encodeOgg }) {
    const pending = new Map();
    const active = new Map();
    const isPrivateUser = (peer, user) => Number.isSafeInteger(peer) && peer > 0 && peer < 2000000000 && peer === user;
    const button = (label, id, accept) => ({ color: accept ? 'positive' : 'secondary',
        action: { type: 'callback', label, payload: JSON.stringify({ c: 'voice:add', id, accept }) } });
    const deleteKeyboard = JSON.stringify({ inline: true, buttons: [[{ color: 'secondary', action: {
        type: 'callback', label: '❌', payload: JSON.stringify({ c: 'voice:delete', reply: true }),
    } }]] });
    const stored = (key, peer) => q1('SELECT source_cmid FROM voice_greetings WHERE source_key=? AND source_peer=? AND source_cmid>0', key, peer);

    async function sendAnchor(peer, kind, cmid, summary = '') {
        const reply = await messagesSend(peer, summary + mediaAnchor(kind, cmid), 0, cmid, deleteKeyboard, undefined, true);
        const item = Array.isArray(reply) && reply.find(row => row.peer_id === peer);
        const id = item?.conversation_message_id;
        if (item?.error || !Number.isSafeInteger(id) || id <= 0 || id === cmid) throw new Error('Anchor reply not confirmed');
        return id;
    }

    async function sendAudio(peer, output, signal, name, deferAnchor) {
        signal.throwIfAborted();
        const type = 'audio_message';
        const filename = 'greeting.ogg';
        const at = (stage, operation) => Promise.resolve().then(operation).catch(err => { throw audioError(stage, err); });
        const reject = (stage, reason) => { throw Object.assign(new Error(reason), { stage }); };
        const uploadParams = { peer_id: peer, type };
        let res;
        for (let attempt = 1; ; attempt++) {
            signal.throwIfAborted();
            const up = await at('upload-server', () => vkApi('docs.getMessagesUploadServer', uploadParams, signal));
            if (!up?.upload_url) reject('upload-server', 'VK returned no upload URL');
            const form = new FormData();
            form.append('file', await at('upload', () => openAsBlob(output, { type: 'audio/ogg' })), filename);
            res = await at('upload', () => fetchUpload(up.upload_url, { method: 'POST', body: form, signal }));
            if (res.ok) break;
            await res.body?.cancel().catch(() => {});
            if (res.status !== 408 && res.status !== 429 && res.status < 500) reject('upload', 'HTTP ' + res.status);
            console.warn(`VK voice library: mono upload HTTP ${res.status}; retry ${attempt + 1}`);
            await delay(Math.min(attempt, 10) * 1000, undefined, { signal });
        }
        const upload = await at('upload', () => res.json());
        if (typeof upload?.file !== 'string' || !upload.file || upload.error) {
            const code = upload?.error;
            const safe = typeof code === 'string' && /^[a-z0-9_ -]{1,60}$/i.test(code) ? ': ' + code : '';
            reject('upload', 'VK did not accept the file' + safe);
        }
        signal.throwIfAborted();
        const saved = await at('save', () => vkApi('docs.save', { file: upload.file, title: filename }, signal));
        const media = saved?.[type];
        if (!Number.isSafeInteger(media?.owner_id) || !Number.isSafeInteger(media.id) || media.id <= 0)
            reject('save', 'VK returned no valid ' + type);
        const attachment = `${type}${media.owner_id}_${media.id}${media.access_key ? '_' + media.access_key : ''}`;
        const mediaUrl = media.link_ogg || null;
        signal.throwIfAborted();
        // Cancellation stops queued sends, but keeps the result of an already issued send.
        const params = { peer_ids: peer, random_id: randomInt(1, 2 ** 31), attachment };
        let caption = name?.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
        const dot = caption?.lastIndexOf('.');
        if (dot > 0 && AUDIO_EXT.test(caption.slice(dot + 1))) caption = caption.slice(0, dot).trimEnd();
        caption = caption?.slice(0, 255);
        if (caption) {
            params.message = caption;
            const url = mediaUrl && URL.parse(mediaUrl);
            if (url?.protocol === 'https:' && !url.username && !url.password) {
                params.format_data = JSON.stringify({ version: 1,
                    items: [{ type: 'url', offset: 0, length: caption.length, url: url.href }] });
            }
        }
        const result = await at('send', () => queueSend(params, undefined, signal));
        const message = Array.isArray(result) && result.find(m => m.peer_id === peer);
        const cmid = message?.conversation_message_id;
        if (message?.error || !Number.isSafeInteger(cmid) || cmid <= 0) {
            const code = message?.error?.error_code;
            reject('send', Number.isInteger(code) ? `VK error ${code}` : 'VK did not confirm the message');
        }
        let anchorCmid = null;
        if (!deferAnchor && !signal.aborted) {
            try { anchorCmid = await sendAnchor(peer, 'audio_file', cmid); }
            catch { console.error('VK voice library: audio anchor reply failed:', cmid); }
        }
        console.log('VK voice library: uploaded', JSON.stringify({ cmid, profile: 'mono', type,
            duration: Number.isFinite(media.duration) ? media.duration : null,
            ogg: Boolean(mediaUrl), link_ogg: mediaUrl, mp3: Boolean(media.link_mp3),
            waveformPoints: Array.isArray(media.waveform) ? media.waveform.length : null }));
        return { cmid, anchorCmid };
    }

    async function offer(msg, peer, owner, personKey = '') {
        if (!isPrivateUser(peer, msg.from_id) || (!personKey && peer !== owner) || msg.out) return false;
        const now = Date.now();
        for (const [id, item] of pending) if (item.expires <= now) pending.delete(id);
        let found = false;
        const files = [];
        for (const [index, attachment] of (msg.attachments || []).entries()) {
            const type = attachment?.type;
            const media = attachment?.[type];
            if (!media) continue;
            if (type === 'audio') {
                await messagesSend(peer, 'Чтобы добавить трек из «Музыки ВК», пришлите его аудиофайлом или в архиве .tgz.', msg.id, msg.conversation_message_id);
                found = true;
                continue;
            }
            const ext = media.ext || media.title?.split('.').pop() || '';
            const archive = type === 'doc' && (TGZ_EXT.test(media.ext || '') || /\.(?:tgz|tar\.gz)$/i.test(media.title || ''));
            const kind = type === 'audio_message' || type === 'video_message' ? type
                : type === 'photo' || (type === 'doc' && (media.type === 4 || /^(?:jpe?g|png|gif|webp|avif|heic|bmp|tiff?)$/i.test(ext))) ? 'photo_file'
                : type === 'video' || (type === 'doc' && /^(?:mp4|m4v|mov|mkv|avi|mpeg|mpg|3gp|wmv|webm)$/i.test(ext)) ? 'video_file'
                : archive || (type === 'doc' && (media.type === 5 || AUDIO_EXT.test(ext))) ? 'audio_file' : '';
            if (!kind) continue;
            found = true;
            const cmid = msg.conversation_message_id;
            const attachmentKey = media.id && media.owner_id ? `${type}:${media.owner_id}:${media.id}`
                : `${type}:${peer}:${msg.conversation_message_id || msg.id}:${index}`;
            files.push({ kind, media, archive, attachmentKey });
        }
        if (files.length > 1) files.splice(0, files.length, { kind: 'files', media: {}, archive: false,
            attachmentKey: `files:${peer}:${msg.conversation_message_id}` });
        for (const { kind, media, archive, attachmentKey } of files) {
            const cmid = msg.conversation_message_id;
            const key = personKey ? `personal:${JSON.stringify([peer, personKey, attachmentKey])}` : attachmentKey;
            const reply = (text, kb) => messagesSend(peer, text, msg.id, msg.conversation_message_id, kb);
            if (kind === 'audio_file' ? !media.url : !Number.isSafeInteger(cmid) || cmid <= 0) {
                await reply('ВК не передал данные для сохранения. Пришлите запись ещё раз.');
                continue;
            }
            const existing = stored(key, peer);
            if (existing) { await reply(mediaAnchor(kind, existing.source_cmid)); continue; }
            const id = randomBytes(12).toString('hex');
            if (pending.size >= 100) pending.delete(pending.keys().next().value);
            pending.set(id, { peer, key, kind, personKey, cmid: kind === 'audio_file' ? null : cmid,
                url: media.url, name: typeof media.title === 'string' ? media.title : '', archive, expires: now + TTL });
            const label = String(media.title || (archive ? 'Архив с аудио' : MEDIA_TAGS[kind])).replace(/\s+/g, ' ').slice(0, 160);
            const question = personKey ? `Добавить в медиатеку как персональное поздравление для «${personKey}» в групповых чатах ВК?`
                : 'Добавить в медиатеку для общих поздравлений в других чатах ВК?';
            await reply(`${label}\n${question}`,
                JSON.stringify({ inline: true, buttons: [[button('Да', id, true), button('Нет', id, false)]] }));
        }
        return found;
    }

    async function confirm(o, p, peer, owner) {
        if (!isPrivateUser(peer, o.user_id) || typeof p.accept !== 'boolean') return;
        const answer = text => answerEvent(o.event_id || o.id, o.user_id, peer, text);
        const item = pending.get(p.id);
        if (!item || item.peer !== peer || item.expires <= Date.now()) return answer('Подтверждение устарело');
        if (!item.personKey && peer !== owner) return;
        pending.delete(p.id);
        const edit = (message, keyboard = EMPTY_KEYBOARD) => vkApi('messages.edit', { peer_id: peer, cmid: o.conversation_message_id,
            message, keyboard });
        const finish = message => edit(message).catch(() => messagesSend(peer, message));
        const clearPrompt = async () => {
            try {
                await vkApi('messages.delete', { peer_id: peer, conversation_message_ids: o.conversation_message_id, delete_for_all: 1 });
            } catch (err) { console.error('VK voice library: prompt cleanup:', err.message); }
        };
        if (!p.accept) { await answer(''); return clearPrompt(); }
        const existing = stored(item.key, peer);
        if (existing) { await answer('Уже в медиатеке'); return finish(mediaAnchor(item.kind, existing.source_cmid)); }
        const controller = new AbortController();
        const { signal } = controller;
        if (!item.cmid) active.set(p.id, { peer, cmid: o.conversation_message_id, controller });
        let errorText = 'Не удалось сохранить запись в медиатеке. Пришлите её заново.';
        let dir, added = 0, savedCmid = item.cmid;
        const save = (key, cmid, anchorCmid = null) => {
            qr(`INSERT INTO voice_greetings(source_key, source_peer, source_cmid, media_kind, person_key, anchor_cmid) VALUES(?,?,?,?,?,?)
                ON CONFLICT(source_key) DO UPDATE SET source_cmid=excluded.source_cmid, media_kind=excluded.media_kind, anchor_cmid=excluded.anchor_cmid
                WHERE source_peer=excluded.source_peer AND source_cmid<=0`, key, peer, cmid, item.kind, item.personKey, anchorCmid);
            added++;
        };
        const saveAudio = async (key, input, name, deferAnchor = false) => {
            const mono = join(dir, 'mono.ogg');
            await encode(input, mono, signal);
            const { cmid, anchorCmid } = await sendAudio(peer, mono, signal, name, deferAnchor);
            save(key, cmid, anchorCmid);
            return cmid;
        };
        try {
            await answer(item.cmid ? 'Сохраняю запись' : 'Готовлю голосовое');
            if (!item.cmid) {
                errorText = 'Не удалось начать обработку вложения.';
                const keyboard = JSON.stringify({ inline: true, buttons: [[{ color: 'secondary', action: {
                    type: 'callback', label: '❌', payload: JSON.stringify({ c: 'voice:cancel', id: p.id }),
                } }]] });
                if (!await edit('⏳ Готовлю голосовые сообщения…', keyboard)) throw new Error('Progress edit rejected');
                signal.throwIfAborted();
                dir = await mkdtemp(join(tmpdir(), 'lr-voice-'));
                const input = join(dir, 'input');
                const archive = join(dir, 'archive.tgz');
                await download(item.url, fetchMedia, item.archive ? archive : input, signal);
                if (item.archive) {
                    errorText = 'Не удалось распаковать архив. Нужен .tgz или .tar.gz с аудиофайлами.';
                    const tar = join(dir, 'archive.tar');
                    await pipeline(createReadStream(archive), createGunzip(), createWriteStream(tar), { signal });
                    await rm(archive);
                    let hasFiles = false;
                    for await (const _ of filesFromTar(tar, signal)) hasFiles = true;
                    if (!hasFiles) throw new Error('Empty archive');
                    let index = 0;
                    let summary = `${item.name.replace(/\s+/g, ' ').trim().slice(0, 255) || 'Архив'}:`;
                    let first, truncated = false;
                    for await (const track of filesFromTar(tar, signal)) {
                        let line = '\n• ' + track.name.replace(/[\x00-\x1f\x7f]+/g, ' ');
                        if (track.audio) {
                            const i = index++;
                            const key = `${item.key}:archive:${i}`;
                            if (!stored(key, peer)) {
                                try {
                                    await pipeline(createReadStream(tar, { start: track.start, end: track.end }), createWriteStream(input), { signal });
                                    const cmid = await saveAudio(key, input, track.name, !first);
                                    first ??= { key, cmid };
                                } catch (err) {
                                    signal.throwIfAborted();
                                    console.error('VK voice library: archive track', i + 1, err.stage || 'prepare', err.stage ? err.message : err.code || err.name);
                                    line += ' (не удалось добавить)';
                                }
                            }
                        }
                        if (!truncated && summary.length + line.length <= 3500) summary += line;
                        else truncated = true;
                    }
                    signal.throwIfAborted();
                    if (truncated) summary += '\n…';
                    active.delete(p.id);
                    if (first) {
                        try {
                            const id = await sendAnchor(peer, item.kind, first.cmid, summary + '\n');
                            qr('UPDATE voice_greetings SET anchor_cmid=? WHERE source_peer=? AND source_key=?', id, peer, first.key);
                            await clearPrompt();
                            return;
                        } catch { console.error('VK voice library: archive anchor reply failed:', first.cmid); }
                    }
                    return await finish(summary);
                }
                errorText = 'Не удалось подготовить или отправить голосовое. Пришлите запись заново.';
                savedCmid = await saveAudio(item.key, input, item.name);
            } else {
                save(item.key, item.cmid);
                let anchorId;
                try {
                    const id = o.conversation_message_id;
                    if (!Number.isSafeInteger(id) || id <= 0 || id === item.cmid || !await vkApi('messages.edit', {
                        peer_id: peer, conversation_message_id: id, keep_forward_messages: 1,
                        message: mediaAnchor(item.kind, item.cmid), keyboard: deleteKeyboard,
                    })) throw new Error('Anchor edit not confirmed');
                    anchorId = id;
                } catch {
                    try { anchorId = await sendAnchor(peer, item.kind, item.cmid); }
                    catch { console.error('VK voice library: anchor reply failed:', item.cmid); }
                    await finish(anchorId ? 'Добавлено в медиатеку.' : mediaAnchor(item.kind, item.cmid));
                }
                if (anchorId) qr('UPDATE voice_greetings SET anchor_cmid=? WHERE source_peer=? AND source_key=?', anchorId, peer, item.key);
                return;
            }
            signal.throwIfAborted();
        } catch (err) {
            active.delete(p.id);
            if (signal.aborted) return await finish(`Обработка отменена. Добавлено записей: ${added}.`);
            if (err instanceof DownloadError) {
                errorText = 'Не удалось скачать вложение. ' + err.message;
                console.error('VK voice library: download', err.reason, JSON.stringify(err.details));
            } else console.error('VK voice library:', errorText, err.stage || 'prepare', err.stage ? err.message : err.code || err.name);
            await clearPrompt();
            return messagesSend(peer, errorText);
        } finally {
            active.delete(p.id);
            if (dir) await rm(dir, { recursive: true, force: true });
        }
        await finish(mediaAnchor(item.kind, savedCmid));
    }

    async function cancel(o, p, peer) {
        if (!isPrivateUser(peer, o.user_id)) return;
        const work = active.get(p.id);
        const running = work?.peer === peer && work.cmid === o.conversation_message_id && !work.controller.signal.aborted;
        if (running) work.controller.abort();
        await answerEvent(o.event_id || o.id, o.user_id, peer, running ? 'Останавливаю обработку' : 'Обработка уже завершена');
    }

    const greetingRows = (peer, cmid = null) => qa(`SELECT source_key, source_cmid, media_kind, person_key, anchor_cmid FROM voice_greetings
        WHERE source_peer=? AND source_cmid>0 AND (? IS NULL OR source_cmid=?) ORDER BY source_cmid, source_key`, peer, cmid, cmid);

    async function availableGreetings(peer, cmid = null) {
        const rows = greetingRows(peer, cmid);
        const ids = [...new Set(rows.map(row => row.source_cmid))];
        const status = new Map();
        for (let i = 0; i < ids.length; i += 50) {
            const batch = ids.slice(i, i + 50);
            let available;
            try {
                const result = await vkApi('messages.getByConversationMessageId', {
                    peer_id: peer, conversation_message_ids: batch.join(','),
                });
                if (!Array.isArray(result?.items) || result.items.some(msg => !batch.includes(msg?.conversation_message_id)))
                    throw new Error('Unexpected message lookup response');
                available = new Set(result.items.filter(msg => !msg.deleted).map(msg => msg.conversation_message_id));
            } catch (err) {
                console.error('VK voice library: lookup:', err.message);
                continue;
            }
            const missing = batch.filter(cmid => !available.has(cmid));
            if (missing.length) {
                qr(`DELETE FROM voice_greetings WHERE source_peer=?
                    AND source_cmid IN (${missing.map(() => '?').join(',')})`, peer, ...missing);
            }
            for (const cmid of batch) status.set(cmid, available.has(cmid));
        }
        return rows.filter(row => status.get(row.source_cmid) !== false)
            .map(row => ({ ...row, available: status.get(row.source_cmid) === true }));
    }

    async function list(peer, user) {
        if (!isPrivateUser(peer, user)) return;
        const remaining = await availableGreetings(peer);
        return remaining.length ? 'Поздравления в медиатеке:\n' + remaining.map((row, i) => {
            return `${i + 1}. ${greetingAnchor(row)}${row.person_key ? ' · ' + row.person_key : ''}${row.available ? '' : ' (не удалось проверить)'}`;
        }).join('\n') : 'Медиатека пуста.';
    }

    async function show(peer, user, anchor) {
        if (!isPrivateUser(peer, user)) return;
        const tag = anchor.toLowerCase();
        const cmid = anchorCmid(tag);
        if (cmid === null)
            return 'Укажи якорь из списка, например /ls #Аудиофайл4248.';
        const row = (await availableGreetings(peer, cmid)).find(row => greetingAnchor(row).toLowerCase() === tag);
        if (!row) return 'Запись не найдена в медиатеке этой лички.';
        if (!row.available) return 'Не удалось проверить исходное сообщение в ВК.';
        try {
            const sent = await queueSend({ peer_id: peer, random_id: randomInt(1, 2 ** 31),
                forward: { peer_id: peer, conversation_message_ids: [cmid] } });
            if (!Number.isSafeInteger(sent) || sent <= 0) throw new Error('Forward not confirmed');
        } catch (err) {
            console.error('VK voice library: show:', cmid, err.message);
            return 'Не удалось переслать исходное сообщение.';
        }
    }

    async function remove(peer, user, anchor) {
        if (!isPrivateUser(peer, user)) return;
        const tag = (anchor || '').trim().toLowerCase();
        const all = tag === '*';
        const cmid = anchorCmid(tag);
        if (!all && cmid === null) return 'Укажи якорь из списка, например /rm #Аудиофайл4248, или /rm *.';
        const rows = greetingRows(peer, cmid);
        if (!all && !rows.some(row => greetingAnchor(row).toLowerCase() === tag)) return 'Запись не найдена в медиатеке этой лички.';
        let removed = all ? qr('DELETE FROM voice_greetings WHERE source_peer=? AND source_cmid<=0', peer).changes : 0;
        if (!rows.length && !removed) return 'Медиатека пуста.';
        const byMessage = new Map();
        for (const row of rows) {
            if (!byMessage.has(row.source_cmid)) byMessage.set(row.source_cmid, []);
            byMessage.get(row.source_cmid).push(row);
        }
        let failed = 0, anchorFailed = 0;
        for (const [id, entries] of byMessage) {
            const result = await deleteGreeting(peer, id, entries);
            if (result.deleted === false) failed++;
            removed += entries.length;
            anchorFailed += result.anchorFailed;
        }
        return (all ? `Удалено записей из медиатеки: ${removed}.` : 'Запись удалена из медиатеки.')
            + (failed ? ` ВК не подтвердил удаление исходных сообщений: ${failed}.` : '')
            + (anchorFailed ? ` Не удалось удалить реплик с хештегом: ${anchorFailed}.` : '');
    }

    async function deleteAudio(o, peer, fromReply) {
        if (!isPrivateUser(peer, o.user_id)) return;
        const clicked = o.conversation_message_id;
        let cmid = clicked;
        if (!Number.isSafeInteger(cmid) || cmid <= 0) return;
        const answer = text => answerEvent(o.event_id || o.id, o.user_id, peer, text);
        if (fromReply) {
            const saved = q1('SELECT source_cmid FROM voice_greetings WHERE source_peer=? AND anchor_cmid=?', peer, clicked);
            if (!saved) return answer('Запись не найдена в медиатеке');
            try {
                const result = await vkApi('messages.getByConversationMessageId', { peer_id: peer, conversation_message_ids: clicked });
                const reply = result?.items?.find(row => row.conversation_message_id === clicked && row.peer_id === peer && !row.deleted)?.reply_message;
                cmid = reply?.conversation_message_id;
                if (cmid !== saved.source_cmid || (reply.peer_id != null && reply.peer_id !== peer))
                    return answer('Не удалось подтвердить цитату');
            } catch (err) {
                console.error('VK voice library: delete lookup:', clicked, err.message);
                return answer('Не удалось проверить реплику');
            }
        }
        const rows = greetingRows(peer, cmid);
        if (!rows.some(row => fromReply ? row.anchor_cmid === clicked
            : greetingAnchor(row) === mediaAnchor('audio_file', cmid))) return answer('Запись не найдена в медиатеке');
        const result = await deleteGreeting(peer, cmid, rows);
        if (result.deleted === false) return answer(result.anchorFailed ? 'Запись убрана из медиатеки, сообщения не удалены'
            : 'Запись убрана из медиатеки, удаление оригинала не подтверждено');
        if (result.anchorFailed) return answer('Запись удалена, но не удалось удалить реплику с хештегом');
        return answer('Удалено');
    }

    async function deleteGreeting(peer, cmid, rows) {
        const deleteMessage = async id => {
            const result = await vkApi('messages.delete', { peer_id: peer, conversation_message_ids: id, delete_for_all: 1 });
            const item = Array.isArray(result) && result.find(row => row.peer_id === peer && row.conversation_message_id === id);
            if (item?.error || (item?.response !== 1 && item?.response !== true)) throw new Error('VK did not confirm deletion');
        };
        qr('DELETE FROM voice_greetings WHERE source_peer=? AND source_cmid=?', peer, cmid);
        // Only converted audio is stored by the CMID of an outgoing bot message.
        let deleted = null;
        if (rows.some(row => greetingAnchor(row) === mediaAnchor('audio_file', cmid))) {
            try {
                await deleteMessage(cmid);
                deleted = true;
            } catch (err) {
                console.error('VK voice library: delete:', cmid, err.message);
                deleted = false;
            }
        }
        let anchorFailed = 0;
        for (const id of new Set(rows.map(row => row.anchor_cmid))) {
            if (!Number.isSafeInteger(id) || id <= 0 || id === cmid) continue;
            try { await deleteMessage(id); }
            catch (err) {
                anchorFailed++;
                console.error('VK voice library: delete anchor:', id, err.message);
            }
        }
        return { deleted, anchorFailed };
    }

    return { offer, confirm, cancel, list, show, remove, deleteAudio };
}

module.exports = { createVoiceLibrary, encodeOgg, publicLookup };
