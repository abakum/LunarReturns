"use strict";

const { execFile } = require('node:child_process');
const { randomBytes, randomInt } = require('node:crypto');
const dns = require('node:dns');
const { createReadStream, createWriteStream, openAsBlob } = require('node:fs');
const { mkdtemp, open, readFile, rm, stat } = require('node:fs/promises');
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
const MPEG_EXT = /^mpe?g$/i;
const AUDIO_FORMATS = 'aac,ac3,aiff,amr,ape,asf,au,avi,caf,flac,matroska,webm,mov,mp3,mpeg,mpegts,ogg,wav,wv';
const HTML_LIMIT = 256 * 1024;
const DOWNLOAD_ERRORS = {
    url: 'ВК передал некорректную ссылку на вложение.',
    source: 'Для скачивания вложения разрешены только публичные HTTPS-адреса.',
    redirect: 'Сервер ВК не вернул рабочую ссылку для скачивания.',
    empty: 'Сервер ВК вернул пустое вложение.',
    timeout: 'Истекло время скачивания вложения из ВК.',
    network: 'Сетевой сбой при скачивании вложения из ВК.',
    disk: 'Не удалось записать вложение во временный каталог.',
    size: 'Вложение превышает допустимый размер.',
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

async function download(url, fetchMedia, destination, signal, maxBytes = Infinity) {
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
            const prefix = Buffer.alloc(256);
            let prefixBytes = 0;
            let total = 0;
            await pipeline(res.body, async function* (source) {
                for await (const chunk of source) {
                    if ((total += chunk.length) > maxBytes) throw new DownloadError('size', details);
                    if (prefixBytes < prefix.length) {
                        const length = Math.min(chunk.length, prefix.length - prefixBytes);
                        prefix.set(chunk.subarray(0, length), prefixBytes);
                        prefixBytes += length;
                    }
                    yield chunk;
                }
            }, createWriteStream(destination), { signal });
            const { size: bytes } = await stat(destination);
            if (!bytes) throw new DownloadError('empty', details);
            const contentType = res.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
            const contentRange = res.headers.get('content-range');
            const html = contentType === 'text/html'
                || /^\s*<(?:!doctype\s+html\b|html\b|head\b|body\b)/i.test(prefix.toString('utf8', 0, prefixBytes));
            return { bytes, status: res.status, host: target.hostname, html,
                contentRange: /^bytes (?:\d{1,20}-\d{1,20}|\*)\/(?:\d{1,20}|\*)$/i.test(contentRange) ? contentRange : null,
            };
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

async function resolveVkDocPreview(destination, downloaded, doc, signal) {
    if (!doc) return { reason: 'missing-document-identity' };
    if (downloaded.bytes > HTML_LIMIT) return { reason: 'preview-too-large' };
    if (!/^(?:www\.)?vk\.(?:ru|com)$/i.test(downloaded.host)) return { reason: 'unexpected-preview-host' };
    const html = await readFile(destination, { encoding: 'latin1', signal });
    const match = /\bDocs\.initDoc\(\s*(\{(?:"(?:[^"\\]|\\[\s\S])*"|[^"}])*\})\s*\)/.exec(html);
    if (!match) return { reason: html.includes('Docs.initDoc(') ? 'invalid-init-doc-json' : 'missing-init-doc' };
    let data;
    try { data = JSON.parse(match[1]); }
    catch { return { reason: 'invalid-init-doc-json' }; }
    if (data.docOwnerId !== doc.owner_id || data.docId !== doc.id) return { reason: 'document-identity-mismatch' };
    if (!Number.isSafeInteger(data.docSize) || data.docSize <= 0) return { reason: 'invalid-document-size' };
    const url = typeof data.docUrl === 'string' && URL.parse(data.docUrl);
    return url ? { url, bytes: data.docSize } : { reason: 'invalid-document-url' };
}

