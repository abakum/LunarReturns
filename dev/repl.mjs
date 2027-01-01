#!/usr/bin/env node
// dev/repl.mjs — консольная отладка tgcloud/handlers/* без облака:
//   node dev/repl.mjs [--local|--wb] [--chat 1] [--fresh] [--private] [--admin]
// Ввод: текст сообщения (в т.ч. /start, /today), `/N M [uID]` — нажать
// кнопку M ответа N (можно от участника uID), `>N текст` — ответ (reply)
// на сообщение N (бота или своё), `!ged путь` — дроп .ged-файла,
// `!dump` — показать таблицы БД, `\n` — перевод строки.
// --private — личный чат (полная клавиатура), --admin — админ группы
// (ownerMarkup); по умолчанию — участник группы (bellMarkup).
// Выход — Ctrl-C. Мок sdk: dev/sdk-mock → node_modules/sdk (см. план
// .kilo/plans/20261012-tgdev-repl.md).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import readline from 'node:readline/promises';
import { FLAT_FILE_SUFFIX } from '../tgcloud/lib/parse.cjs';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ---- аргументы ----
const argv = process.argv.slice(2);
const fresh = argv.includes('--fresh');
const WB = argv.includes('--wb');
const localSQLite = WB || argv.includes('--local');
const PRIVATE = argv.includes('--private');
const ADMIN = argv.includes('--admin');
let CHAT = 1;
{
    const i = argv.indexOf('--chat');
    if (i !== -1 && argv[i + 1]) CHAT = Number(argv[i + 1]) || 1;
}
const CHAT_TYPE = PRIVATE ? 'private' : 'group';

// ---- установка мока sdk в node_modules/sdk ----
const MOCK_SRC = path.join(__dirname, 'sdk-mock');
const MOCK_DST = path.join(ROOT, 'node_modules', 'sdk');
fs.cpSync(MOCK_SRC, MOCK_DST, { recursive: true });
if (localSQLite) fs.copyFileSync(path.join(__dirname, 'tg-sqlite.mjs'), path.join(MOCK_DST, 'db.js'));
delete process.env.TG_TOKEN;
const { BotApiError } = await import('sdk');

// ---- сброс БД по --fresh ----
const DB_FILE = WB ? process.env.LR_WB_DEV_DB || path.join(os.tmpdir(), 'lunarreturns-wb-repl.db')
    : localSQLite ? process.env.LR_TG_LOCAL_DEV_DB || path.join(os.tmpdir(), 'lunarreturns-tg-repl.db')
        : process.env.LR_DEV_DB || path.join('dev', 'tg-db.json');
const dbAbs = path.isAbsolute(DB_FILE) ? DB_FILE : path.join(ROOT, DB_FILE);
if (fresh && fs.existsSync(dbAbs)) fs.unlinkSync(dbAbs);

// ---- шина api-вызовов мока → консоль ----
let counter = 0;   // номер сообщения [N]
let fileSeq = 0;
let updSeq = 0;    // update_id
const messages = []; // { n, text, markup, flat }
let docDir = '';   // каталог сохранённых документов — лениво, один на процесс

function flatButtons(markup) {
    const out = [];
    (markup && markup.inline_keyboard || []).forEach(row => row.forEach(b => out.push({ label: b.text, data: b.callback_data })));
    return out;
}

function showButtons(m) {
    if (!m.flat.length) return;
    console.log('    ' + m.flat.map((b, i) => `[${m.n}.${i + 1}] ${b.label}`).join('  '));
}

// как настоящий клиент: <tg-spoiler>…</tg-spoiler> → plain-текст + entity
// (тексты бота всегда HTML — parse_mode шлётся во всех sendMessage/editText)
function tgRender(text) {
    const entities = [];
    let plain = '';
    let i = 0;
    for (;;) {
        const open = text.indexOf('<tg-spoiler>', i);
        if (open === -1) break;
        const close = text.indexOf('</tg-spoiler>', open);
        if (close === -1) break;
        plain += text.slice(i, open);
        entities.push({ type: 'spoiler', offset: plain.length, length: close - open - '<tg-spoiler>'.length });
        plain += text.slice(open + '<tg-spoiler>'.length, close);
        i = close + '</tg-spoiler>'.length;
    }
    plain += text.slice(i);
    return { text: plain, entities };
}

let backupRetried = false;
let backupCancelQueued = false;
globalThis.__tgdev = {
    role: ADMIN ? 'administrator' : 'member',
    onApi(method, params) {
        if (process.env.LR_DEV_TRACE) {
            const { document, media, ...rest } = params;
            fs.appendFileSync(process.env.LR_DEV_TRACE, JSON.stringify({ method, params: rest,
                file: (document ?? media?.media)?.filename, caption: media?.caption,
                base64: (document ?? media?.media)?.bytes && Buffer.from((document ?? media?.media).bytes).toString('base64') }) + '\n');
        }
        if (method === 'deleteMessage' && process.env.LR_PARITY_DELETE_FAIL) throw new BotApiError('injected delete rejection', 403);
        if (method === 'editMessageMedia' && process.env.LR_PARITY_EXPORT_REJECT
            && params.media?.media?.filename?.endsWith('.html')) {
            if (process.env.LR_DEV_TRACE) fs.appendFileSync(process.env.LR_DEV_TRACE, '{"method":"export_rejected"}\n');
            throw new BotApiError('injected export rejection', 403);
        }
        if (method === 'editMessageMedia' && process.env.LR_PARITY_BACKUP_REJECT
            && params.media?.media?.filename === 'Прежнее древо чата.ged') throw new BotApiError('injected backup rejection', 403);
        if (method === 'editMessageMedia' && process.env.LR_PARITY_BACKUP_RETRY && !backupRetried
            && params.media?.media?.filename === 'Прежнее древо чата.ged') {
            backupRetried = true;
            throw new BotApiError('injected temporary backup failure', 502);
        }
        if (process.env.LR_PARITY_REPORT_FAIL && ['editMessageText', 'sendMessage'].includes(method)
            && /^✅ древо:/.test(params.text)) throw new BotApiError('injected report rejection', 403);
        if (process.env.LR_BACKUP_FAIL && method === 'editMessageMedia'
            && params.media?.media?.filename === 'Прежнее древо чата.ged') {
            console.log('    injected backup failure: ' + method);
            throw new BotApiError('injected backup failure', 403);
        }
        if (method === 'getFile') return { file_path: params.file_id };
        if (method === 'sendMessage') {
            const reply = params.reply_parameters;
            const target = reply && messages.find(x => x.n === reply.message_id);
            if (reply?.allow_sending_without_reply === false && !target)
                throw new BotApiError('message to be replied not found', 400);
            const { text, entities } = tgRender(params.text);
            const n = ++counter;
            const m = { n, text, entities, markup: params.reply_markup,
                updateMsg: { chat: { id: CHAT, type: CHAT_TYPE }, from: { id: 999, is_bot: true }, date: Math.floor(Date.now() / 1000) },
                replyId: target?.n };
            m.flat = flatButtons(m.markup);
            messages.push(m);
            if (process.env.LR_DEV_TRACE) fs.appendFileSync(process.env.LR_DEV_TRACE,
                JSON.stringify({ method: 'sent', message_id: n, text: params.text }) + '\n');
            console.log(`[${m.n}] sendMessage:${target ? ` (в ответ №${target.n})` : ''}`);
            String(m.text).split('\n').forEach(l => console.log('    ' + l));
            showButtons(m);
            if (process.env.LR_DEV_TRACE_SPOILERS && params.parse_mode === 'HTML' && entities.length) {
                console.log(`    ↳ spoilers: ${entities.length}`);
            }
            return { message_id: n, chat: { id: CHAT, type: CHAT_TYPE } }; // как Bot API
        } else if (method === 'editMessageReplyMarkup') {
            const m = messages.find(x => x.n === params.message_id);
            if (!m) { console.log(`    editMessageReplyMarkup: нет сообщения ${params.message_id}`); return; }
            if (WB && m.replyId && JSON.stringify(m.markup) === JSON.stringify(params.reply_markup)
                && !m.flat.length) throw new BotApiError('message is not modified', 400);
            m.markup = params.reply_markup;
            m.flat = flatButtons(m.markup);
            if (m.flat.length) {
                console.log(`[${m.n}] клавиатура →`);
                showButtons(m);
            } else {
                console.log(`[${m.n}] клавиатура убрана`);
            }
            return { message_id: m.n, reply_markup: m.markup };
        } else if (method === 'editMessageCaption') {
            const m = messages.find(x => x.n === params.message_id);
            if (!m) throw new BotApiError('message to edit not found', 400);
            if (!m.document && !m.photo) throw new BotApiError('there is no media in the message to edit', 400);
            if (!WB && params.caption?.length > 1024) throw new BotApiError('message caption is too long', 400);
            m.caption = params.caption;
            if (params.reply_markup !== undefined) {
                m.markup = params.reply_markup;
                m.flat = flatButtons(m.markup);
            }
            console.log(`[${m.n}] caption: ${m.caption}`);
            return { message_id: m.n, caption: m.caption, reply_markup: m.markup };
        } else if (method === 'editMessageText') {
            const m = messages.find(x => x.n === params.message_id);
            if (!m) throw new BotApiError('message to edit not found', 400);
            if (m.document || m.photo) {
                if (!WB) throw new BotApiError('there is no text in the message to edit', 400);
                m.document = m.photo = m.caption = undefined;
            }
            const r = tgRender(params.text);
            const hadButtons = m.flat.length > 0;
            m.text = r.text;
            m.entities = r.entities;
            if (!WB || params.reply_markup !== undefined) m.markup = params.reply_markup;
            m.flat = flatButtons(m.markup);
            console.log(`[${m.n}] текст →`);
            String(m.text).split('\n').forEach(l => console.log('    ' + l));
            if (m.flat.length) { console.log('    клавиатура →'); showButtons(m); }
            else if (hadButtons) console.log('    клавиатура убрана');
            return { message_id: m.n, text: m.text, reply_markup: m.markup };
        } else if (method === 'deleteMessage') {
            const i = messages.findIndex(x => x.n === params.message_id);
            if (i < 0) throw new BotApiError('message to delete not found', 400);
            messages.splice(i, 1);
            console.log(`[${params.message_id}] deleteMessage`);
            return true;
        } else if (method === 'answerCallbackQuery') {
            const kind = params.show_alert ? 'alert' : 'toast';
            console.log(`    ↳ ${kind}: ${params.text || ''}`);
        } else if (method === 'sendDocument' || method === 'editMessageMedia') {
            const replacing = method === 'editMessageMedia';
            const m = replacing ? messages.find(x => x.n === params.message_id) : null;
            if (replacing && !m) throw new BotApiError('message to edit not found', 400);
            const reply = params.reply_parameters;
            if (reply?.allow_sending_without_reply === false && !messages.some(x => x.n === reply.message_id))
                throw new BotApiError('message to be replied not found', 400);
            const n = replacing ? m.n : ++counter;
            const doc = (replacing ? params.media?.media : params.document) || {};
            const size = doc.bytes ? doc.bytes.length : 0;
            const caption = replacing ? params.media.caption : params.caption;
            if (localSQLite && !WB && caption?.length > 1024) throw new BotApiError('message caption is too long', 400);
            const content = { text: `[файл ${doc.filename || '?'} (${size} байт)]`, caption, entities: [], markup: params.reply_markup,
                flat: flatButtons(params.reply_markup), document: doc };
            if (m) Object.assign(m, content);
            else messages.push({ n, ...content, updateMsg: { chat: { id: CHAT, type: CHAT_TYPE }, from: { id: 999, is_bot: true } } });
            const target = reply && messages.find(x => x.n === reply.message_id);
            console.log(`[${n}] ${method}: ${doc.filename || '?'} (${doc.type || '—'}, ${size} байт)${target ? ` (в ответ №${target.n})` : ''}`);
            if (doc.bytes && doc.filename) {
                if (!docDir) docDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-tg-repl-'));
                const filename = doc.filename.replace(/[\/\\:*?"<>|#]/g, '_');
                let p = path.join(docDir, filename);
                if (fs.existsSync(p)) p = path.join(fs.mkdtempSync(path.join(docDir, 'upload-')), filename);
                fs.writeFileSync(p, doc.bytes);
                console.log(`    → ${p}`);
            }
            if (caption) console.log('    caption: ' + caption);
            let document;
            if (doc.bytes && localSQLite && !WB) {
                const file_id = `export-${++fileSeq}`;
                (globalThis.__tgdev.files ??= {})[file_id] = doc.bytes;
                document = { file_id, file_name: doc.filename, file_size: size };
            }
            return { message_id: n, chat: { id: CHAT, type: CHAT_TYPE }, document };
        } else if (method === 'sendMediaGroup') {
            const result = [];
            for (const item of params.media || []) {
                const doc = item.media;
                if (!doc?.bytes || !doc.filename) continue;
                if (!docDir) docDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-tg-repl-'));
                const p = path.join(docDir, doc.filename.replace(/[\/\\:*?"<>|#]/g, '_'));
                fs.writeFileSync(p, doc.bytes);
                console.log(`    → ${p}`);
                result.push({ message_id: ++counter, chat: { id: CHAT, type: CHAT_TYPE } });
            }
            return result;
        } else if (method === 'getChatMember') {
            return { status: ADMIN ? 'administrator' : 'member' };
        } else {
            console.log(`    api.${method}(${JSON.stringify(params).slice(0, 120)})`);
        }
    },
};

// ---- импорт хендлеров (после установки мока!) ----
const messageHandler = (await import(path.join(ROOT, 'tgcloud/handlers/message.js'))).default;
const callbackHandler = (await import(path.join(ROOT, 'tgcloud/handlers/callback_query.js'))).default;
const importTask = !localSQLite && (await import(path.join(ROOT, 'tgcloud/tasks/importTree.js'))).default;
const exportTasks = !localSQLite ? {
    importTree: importTask,
    exportGedcom: (await import(path.join(ROOT, 'tgcloud/tasks/exportGedcom.js'))).default,
    exportFiles: (await import(path.join(ROOT, 'tgcloud/tasks/exportFiles.js'))).default,
} : {};
const pendingTasks = [];
if (importTask) globalThis.__tgdev.enqueueTask = (name, input) => { pendingTasks.push({ name, input }); };
const wb = localSQLite ? await (await import('./polling-handlers.mjs')).openPollingHandlers({ bot: { id: 999, is_bot: true }, file: dbAbs, platform: WB ? 'wb' : 'tg',
    ...(process.env.LR_PARITY_BACKUP_RETRY && !process.env.LR_PARITY_BACKUP_CANCEL ? { wait: async () => {} } : {}),
    async call(method, body, signal) {
        let params = body;
        if (body instanceof FormData) {
            params = Object.fromEntries(body);
            for (const key of ['chat_id', 'message_id', 'message_thread_id']) if (key in params) params[key] = Number(params[key]);
            for (const key of ['reply_parameters', 'reply_markup', 'media']) if (key in params) params[key] = JSON.parse(params[key]);
            const file = params.document ?? params.file;
            const doc = { bytes: new Uint8Array(await file.arrayBuffer()), filename: file.name, type: file.type };
            if (params.media) params.media.media = doc;
            else params.document = doc;
        }
        if (process.env.LR_PARITY_EXPORT_CANCEL && method === 'editMessageMedia' && params.media?.media?.filename.endsWith('.html')) {
            const panel = messages.findLast(msg => !msg.deleted && !msg.user && msg.flat.some(btn => btn.label === '❌') && msg.text.includes('⏳')
                && msg.n !== params.message_id);
            const cancel = panel.flat.find(btn => btn.label === '❌');
            const aborted = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            const tap = dispatch({ update_id: ++updSeq, callback_query: { id: 'parity-export-cancel', data: cancel.data,
                from: { id: 1 }, message: { message_id: panel.n, chat: { id: CHAT, type: CHAT_TYPE } } } });
            await Promise.all([aborted, tap]);
            if (process.env.LR_DEV_TRACE) fs.appendFileSync(process.env.LR_DEV_TRACE, '{"method":"export_aborted"}\n');
            signal.throwIfAborted();
        }
        if (process.env.LR_PARITY_BACKUP_CANCEL && backupRetried && !backupCancelQueued && method === 'editMessageText'
            && /^🧬 Резерв прежнего древа ⏳\.+$/.test(params.text)) {
            backupCancelQueued = true;
            const cancel = params.reply_markup?.inline_keyboard?.flat().find(button => button.text === '❌');
            if (cancel) queueMicrotask(() => {
                void dispatch({ update_id: ++updSeq, callback_query: { id: 'parity-backup-cancel', data: cancel.callback_data,
                    from: { id: 1 }, message: { message_id: params.message_id, chat: { id: CHAT, type: CHAT_TYPE } } } })
                    .catch(err => console.error('ERROR:', err.message));
            });
        }
        return globalThis.__tgdev.onApi(method, params ?? {});
    },
    download: async id => {
        if (process.env.LR_DEV_TRACE) fs.appendFileSync(process.env.LR_DEV_TRACE, JSON.stringify({ method: 'document_download', file_id: id }) + '\n');
        const bytes = globalThis.__tgdev.files?.[id];
        if (!bytes) throw new BotApiError('file not found', 400);
        return bytes;
    },
}) : null;

async function dispatch(update) {
    if (wb) return wb.dispatch(update);
    if (update.message) await messageHandler(update.message, { update });
    else await callbackHandler(update.callback_query, { update });
    while (pendingTasks.length) {
        const { name, input } = pendingTasks.shift();
        if (!Object.hasOwn(exportTasks, name)) throw new Error('Unknown REPL task: ' + name);
        const now = Math.floor(Date.now() / 1000);
        await exportTasks[name](input, { task: { name, enqueued_at: now, run_at: now } });
    }
}

const dump = () => {
    let tables;
    if (wb) {
        const db = wb.state.connection;
        const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all();
        tables = Object.fromEntries(names.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]));
    } else {
        try { tables = JSON.parse(fs.readFileSync(dbAbs, 'utf8')); }
        catch { tables = {}; }
    }
    const names = Object.keys(tables).filter(k => tables[k] && tables[k].length);
    if (!names.length) { console.log('(база пуста)'); return; }
    for (const name of names) {
        console.log(`${name}:`);
        for (const r of tables[name]) console.log('    ' + JSON.stringify(r));
    }
};

let lastTap;
const press = async (n, m, uid, replay) => {
    const msg = messages.find(x => x.n === n);
    const btn = msg && msg.flat[m - 1];
    if (replay ? !lastTap : !btn) { console.log(`ERROR: нет кнопки [${n}.${m}]`); return; }
    const source = msg?.replyId && messages.find(x => x.n === msg.replyId);
    const cq = { ...(replay ? lastTap : {
        from: { id: uid || 1, first_name: 'dev' },
        data: btn.data,
        message: { ...msg.updateMsg, message_id: n, text: msg.text, entities: msg.entities || [], reply_markup: msg.markup,
            ...(localSQLite && msg.document ? { document: { file_name: msg.document.filename }, caption: msg.caption } : {}),
            ...(source ? { reply_to_message: { ...source.updateMsg, message_id: source.n } } : {}) },
    }), id: String(++updSeq) };
    if (WB && cq.data?.startsWith('doc:')) cq.message = { chat: cq.message.chat, message_id: cq.message.message_id };
    lastTap = cq;
    try {
        await dispatch({ update_id: updSeq, callback_query: cq });
    } catch (e) {
        console.log('ERROR:', e.message);
    }
};

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: WB ? 'wb> ' : 'tg> ' });
rl.on('SIGINT', () => { console.log(); rl.close(); });

const role = PRIVATE ? 'личка' : (ADMIN ? 'админ группы' : 'участник группы');
console.log(`${WB ? 'wbdev' : 'tgdev'}: chat=${CHAT} (${role}), db=${path.relative(ROOT, dbAbs)}${fresh ? ' (fresh)' : ''}`);
console.log('Ввод: текст | /N M [uID] — кнопка (можно от другого участника) | >N текст — ответ на сообщение N (бота или твой) | !ged путь — дроп .ged-файла | !txt путь [>N] — дроп пачки (можно ответом на N) | !dump — база | Ctrl-C — выход\n');

const handle = async raw => {
    if (raw === '!wait-dna') return; // Local TG/WB dispatch already waits for the export.
    const input = String(raw || '').replace(/\\n/g, '\n').trim();
    if (!input) return;
    if (input === '!dump') { dump(); return; }
    const gm = input.match(/^!ged\s+(\S+)$/);
    if (gm) {
        // дроп .ged-файла: контент регистрируется в моке как file_id
        let content;
        try { content = fs.readFileSync(path.resolve(gm[1])); }
        catch (e) { console.log('ERROR: ' + e.message); return; }
        const fileName = path.basename(gm[1]);
        const fid = 'dev-' + fileName;
        globalThis.__tgdev.files = globalThis.__tgdev.files || {};
        globalThis.__tgdev.files[fid] = content;
        const msg = {
            chat: { id: CHAT, type: CHAT_TYPE },
            from: { id: 1, first_name: 'dev' },
            document: { file_id: fid, file_name: fileName, file_size: content.length },
        };
        const m = { n: ++counter, text: '📎 ' + fileName, entities: [], markup: undefined, flat: [], user: true,
            updateMsg: msg };
        messages.push(m);
        console.log(`[${m.n}] ты:`);
        console.log('    📎 ' + fileName);
        try { await dispatch({ update_id: ++updSeq, message: { ...msg, message_id: m.n } }); }
        catch (e) { console.log('ERROR:', e.message); }
        return;
    }
    const tm = input.match(/^!txt\s+(\S+)(?:\s+>(\d+))?$/);
    if (tm) {
        // дроп .txt с росписью; `!txt путь >N` — дроп ответом на сообщение N
        // (триггер из цитаты → умная связка)
        let content;
        try { content = fs.readFileSync(path.resolve(tm[1]), 'utf8'); }
        catch (e) { console.log('ERROR: ' + e.message); return; }
        const fileName = path.basename(tm[1]);
        // Keep recognized register filenames when simulating a document upload.
        const docName = FLAT_FILE_SUFFIX.test(fileName) ? fileName : fileName + '.gedcom';
        const fid = 'dev-' + fileName;
        globalThis.__tgdev.files = globalThis.__tgdev.files || {};
        globalThis.__tgdev.files[fid] = new TextEncoder().encode(content);
        const src = tm[2] ? messages.find(x => x.n === Number(tm[2])) : null;
        if (tm[2] && !src) { console.log(`ERROR: нет сообщения ${tm[2]}`); return; }
        const msg = {
            chat: { id: CHAT, type: CHAT_TYPE },
            from: { id: 1, first_name: 'dev' },
            document: { file_id: fid, file_name: docName, file_size: globalThis.__tgdev.files[fid].length },
            ...(src ? { reply_to_message: { ...src.updateMsg, message_id: src.n, text: src.text, entities: src.entities || [], reply_markup: src.markup } } : {}),
        };
        const m = { n: ++counter, text: '📎 ' + docName, entities: [], markup: undefined, flat: [], user: true,
            updateMsg: msg };
        messages.push(m);
        console.log(`[${m.n}] ты:`);
        console.log('    📎 ' + docName + (src ? ` (ответ на [${src.n}])` : ''));
        try { await dispatch({ update_id: ++updSeq, message: { ...msg, message_id: m.n } }); }
        catch (e) { console.log('ERROR:', e.message); }
        return;
    }
    if (input === '!retap') return press(0, 0, undefined, true);
    const bm = input.match(/^\/(\d+)\s+(\d+)(?:\s+u(\d+))?$/);
    if (bm) {
        await press(Number(bm[1]), Number(bm[2]), bm[3] ? Number(bm[3]) : 0);
        return;
    }
    const rm = input.match(/^>(\d+)\s+([\s\S]+)$/);
    const reply = rm ? (() => {
        const m = messages.find(x => x.n === Number(rm[1]));
        if (!m) { console.log(`ERROR: нет сообщения ${rm[1]}`); return null; }
        return {
            ...m.updateMsg,        // chat + автор (бот или пользователь)
            message_id: m.n,
            ...(m.document ? { caption: m.caption, document: { file_name: m.document.filename } } : { text: m.text }),
            ...(m.document && process.env.LR_PARITY_QUOTE === 'other-chat' ? { chat: { id: CHAT + 1, type: CHAT_TYPE } } : {}),
            ...(m.document && process.env.LR_PARITY_QUOTE === 'other-bot' ? { from: { id: 998, is_bot: true } } : {}),
            entities: m.entities || [],
            reply_markup: m.markup,
        };
    })() : undefined;
    if (rm && !reply) return;
    try {
        const msg = {
            chat: { id: CHAT, type: CHAT_TYPE },
            from: { id: 1, first_name: 'dev' },
            text: rm ? rm[2] : input,
            message_id: counter + 1,
            ...(reply ? { reply_to_message: reply } : {}),
        };
        // сообщение пользователя тоже получает номер [N] (общий счётчик)
        const m = {
            n: ++counter,
            text: msg.text,
            entities: [],
            markup: undefined,
            flat: [],
            user: true,
            updateMsg: { chat: { id: CHAT, type: CHAT_TYPE }, from: { id: 1 } },
        };
        messages.push(m);
        console.log(`[${m.n}] ты:`);
        String(m.text).split('\n').forEach(l => console.log('    ' + l));
        await dispatch({ update_id: ++updSeq, message: msg });
    } catch (e) {
        console.log('ERROR:', e.message);
    }
};

if (process.stdin.isTTY) {
    while (true) {
        rl.prompt();
        const it = rl[Symbol.asyncIterator]();
        const { value, done } = await it.next();
        if (done) break;
        await handle(value);
    }
} else {
    for await (const line of rl) await handle(line);
}