async function encodeOgg(input, output, signal) {
    signal.throwIfAborted();
    const args = ['-nostdin', '-v', 'error', '-xerror', '-y', '-filter_threads', '1', '-protocol_whitelist', 'file',
        '-format_whitelist', AUDIO_FORMATS, '-threads', '1', '-i', input,
        '-map', '0:a:0', '-vn', '-map_metadata', '-1', '-ac', '1', '-ar', '48000',
        '-c:a', 'libopus', '-b:a', '256k', '-vbr', 'on', '-f', 'ogg', output];
    try {
        await exec('ffmpeg', args, { signal, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
    } catch (err) {
        if (!signal.aborted) console.error('VK voice library: ffmpeg failed', JSON.stringify({
            args, code: err.code ?? null, signal: err.signal ?? null,
            stdout: err.stdout ?? '', stderr: err.stderr ?? '',
        }));
        throw err;
    }
    signal.throwIfAborted();
    const file = await open(output);
    try {
        const header = Buffer.alloc(64);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        const opusHead = header.subarray(0, bytesRead).indexOf('OpusHead');
        if (opusHead < 0 || header[opusHead + 9] !== 1) throw new Error('Unexpected local Opus channel count');
    } finally { await file.close(); }
}

async function probeMpeg(input, signal) {
    const { stdout } = await exec('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file',
        '-format_whitelist', 'mp3,mpeg,mpegts,mpegvideo,matroska,webm,mov,avi',
        '-show_entries', 'format=format_name', '-of', 'default=noprint_wrappers=1:nokey=1', input],
    { signal, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, timeout: 30000 });
    return stdout.trim();
}

async function* filesFromTar(path, signal) {
    const field = (buffer, start, end) => buffer.subarray(start, end).toString('utf8').split('\0', 1)[0].trim();
    const utf8 = new TextDecoder('utf-8', { fatal: true });
    const legacy = new TextDecoder('windows-1251');
    const nameField = (buffer, end) => {
        const nul = buffer.subarray(0, end).indexOf(0);
        const bytes = buffer.subarray(0, nul < 0 ? end : nul);
        try { return utf8.decode(bytes); }
        catch { return legacy.decode(bytes); }
    };
    const octal = (buffer, start, end) => {
        const value = field(buffer, start, end);
        return /^[0-7]+$/.test(value) ? Number.parseInt(value, 8) : NaN;
    };
    const archive = await open(path);
    try {
        const { size: length } = await archive.stat();
        const header = Buffer.alloc(512);
        let nextName;
        for (let offset = 0; offset + 512 <= length;) {
            signal.throwIfAborted();
            if ((await archive.read(header, 0, 512, offset)).bytesRead !== 512) break;
            if (header.every(byte => byte === 0)) {
                if (nextName === undefined) {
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
            if (type === 76 || type === 120) { // GNU long name or local PAX metadata.
                if (!size || size > 64 * 1024) break;
                const data = Buffer.alloc(size);
                if ((await archive.read(data, 0, size, start)).bytesRead !== size) break;
                if (type === 76) nextName = nameField(data, size);
                else for (let i = 0; i < size;) {
                    const space = data.indexOf(32, i);
                    const digits = data.toString('ascii', i, space);
                    const end = i + Number(digits);
                    if (space < 0 || !/^\d+$/.test(digits) || end <= space + 1 || end > size || data[end - 1] !== 10)
                        throw new Error('Invalid PAX record');
                    const entry = data.toString('utf8', space + 1, end - 1);
                    if (entry.startsWith('path=')) nextName = entry.slice(5);
                    else if (/^(?:size=|GNU\.sparse\.)/.test(entry)) throw new Error('Unsupported PAX file layout');
                    i = end;
                }
                continue;
            }
            const pathName = nextName ?? nameField(header, 100);
            nextName = undefined;
            if (type === 53 && size === 0) continue; // Directory records do not yield files.
            if (type !== 0 && type !== 48) break;
            const name = pathName.split('/').pop();
            const audio = size > 0 && name.includes('.') && AUDIO_EXT.test(name.split('.').pop());
            yield { name, audio, start, end: start + size - 1 };
        }
        throw new Error('Invalid audio archive');
    } finally { await archive.close(); }
}

const MEDIA_TAGS = { audio_message: 'Звукозапись', video_message: 'Видеозапись', audio_file: 'Аудиофайл',
    video_file: 'Видеофайл', photo_file: 'Фотофайл', audio: 'Трек', files: 'Файлы', link: 'Ссылка', text: 'Текст' };
const mediaAnchor = (kind, cmid) => `#${MEDIA_TAGS[kind]}${cmid}`;
function greetingAnchor({ source_key, source_cmid, media_kind }) {
    const kind = media_kind || (source_key.startsWith('doc:') ? 'audio_file' : source_key.split(':', 1)[0]);
    return mediaAnchor(Object.hasOwn(MEDIA_TAGS, kind) ? kind : 'audio_message', source_cmid);
}

function greetingLabel(row) {
    return greetingAnchor(row) + (row.person_key ? ' · ' + row.person_key : '');
}

function httpsUrl(value) {
    if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /\s/u.test(value)) return null;
    try { return new URL(value).href; } catch { return null; }
}

function giftText(message) {
    const text = typeof message.text === 'string' ? message.text : '';
    let format = message.format_data;
    if (typeof format === 'string') {
        try { format = JSON.parse(format); } catch { format = null; }
    }
    const items = text.trim() && Array.isArray(format?.items)
        ? format.items.filter(item => typeof item?.type === 'string' && Number.isSafeInteger(item.offset)
            && Number.isSafeInteger(item.length) && item.offset >= 0 && item.length > 0 && item.offset + item.length <= text.length) : [];
    const shown = new Set([...Array.from(text.matchAll(/https:\/\/[^\s<>"“”«»]+/gi), ([url]) => httpsUrl(url.replace(/[.,;!?)\]}]+$/u, ''))),
        ...items.filter(item => item.type === 'url').map(item => httpsUrl(item.url))].filter(Boolean));
    const added = [];
    for (const entry of message.attachments || []) {
        if (entry?.type !== 'link') continue;
        const url = entry.link?.url, normalized = httpsUrl(url);
        if (normalized && !shown.has(normalized)) {
            shown.add(normalized);
            added.push(url);
        }
    }
    return { kind: shown.size ? 'link' : items.length ? 'text' : null,
        message: added.length ? [text, ...added].filter(Boolean).join('\n') : text,
        format: items.length ? message.format_data : undefined };
}

function giftAttachments(message) {
    const attachments = message?.attachments;
    if (attachments == null) return '';
    if (!Array.isArray(attachments)) return null;
    const refs = [];
    for (const entry of attachments) {
        const type = entry?.type;
        if (type === 'link') continue;
        const media = entry?.[type];
        if (!['audio', 'audio_message', 'video_message', 'photo', 'video', 'doc'].includes(type)) return null;
        if (!Number.isSafeInteger(media?.owner_id) || !media.owner_id || !Number.isSafeInteger(media.id) || media.id <= 0
            || (media.access_key && (typeof media.access_key !== 'string' || !/^[\w-]+$/.test(media.access_key)))) return null;
        refs.push(`${type === 'video_message' ? 'video' : type}${media.owner_id}_${media.id}${media.access_key ? '_' + media.access_key : ''}`);
    }
    return refs.join(',');
}

function anchorCmid(tag) {
    const cmid = Number(/^#[а-яё]+([1-9]\d*)$/i.exec(tag)?.[1]);
    return Number.isSafeInteger(cmid) && Object.keys(MEDIA_TAGS).some(kind => mediaAnchor(kind, cmid).toLowerCase() === tag)
        ? cmid : null;
}

function createVoiceLibrary({ qa, q1, qr, vkApi, queueSend, messagesSend, answerEvent,
    fetchMedia = fetchPublicMedia, fetchUpload = fetch, encode = encodeOgg, pickGiftIndex = randomInt }) {
    const pending = new Map();
    const active = new Map();
    const giftQueue = new Map();
    let prunedGiftDay;
    const isPrivateUser = (peer, user) => Number.isSafeInteger(peer) && peer > 0 && peer < 2000000000 && peer === user;
    const button = (label, id, accept, voice = false) => ({ color: accept && !voice ? 'positive' : 'secondary',
        action: { type: 'callback', label, payload: JSON.stringify({ c: 'voice:add', id, accept, ...(voice ? { voice } : {}) }) } });
    const anchorKeyboard = JSON.stringify({ inline: true, buttons: [[{ color: 'secondary', action: {
        type: 'callback', label: '👎', payload: JSON.stringify({ c: 'voice:delete', reply: true }),
    } }, { color: 'secondary', action: {
        type: 'callback', label: '▶️', payload: JSON.stringify({ c: 'voice:play' }),
    } }]] });
    const stored = (key, peer) => q1('SELECT source_cmid, media_kind FROM voice_greetings WHERE source_key=? AND source_peer=? AND source_cmid>0', key, peer);

    async function sendAnchor(peer, kind, cmid, summary = '') {
        const reply = await messagesSend(peer, summary + mediaAnchor(kind, cmid), 0, cmid, anchorKeyboard, undefined, true);
        const item = Array.isArray(reply) && reply.find(row => row.peer_id === peer);
        const id = item?.conversation_message_id;
        if (item?.error || !Number.isSafeInteger(id) || id <= 0 || id === cmid) throw new Error('Anchor reply not confirmed');
        return id;
    }

    async function sendAudio(peer, output, signal, name, deferAnchor, stereoCmid) {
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
        const params = { peer_ids: peer, random_id: randomInt(1, 2 ** 31), attachment,
            forward: JSON.stringify({ peer_id: peer, conversation_message_ids: [stereoCmid], is_reply: true }) };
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
        const result = await at('send', () => queueSend(params, stereoCmid, signal));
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
        return { cmid, anchorCmid, duration: Number.isFinite(media.duration) ? media.duration : null };
    }

    const formattedSource = (peer, cmid) => {
        const key = `formatted:${peer}:${cmid}`;
        return q1(`SELECT source_key, source_cmid, media_kind FROM voice_greetings WHERE source_peer=? AND source_cmid>0
            AND (source_cmid=? OR source_key=? OR source_key GLOB ?) LIMIT 1`, peer, cmid, key, `${key}:archive:*`);
    };

    async function offer(msg, peer, owner, personKey = '', textOnly = false, replyTarget) {
        const byReply = Boolean(replyTarget);
        if (!isPrivateUser(peer, msg.from_id) || (!byReply && !personKey && peer !== owner) || msg.out) return false;
        const uniqueSource = byReply || Boolean(giftText(msg).format);
        const now = Date.now();
        for (const [id, item] of pending) if (item.expires <= now) pending.delete(id);
        let found = false;
        const files = [];
        for (const [index, attachment] of (textOnly ? [] : msg.attachments || []).entries()) {
            const type = attachment?.type;
            const media = attachment?.[type];
            if (!media) continue;
            const titleExt = typeof media.title === 'string' ? /\.([\w]{1,12})\s*$/.exec(media.title)?.[1] || '' : '';
            const ext = media.ext || titleExt;
            const archive = type === 'doc' && (TGZ_EXT.test(media.ext || '') || /\.(?:tgz|tar\.gz)$/i.test(media.title || ''));
            const mpeg = MPEG_EXT.test(ext) || MPEG_EXT.test(titleExt);
            const probe = !archive && type === 'doc' && mpeg;
            const kind = type === 'audio' || type === 'audio_message' || type === 'video_message' ? type
                : probe ? 'video_file'
                : type === 'photo' || (type === 'doc' && (media.type === 4 || /^(?:jpe?g|png|gif|webp|avif|heic|bmp|tiff?)$/i.test(ext))) ? 'photo_file'
                : type === 'video' || (type === 'doc' && /^(?:mp4|m4v|mov|mkv|avi|3gp|wmv|webm)$/i.test(ext)) ? 'video_file'
                : archive || (type === 'doc' && (media.type === 5 || AUDIO_EXT.test(ext))) ? 'audio_file' : '';
            if (type === 'doc' || type === 'video' || mpeg) console.log('VK voice library: attachment received', JSON.stringify({ peer, cmid: msg.conversation_message_id,
                type, ext: /^[\w.]{1,12}$/.test(media.ext || '') ? media.ext : null, titleExt, kind,
                probe, hasUrl: Boolean(media.url), attachments: msg.attachments.length }));
            if (!kind) continue;
            found = true;
            const cmid = msg.conversation_message_id;
            const attachmentKey = media.id && media.owner_id ? `${type}:${media.owner_id}:${media.id}`
                : `${type}:${peer}:${msg.conversation_message_id || msg.id}:${index}`;
            const doc = type === 'doc' && Number.isSafeInteger(media.owner_id) && Number.isSafeInteger(media.id)
                ? { owner_id: media.owner_id, id: media.id } : undefined;
            files.push({ type, kind, media, archive, attachmentKey, probe, doc });
        }
        if (!files.length && (textOnly || byReply) && (byReply || !msg.reply_message || personKey) && giftAttachments(msg) === '') {
            const { kind, format } = giftText(msg);
            if (kind && (!byReply || format || msg.attachments?.some(entry => entry?.type === 'link' && httpsUrl(entry.link?.url)))) {
                found = true;
                files.push({ kind, media: {}, attachmentKey: `text:${peer}:${msg.conversation_message_id}` });
            }
        }
        if (files.length > 1) files.splice(0, files.length, { kind: 'files', media: {}, archive: false,
            attachmentKey: `files:${peer}:${msg.conversation_message_id}` });
        if (byReply && files.length) {
            personKey = replyTarget();
            if (personKey == null || (!personKey && peer !== owner)) {
                await messagesSend(peer, personKey == null ? 'Не найдена единственная запись с указанным именем и точной датой в этой личке.'
                    : 'Сделать подарок общим может только создатель сообщества.');
                return true;
            }
        }
        for (const { type, kind, media, archive, attachmentKey, probe, doc } of files) {
            const cmid = msg.conversation_message_id;
            const attachmentRecordKey = personKey ? `personal:${JSON.stringify([peer, personKey, attachmentKey])}` : attachmentKey;
            const key = uniqueSource ? `formatted:${peer}:${cmid}` : attachmentRecordKey;
            const reply = (text, kb) => messagesSend(peer, text, msg.id, msg.conversation_message_id, kb);
            if (!Number.isSafeInteger(cmid) || cmid <= 0) {
                await reply('ВК не передал данные для сохранения. Пришлите запись ещё раз.');
                continue;
            }
            const existing = (uniqueSource && formattedSource(peer, cmid)) || stored(attachmentRecordKey, peer);
            if (existing) { await reply(mediaAnchor(existing.media_kind || kind, existing.source_cmid)); continue; }
            const id = randomBytes(12).toString('hex');
            if (pending.size >= 100) pending.delete(pending.keys().next().value);
            pending.set(id, { peer, key, kind, personKey, cmid,
                url: kind === 'audio_file' || kind === 'video_file' ? media.url : undefined,
                name: typeof media.title === 'string' ? media.title : '', archive, probe, doc, uniqueSource, expires: now + TTL });
            const label = String(media.title || (archive ? 'Архив с аудио' : MEDIA_TAGS[kind])).replace(/\s+/g, ' ').slice(0, 160);
            const question = personKey ? `Добавить в медиатеку как персональное поздравление для «${personKey}»?`
                : 'Добавить в медиатеку для общих поздравлений?';
            const buttons = [button('Да', id, true)];
            if (type !== 'video' && type !== 'video_message' && !['audio', 'link', 'text'].includes(kind)) {
                buttons.push(button('Как звукозапись', id, true, true));
            }
            buttons.push(button('Нет', id, false));
            await reply(`${label}\n${question}${(kind === 'audio_file' || kind === 'video_file') && media.url
                ? '\nПри выборе «Как звукозапись» исходный файл можно будет получить по 🎧 в чате с подарком.' : ''}`,
                JSON.stringify({ inline: true, buttons: [buttons] }));
        }
        return found;
    }

    async function confirm(o, p, peer, owner) {
        if (!isPrivateUser(peer, o.user_id) || typeof p.accept !== 'boolean') return;
        const answer = text => answerEvent(o.event_id || o.id, o.user_id, peer, text);
        const item = pending.get(p.id);
        const trace = (stage, details = {}) => console.log('VK voice library: confirmation', JSON.stringify({
            stage, peer, cmid: o.conversation_message_id, ...details,
        }));
        if (!item || item.peer !== peer || item.expires <= Date.now()) {
            trace('expired-or-missing');
            return answer('Подтверждение устарело');
        }
        if (!item.personKey && peer !== owner) {
            trace('not-owner');
            return;
        }
        pending.delete(p.id);
        const edit = (message, keyboard = EMPTY_KEYBOARD) => vkApi('messages.edit', { peer_id: peer, cmid: o.conversation_message_id,
            message, keyboard });
        const finish = message => edit(message).catch(() => messagesSend(peer, message));
        const clearPrompt = async () => {
            try {
                await vkApi('messages.delete', { peer_id: peer, conversation_message_ids: o.conversation_message_id, delete_for_all: 1 });
            } catch (err) { console.error('VK voice library: prompt cleanup:', err.message); }
        };
        if (!p.accept) { trace('declined'); await answer('Запись не сохранена'); return clearPrompt(); }
        const existing = (item.uniqueSource && formattedSource(peer, item.cmid)) || stored(item.key, peer);
        if (existing) {
            trace('already-saved', { kind: existing.media_kind || item.kind });
            await answer('Уже в медиатеке');
            return finish(mediaAnchor(existing.media_kind || item.kind, existing.source_cmid));
        }
        const controller = new AbortController();
        const { signal } = controller;
        const originalKind = item.kind === 'audio_file' ? 'files' : item.kind;
        const processing = p.voice === true && Boolean(item.url);
        let fallback = p.voice === true && !processing && item.kind !== 'audio_message';
        if (processing) active.set(p.id, { peer, cmid: o.conversation_message_id, controller });
        let errorText = 'Не удалось сохранить запись в медиатеке. Пришлите её заново.';
        let dir, added = 0, viaPreview = false;
        const save = (key, cmid, anchorCmid = null, stereoCmid = null) => {
            qr(`INSERT INTO voice_greetings(source_key, source_peer, source_cmid, media_kind, person_key, anchor_cmid, stereo_cmid) VALUES(?,?,?,?,?,?,?)
                ON CONFLICT(source_key) DO UPDATE SET source_cmid=excluded.source_cmid, media_kind=excluded.media_kind,
                    anchor_cmid=excluded.anchor_cmid, stereo_cmid=excluded.stereo_cmid
                WHERE source_peer=excluded.source_peer AND source_cmid<=0`, key, peer, cmid, item.kind, item.personKey, anchorCmid, stereoCmid);
            added++;
        };
        const saveAudio = async (key, input, name, deferAnchor = false) => {
            const mono = join(dir, 'mono.ogg');
            await encode(input, mono, signal);
            const { cmid, anchorCmid, duration } = await sendAudio(peer, mono, signal, name, deferAnchor, item.cmid);
            save(key, cmid, anchorCmid, item.cmid);
            trace('saved-voice', { sourceCmid: item.cmid, voiceCmid: cmid, viaPreview, duration });
            return { cmid, anchorCmid };
        };
        const convert = async () => {
                errorText = 'Не удалось начать обработку вложения.';
                const keyboard = JSON.stringify({ inline: true, buttons: [[{ color: 'secondary', action: {
                    type: 'callback', label: '❌', payload: JSON.stringify({ c: 'voice:cancel', id: p.id }),
                } }]] });
                if (!await edit('⏳ Готовлю голосовые сообщения…', keyboard)) throw new Error('Progress edit rejected');
                signal.throwIfAborted();
                dir = await mkdtemp(join(tmpdir(), 'lr-voice-'));
                const input = join(dir, 'input');
                const archive = join(dir, 'archive.tgz');
                const destination = item.archive ? archive : input;
                const downloaded = await download(item.url, fetchMedia, destination, signal);
                if (downloaded.html) {
                    const rejectPreview = (reason, details) => {
                        trace('doc-preview-failed', { reason, ...details });
                        throw Object.assign(new Error(reason), { stage: 'doc-preview' });
                    };
                    const file = await resolveVkDocPreview(destination, downloaded, item.doc, signal);
                    if (file.reason) rejectPreview(file.reason, { host: downloaded.host, bytes: downloaded.bytes });
                    let media;
                    try { media = await download(file.url, fetchMedia, destination, signal); }
                    catch (err) {
                        if (err instanceof DownloadError) trace('doc-preview-failed', { reason: 'document-download-' + err.reason, ...err.details });
                        throw err;
                    }
                    const reason = media.html ? 'document-is-html' : media.status === 206 ? 'partial-document'
                        : media.bytes !== file.bytes ? 'document-size-mismatch' : null;
                    if (reason) rejectPreview(reason, { status: media.status, bytes: media.bytes, expectedBytes: file.bytes,
                        ...(media.status === 206 && { contentRange: media.contentRange }) });
                    viaPreview = true;
                }
                item.kind = 'audio_file';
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
                    let first, truncated = false, alreadySaved = false;
                    for await (const track of filesFromTar(tar, signal)) {
                        let line = '\n• ' + track.name.replace(/[\x00-\x1f\x7f]+/g, ' ');
                        if (track.audio) {
                            const i = index++;
                            const key = `${item.key}:archive:${i}`;
                            if (!stored(key, peer)) {
                                try {
                                    await pipeline(createReadStream(tar, { start: track.start, end: track.end }), createWriteStream(input), { signal });
                                    const { cmid } = await saveAudio(key, input, track.name, !first);
                                    first ??= { key, cmid };
                                } catch (err) {
                                    signal.throwIfAborted();
                                    console.error('VK voice library: archive track', i + 1, err.stage || 'prepare', err.stage ? err.message : err.code || err.name);
                                    line += ' (не удалось добавить)';
                                }
                            } else alreadySaved = true;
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
                    if (first || alreadySaved) return await finish(summary);
                    throw new Error('No archive tracks converted');
                }
                if (item.probe) {
                    errorText = 'Не удалось определить формат вложения. Пришлите видео или аудио в архиве .tgz.';
                    try { await probeMpeg(input, signal); }
                    catch (err) {
                        console.error('VK voice library: MPEG probe failed', JSON.stringify({ peer, cmid: item.cmid,
                            code: err.code ?? null, killed: Boolean(err.killed), aborted: signal.aborted }));
                        throw err;
                    }
                    item.name = item.name.replace(/\.mpe?g\s*$/i, '');
                    signal.throwIfAborted();
                }
                errorText = 'Не удалось подготовить или отправить голосовое.';
                const { cmid, anchorCmid } = await saveAudio(item.key, input, item.name);
                signal.throwIfAborted();
                if (anchorCmid) return await clearPrompt();
                return await finish(mediaAnchor(item.kind, cmid));
        };
        try {
            await answer('Сохраняю запись');
            if (processing) {
                try {
                    return await convert();
                } catch (err) {
                    signal.throwIfAborted();
                    if (added) throw err;
                    fallback = true;
                    if (err instanceof DownloadError) console.error('VK voice library: download', err.reason, JSON.stringify(err.details));
                    else if (err.stage !== 'doc-preview') console.error('VK voice library: keeping original after voice failure:',
                        err.stage || 'prepare', err.stage ? err.message : err.code || err.name);
                }
            }
                item.kind = originalKind;
                save(item.key, item.cmid);
                trace('saved-original', { kind: item.kind, sourceCmid: item.cmid });
                let anchorId;
                try {
                    const id = o.conversation_message_id;
                    if (!Number.isSafeInteger(id) || id <= 0 || id === item.cmid || !await vkApi('messages.edit', {
                        peer_id: peer, conversation_message_id: id, keep_forward_messages: 1,
                        message: (fallback ? 'Не удалось подготовить звукозапись. Сохранён оригинал.\n' : '') + mediaAnchor(item.kind, item.cmid), keyboard: anchorKeyboard,
                    })) throw new Error('Anchor edit not confirmed');
                    anchorId = id;
                } catch {
                    try { anchorId = await sendAnchor(peer, item.kind, item.cmid); }
                    catch { console.error('VK voice library: anchor reply failed:', item.cmid); }
                    await finish(anchorId ? 'Добавлено в медиатеку.' : mediaAnchor(item.kind, item.cmid));
                }
                if (anchorId) qr('UPDATE voice_greetings SET anchor_cmid=? WHERE source_peer=? AND source_key=?', anchorId, peer, item.key);
                return;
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
    }

    async function cancel(o, p, peer) {
        const work = active.get(p.id);
        if (!isPrivateUser(peer, o.user_id) && !(peer > 2000000000 && work?.user === o.user_id)) return;
        if (work?.user && work.user !== o.user_id) return;
        const running = work?.peer === peer && work.cmid === o.conversation_message_id && !work.controller.signal.aborted;
        if (running) work.controller.abort();
        await answerEvent(o.event_id || o.id, o.user_id, peer, running ? 'Останавливаю обработку' : 'Обработка уже завершена');
    }

    const greetingRows = (peer, cmid = null) => qa(`SELECT source_key, source_peer, source_cmid, media_kind, person_key, anchor_cmid, sent_count, stereo_cmid FROM voice_greetings
        WHERE source_peer=? AND source_cmid>0 AND (? IS NULL OR source_cmid=?) ORDER BY source_cmid, source_key`, peer, cmid, cmid);

    const apiErrorCode = (err, method) => err?.message?.startsWith(method + ' ')
        ? err.message.slice(method.length + 1).match(/^(?:HTTP )?\d+(?=[: ]|$)/)?.[0] : undefined;

    async function greetingAvailability(peer, rows) {
        const ids = [...new Set(rows.map(row => row.source_cmid))];
        const status = new Map();
        for (let i = 0; i < ids.length; i += 50) {
            const batch = ids.slice(i, i + 50);
            let available;
            try {
                const result = await vkApi('messages.getByConversationMessageId', {
                    peer_id: peer, conversation_message_ids: batch.join(','),
                });
                if (!Array.isArray(result?.items) || result.items.some(msg => !batch.includes(msg?.conversation_message_id)
                    || (msg.peer_id != null && msg.peer_id !== peer)))
                    throw new Error('Unexpected message lookup response');
                available = new Map(result.items.filter(msg => !msg.deleted).map(msg => [msg.conversation_message_id, msg]));
            } catch (err) {
                console.error('VK voice library: lookup:', peer, apiErrorCode(err, 'messages.getByConversationMessageId') ?? 'unconfirmed');
                continue;
            }
            const missing = batch.filter(cmid => !available.has(cmid));
            if (missing.length) {
                qr(`DELETE FROM voice_greetings WHERE source_peer=?
                    AND source_cmid IN (${missing.map(() => '?').join(',')})`, peer, ...missing);
            }
            for (const cmid of batch) status.set(cmid, available.get(cmid) ?? false);
        }
        return status;
    }

    async function availableGreetings(peer, cmid = null) {
        const rows = greetingRows(peer, cmid);
        const status = await greetingAvailability(peer, rows);
        return rows.filter(row => status.get(row.source_cmid) !== false)
            .map(row => ({ ...row, original: status.get(row.source_cmid) }));
    }

    function giftParams(peer, original) {
        const params = { peer_id: peer, random_id: randomInt(1, 2 ** 31) };
        const attachment = giftAttachments(original);
        if (attachment === null) return null;
        const { message, format } = giftText(original);
        if (!attachment && !message.trim()) return null;
        if (attachment) params.attachment = attachment;
        if (message) params.message = message;
        if (format) params.format_data = format;
        const url = !attachment && !format && message === original.text && httpsUrl(message.trim());
        const link = url && original.attachments?.find(entry => entry?.type === 'link' && httpsUrl(entry.link?.url) === url)?.link;
        if (link) {
            const label = [...new Set([link.title, link.description, link.caption]
                .filter(value => typeof value === 'string').map(value => value.replace(/\s+/g, ' ').trim())
                .filter(value => value && !httpsUrl(value)))].join('\n');
            if (label && label.length <= 4096) {
                params.message = label;
                params.format_data = JSON.stringify({ version: 1, items: [{ type: 'url', offset: 0, length: label.length, url }] });
            }
        }
        return params;
    }

    async function withGiftPools(keys, run) {
        const job = Promise.all(keys.map(key => giftQueue.get(key))).then(run);
        const tail = job.catch(() => {});
        for (const key of keys) giftQueue.set(key, tail);
        try { return await job; }
        finally { for (const key of keys) if (giftQueue.get(key) === tail) giftQueue.delete(key); }
    }

    const validCmid = id => Number.isSafeInteger(id) && id > 0;

    async function originalAttachment(peer, cmid) {
        try {
            const result = await vkApi('messages.getByConversationMessageId', { peer_id: peer, conversation_message_ids: cmid });
            const message = result?.items?.find(row => row.peer_id === peer && row.conversation_message_id === cmid && !row.deleted);
            const docs = message?.attachments?.filter(item => item?.type === 'doc');
            if (docs?.length === 1) {
                const attachment = giftAttachments({ attachments: docs });
                if (attachment) return { attachment, doc: docs[0].doc };
            }
        } catch (err) {
            console.error('VK voice library: original lookup:', apiErrorCode(err, 'messages.getByConversationMessageId') ?? 'unconfirmed');
        }
    }

    const originalLogName = value => value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').slice(0, 255);

    async function originalTrackArchive(peer, group, doc, title, trace, cancelSignal) {
        let signal = AbortSignal.any([cancelSignal, AbortSignal.timeout(120000)]);
        const maxBytes = 512 * 1024 * 1024;
        let stage = 'download';
        const dir = await mkdtemp(join(tmpdir(), 'lr-original-'));
        try {
            const input = join(dir, 'source.tgz');
            let media = await download(doc.url, fetchMedia, input, signal, maxBytes);
            if (media.html) {
                const preview = await resolveVkDocPreview(input, media, doc, signal);
                if (!preview.url) return trace('failed', { stage, reason: preview.reason });
                media = await download(preview.url.href, fetchMedia, input, signal, maxBytes);
                if (media.bytes !== preview.bytes) return trace('failed', { stage, reason: 'document-size-mismatch' });
            }
            if (media.html || media.status === 206) return trace('failed', { stage, reason: media.html ? 'html-response' : 'partial-response' });
            trace('downloaded', { bytes: media.bytes });
            stage = 'unpack';
            const tar = join(dir, 'source.tar');
            await pipeline(createReadStream(input), createGunzip(), async function* (chunks) {
                let total = 0;
                for await (const chunk of chunks) {
                    if ((total += chunk.length) > maxBytes) throw new Error('Archive too large');
                    yield chunk;
                }
            }, createWriteStream(tar), { signal });
            stage = 'match';
            let selected, matches = 0, audioTracks = 0;
            const candidates = [];
            for await (const track of filesFromTar(tar, signal)) {
                if (!track.audio) continue;
                audioTracks++;
                if (candidates.length < 12) candidates.push(originalLogName(track.name));
                if (!track.name.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().startsWith(title)) continue;
                matches++;
                selected ??= track;
            }
            trace('match', { audioTracks, matches, candidates, ...(matches === 1 && { selected: originalLogName(selected.name) }) });
            if (matches !== 1) return trace('failed', { stage, reason: matches ? 'ambiguous-track' : 'track-not-found' });
            stage = 'pack';
            const name = selected.name.replace(/[\x00-\x1f\x7f/\\]/g, '_');
            // Archive members cannot collide with working files or become tar options.
            const files = await mkdtemp(join(dir, 'track-'));
            await pipeline(createReadStream(tar, { start: selected.start, end: selected.end }), createWriteStream(join(files, name)), { signal });
            const packed = join(dir, 'track.tgz');
            await exec('tar', ['-czf', packed, '-C', files, '--', name], { signal });
            const filename = name.replace(/\.[^.]+$/, '') + '.tgz';
            trace('packed', { filename: originalLogName(filename), bytes: (await stat(packed)).size });
            signal = cancelSignal;
            let upload;
            for (let attempt = 1; ; attempt++) {
                signal.throwIfAborted();
                stage = 'upload-server';
                const server = await vkApi('docs.getMessagesUploadServer', { peer_id: peer, group_id: group, type: 'doc' }, signal);
                if (!server?.upload_url) {
                    trace('failed', { stage, reason: 'missing-upload-url' });
                    return { uploadFailed: true };
                }
                stage = 'upload';
                const form = new FormData();
                form.append('file', await openAsBlob(packed, { type: 'application/gzip' }), filename);
                const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(60000)]);
                let response;
                try {
                    response = await fetchUpload(server.upload_url, { method: 'POST', body: form, signal: attemptSignal });
                    if (response.ok) upload = await response.json();
                }
                catch (err) {
                    signal.throwIfAborted();
                    if (!attemptSignal.aborted && !(err instanceof TypeError || err instanceof SyntaxError)) throw err;
                    trace('retry', { stage, status: response?.status,
                        reason: attemptSignal.aborted ? 'timeout' : err instanceof SyntaxError ? 'invalid-upload-json' : 'network', attempt });
                    await delay(Math.min(attempt, 10) * 1000, undefined, { signal });
                    continue;
                }
                if (response.ok) {
                    if (typeof upload?.file === 'string' && upload.file && !upload.error) break;
                    const reason = !upload?.error ? 'missing-file-token'
                        : ['no_file', 'no_file_no_tmp_dir', 'not saved'].includes(upload.error) ? upload.error : null;
                    if (!reason) {
                        trace('failed', { stage, status: response.status, reason: 'upload-rejected', attempt });
                        return { uploadFailed: true };
                    }
                    trace('retry', { stage, status: response.status, reason, attempt });
                    await delay(Math.min(attempt, 10) * 1000, undefined, { signal });
                    continue;
                }
                await response.body?.cancel();
                if ([404, 408, 429].includes(response.status) || response.status >= 500) {
                    trace('retry', { stage, status: response.status, attempt });
                    await delay(Math.min(attempt, 10) * 1000, undefined, { signal });
                } else {
                    trace('failed', { stage, status: response.status, attempt });
                    return { uploadFailed: true };
                }
            }
            stage = 'save';
            const saved = await vkApi('docs.save', { file: upload.file, title: filename }, signal);
            const attachment = giftAttachments({ attachments: [{ type: 'doc', doc: saved?.doc ?? saved?.[0]?.doc }] });
            if (attachment) return attachment;
            trace('failed', { stage, reason: 'save-not-confirmed' });
            return { uploadFailed: true };
        } catch (err) {
            cancelSignal.throwIfAborted();
            trace('failed', { stage, reason: signal.aborted ? 'timeout' : err instanceof DownloadError ? err.reason
                : apiErrorCode(err, stage === 'save' ? 'docs.save' : 'docs.getMessagesUploadServer') ?? audioError(stage, err).message });
            if (['upload-server', 'upload', 'save'].includes(stage)) return { uploadFailed: true };
        } finally { await rm(dir, { recursive: true, force: true }); }
    }

    async function sendOriginal(o, peer, group, unpay, bound) {
        const cmid = o.conversation_message_id;
        if (!validCmid(cmid) || !validCmid(group) || !validCmid(peer) || !validCmid(o.user_id)
            || !(peer > 2000000000 || isPrivateUser(peer, o.user_id))) return;
        let ids;
        let fallback = false;
        const trace = (event, details) => console.log('VK original:', JSON.stringify({ peer, cmid, ...ids, event, ...details }));
        const unavailable = reason => {
            if (reason) trace('failed', { reason });
            return messagesSend(peer, 'Исходное вложение недоступно.');
        };
        await answerEvent(o.event_id || o.id, o.user_id, peer, 'Готовлю исходное вложение');
        try {
            const row = q1(`SELECT g.source_peer,g.source_cmid,g.stereo_cmid,g.person_key,c.original_pick FROM voice_gift_copies c
                JOIN voice_greetings g USING(source_key) WHERE c.peer=? AND c.cmid=?`, peer, cmid);
            let chosen, title;
            if (row?.original_pick) {
                const pick = JSON.parse(row.original_pick);
                if (row.stereo_cmid !== pick.stereo_cmid || row.person_key !== pick.person_key) return unavailable('gift-changed');
                chosen = row;
                title = pick.title?.trim();
            } else {
                if (bound) return unavailable('button-not-confirmed');
                const result = await vkApi('messages.getByConversationMessageId', { peer_id: peer, conversation_message_ids: cmid });
                const message = result?.items?.find(row => row.peer_id === peer && row.conversation_message_id === cmid
                    && row.from_id === -group && !row.deleted);
                const buttons = unpay(message?.keyboard)?.buttons;
                const originals = Array.isArray(buttons) ? buttons.flat().flatMap(button => {
                    if (button?.action?.type !== 'callback') return [];
                    const payload = unpay(button.action.payload);
                    return payload?.c === 'voice:original' && !payload.bound ? [payload] : [];
                }) : [];
                if (originals.length !== 1) return unavailable(message ? 'button-not-confirmed' : 'bot-message-not-confirmed');
                chosen = originals[0];
                title = message.text?.trim();
            }
            const { source_peer, source_cmid, stereo_cmid } = chosen;
            if (!isPrivateUser(source_peer, source_peer) || !validCmid(source_cmid) || !validCmid(stereo_cmid)
                || source_cmid === stereo_cmid || (peer < 2000000000 && peer !== source_peer)) return unavailable('invalid-source');
            ids = { source_peer, source_cmid, stereo_cmid };
            const current = () => q1('SELECT 1 FROM voice_greetings WHERE source_peer=? AND source_cmid=? AND stereo_cmid=? AND (? IS NULL OR person_key=?)',
                source_peer, source_cmid, stereo_cmid, chosen.person_key ?? null, chosen.person_key ?? null);
            if (!current()) return unavailable('gift-not-found');
            const original = await originalAttachment(source_peer, stereo_cmid);
            if (!original) return unavailable('original-document-not-confirmed');
            if (!current()) return unavailable('gift-changed');
            const name = original.doc.title?.trim() ?? '';
            let { attachment } = original;
            const archive = TGZ_EXT.test(original.doc.ext ?? '') || /\.(?:tgz|tar\.gz)$/i.test(name);
            const repack = Boolean(archive && title && !name.startsWith(title));
            trace('decision', { title: originalLogName(title ?? ''), filename: originalLogName(name), archive, repack });
            if (repack) {
                const id = randomBytes(12).toString('hex');
                const keyboard = JSON.stringify({ inline: true, buttons: [[{ color: 'secondary', action: {
                    type: 'callback', label: '❌', payload: JSON.stringify({ c: 'voice:cancel', id }),
                } }]] });
                const progress = await messagesSend(peer, '⏳ Готовлю и загружаю архив с дорожкой…', 0, cmid, keyboard, undefined, true);
                const progressCmid = Array.isArray(progress) && progress.find(row => row.peer_id === peer && !row.error)?.conversation_message_id;
                if (!validCmid(progressCmid)) return unavailable('progress-not-confirmed');
                const controller = new AbortController();
                active.set(id, { peer, cmid: progressCmid, user: o.user_id, controller });
                let packed;
                try {
                    packed = await originalTrackArchive(peer, group, original.doc, title, trace, controller.signal);
                    controller.signal.throwIfAborted();
                } catch (err) {
                    if (!controller.signal.aborted) throw err;
                    trace('cancelled');
                    return;
                } finally {
                    active.delete(id);
                    try { await deleteMessage(peer, progressCmid); }
                    catch { trace('progress-cleanup-failed'); }
                }
                if (!packed) return unavailable();
                if (!current()) return unavailable('gift-changed');
                if (packed.uploadFailed) {
                    fallback = true;
                    trace('fallback', { reason: 'track-archive-upload-failed', filename: originalLogName(name) });
                } else attachment = packed;
            }
            const sent = await queueSend({ peer_id: peer, random_id: randomInt(1, 2 ** 31), attachment });
            if (!validCmid(sent)) return unavailable('send-not-confirmed');
            trace('sent', { repack: repack && !fallback, fallback, messageId: sent });
        } catch (err) {
            return unavailable(apiErrorCode(err, 'messages.send') ?? apiErrorCode(err, 'messages.getByConversationMessageId') ?? 'request-failed');
        }
        if (fallback) await messagesSend(peer, 'Не удалось загрузить дорожку. Отправлен весь исходный архив.');
    }

    async function sendGiftMessage(params, row, choiceId = null, originals = new Map()) {
        const peer = params.peer_id;
        const { source_peer, source_cmid, stereo_cmid } = row;
        let originalPick;
        if (validCmid(stereo_cmid) && stereo_cmid !== source_cmid) {
            const key = `${source_peer}:${stereo_cmid}`;
            if (!originals.has(key)) originals.set(key, originalAttachment(source_peer, stereo_cmid));
            if (await originals.get(key)) {
                originalPick = JSON.stringify({ stereo_cmid, title: params.message ?? '', person_key: row.person_key ?? '' });
                params.keyboard = JSON.stringify({ inline: true, buttons: [[{ color: 'secondary',
                    action: { type: 'callback', label: '🎧', payload: JSON.stringify({ c: 'voice:original', bound: true }) },
                }]] });
            }
        }
        if (choiceId !== null && !q1('SELECT 1 FROM voice_gift_choices WHERE id=?', choiceId)) throw new Error('Gift choice expired');
        if (!isPrivateUser(peer, peer) && !originalPick) {
            const sent = await queueSend(params);
            if (!Number.isSafeInteger(sent) || sent <= 0) throw new Error('Gift not confirmed');
            return;
        }
        const { peer_id, ...rest } = params;
        const sent = await queueSend({ ...rest, peer_ids: peer_id });
        const item = Array.isArray(sent) && sent.find(entry => entry.peer_id === peer && !entry.error);
        const cmid = item?.conversation_message_id;
        if (!Number.isSafeInteger(cmid) || cmid <= 0) throw new Error('Gift not confirmed');
        // INSERT ... SELECT also handles deletion while the send was in flight.
        qr(`INSERT OR IGNORE INTO voice_gift_copies(peer,cmid,source_key,original_pick)
            SELECT ?,?,source_key,? FROM voice_greetings WHERE source_key=? AND source_peer=? AND source_cmid=?
            AND (? IS NULL OR EXISTS (SELECT 1 FROM voice_gift_choices WHERE id=?))`,
        peer, cmid, originalPick ?? null, row.source_key, row.source_peer, row.source_cmid, choiceId, choiceId);
    }

    async function sendGift(peer, personKey, day) {
        if (!Number.isSafeInteger(peer) || peer <= 0 || peer === 2000000000 || typeof personKey !== 'string' || !day) return;
        const scope = peer > 2000000000 ? 0 : peer;
        try { await withGiftPools([personKey], async () => {
            if (!prunedGiftDay || day > prunedGiftDay) {
                qr("DELETE FROM voice_gift_choices WHERE day < date(?, '-7 days')", day);
                qr("DELETE FROM voice_gift_days WHERE day < date(?, '-7 days')", day);
                prunedGiftDay = day;
            }
            const selected = new Map();
            if (!q1('SELECT 1 FROM voice_gift_days WHERE day=? AND scope=? AND person_key=?', day, scope, personKey)) {
                const rows = qa(`SELECT source_key, source_peer, source_cmid, sent_count, media_kind FROM voice_greetings
                    WHERE person_key=? AND source_cmid>0 AND source_peer>0 AND source_peer<2000000000
                    AND (?=0 OR source_peer=?) ORDER BY sent_count, source_key`, personKey, scope, scope);
                const choices = [];
                let uncertain = false;
                const fresh = personKey ? rows.filter(row => row.sent_count === 0) : [];
                const eligible = (row, original) => {
                    if (original === undefined) uncertain = true;
                    return original && giftParams(peer, original) && stored(row.source_key, row.source_peer)?.source_cmid === row.source_cmid;
                };
                const originals = new Map();
                for (const [source, batch] of Map.groupBy(fresh, row => row.source_peer))
                    originals.set(source, await greetingAvailability(source, batch));
                for (const row of fresh) {
                    const original = originals.get(row.source_peer).get(row.source_cmid);
                    if (eligible(row, original)) { choices.push(row); selected.set(row.source_key, original); }
                }
                let end = fresh.length;
                if (!choices.length) for (let i = fresh.length; i < rows.length; i++) {
                    // Sample without replacement within a count tier, never ahead of a lower count.
                    if (i === end) {
                        while (end < rows.length && rows[end].sent_count === rows[i].sent_count) end++;
                    }
                    if (end - i > 1) {
                        const j = pickGiftIndex(i, end);
                        [rows[i], rows[j]] = [rows[j], rows[i]];
                    }
                    const row = rows[i];
                    const status = await greetingAvailability(row.source_peer, [row]);
                    const original = status.get(row.source_cmid);
                    if (eligible(row, original)) { choices.push(row); selected.set(row.source_key, original); break; }
                }
                if (!choices.length && uncertain) return;
                // No await between the live-row check and persistence of the snapshot.
                qr('BEGIN IMMEDIATE');
                try {
                    qr('INSERT INTO voice_gift_days(day,scope,person_key) VALUES(?,?,?)', day, scope, personKey);
                    for (const row of choices) qr(`INSERT INTO voice_gift_choices(day,scope,person_key,source_key,source_peer,source_cmid)
                        SELECT ?,?,?,source_key,source_peer,source_cmid FROM voice_greetings
                        WHERE source_key=? AND source_peer=? AND source_cmid=? AND person_key=?`,
                    day, scope, personKey, row.source_key, row.source_peer, row.source_cmid, personKey);
                    qr('COMMIT');
                } catch (err) { qr('ROLLBACK'); throw err; }
            }
            const choices = qa(`SELECT c.*, g.media_kind, g.stereo_cmid FROM voice_gift_choices c JOIN voice_greetings g USING(source_key)
                WHERE c.day=? AND c.scope=? AND c.person_key=? ORDER BY c.id`, day, scope, personKey);
            const originals = new Map();
            for (const [source, batch] of Map.groupBy(choices.filter(row => !selected.has(row.source_key)), row => row.source_peer))
                originals.set(source, await greetingAvailability(source, batch));
            const stereo = new Map();
            for (const row of choices) {
                const original = selected.get(row.source_key) ?? originals.get(row.source_peer)?.get(row.source_cmid);
                if (!original || !q1('SELECT 1 FROM voice_gift_choices WHERE id=?', row.id)) continue;
                const params = giftParams(peer, original);
                if (!params) continue;
                try { await sendGiftMessage(params, row, row.id, stereo); }
                catch (err) {
                    console.error('VK voice library: gift send:', row.source_peer, row.source_cmid, apiErrorCode(err, 'messages.send') ?? 'unconfirmed');
                    continue;
                }
                qr('UPDATE voice_gift_choices SET counted=1 WHERE id=? AND counted=0', row.id);
            }
        }); } catch { console.error('VK voice library: gift processing failed:', peer); }
    }

    async function list(peer, user, msgId, convMsgId, splitText, group) {
        if (!isPrivateUser(peer, user)) return;
        const remaining = await availableGreetings(peer);
        if (!remaining.length) return messagesSend(peer, 'Медиатека пуста.', msgId, convMsgId);
        let text = 'Поздравления в медиатеке:';
        const links = new Map();
        for (const [i, row] of remaining.entries()) {
            const number = String(i + 1).padStart(3, '0');
            if (row.original && Number.isSafeInteger(group) && group > 0) {
                links.set(text.length + 1, { type: 'url', length: number.length,
                    url: `https://vk.ru/im?sel=-${group}&cmid=${row.source_cmid}` });
            }
            text += `\n${number} · ${greetingLabel(row)}${row.sent_count > 0 ? ` · ${row.sent_count}` : ''}`;
        }
        const parts = [];
        let start = 0;
        const wireSize = items => new URLSearchParams({ format_data: JSON.stringify({ version: 1, items }) }).toString().length;
        for (const chunk of splitText(text)) {
            let part = '', items = [];
            for (const line of chunk.split('\n')) {
                const link = links.get(start);
                if (link) {
                    let item = { ...link, offset: part.length ? part.length + 1 : 0 };
                    if (items.length && wireSize([...items, item]) > 8700) {
                        parts.push({ part, items });
                        part = '';
                        items = [];
                        item = { ...link, offset: 0 };
                    }
                    items.push(item);
                }
                part += (part ? '\n' : '') + line;
                start += line.length + 1;
            }
            parts.push({ part, items });
        }
        const ids = [];
        const payload = (clear, parts) => JSON.stringify({ c: 'voice:list', clear, parts });
        let firstCmid;
        for (let i = 0; i < parts.length; i++) {
            const { part, items } = parts[i];
            const last = i === parts.length - 1;
            const blockEnd = last || payload(false, [...ids, Number.MAX_SAFE_INTEGER]).length > 255;
            const keyboard = blockEnd ? JSON.stringify({ inline: true, buttons: [
                [['👎', true], ['❌', false]].map(([label, clear]) => ({ color: 'secondary', action: {
                    type: 'callback', label, payload: payload(clear, ids),
                } })),
            ] }) : undefined;
            const replyCmid = last ? firstCmid : undefined;
            const send = format => messagesSend(peer, part, replyCmid ? undefined : msgId, replyCmid ?? convMsgId,
                keyboard, undefined, true, format);
            let sent;
            try { sent = await send(items.length ? { version: 1, items } : undefined); }
            catch (err) {
                if (!items.length || !/^messages\.send 100:.*\bformat_data\b/i.test(err?.message || '')) throw err;
                if (items.length === 1) sent = await send();
                else {
                    const middle = Math.floor(items.length / 2);
                    const offset = items[middle].offset;
                    parts.splice(i, 1,
                        { part: part.slice(0, offset - 1), items: items.slice(0, middle) },
                        { part: part.slice(offset), items: items.slice(middle).map(item => ({ ...item, offset: item.offset - offset })) });
                    i--;
                    continue;
                }
            }
            const item = Array.isArray(sent) && sent.find(row => row.peer_id === peer && !row.error);
            const cmid = item?.conversation_message_id;
            if (!Number.isSafeInteger(cmid) || cmid <= 0) continue;
            if (i === 0) firstCmid = cmid;
            if (blockEnd) {
                qr('INSERT OR REPLACE INTO lr_voice_list(peer,cmid,parts) VALUES (?,?,?)', peer, cmid, JSON.stringify(ids));
                qr('DELETE FROM lr_voice_list WHERE peer=? AND cmid NOT IN (SELECT cmid FROM lr_voice_list WHERE peer=? ORDER BY cmid DESC LIMIT 64)', peer, peer);
                ids.length = 0;
            }
            else ids.push(cmid);
        }
    }

    async function listAction(o, peer, p, splitText, group, unpay) {
        if (!isPrivateUser(peer, o.user_id) || typeof p.clear !== 'boolean') return;
        const cmid = o.conversation_message_id;
        if (!Number.isSafeInteger(cmid) || cmid <= 0) return;
        if (!Array.isArray(p.parts)) return answerEvent(o.event_id || o.id, o.user_id, peer, 'Откройте новый список командой /ls.');
        if (!validCmid(group)) return;
        const answer = text => answerEvent(o.event_id || o.id, o.user_id, peer, text);
        const saved = q1('SELECT parts FROM lr_voice_list WHERE peer=? AND cmid=?', peer, cmid);
        if (!saved) return answer('Откройте новый список командой /ls.');
        const parts = JSON.parse(saved.parts);
        if (!parts.every(id => validCmid(id) && id < cmid)) return;
        qr('DELETE FROM lr_voice_list WHERE peer=? AND cmid=?', peer, cmid);
        await answer(p.clear ? 'Обновляю список' : 'Закрываю список');
        let failed = false;
        for (const id of [...new Set(parts), cmid]) {
            try { await deleteMessage(peer, id); }
            catch { failed = true; }
        }
        if (failed) await messagesSend(peer, 'Не удалось удалить весь список.');
        if (p.clear) await list(peer, o.user_id, undefined, undefined, splitText, group);
    }

    async function show(peer, user, anchor) {
        if (!isPrivateUser(peer, user)) return;
        const tag = anchor.toLowerCase();
        const cmid = anchorCmid(tag);
        if (cmid === null)
            return 'Укажи якорь из списка, например /ls #Аудиофайл4248.';
        const matches = (await availableGreetings(user, cmid)).filter(row => greetingAnchor(row).toLowerCase() === tag);
        if (matches.length > 1) return 'Этому якорю соответствует несколько подарков.';
        const [row] = matches;
        if (!row) return 'Запись не найдена в медиатеке этой лички.';
        if (!row.original) return 'Не удалось проверить исходное сообщение в ВК.';
        const params = giftParams(peer, row.original);
        if (!params) return 'Не удалось получить все вложения подарка.';
        try {
            await sendGiftMessage(params, row);
        } catch (err) {
            console.error('VK voice library: show:', cmid, apiErrorCode(err, 'messages.send') ?? 'unconfirmed');
            return 'Не удалось показать подарок.';
        }
    }

    async function play(o, peer) {
        const cmid = o.conversation_message_id;
        if (!isPrivateUser(peer, o.user_id) || !Number.isSafeInteger(cmid) || cmid <= 0) return;
        const rows = qa(`SELECT source_key, source_cmid, media_kind FROM voice_greetings
            WHERE source_peer=? AND anchor_cmid=? AND source_cmid>0`, peer, cmid);
        const answer = text => answerEvent(o.event_id || o.id, o.user_id, peer, text);
        if (!rows.length) return answer('Запись не найдена в медиатеке этой лички.');
        if (rows.length > 1) return answer('Этому якорю соответствует несколько подарков.');
        await answer('Открываю подарок');
        const result = await show(peer, o.user_id, greetingAnchor(rows[0]));
        if (result) await messagesSend(peer, result);
    }

    async function showBinding(peer, row) {
        const keyboard = JSON.stringify({ inline: true, buttons: [
            [['▶️', 'play'], ['👎', 'remove']].map(([label, action]) => ({ color: 'secondary', action: {
                type: 'callback', label, payload: JSON.stringify({ c: 'voice:binding', action }),
            } })),
        ] });
        const sent = await messagesSend(peer, greetingLabel(row), 0, row.source_cmid, keyboard, undefined, true);
        const cmid = Array.isArray(sent) && sent.find(item => item.peer_id === peer && !item.error)?.conversation_message_id;
        if (Number.isSafeInteger(cmid) && cmid > 0) {
            qr(`INSERT OR IGNORE INTO voice_gift_copies(peer,cmid,source_key)
                SELECT ?,?,source_key FROM voice_greetings WHERE source_key=? AND source_peer=? AND source_cmid=?`,
            peer, cmid, row.source_key, peer, row.source_cmid);
        }
    }

    async function bindingAction(o, peer, action) {
        const cmid = o.conversation_message_id;
        if (!isPrivateUser(peer, o.user_id) || !Number.isSafeInteger(cmid) || cmid <= 0
            || !['play', 'remove'].includes(action)) return;
        const answer = text => answerEvent(o.event_id || o.id, o.user_id, peer, text);
        const copy = q1('SELECT source_key FROM voice_gift_copies WHERE peer=? AND cmid=?', peer, cmid);
        const row = copy && q1('SELECT * FROM voice_greetings WHERE source_peer=? AND source_key=? AND source_cmid>0', peer, copy.source_key);
        if (!row) return answer('Запись не найдена в медиатеке этой лички.');
        if (action === 'play') await answer('Открываю подарок');
        const result = action === 'play' ? await show(peer, o.user_id, greetingAnchor(row)) : await remove(peer, o.user_id, greetingAnchor(row));
        if (action === 'remove') {
            await answer(result?.startsWith('Запись удалена из медиатеки.') ? 'Подарок удалён' : result || 'Не удалось удалить подарок');
            try { await deleteMessage(peer, cmid); }
            catch { /* The library removal result is reported separately. */ }
        }
        if (result) await messagesSend(peer, result);
    }

    async function rebind(peer, user, group, owner, reply, target) {
        const cmid = reply?.conversation_message_id;
        if (!isPrivateUser(peer, user) || !Number.isSafeInteger(cmid) || cmid <= 0
            || (reply.peer_id != null && reply.peer_id !== peer)) return;
        const fromBot = group > 0 && reply.from_id === -group;
        if (!fromBot && reply.from_id !== user) return;
        const sourceKey = `formatted:${peer}:${cmid}`;
        const rows = qa(`SELECT source_key, source_cmid, person_key FROM voice_greetings WHERE source_peer=? AND (
            source_cmid=? OR (? AND (source_key=? OR source_key GLOB ?))
            OR (? AND (anchor_cmid=? OR source_key=(SELECT source_key FROM voice_gift_copies WHERE peer=? AND cmid=?))))`,
        peer, cmid, Number(!fromBot), sourceKey, `${sourceKey}:archive:*`, Number(fromBot), cmid, peer, cmid);
        if (!rows.length) return;
        if (rows.length !== 1) return 'Ответ относится к нескольким подаркам. Ответьте на однозначный якорь или копию подарка.';
        const personKey = target();
        if (personKey == null) return 'Не найдена единственная запись с указанным именем и точной датой в этой личке.';
        if (!personKey && peer !== owner) return 'Сделать подарок общим может только создатель сообщества.';
        const row = rows[0];
        return withGiftPools([...new Set([row.person_key, personKey])], () => {
            const current = q1('SELECT source_key,person_key,source_cmid,media_kind FROM voice_greetings WHERE source_key=? AND source_peer=?', row.source_key, peer);
            if (!current || current.source_cmid !== row.source_cmid) return 'Запись больше не найдена в медиатеке.';
            if (current.person_key === personKey)
                return current;
            if (current.person_key !== row.person_key) return 'Привязка уже изменилась. Повторите команду.';
            qr('UPDATE voice_greetings SET person_key=?, sent_count=0 WHERE source_key=? AND source_peer=?', personKey, row.source_key, peer);
            return personKey ? `Получатель подарка «${personKey}».` : 'Подарок теперь общий.';
        });
    }

    async function offerReply(peer, user, owner, reply, target) {
        const cmid = reply?.conversation_message_id;
        const isSource = msg => msg?.from_id === user && msg.conversation_message_id === cmid
            && (msg.peer_id == null || msg.peer_id === peer) && !msg.deleted && !msg.out;
        if (!isPrivateUser(peer, user) || !Number.isSafeInteger(cmid) || cmid <= 0 || !isSource(reply)) return false;
        const tryOffer = msg => (giftText(msg).format || msg.attachments?.length)
            && offer(msg, peer, owner, '', false, target);
        if (await tryOffer(reply)) return true;
        let original;
        try {
            const result = await vkApi('messages.getByConversationMessageId', { peer_id: peer, conversation_message_ids: String(cmid) });
            original = Array.isArray(result?.items) && result.items.find(isSource);
        } catch { return false; }
        return original ? tryOffer(original) : false;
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
            cmid = saved.source_cmid;
        }
        const rows = greetingRows(peer, cmid);
        if (!rows.some(row => fromReply ? row.anchor_cmid === clicked
            : greetingAnchor(row) === mediaAnchor('audio_file', cmid))) return answer('Запись не найдена в медиатеке');
        const result = await deleteGreeting(peer, cmid, rows);
        if (result.deleted === false) return answer(result.anchorFailed ? 'Запись убрана из медиатеки, сообщения не удалены'
            : 'Запись убрана из медиатеки, удаление оригинала не подтверждено');
        if (result.anchorFailed) return answer('Запись удалена, но не удалось удалить реплику с хештегом');
        return answer('Подарок удалён');
    }

    async function deleteMessage(peer, id) {
        const result = await vkApi('messages.delete', { peer_id: peer, conversation_message_ids: id, delete_for_all: 1 });
        const item = Array.isArray(result) && result.find(row => row.peer_id === peer && row.conversation_message_id === id);
        if (item?.error || (item?.response !== 1 && item?.response !== true)) throw new Error('VK did not confirm deletion');
    }

    async function deleteGreeting(peer, cmid, rows) {
        qr('DELETE FROM voice_greetings WHERE source_peer=? AND source_cmid=?', peer, cmid);
        // Only converted audio is stored by the CMID of an outgoing bot message.
        let deleted = null;
        if (rows.some(row => greetingAnchor(row) === mediaAnchor('audio_file', cmid))) {
            try {
                await deleteMessage(peer, cmid);
                deleted = true;
            } catch (err) {
                console.error('VK voice library: delete:', cmid, err.message);
                deleted = false;
            }
        }
        let anchorFailed = 0;
        for (const id of new Set(rows.map(row => row.anchor_cmid))) {
            if (!Number.isSafeInteger(id) || id <= 0 || id === cmid) continue;
            try { await deleteMessage(peer, id); }
            catch (err) {
                anchorFailed++;
                console.error('VK voice library: delete anchor:', id, err.message);
            }
        }
        return { deleted, anchorFailed };
    }

    return { offer, isTextGift: msg => giftAttachments(msg) === '' && Boolean(giftText(msg).kind),
        isRichText: msg => Boolean(giftText(msg).format || msg.attachments?.some(entry => entry?.type === 'link' && httpsUrl(entry.link?.url))),
        confirm, cancel, list, listAction, show, play, showBinding, bindingAction, rebind, offerReply, remove, deleteAudio, sendGift, sendOriginal };
}

module.exports = { createVoiceLibrary, encodeOgg, publicLookup };
