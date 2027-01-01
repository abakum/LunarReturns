import assert from 'node:assert/strict';
import { Buffer as NodeBuffer } from 'node:buffer';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { crc32, inflateRawSync } from 'node:zlib';
import { strFromU8, unzipSync } from 'fflate';
import { checkMigration, checkSnapshot, checkTarget, checkWebhook } from './deploy-tgcloud.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const bundle = new URL('../.tgcloud/build/tgcloud/', import.meta.url);

function verifyEpubZip(data) {
    const zip = NodeBuffer.from(data);
    const end = zip.length - 22;
    assert.equal(zip.readUInt32LE(end), 0x06054b50);
    const count = zip.readUInt16LE(end + 10);
    let central = zip.readUInt32LE(end + 16), local = 0;
    assert.equal(central + zip.readUInt32LE(end + 12), end);
    for (let i = 0; i < count; i++) {
        assert.equal(zip.readUInt32LE(central), 0x02014b50);
        assert.equal(zip.readUInt32LE(central + 42), local);
        assert.equal(zip.readUInt32LE(local), 0x04034b50);
        const method = zip.readUInt16LE(central + 10);
        const packed = zip.readUInt32LE(central + 20);
        const length = zip.readUInt16LE(local + 26);
        const extra = zip.readUInt16LE(local + 28);
        assert.equal(extra, 0);
        assert.deepEqual(zip.subarray(local + 4, local + 28), zip.subarray(central + 6, central + 30));
        const name = zip.subarray(local + 30, local + 30 + length);
        assert.deepEqual(name, zip.subarray(central + 46, central + 46 + length));
        const start = local + 30 + length;
        const encoded = zip.subarray(start, start + packed);
        const bytes = method ? inflateRawSync(encoded) : encoded;
        assert.equal(method, i === 0 ? 0 : 8);
        if (i === 0) {
            assert.equal(name.toString(), 'mimetype');
            assert.equal(bytes.toString(), 'application/epub+zip');
        }
        assert.equal(bytes.length, zip.readUInt32LE(central + 24));
        assert.equal(crc32(bytes), zip.readUInt32LE(central + 16));
        local = start + packed;
        central += 46 + length;
    }
    assert.equal(local, zip.readUInt32LE(end + 16));
    assert.equal(central, end);
}
const starterSchema = readFileSync(new URL('../node_modules/@tgcloud/cli/src/templates/schema.js', import.meta.url), 'utf8');
const names = ['Анна 1950-01-07', 'Борис 1970-02-08', 'Вера 2000-03-09'];
const tree = names.map((name, i) => '-'.repeat(i + 1) + name).join('\n');
const input = ['/bell', tree, '/bell'];
const gedTree = '0 HEAD\n1 GEDC\n2 VERS 5.5.1\n1 CHAR UTF-8\n0 @I1@ INDI\n1 NAME Галина\n1 BIRT\n2 DATE 10 APR 1980\n0 TRLR';
const gedWithDateless = gedTree.replace('0 TRLR', '0 @I42@ INDI\n1 NAME Бездатный\n0 @I43@ INDI\n1 NAME Супруга\n0 @F1@ FAM\n1 HUSB @I42@\n1 WIFE @I43@\n0 TRLR');
const importedChild = '0 @I45@ INDI\n1 NAME Ребёнок\n1 BIRT\n2 DATE 10 APR 2000\n1 ADOP\n2 FAMC @F1@\n';
const repeatedWeddings = ['-Иван 1950-01-01', '+1970-01-02 (Пермь) 1980-01-01 (Казань) ~Wedding ^первый',
    'Мария 1951-01-01', '--Пётр 1975-01-01', '+1981-01-01 (Томск) 1990-01-01 (Омск) ~Wedding ^второй',
    'Мария 1951-01-01', '--Вера 1986-01-01'].join('\n');
const importFixtures = [
    ['gedcom', tree + '\n-Анна 1950-01-07 ^заметка\n'],
    ['ged', gedWithDateless.replace('0 @F1@ FAM', importedChild + '0 @F1@ FAM\n1 CHIL @I45@')
        .replace('0 TRLR', '0 @I44@ INDI\n1 NAME Галина\n1 BIRT\n2 DATE 10 APR 1980\n0 TRLR')],
    ['gedcom', repeatedWeddings],
];
const documents = [
    { file_id: 'ged', file_name: 'Древо чата.ged' },
    { file_id: 'txt', file_name: 'Древо чата.gedcom' },
    { file_id: 'missing', file_name: 'Недоступен.ged' },
];

if (process.argv[2] === '--run-bundle') {
    const fileImport = process.argv[3] === '--files';
    const dateless = process.argv[3] === '--dateless';
    const errors = process.argv[3] === '--errors';
    const panels = process.argv[3] === '--panels';
    const legacy = process.argv[3] === '--legacy';
    const batches = process.argv[3] === '--batches';
    const watchdog = process.argv[3] === '--import-watchdog';
    const deleteGedcom = process.argv[3] === '--delete-gedcom';
    const largeGedcom = process.argv[3] === '--large-gedcom';
    const filePanels = process.argv[3] === '--export-panels';
    const exportOrigin = process.argv[3] === '--export-origin';
    const jubileeCards = process.argv[3] === '--jubilee-cards';
    const viewerRelay = process.argv[3] === '--viewer-relay';
    delete process.env.TG_TOKEN;
    const { withBotApi, withTaskQueue, db, BotApiError } = await import('./sdk-mock/index.js');
    // Resolve the same SDK mock that the compiled modules will import.
    const { registerHooks } = await import('node:module');
    registerHooks({ resolve(specifier, context, nextResolve) {
        if ((context.parentURL?.startsWith(bundle.href) || (viewerRelay && context.parentURL?.startsWith(new URL('../tgcloud/', import.meta.url).href)))
            && (specifier === 'sdk' || specifier === 'sdk/db')) {
            return nextResolve(new URL(`./sdk-mock/${specifier === 'sdk' ? 'index' : 'db'}.js`, import.meta.url).href, context);
        }
        return nextResolve(specifier, context);
    } });
    for (const name of ['process', 'Buffer', 'fetch', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
        'queueMicrotask', 'structuredClone', 'URL', 'URLSearchParams', 'AbortController', 'AbortSignal',
        'atob', 'btoa', 'Blob', 'FormData', 'Headers', 'Request', 'Response', 'ReadableStream', 'navigator']) delete globalThis[name];
    const load = async name => (await import(new URL(name, bundle))).default;
    const message = await load('handlers/message.js');
    const callback = await load('handlers/callback_query.js');
    const importTask = await load('tasks/importTree.js');
    const exportTask = await load('tasks/exportGedcom.js');
    const fileTask = await load('tasks/exportFiles.js');
    const pendingTasks = [], delayed = [];
    let failEnqueue = false;
    globalThis.__tgdev = { enqueueTask(name, input, options) {
        if (failEnqueue) throw new Error('Queue unavailable');
        if (options?.delay) delayed.push(options.delay);
        if (name === 'exportFiles') {
            assert.deepEqual(Object.keys(input).sort(), ['attempt', 'chatId', 'id', 'step']);
            pendingTasks.push(input);
            return;
        }
        if (name === 'exportGedcom') {
            assert.deepEqual(Object.keys(input).sort(), ['attempt', 'chatId', 'exportId', 'panelId', 'step']);
            pendingTasks.push(input);
            return;
        }
        assert.equal(name, 'importTree');
        assert.deepEqual(Object.keys(input).sort(), ['attempt', 'chatId', 'panelId', 'sourceId', 'step', 'threadId']);
        pendingTasks.push(input);
    } };
    assert.equal(typeof callback, 'function');
    const trace = [];
    const chat = { id: 1, type: 'private', first_name: 'Tester' };
    const from = { id: 1, is_bot: false, first_name: 'Tester' };
    let updateId = 0;
    const deliver = async (handler, field, payload, drain = true) => {
        await handler(payload, { update: { update_id: ++updateId, [field]: payload } });
        if (drain && (handler === callback || /^\/(?:gedcom|html|pdf|epub)(?:\d+)?(?:@\w+)?$|^\/(?:bell\d*|links|csv)(?:@\w+)?$|^связи$/i.test(payload.text ?? '')))
            while (pendingTasks.length) await runTask(pendingTasks.shift());
    };
    const runTask = input => input.id ? fileTask(input, { task: { name: 'exportFiles' } })
        : input.exportId ? exportTask(input, { task: { name: 'exportGedcom' } })
        : importTask(input, { task: { name: 'importTree' } });
    const post = payload => deliver(message, 'message', { message_id: updateId + 1, date: Math.floor(Date.now() / 1000), chat, from, ...payload });
    const command = text => post({ text, ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.length }] } : {}) });
    const activeGates = async () => (await db.all('SELECT COUNT(*) AS n FROM ged_export_job WHERE expires>:now', { ':now': Date.now() }))[0].n;
    if (viewerRelay) {
        const schema = await import(new URL('schema.js', bundle));
        const { chil, edges, fam, gedExportJob, gedExportPart, indi, settings } = schema;
        const { eq } = await import('./sdk-mock/db.js');
        const tick = await load('tasks/treeWatchdog.js');
        const { focusHead, sendPdf, sendViewer } = await import('../tgcloud/lib/bot.js');
        const { eventAt, familyFocusSelection, focusSelection } = await import('../tgcloud/lib/cloud-focus.js');
        const { readGedcom } = await import('../tgcloud/lib/gedcom-job.js');

        const bot = { id: 999, is_bot: true }, thread = 42;
        const root = { xref: 'I1', name: 'Фёдор', birtD: '1964-04-12', note: 'PrivateBirthday', sex: 'M' };
        const wife = { xref: 'I2', name: 'Ольга', birtD: '1962-03-11', sex: 'F' };
        const kids = Array.from({ length: 50 }, (_, i) => ({ xref: `I${i + 3}`, name: `Потомок ${i + 1}`, birtD: '1986-09-15' }));
        const grandchild = { xref: 'I53', name: 'Внук', birtD: '2009-05-17', note: 'Text </script> ]]> \\ " \u2028 \u2029 \u{1F642}' };
        const unrelated = { xref: 'I54', name: 'Unrelated', birtD: '1980-08-08' };
        const keyOf = p => `${p.name} ${p.birtD}`;
        const person = keyOf(root), wedding = `${root.name}+${wife.name} 1982-06-13`;
        const people = [root, wife, ...kids, grandchild, unrelated];
        const families = [{ xref: 'F1', husb: root.xref, wife: wife.xref, marrD: '1982-06-13', note: 'PrivateWedding' },
            { xref: 'F2', husb: kids[0].xref }, { xref: 'F3', husb: unrelated.xref }];
        const children = [...kids.map(p => ({ fam: 'F1', indi: p.xref })), { fam: 'F2', indi: grandchild.xref, adopted: true }];
        const pairs = [...kids.map(p => [root, p]), ...kids.map(p => [wife, p]), [kids[0], grandchild]];
        for (const [table, rows] of [[indi, people], [fam, families], [chil, children],
            [edges, pairs.map(([p, c]) => ({ parent: keyOf(p), child: keyOf(c), who: p.sex === 'F' ? 'm' : 'p' }))]])
            await db.insert(table).values(rows.map(row => ({ chatId: chat.id, ...row }))).run();
        await db.insert(indi).values({ ...unrelated, name: 'OtherChat', chatId: 2 }).run();
        await db.insert(settings).values({ chatId: chat.id, config: '{"hide":true,"fynny":false}' }).run();

        const calls = [], panels = new Map(), snapshots = [], attachments = new Map();
        const apiCalls = method => calls.filter(entry => entry.method === method);
        const uploads = () => apiCalls('editMessageMedia');
        const lastToast = () => apiCalls('answerCallbackQuery').at(-1)?.params.text;
        let pageCap = 16;
        let serial = 1000, uploadError, pageDelay = 0, crowdAnnotations = false, yieldRender = false, clockOffset = 0, beforePart, lateRows;
        let epubBudget, budgetClock, downloadDelay = 0, failModel = false;
        const publishedIds = new Map();
        const submit = async (text, reply) => {
            const id = ++serial;
            await deliver(message, 'message', { chat, from, message_id: id, message_thread_id: thread, text, reply_to_message: reply }, false);
            return id;
        };
        const tap = async (panel, label, user = from) => {
            const button = panel.reply_markup.inline_keyboard.flat().find(b => b.text === label);
            assert.ok(button, `Missing ${label} on panel ${panel.message_id}`);
            const before = apiCalls('answerCallbackQuery').length;
            await deliver(callback, 'callback_query', { id: String(++serial), from: user, data: button.callback_data,
                message: { ...panel, text: panel.text?.replace(/<\/?tg-spoiler>/g, '') } }, false);
            assert.equal(apiCalls('answerCallbackQuery').length, before + 1);
            assert.ok(lastToast()?.trim());
        };
        const rowOf = input => db.select().from(gedExportJob).where(eq(gedExportJob.key, `read:${input.chatId}:${input.id}`)).get();
        const stateOf = async input => JSON.parse((await rowOf(input)).progress);
        const partsOf = async input => (await db.select().from(gedExportPart).all()).filter(part =>
            part.key.startsWith(`export:${input.chatId}:${input.id}:${input.attempt}:`));
        const all = db.all.bind(db), run = db.run.bind(db), select = db.select.bind(db);
        const realNow = Date.now;
        let delivery;
        db.select = (...fields) => ({ from(table) {
            if (delivery?.state.phase === 'viewer' && [indi, fam, chil, edges].includes(table))
                delivery.unexpectedReads.push(table.__name);
            return select(...fields).from(table);
        } });
        db.all = async (sql, args) => {
            // These are full snapshot keyset reads, not the filtered address lookups.
            const table = / FROM (indi|fam|chil|edges) WHERE chat_id=:chat AND id>:after ORDER BY id LIMIT :size$/.exec(sql)?.[1];
            const preflight = /SELECT count\(\*\) AS n FROM \(\s+SELECT 1 FROM indi WHERE chat_id=:chat AND birt_d IS NOT NULL AND birt_d<>'' LIMIT :size\)/.test(sql);
            if (preflight) assert.equal(args[':size'], 1001);
            if (delivery?.state.phase === 'viewer' && !table && !preflight && /\b(?:FROM|JOIN) (?:indi|fam|chil|edges)\b/.test(sql))
                delivery.unexpectedReads.push(sql);
            if (!table || !delivery) return all(sql, args);
            const limit = args[':size'];
            assert.ok(limit <= 2048);
            if (limit > pageCap) throw new Error('SQLITE_TOOBIG: mock page budget');
            const rows = await all(sql, args);
            delivery.pages.push({ table, after: args[':after'], limit, rows: rows.map(r => r.id) });
            if (pageDelay) {
                const delay = pageDelay;
                Date.now = () => realNow() + clockOffset + delay;
            }
            return rows;
        };
        db.run = async (sql, args) => {
            if (failModel && args?.[':partKind'] === 'viewer-model') throw new Error('Model write failed');
            if (/^INSERT INTO ged_export_part\b/.test(sql))
                assert.ok(new TextEncoder().encode(JSON.stringify(args)).length <= 480 * 1024);
            const hook = /^INSERT INTO ged_export_part\b/.test(sql) && beforePart;
            if (hook) {
                beforePart = undefined;
                await hook();
            }
            const result = await run(sql, args);
            if (hook) lateRows = result.rowsAffected;
            if (budgetClock && /^INSERT INTO ged_export_part\b/.test(sql)) {
                const clock = budgetClock;
                if (args[':partKind'] === 'viewer-deflate' && epubBudget.render) {
                    epubBudget.render = false;
                    clock.ms = 7380;
                } else if (args[':partKind'] === 'bytes' && delivery?.state.viewer?.stage === 'pack' && epubBudget.pack) {
                    epubBudget.pack = false;
                    clock.ms = 7350;
                }
                clock.ms += 60;
            }
            if (yieldRender && delivery?.state.viewer?.stage === 'render' && args?.[':partKind'] === 'bytes') {
                yieldRender = false;
                Date.now = () => realNow() + 7300;
            }
            if (delivery && /^INSERT INTO runtime_journal\b/.test(sql)) {
                delivery.log += args[':text'];
                if (budgetClock && epubBudget.annotations && args[':text']?.trim().endsWith('export.viewer.annotations')) {
                    epubBudget.annotations = false;
                    budgetClock.afterReads = 50;
                }
                if (crowdAnnotations && delivery.state.viewer?.stage === 'annotations' && args[':text']?.trim().endsWith('export.viewer.annotations')) {
                    crowdAnnotations = false;
                    // Let several entries finish, then force the soft cutoff without expiring the task.
                    let clockCalls = 0;
                    Date.now = () => (++clockCalls > 50 ? realNow() + 4850 : realNow());
                }
            }
            return result;
        };
        const invoke = async input => {
            const state = await stateOf(input);
            const report = delivery = { input, state, log: '', pages: [], unexpectedReads: [] };
            const started = performance.now();
            if (clockOffset) Date.now = () => realNow() + clockOffset;
            const stage = state.viewer?.stage;
            if (epubBudget && state.format === 'epub' && ['annotations', 'render', 'pack'].includes(stage)) {
                const clock = budgetClock = { start: realNow(), ms: 0, afterReads: Infinity };
                Date.now = () => {
                    if (--clock.afterReads === 0) clock.ms = 4850;
                    return clock.start + clock.ms;
                };
            }
            try { await runTask(input); }
            finally {
                if (budgetClock) report.budgetMs = budgetClock.ms;
                budgetClock = undefined;
                Date.now = realNow;
                delivery = undefined;
            }
            assert.deepEqual(report.unexpectedReads, [], 'The viewer phase only reads the tree through its snapshot cursor');
            report.ms = performance.now() - started;
            report.next = await stateOf(input);
            if (state.viewer?.stage === 'model' && ['annotations', 'render'].includes(report.next.viewer?.stage)) {
                const parts = await partsOf(input);
                const model = JSON.parse(parts.filter(part => part.kind === 'viewer-model').sort((a, b) => a.seq - b.seq).map(p => p.content).join(''));
                assert.ok(!Object.hasOwn(model, 'gedcom'), 'The model stores no copy of the GEDCOM');
                assert.match(report.log, /export\.viewer\.model\.size units=utf16 chart=present.* modelUnits=\d+ limitUnits=4194304/);
                if (state.viewer.format === 'pdf') {
                    assert.ok(!parts.some(part => part.kind === 'viewer-gedcom'));
                    assert.match(report.log, /gedcomUnits=0 /);
                } else {
                    if (state.postRelay) {
                        assert.equal(state.relayAttachment, 'gedcom');
                        assert.ok(attachments.has(state.viewer.gedFile.id), 'The GEDCOM is already published when model starts');
                    }
                    assert.ok(parts.some(part => part.kind === 'viewer-gedcom'));
                    assert.equal(report.next.viewer.lines, state.viewer.lines);
                    assert.match(report.log, /gedcomUnits=[1-9]\d* /);
                    if (report.next.viewer.stage === 'annotations') assert.ok(!Object.hasOwn(model, 'annotations'));
                }
            }
            return report;
        };
        const next = async () => {
            assert.ok(pendingTasks.length, 'Expected a queued continuation');
            const input = pendingTasks.shift();
            const report = await invoke(input);
            const before = [calls.length, pendingTasks.length];
            const replay = await invoke(input);
            assert.deepEqual(replay.pages, []);
            assert.deepEqual(replay.next, report.next, 'Duplicate delivery cannot change durable progress');
            assert.deepEqual([calls.length, pendingTasks.length], before, 'Duplicate delivery cannot restart work or publish');
            return report;
        };
        const drain = async () => {
            const steps = [];
            while (pendingTasks.length) {
                assert.ok(steps.length < 150, 'Viewer relay did not terminate');
                steps.push(await next());
            }
            return steps;
        };
        const reach = async predicate => {
            const steps = [];
            while (!steps.some(predicate)) {
                assert.ok(steps.length < 150, 'Viewer relay did not reach its expected stage');
                steps.push(await next());
            }
            return steps.at(-1);
        };
        const filePanel = exportRequest => [...panels.values()].findLast(panel => panel.reply_to_message?.message_id === exportRequest &&
            panel.reply_markup?.inline_keyboard.flat().some(button => button.text === '❌'));
        const advanceWatchdog = async expires => {
            Date.now = () => expires + 1;
            try { await tick({}, { task: { name: 'treeWatchdog' } }); }
            finally { Date.now = realNow; }
        };
        const assertClean = async ({ retired = false } = {}) => {
            if (retired) {
                assert.equal((await db.all("SELECT COUNT(*) AS n FROM ged_export_job WHERE expires>:now AND progress!='{}'", { ':now': Date.now() }))[0].n, 0);
            } else assert.equal(await activeGates(), 0);
            assert.equal(await db.$count(gedExportPart), 0);
        };
        const settle = async input => {
            let state = await stateOf(input);
            for (let i = 0; state.lifecycle === 'cleanup_pending' && i < 32; i++) {
                await tick({}, { task: { name: 'treeWatchdog' } });
                state = await stateOf(input);
            }
            return state.lifecycle;
        };
        const stageOf = line => /\b(export\.viewer\.(?:read\.(?:indi|fam|chil|edges)|gedcom|model|annotations|render|pack))$/m.exec(line.trim())?.[1]
            ?? (/\bexport\.files\b.*\bupload bytes=|export\.viewer\.relay\.upload stage=(?:html|epub) /.test(line) ? 'upload' : undefined);
        const stagesOf = report => [...new Set(report.log.split('\n').map(stageOf).filter(Boolean))];
        const legacy = async (format, xref, radius) => {
            const isFamily = xref.startsWith('F');
            const rec = await eventAt(chat.id, xref, isFamily ? 'family' : 'person');
            const heroKey = `${rec.n} ${rec.d}`;
            const selection = isFamily ? await familyFocusSelection(chat.id, xref, radius) : await focusSelection(chat.id, heroKey, radius);
            const head = focusHead(heroKey, selection.radius, rec.dd, rec.dabt);
            const fileExport = {
                readFlat: () => readGedcom(chat.id, Date.now() + 9000, { step() {}, checkpoint() {} }, 'legacy', true),
                publishAttachment: async (_chat, _reply, _format, make) => make(),
            };
            const msg = { message_id: 1 };
            const [document, caption] = format === 'pdf'
                ? await sendPdf(chat.id, head, heroKey, selection.radius, msg, xref, null, null, fileExport, isFamily ? selection : undefined)
                : await sendViewer(format, chat.id, isFamily ? selection : selection.keys, head, heroKey, xref, msg, null, null, fileExport, selection.radius);
            return { document, caption };
        };
        const decodePdf = bytes => {
            const text = NodeBuffer.from(bytes).toString('latin1');
            assert.match(text, /^%PDF-1\.4\n/);
            const objects = new Map([...text.matchAll(/(?:^|\n)(\d+) 0 obj\n([\s\S]*?)\nendobj/g)].map(m => [Number(m[1]), m[2]]));
            const utf16 = hex => NodeBuffer.from(hex, 'hex').swap16().toString('utf16le');
            const object = ref => objects.get(Number(ref));
            const stream = ref => object(ref).match(/\nstream\n([\s\S]*)\nendstream$/)[1];
            const pages = [...objects.values()].filter(body => /\/Type \/Page\b/.test(body)).map(page => ({
                bounds: page.match(/\/MediaBox \[([^\]]+)\]/)[1],
                draws: stream(page.match(/\/Contents (\d+) 0 R/)[1]),
                annotations: [...(page.match(/\/Annots \[([^\]]*)\]/)?.[1] ?? '').matchAll(/(\d+) 0 R/g)].map(([, ref]) => {
                    const body = object(ref);
                    return { rect: body.match(/\/Rect \[([^\]]+)\]/)[1], title: utf16(body.match(/\/T <FEFF([\da-f]+)>/i)[1]),
                        text: utf16(object(body.match(/\/Contents (\d+) 0 R/)[1]).match(/^<FEFF([\da-f]+)>$/i)[1]) };
                }),
            }));
            assert.equal(pages.length, Number(text.match(/\/Type \/Pages [^\n]+\/Count (\d+)/)[1]));
            return { title: utf16(text.match(/\/Title <FEFF([\da-f]+)>/i)[1]), pages,
                chart: stream(text.match(/\/XObject << \/C (\d+) 0 R/)[1]), axis: stream(text.match(/\/A (\d+) 0 R/)[1]) };
        };
        const decodeViewer = (bytes, format, radius, heroXref) => {
            let html = strFromU8(bytes), entries;
            if (format === 'epub') {
                verifyEpubZip(bytes);
                entries = Object.fromEntries(Object.entries(unzipSync(bytes)).map(([name, data]) => [name, strFromU8(data)]));
                assert.equal(entries.mimetype, 'application/epub+zip');
                assert.match(entries['EPUB/package.opf'], new RegExp(`Радиус родства ${radius}:`));
                entries['EPUB/package.opf'] = entries['EPUB/package.opf'].replace(/(urn:lunarreturns:)[^<]+/, '$1')
                    .replace(/(<meta property="dcterms:modified">)[^<]+/, '$1');
                const entry = Object.keys(entries).find(name => name.endsWith('.xhtml') && name !== 'EPUB/nav.xhtml');
                const href = encodeURIComponent(entry.slice('EPUB/'.length));
                for (const name of ['EPUB/package.opf', 'EPUB/nav.xhtml']) assert.ok(entries[name].includes(`href="${href}"`));
                html = entries[entry];
            }
            const data = JSON.parse(html.match(/<script id="tree-data" type="application\/json">(?:<!\[CDATA\[)?(\{[\s\S]*?\})(?:\]\]>)?<\/script>/)[1].replaceAll(']]]]><![CDATA[>', ']]>'));
            assert.equal(data.heroXref, heroXref);
            assert.match(data.gedcom, /^0 HEAD\n[\s\S]+\n0 TRLR$/);
            assert.match(data.gedcom, /^0 @I1@ INDI$/m);
            assert.match(data.gedcom, /^0 @F1@ FAM$/m);
            assert.equal(/^0 @I53@ INDI$/m.test(data.gedcom), radius === 2, 'The grandchild is two steps away');
            assert.doesNotMatch(html, /PrivateBirthday|PrivateWedding|Unrelated|OtherChat|1964-04-12|1982-06-13/);
            const svg = html.match(/<div id="life-view">(<svg[\s\S]+?<\/svg>)/)?.[1];
            assert.ok(svg?.includes('</svg>'), 'The viewer contains the rendered life chart');
            return { data, svg, title: html.match(/<title>(.*?)<\/title>/)[1], ...(entries && { entries }) };
        };
        await withBotApi(async (method, params) => {
            calls.push({ method, params });
            if (method === 'getFileContent') {
                assert.ok(attachments.has(params), 'Only a confirmed file may be downloaded');
                const partKinds = (await partsOf(delivery.input)).map(part => part.kind);
                assert.ok(!partKinds.includes('viewer-gedcom'), 'No second copy of the published GEDCOM');
                if (delivery.state.viewer.htmlFile) assert.ok(partKinds.every(kind => ['viewer-epub-meta', 'viewer-xhtml-tail', 'viewer-deflate',
                    'viewer-deflate-tail'].includes(kind)), 'No HTML or snapshot blocks needed for EPUB render');
                if (budgetClock) budgetClock.ms += downloadDelay;
                return attachments.get(params);
            }
            if (method === 'getMe') return bot;
            if (method === 'answerCallbackQuery') return true;
            if (method === 'getChatMember') return { status: 'administrator' };
            if (method === 'sendMessage') {
                const panel = { ...params, message_id: ++serial, chat, from: bot,
                    reply_to_message: params.reply_parameters && { message_id: params.reply_parameters.message_id, chat } };
                panels.set(panel.message_id, panel);
                return panel;
            }
            if (method === 'deleteMessage') { panels.delete(params.message_id); return true; }
            const panel = panels.get(params.message_id);
            if (!panel) throw new BotApiError('message to edit not found', 400);
            if (method === 'editMessageMedia') {
                const error = uploadError;
                uploadError = undefined;
                if (error?.code === 429) throw error;
                delete panel.text;
                panel.document = params.media.media;
                if (delivery?.state.postRelay) {
                    const file_id = `viewer-${calls.length}`;
                    attachments.set(file_id, panel.document.bytes);
                    publishedIds.set(params, file_id);
                    panel.document = { ...panel.document, file_id, file_size: panel.document.bytes.length };
                }
                panel.caption = params.media.caption;
                if (error) throw error;
            }
            Object.assign(panel, params);
            return panel;
        }, async () => {
            const card = async address => {
                await submit('/' + address);
                return [...panels.values()].at(-1);
            };
            const quote = text => ({ message_id: ++serial, chat, from, text });
            for (const [format, xref, radius, route] of [
                ['html', 'I1', 2, 'address'], ['html', 'I1', 1, 'default'], ['epub', 'I1', 2, 'reply'], ['pdf', 'I1', 2, 'button'],
                ['html', 'F1', 1, 'button'], ['epub', 'F1', 2, 'address'], ['pdf', 'F1', 2, 'reply'],
            ]) {
                const address = xref === 'F1' ? wedding : person;
                const origin = route === 'button' ? await card(address) : null;
                if (origin && radius === 2) await tap(origin, '2');
                const markup = origin && origin.reply_markup;
                const quoteId = origin && origin.reply_to_message.message_id;
                const before = [uploads().length, apiCalls('sendMessage').length];
                const target = origin ? (await tap(origin, format === 'html' ? '🌐' : '🖨️'), origin.message_id)
                    : route === 'reply' ? await submit(`/${format}${radius}`, quote(address))
                    : await submit(`/${format}${route === 'default' ? '' : radius} ${address}`);
                assert.deepEqual([uploads().length, apiCalls('sendMessage').length], before, 'The update must only enqueue the export');
                assert.equal(pendingTasks.length, 1, `${format} ${route}: ${lastToast()}`);
                pageDelay = format === 'html' && route === 'address' ? 7500 : 0;
                crowdAnnotations = format === 'html' && route === 'address';
                yieldRender = crowdAnnotations;
                const steps = await drain();
                pageDelay = 0;
                const stages = steps.flatMap(stagesOf);
                const model = stages.indexOf('export.viewer.model');
                const render = stages.indexOf('export.viewer.render');
                const upload = stages.indexOf('upload');
                assert.ok(model > 0 && model < render && render < upload, stages.join(', '));
                if (format === 'pdf') assert.ok(!stages.includes('export.viewer.gedcom'));
                else {
                    assert.ok(stages.indexOf('export.viewer.gedcom') > stages.lastIndexOf('export.viewer.read.edges')
                        && stages.lastIndexOf('export.viewer.gedcom') < model);
                    const cursor = steps.find(step => step.state.viewer?.stage === 'model').state.viewer.lines;
                    assert.ok(cursor > 0);
                }
                assert.ok(steps.every(step => stagesOf(step).length <= 1), 'Each stage gets a separate task budget');
                if (format !== 'pdf') {
                    const annotations = steps.filter(step => step.state.viewer?.stage === 'annotations');
                    assert.ok(stages.indexOf('export.viewer.annotations') > model && stages.lastIndexOf('export.viewer.annotations') < render);
                    assert.ok(annotations.length > 0 && annotations.every(step => /export\.viewer\.annotations\.saved from=\d+ cursor=\d+ total=\d+ blocks=\d+/.test(step.log)));
                    if (format === 'html' && route === 'address') {
                        assert.ok(annotations.length > 1, 'The soft cutoff forces an annotation handoff');
                        assert.ok(annotations[0].next.viewer.annotationCursor > 0);
                        assert.equal(annotations[1].state.viewer.annotationCursor, annotations[0].next.viewer.annotationCursor);
                    }
                    const rendering = steps.filter(step => step.state.viewer?.stage === 'render').map(step => step.log).join('');
                    assert.match(rendering, /export\.viewer\.render\.stream blocks=[1-9]\d*/);
                    if (format === 'html' && route === 'address') assert.match(rendering, /export\.viewer\.render\.yield/);
                    assert.doesNotMatch(rendering, /export\.viewer\.gedcom\.restore/);
                    assert.ok(steps.some(step => /export\.viewer\.gedcom\.position fromRecord=/.test(step.log)));
                    assert.ok(steps.every(step => !step.log.includes('export.viewer.gedcom.replay')));
                } else assert.ok(!steps.some(step => step.state.viewer?.stage === 'annotations' || step.log.includes('export.viewer.render.stream')));
                if (format === 'epub') {
                    const pack = stages.indexOf('export.viewer.pack');
                    assert.ok(render < pack && pack < upload);
                }
                assert.ok(steps.every(step => step.pages.length <= 1), 'One successful snapshot page per task');
                for (const [table, size] of [['indi', people.length], ['fam', families.length], ['chil', children.length], ['edges', pairs.length]]) {
                    const pages = steps.flatMap(step => step.pages).filter(page => page.table === table);
                    assert.ok(stages.indexOf(`export.viewer.read.${table}`) >= 0 && stages.lastIndexOf(`export.viewer.read.${table}`) < model);
                    assert.equal(pages[0]?.after, 0);
                    assert.deepEqual(pages.flatMap(page => page.rows), Array.from({ length: size }, (_, i) => i + 1), `${table} read once in cursor order`);
                    for (let i = 1; i < pages.length; i++) assert.equal(pages[i].after, pages[i - 1].rows.at(-1));
                    assert.ok(pages.every(page => page.limit <= pageCap));
                }
                const viewers = steps.filter(step => step.state.phase === 'viewer').map(step => step.state.viewer);
                assert.ok(viewers.length > 0 && viewers.every(viewer => viewer && JSON.stringify(viewer).length < 2048),
                    'The durable viewer stores cursors and part references rather than the snapshot');
                assert.ok(steps.filter(step => stagesOf(step).includes('upload')).every(step => step.state.phase === 'publish'));
                assert.equal(await settle(steps.at(-1).input), 'done');
                if (route === 'address' || format === 'pdf' && route === 'button') snapshots.push({ format, xref, stages: Object.fromEntries(stages.map(stage => [stage,
                    Math.round(Math.max(...steps.filter(step => stagesOf(step).includes(stage)).map(step => step.ms)))])) });

                const sent = uploads().slice(before[0]);
                assert.deepEqual(sent.map(({ params }) => params.media.media.filename.split('.').at(-1)),
                    origin && format === 'html' ? ['ged', 'html'] : [format]);
                assert.equal(apiCalls('sendMessage').length, before[1] + (origin ? 0 : 1));
                assert.equal(apiCalls('sendDocument').length, 0);
                const { params } = uploads().at(-1);
                const { media: document, caption, type } = params.media;
                assert.equal(type, 'document');
                const uploaded = panels.get(params.message_id);
                assert.equal(uploaded.message_thread_id, thread);
                if (origin) {
                    assert.equal(params.message_id, target);
                    assert.deepEqual(params.reply_markup, markup);
                    assert.equal(uploaded.reply_to_message.message_id, quoteId);
                } else {
                    assert.deepEqual(uploaded.reply_parameters, { message_id: target, allow_sending_without_reply: true });
                    assert.deepEqual(params.reply_markup, { inline_keyboard: [] });
                }
                const old = await legacy(format, xref, radius);
                assert.equal(caption, old.caption);
                assert.match(caption, new RegExp(`^${radius} `));
                assert.equal(document.filename, old.document.filename);
                assert.equal(document.type, old.document.type);
                assert.ok(document.filename.endsWith('.' + format));
                if (format === 'pdf') {
                    const actual = decodePdf(document.bytes);
                    assert.deepEqual(actual, decodePdf(old.document.bytes));
                    assert.ok(actual.pages.length > 1, 'The comparison exercises multipage output');
                    const annotations = actual.pages.flatMap(page => page.annotations);
                    assert.ok(annotations.some(row => row.title.startsWith(root.name) && row.text.includes(kids[0].name)));
                    assert.doesNotMatch(JSON.stringify(annotations), /PrivateBirthday|PrivateWedding|Unrelated|OtherChat|1964-04-12|1982-06-13/);
                } else {
                    const heroXref = xref === 'F1' ? root.xref : xref;
                    assert.deepEqual(decodeViewer(document.bytes, format, radius, heroXref), decodeViewer(old.document.bytes, format, radius, heroXref));
                    if (format === 'html') assert.ok(NodeBuffer.from(document.bytes).equals(NodeBuffer.from(old.document.bytes)), 'Streamed HTML matches byte for byte');
                    if (origin) assert.equal(decodeViewer(document.bytes, format, radius, heroXref).data.gedcom, strFromU8(sent[0].params.media.media.bytes));
                }
                await assertClean();
            }

            const [whole] = await sendViewer('html', chat.id, undefined, 'Древо чата', null, null, { message_id: 1 },
                null, null, { publishAttachment: async (_chat, _reply, _format, make) => make() });
            await submit('/');
            const menu = [...panels.values()].at(-1);
            const menuMarkup = menu.reply_markup;
            for (const origin of [false, true]) {
                const count = uploads().length;
                const target = origin ? (await tap(menu, '🌐'), menu.message_id) : await submit('/html');
                const reports = await drain();
                assert.ok(reports.some(report => report.pages.length > 0));
                const reading = reports.find(report => report.state.viewer?.stage === 'read');
                assert.equal(reading.state.viewer.input.heroKey, undefined);
                assert.ok(reports.some(report => report.log.includes('export.viewer.gedcom.position')));
                assert.ok(reports.some(report => report.log.includes('export.viewer.annotations.saved')));
                assert.ok(reports.some(report => report.log.includes('export.viewer.render.stream')));
                assert.equal(await settle(reports.at(-1).input), 'done');
                assert.equal(uploads().length, count + (origin ? 2 : 1));
                const { params } = uploads().at(-1);
                const { media: document, caption } = params.media;
                assert.equal(caption, 'Древо чата');
                assert.equal(document.filename, 'Древо чата.html');
                assert.equal(document.type, 'text/html');
                assert.ok(NodeBuffer.from(document.bytes).equals(NodeBuffer.from(whole.bytes)), 'Whole-tree HTML matches the old renderer byte for byte');
                const data = JSON.parse(strFromU8(document.bytes).match(/<script id="tree-data" type="application\/json">(.*?)<\/script>/s)[1]);
                assert.equal(data.heroXref, null);
                assert.match(data.gedcom, /0 @I54@ INDI\n1 NAME Unrelated/);
                assert.doesNotMatch(data.gedcom, /PrivateBirthday|PrivateWedding|OtherChat/);
                const panel = panels.get(params.message_id);
                assert.equal(panel.message_thread_id, thread);
                if (origin) {
                    assert.equal(params.message_id, target);
                    assert.deepEqual(params.reply_markup, menuMarkup);
                } else {
                    assert.equal(panel.reply_to_message.message_id, target);
                    assert.deepEqual(params.reply_markup, { inline_keyboard: [] });
                }
                await assertClean();
            }

        const before = uploads().length;
            const cancel = await submit(`/epub2 ${person}`);
            const read = await reach(step => step.next.viewer?.stage === 'model');
            const cancelPanel = filePanel(cancel);
            assert.ok(cancelPanel && (await partsOf(read.input)).length > 0);
            await tap(cancelPanel, '❌', { ...from, id: 9 });
            assert.equal(lastToast(), '❌ Только инициатор операции');
            await tap(cancelPanel, '❌');
            assert.equal(lastToast(), '❌ Экспорт отменён');
            assert.ok((await drain()).every(step => !step.pages.length && !stagesOf(step).length));
            assert.equal(await settle(read.input), 'cancelled');
            assert.equal(uploads().length, before);
            await assertClean();

            await submit(`/pdf2 ${person}`);
            await reach(step => step.pages.length > 0);
            let lost;
            const abandoned = pendingTasks.shift();
            await withTaskQueue((name, input) => {
                assert.equal(name, 'exportFiles');
                lost = input;
                throw new Error('Continuation lost before enqueue');
            }, () => invoke(abandoned));
            assert.equal(lost.step, abandoned.step + 1);
            const missing = await rowOf(lost);
            assert.equal(JSON.parse(missing.progress).lifecycle, 'queued');
            assert.ok((await partsOf(lost)).length > 0);
            assert.deepEqual(pendingTasks, []);
            assert.deepEqual((await invoke(abandoned)).pages, []);

            await submit(`/html2 ${person}`);
            const live = (await reach(step => step.pages.length > 0)).input;
            const parts = await partsOf(live);
            const liveRow = await rowOf(live);
            // Keep the newer reader alive across the abandoned continuation's expiry.
            await db.update(gedExportJob).set({ expires: missing.expires + 60000 }).where(eq(gedExportJob.key, liveRow.key)).run();
            await advanceWatchdog(missing.expires);
            assert.equal((await stateOf(lost)).lifecycle, 'failed');
            assert.deepEqual(await partsOf(lost), []);
            assert.ok(parts.length > 0);
            assert.deepEqual(await partsOf(live), parts);
            assert.ok(apiCalls('sendMessage').some(call => /Выгрузка PDF прервана/.test(call.params.text)));
            assert.deepEqual((await invoke(lost)).pages, [], 'Expired snapshots cannot resume');
            await drain();
            assert.equal(uploads().length, before + 1);
            await assertClean();

            const lengthy = await submit(`/html2 ${person}`);
            await reach(step => step.next.viewer?.stage === 'gedcom');
            const firstGedcom = pendingTasks[0];
            const notes = 'a^'.repeat(4100);
            // Force a split inside an INDI record without growing the rest of the export fixture.
            let changed = false;
            for (const part of (await partsOf(firstGedcom)).filter(part => part.kind === 'viewer-input-people')) {
                const rows = JSON.parse(part.content);
                const entry = rows.find(person => person.xref === root.xref);
                if (!entry) continue;
                entry.deatD = '2023-12-12';
                entry.note = notes;
                assert.equal((await db.update(gedExportPart).set({ content: JSON.stringify(rows) })
                    .where(eq(gedExportPart.key, part.key), eq(gedExportPart.kind, part.kind), eq(gedExportPart.seq, part.seq)).run()).rowsAffected, 1);
                changed = true;
            }
            assert.ok(changed);
            const written = await next();
            assert.equal(written.next.viewer?.stage, 'gedcom');
            assert.ok(written.next.viewer.gedcomPosition?.line > 0);
            const resumed = await next();
            assert.deepEqual(resumed.state.viewer.gedcomPosition, written.next.viewer.gedcomPosition);
            assert.match(resumed.log, new RegExp(`export\\.viewer\\.gedcom\\.position fromRecord=${written.next.viewer.gedcomPosition.record} fromLine=${written.next.viewer.gedcomPosition.line}`));
            assert.equal(resumed.next.viewer?.stage, 'gedcom');
            const saved = await rowOf(pendingTasks[0]), oldState = JSON.parse(saved.progress);
            delete oldState.viewer.gedcomPosition;
            await db.update(gedExportJob).set({ progress: JSON.stringify(oldState) }).where(eq(gedExportJob.key, saved.key)).run();
            const legacyResume = await next();
            assert.match(legacyResume.log, /export\.viewer\.gedcom\.replay cursor=4096 skipped=4096/);
            assert.equal(legacyResume.next.viewer?.stage, 'model');
            await tap(filePanel(lengthy), '❌');
            await drain();
            assert.equal(await settle(firstGedcom), 'cancelled');
            await assertClean();

            const staleStart = await submit('/html');
            await reach(step => step.next.viewer?.stage === 'render');
            const late = pendingTasks.shift();
            const entering = Promise.withResolvers(), unblock = Promise.withResolvers();
            beforePart = async () => {
                beforePart = () => { entering.resolve(); return unblock.promise; };
            };
            const write = invoke(late);
            await Promise.race([entering.promise, write.then(() => assert.fail('Expected a second HTML block write'))]);
            try {
                assert.ok((await partsOf(late)).some(part => part.kind === 'bytes'), 'HTML blocks already exist when cancellation arrives');
                await tap(filePanel(staleStart), '❌');
            }
            finally { unblock.resolve(); await write; }
            await drain();
            assert.equal(lateRows, 0, 'A write already in flight cannot outlive cancellation');
            assert.equal(await settle(late), 'cancelled');
            assert.equal(uploads().length, before + 1, 'The cancelled in-flight write did not upload');
            await assertClean();

            await submit(`/pdf2 ${person}`);
            await reach(step => step.next.phase === 'viewer');
            const firstRead = pendingTasks.shift();
            pageDelay = 8000;
            let partial;
            try {
                partial = await withTaskQueue((name, input) => {
                    assert.equal(name, 'exportFiles');
                    pendingTasks.push(input);
                    throw new Error('Continuation accepted, but queue response was lost');
                }, () => invoke(firstRead));
            } finally { pageDelay = 0; }
            assert.ok(partial.pages[0].rows.length > 1, 'The mock returned more rows than the task can save');
            assert.equal(partial.next.viewer.cursor, partial.pages[0].rows[0], 'The task checkpoints its completed page prefix near the deadline');
            assert.equal(pendingTasks.length, 1);
            assert.equal((await next()).pages[0].after, partial.next.viewer.cursor, 'An accepted continuation resumes even if its queue reply was lost');
            assert.deepEqual((await invoke(firstRead)).pages, []);
            await reach(step => step.next.phase === 'publish');
            const uploadInput = pendingTasks[0];
            uploadError = new Error('Lost upload response after Telegram applied the edit');
            await drain();
            assert.equal(uploads().length, before + 2, 'An ambiguous acknowledgement is not retried');
            assert.equal(await settle(uploadInput), 'failed');
            const uploaded = panels.get(uploads().at(-1).params.message_id);
            assert.ok(uploaded.document?.filename.endsWith('.pdf'));
            assert.ok(apiCalls('sendMessage').some(call => /Не удалось подтвердить публикацию/.test(call.params.text)
                && call.params.reply_parameters?.message_id === uploaded.message_id && call.params.message_thread_id === thread));
            await assertClean();

            await submit(`/epub2 ${person}`);
            await reach(step => step.next.phase === 'publish');
            uploadError = new BotApiError('Too many requests', 429, { retry_after: 11 });
            await next();
            assert.equal(delayed.at(-1), 11);
            assert.equal(pendingTasks.length, 1);
            assert.equal(uploads().length, before + 3);
            const retry = pendingTasks[0];
            await invoke(retry);
            assert.equal(uploads().length, before + 3, 'A confirmed 429 retry waits until notBefore');
            clockOffset = 11000;
            assert.deepEqual((await next()).pages, []);
            clockOffset = 0;
            assert.equal(uploads().length, before + 4);
            assert.deepEqual(uploads().at(-1).params.media.media, uploads().at(-2).params.media.media);
            assert.equal(await settle(retry), 'done');
            await assertClean();

            // A dense, disconnected branch must not consume the EPUB focus budget.
            const outsiders = Array.from({ length: 5000 }, (_, i) => ({ chatId: chat.id,
                xref: `X${i}`, name: `Unrelated ${i}`, birtD: '1970-01-01' }));
            const disconnected = outsiders.slice(2).flatMap((child, i) => (i < 710 ? outsiders.slice(0, 2) : [outsiders[0]])
                .map(parent => ({ chatId: chat.id, parent: keyOf(parent), child: keyOf(child), who: 'p' })));
            assert.ok(710 * 709 / 2 > 250000, 'This used to trip the EPUB sibling guard before reaching the focus');
            for (const [table, rows] of [[indi, outsiders], [edges, disconnected]])
                for (let i = 0; i < rows.length; i += 128) await db.insert(table).values(rows.slice(i, i + 128)).run();
            const origin = await card(person);
            await tap(origin, '2');
            const markup = origin.reply_markup;
            pageCap = 512;
            const count = uploads().length;
            const downloadStart = apiCalls('getFileContent').length;
            let lostEpub = false;
            const reports = await withTaskQueue((name, input, opts) => {
                assert.equal(name, 'exportFiles');
                if (budgetClock) {
                    budgetClock.ms += 450;
                    assert.ok(budgetClock.ms < 9000, 'The next task was queued within the original invocation budget');
                }
                pendingTasks.push(input);
                if (opts?.delay) delayed.push(opts.delay);
                if (!lostEpub && budgetClock && delivery?.state.viewer?.format === 'epub' && delivery.state.viewer.stage === 'render') {
                    lostEpub = true;
                    throw new Error('EPUB continuation accepted but response lost');
                }
            }, async () => {
                epubBudget = { annotations: true, render: true, pack: true };
                try { await tap(origin, '📖'); return await drain(); }
                finally { epubBudget = undefined; }
            });
            assert.ok(reports.some(report => report.log.includes('export.viewer.model.selection.done')),
                reports.find(report => report.log.includes('export.viewer.limit'))?.log);
            assert.equal(await settle(reports.at(-1).input), 'done');
            assert.ok(lostEpub);
            assert.equal(uploads().length, count + 3);
            const chain = uploads().slice(count);
            assert.deepEqual(chain.map(({ params }) => params.media.media.filename.split('.').at(-1)), ['ged', 'html', 'epub']);
            assert.deepEqual(chain.map(({ params }) => params.media.media.filename), ['ged', 'html', 'epub'].map(ext => '2 Фёдор 1964-.' + ext));
            assert.ok(chain.every(({ params }) => params.message_id === origin.message_id));
            for (const { params } of chain.slice(0, -1)) {
                assert.match(params.media.caption, /^2 Фёдор 1964-\n📖⏳\.+$/);
                assert.doesNotMatch(params.media.caption, /PrivateBirthday|1964-04-12/);
            }
            assert.doesNotMatch(chain.at(-1).params.media.caption, /⏳/);
            const downloaded = apiCalls('getFileContent').slice(downloadStart).map(call => call.params);
            assert.deepEqual([...new Set(downloaded)], chain.slice(0, 2).map(({ params }) => publishedIds.get(params)));
            const downloadSteps = reports.filter(report => report.log.includes('export.viewer.relay.download.done'));
            assert.ok(downloadSteps.some(report => report.state.viewer.gedFile));
            assert.ok(downloadSteps.some(report => report.state.viewer.htmlFile));
            const afterHtml = reports.filter(report => report.state.relayAttachment === 'html');
            assert.ok(afterHtml.length && afterHtml.every(report => !report.pages.length && !report.log.includes('export.viewer.snapshot')));
            const { params } = uploads().at(-1);
            assert.equal(params.message_id, origin.message_id);
            assert.deepEqual(params.reply_markup, markup);
            for (const stage of ['annotations', 'render', 'pack']) {
                const steps = reports.filter(report => report.state.viewer?.stage === stage && (stage !== 'render' || report.state.viewer.format === 'epub'));
                assert.ok(steps.length >= 2, `Expected a continuation during EPUB ${stage}`);
                assert.ok(steps.every(step => step.budgetMs < 9000));
                for (let i = 1; i < steps.length; i++) assert.deepEqual(steps[i].state.viewer, steps[i - 1].next.viewer);
            }
            assert.deepEqual(decodeViewer(params.media.media.bytes, 'epub', 2, root.xref),
                decodeViewer((await legacy('epub', root.xref, 2)).document.bytes, 'epub', 2, root.xref));
            await assertClean();

            const hold = await submit(`/epub2 ${person}`);
            const large = await reach(step => step.next.viewer?.stage === 'render');
            const holdPanel = filePanel(hold).message_id;
            const staged = pendingTasks[0];
            const fake = 'x'.repeat(4080) + ']]>🙂' + 'кириллица '.repeat(900);
            const fixtureBlocks = 300;
            const prefix = `export:${staged.chatId}:${staged.id}:${staged.attempt}:viewer-input`;
            await db.run("DELETE FROM ged_export_part WHERE job_key=:key AND kind='viewer-annotation'", { ':key': prefix });
            for (let i = 0; i < fixtureBlocks; i += 20) {
                const rows = Array.from({ length: 20 }, (_, j) => ({ key: prefix,
                    kind: 'viewer-annotation', seq: i + j, content: (i + j ? ',' : '') + JSON.stringify('fixture' + (i + j)) + ':' + JSON.stringify(fake),
                    expires: realNow() + 3600000 }));
                await db.insert(gedExportPart).values(rows).run();
            }
            const largeRow = await rowOf(staged), largeState = JSON.parse(largeRow.progress);
            largeState.viewer.annotationBlocks = fixtureBlocks;
            await db.update(gedExportJob).set({ progress: JSON.stringify(largeState) }).where(eq(gedExportJob.key, largeRow.key)).run();
            const largeReports = await drain();
            assert.equal(await settle(large.input), 'done');
            const largeFile = uploads().at(-1).params.media.media;
            assert.equal(uploads().length, count + 4);
            assert.equal(uploads().at(-1).params.message_id, holdPanel);
            verifyEpubZip(largeFile.bytes);
            const entries = unzipSync(largeFile.bytes);
            const xhtml = entries[Object.keys(entries).find(name => name.endsWith('.xhtml') && name !== 'EPUB/nav.xhtml')];
            assert.ok(xhtml.length > 4 * 1024 * 1024 && largeFile.bytes.length < 4 * 1024 * 1024);
            const annotation = JSON.parse(strFromU8(xhtml).match(/<script id="tree-data"[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/script>/)[1]
                .replaceAll(']]]]><![CDATA[>', ']]>')).annotations;
            assert.equal(Object.keys(annotation).length, fixtureBlocks);
            assert.equal(annotation.fixture299, fake);
            assert.ok(largeReports.some(step => /xhtmlBytes=\d+ deflateBytes=\d+/.test(step.log)));
            assert.ok(largeReports.some(step => /export\.viewer\.publish\.buffer/.test(step.log)));
            assert.ok(largeReports.some(step => /export\.viewer\.publish\.input/.test(step.log)));
            await assertClean();

            const existingMedia = await card(person);
            existingMedia.document = { file_id: 'old-epub' };
            existingMedia.caption = existingMedia.text;
            delete existingMedia.text;
            await tap(existingMedia, '📖');
            const capped = await reach(step => step.next.viewer?.stage === 'pack');
            const previous = existingMedia.document;
            const cappedRow = await rowOf(capped.input), cappedState = JSON.parse(cappedRow.progress);
            // A compressed XHTML of exactly 4 MiB still needs the ZIP headers and directory.
            cappedState.viewer.epub.size = 4 * 1024 * 1024;
            await db.update(gedExportJob).set({ progress: JSON.stringify(cappedState) }).where(eq(gedExportJob.key, cappedRow.key)).run();
            await drain();
            assert.equal(await settle(capped.input), 'failed');
            assert.match(apiCalls('sendMessage').at(-1).params.text, /EPUB: лимит размера готового файла/);
            assert.equal(existingMedia.document, previous);
            assert.equal(uploads().length, count + 6);
            await assertClean();

            const slow = await card(person);
            await tap(slow, '📖');
            const noProgress = await reach(step => step.next.viewer?.stage === 'render' && step.next.viewer.format === 'epub');
            const queued = pendingTasks.shift();
            downloadDelay = 7250;
            try { epubBudget = {}; await invoke(queued); }
            finally { epubBudget = undefined; downloadDelay = 0; }
            assert.equal(pendingTasks.length, 0);
            assert.equal(await settle(noProgress.input), 'failed');
            assert.match(apiCalls('sendMessage').at(-1).params.text, /EPUB: лимит времени этапа/);
            assert.equal(uploads().length, count + 8);
            await assertClean();

            for (const stage of ['render', 'pack']) {
                const target = await card(person);
                await tap(target, '📖');
                const ready = await reach(step => step.next.viewer?.stage === stage);
                const entry = pendingTasks.shift(), inWrite = Promise.withResolvers(), unblock = Promise.withResolvers();
                beforePart = async () => { inWrite.resolve(); await unblock.promise; };
                const writing = invoke(entry);
                try {
                    await inWrite.promise;
                    await tap(target, '❌');
                } finally { unblock.resolve(); await writing; }
                await drain();
                assert.equal(await settle(ready.input), 'cancelled');
                assert.equal(lateRows, 0, `An EPUB ${stage} write cannot outlive cancellation`);
                assert.equal(panels.get(target.message_id).document.filename.split('.').at(-1), stage === 'render' ? 'ged' : 'html');
                await assertClean();
            }

            const failed = await card(person);
            await tap(failed, '📖');
            const publishing = await reach(report => report.next.viewer?.stage === 'publish-gedcom');
            assert.equal(panels.get(failed.message_id).document, undefined);
            const published = await next();
            assert.equal(published.next.viewer.stage, 'model');
            const gedcom = panels.get(failed.message_id).document;
            assert.match(gedcom.filename, /\.ged$/);
            const downloadsBefore = apiCalls('getFileContent').length;
            failModel = true;
            try { await drain(); }
            finally { failModel = false; }
            assert.equal(await settle(publishing.input), 'failed');
            assert.equal(panels.get(failed.message_id).document, gedcom);
            assert.equal(apiCalls('getFileContent').length, downloadsBefore);
            assert.match(apiCalls('sendMessage').at(-1).params.text, /Этап: model/);
            await assertClean();
        });
        console.log('viewer-relay-ms ' + JSON.stringify(snapshots));
    } else if (jubileeCards) {
        const { indi, edges, fam, focusView, runtimeJournal } = await import(new URL('schema.js', bundle));
        const { eq } = await import('./sdk-mock/db.js');
        const root = 'Анна & 1950-01-07', bot = { id: 999, is_bot: true };
        const people = Array.from({ length: 6 }, (_, i) => ({ chatId: chat.id, xref: `P${i + 1}`,
            name: ['Анна &', 'Борис', 'Вера', 'Галина', 'Дарья', 'Елена'][i], birtD: `${1950 + i * 20}-01-07` }));
        await db.insert(indi).values([...people, { chatId: chat.id, xref: 'P7', name: 'Без даты' },
            { chatId: chat.id, xref: 'P8', name: 'Тёзка', birtD: '1985-01-07' },
            { chatId: chat.id, xref: 'P9', name: 'Тёзка', birtD: '1990-01-07' }]).run();
        const keyOf = p => `${p.name} ${p.birtD}`;
        await db.insert(edges).values(people.slice(1).map((p, i) => ({ chatId: chat.id, parent: keyOf(people[i]), child: keyOf(p), who: 'm' }))).run();
        await db.insert(fam).values({ chatId: chat.id, xref: 'F1', husb: 'P2', wife: 'P7', marrD: '2000-01-07' }).run();
        const select = db.select.bind(db), all = db.all.bind(db);
        let limitReads = true;
        db.select = (...fields) => ({ from(table) {
            const base = select(...fields).from(table);
            if (![indi, fam].includes(table)) return base;
            return { ...base, where(...where) {
                const query = base.where(...where);
                return { ...query, get: () => query.get(), all() {
                    if (limitReads) throw new Error('SQLITE_TOOBIG unbounded tree read');
                    return query.all();
                } };
            } };
        } });
        let failDepth = false;
        db.all = (sql, args) => {
            if (limitReads && /ORDER BY (?:\w+\.)?id LIMIT :size$/.test(sql)) {
                if (failDepth && / FROM edges WHERE /.test(sql)) throw new Error('SQLITE_BUSY');
                if (args[':size'] > 4) throw new Error('SQLITE_TOOBIG');
            }
            return all(sql, args);
        };
        let msgId = 100;
        const sent = [], edits = [], toasts = [], deleted = [];
        let refuseRadius = false, captionError;
        const labels = p => p.reply_markup.inline_keyboard.map(row => row.map(button => button.text));
        const rows = [['👀', '🔗', '🧾', '👎'], ['2', '3', '4', '5'], ['🧬', '🌐'], ['📖', '🖨️', '🔔', '❌']];
        const view = id => db.select().from(focusView).where(eq(focusView.chatId, chat.id), eq(focusView.messageId, id)).get();
        await withBotApi(async (method, params) => {
            if (method === 'getMe') return bot;
            if (method === 'answerCallbackQuery') { toasts.push(params); return true; }
            if (method === 'sendMessage') {
                const m = { ...params, message_id: ++msgId, chat, from: bot };
                sent.push(m);
                return m;
            }
            if (method === 'deleteMessage') { deleted.push(params); return true; }
            if (['editMessageText', 'editMessageCaption', 'editMessageMedia', 'editMessageReplyMarkup'].includes(method)) {
                if (refuseRadius && ['editMessageText', 'editMessageCaption'].includes(method))
                    throw new BotApiError('message can\'t be edited', 400);
                if (method === 'editMessageCaption') {
                    assert.ok(params.caption.length <= 1024 && params.caption.isWellFormed());
                    if (captionError && params.caption.includes('Борис')) throw captionError;
                }
                edits.push({ ...params, method });
                return { message_id: params.message_id };
            }
            return true;
        }, async () => {
            let current;
            const send = async (text, reply_to_message) => {
                const target = updateId + 1;
                await post({ text, message_thread_id: 41, reply_to_message });
                current = sent.at(-1);
                return { card: current, target };
            };
            let original;
            for (const request of [() => send(root), () => send('/', { ...original, text: original.text.replaceAll('&amp;', '&') }),
                () => send('/', { message_id: 14, chat, from, text: root }), () => send('/' + root), () => send('/Анн')]) {
                const { card, target } = await request();
                original ??= card;
                assert.deepEqual(labels(card), rows);
                assert.match(card.text, /^Анна &amp; 1950-01-07[\s\S]+<tg-spoiler>/);
                assert.equal(card.text, original.text);
                assert.equal(card.parse_mode, 'HTML');
                assert.equal(card.message_thread_id, 41);
                assert.equal(card.reply_parameters.message_id, target);
                assert.equal((await view(card.message_id)).radius, 1);
                assert.equal(card.reply_markup.inline_keyboard[0][0].callback_data, 'foc:det:P1');
            }
            failDepth = true;
            await send('/' + root);
            assert.match(current.text, /<tg-spoiler>/);
            assert.ok(labels(current).flat().includes('🔔'));
            assert.ok(!labels(current).flat().includes('2'));
            failDepth = false;
            await send('/' + root);
            limitReads = false;
            assert.equal(await db.$count(indi, eq(indi.name, 'Анна &')), 1);
            const initialLog = (await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, chat.id)).get()).content;
            assert.match(initialLog, /route=reader reply=1[\s\S]*jubilee\.reply\.resolve\.done found=1/);
            assert.match(initialLog, /jubilee\.search\.lookup\.done candidates=1[\s\S]*jubilee\.send\.done confirmed=1/);
            assert.match(initialLog, /jubilee\.search\.snapshot\.read\.indi[\s\S]*jubilee\.search\.match\.start/);
            assert.match(initialLog, /jubilee\.depth: SQLITE_BUSY[\s\S]*jubilee\.depth\.done available=0/);
            assert.match(initialLog, /jubilee\.bind\.done/);
            const tap = async (label, omitMarkup = false) => {
                const button = current.reply_markup.inline_keyboard.flat().find(b => b.text === label);
                assert.ok(button);
                const before = toasts.length;
                const editStart = edits.length;
                await deliver(callback, 'callback_query', { id: 'jub' + updateId, from, data: button.callback_data,
                    message: { ...current, text: current.text?.replace(/<\/?tg-spoiler>/g, '').replaceAll('&amp;', '&'),
                        ...(omitMarkup && { reply_markup: undefined }) } });
                assert.equal(toasts.length, before + 1);
                assert.ok(toasts.at(-1).text.trim());
                const edit = edits.slice(editStart).findLast(p => p.message_id === current.message_id);
                if (edit) current = { ...current, ...edit };
                if (edit?.method === 'editMessageMedia') current = { ...current, text: undefined, caption: edit.media.caption,
                    document: edit.media.type === 'document' ? { file_id: 'ged' } : undefined,
                    photo: edit.media.type === 'photo' ? [{ file_id: 'pixel' }] : undefined };
                if (edit?.method === 'editMessageText') current = { ...current, document: undefined, photo: undefined, caption: undefined };
            };
            await tap('👀');
            assert.doesNotMatch(current.text, /<tg-spoiler>/);
            await tap('🌙');
            assert.equal(current.text, original.text);
            limitReads = true;
            refuseRadius = true;
            await tap('2');
            assert.equal((await view(current.message_id)).radius, 1, 'Failed panel edit must not save the radius');
            refuseRadius = false;
            await tap('2', true);
            assert.equal((await view(current.message_id)).radius, 2);
            limitReads = false;
            await tap('👀');
            await tap('🌙');
            assert.match(current.text, /<tg-spoiler>/);
            assert.equal((await view(current.message_id)).radius, 2);
            await tap('🔔');
            assert.match(edits.at(-1)?.text, /^2 Анна & 1950-01-07[\s\S]+Борис/);
            const beforeFiles = sent.length, source = current.message_id, quoted = current.reply_parameters.message_id;
            await tap('🔗');
            assert.equal(current.message_id, source);
            assert.match(current.text, /^2 Анна & 1950-01-07[\s\S]*Борис/);
            assert.ok(edits.some(p => p.text === '2 Анна & 1950-01-07\n🔗⏳.' && p.message_id === source));
            await tap('🧬');
            assert.equal(sent.length, beforeFiles, 'Focused exports must not send new panels');
            assert.ok(edits.some(p => p.text === '2 Анна & 1950-01-07\n🧬⏳.' && p.message_id === source));
            assert.equal(current.media.media.filename.endsWith('.ged'), true);
            assert.equal(current.reply_markup.inline_keyboard[0][0].callback_data, 'foc:det:P1');
            const file = current.document;
            refuseRadius = true;
            await tap('3');
            assert.equal((await view(source)).radius, 2, 'A refused caption edit does not change the saved radius');
            refuseRadius = false;
            await tap('3');
            assert.equal(edits.at(-1).method, 'editMessageCaption');
            assert.equal(current.caption, '3 Анна & 1950-01-07');
            assert.equal(current.document, file);
            assert.equal(sent.length, beforeFiles);
            assert.equal((await view(source)).radius, 3);
            current.reply_to_message = { message_id: quoted, chat };
            const trace = async () => (await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, chat.id)).get()).content;
            for (const label of ['🔗', '🔔']) {
                const attachment = current.document;
                const markup = current.reply_markup;
                const before = edits.length;
                await tap(label);
                assert.equal(current.message_id, source);
                assert.equal(current.document, attachment);
                assert.equal(current.reply_to_message.message_id, quoted);
                assert.deepEqual(current.reply_markup, markup);
                assert.match(current.caption, /^3 Анна & 1950-01-07[\s\S]*Борис/);
                assert.ok(edits.slice(before).every(p => p.method === 'editMessageCaption'));
            }
            assert.equal(sent.length, beforeFiles);
            assert.equal(deleted.length, 0);
            assert.ok(edits.some(p => p.caption === '3 Анна & 1950-01-07\n🔔⏳.' && p.message_id === source));
            assert.equal((await view(source)).radius, 3);
            assert.match(await trace(), /export\.origin\.caption\.edit[\s\S]*export\.origin\.caption\.confirmed/);

            await tap('🧬');
            for (const error of [new Error('Lost caption acknowledgement'), new BotApiError('message can\'t be edited', 400)]) {
                captionError = error;
                const before = edits.length;
                await tap('🔔');
                assert.equal(sent.length, beforeFiles);
                assert.equal(deleted.length, 0);
                assert.ok(current.document);
                assert.ok(edits.slice(before).every(p => p.method === 'editMessageCaption'));
                if (!error.code) assert.equal(edits.length, before + 1, 'Do not overwrite an unconfirmed caption');
            }
            captionError = undefined;
            const photo = [{ file_id: 'existing-photo' }];
            current = { ...current, document: undefined, photo, caption: '3 Анна & 1950-01-07' };
            await tap('🔔');
            assert.match(current.caption, /^3 Анна & 1950-01-07/);
            assert.equal(current.photo, photo);
            assert.equal(edits.at(-1).method, 'editMessageCaption');
            assert.equal(sent.length, beforeFiles);
            assert.equal(deleted.length, 0);

            const longName = 'Длинное имя ' + '🌳'.repeat(600), longKey = longName + ' 1960-01-07';
            await db.insert(indi).values({ chatId: chat.id, xref: 'LONG', name: longName, birtD: '1960-01-07' }).run();
            await db.insert(focusView).values({ chatId: chat.id, messageId: 900, pkey: longKey, radius: 1, ts: Date.now() }).run();
            current = { message_id: 900, chat, from: bot, caption: '', document: { file_id: 'long-ged' }, reply_markup: {
                inline_keyboard: [[{ text: '👀', callback_data: 'foc:det:LONG' }, { text: '🔔', callback_data: 'foc:export:bell' }]],
            } };
            const longStart = edits.length;
            await tap('🔔');
            const progress = edits.slice(longStart).find(p => p.method === 'editMessageCaption').caption;
            assert.ok(progress.length <= 1024);
            assert.ok(progress.isWellFormed());
            assert.match(progress, /^1 Длинное имя [\s\S]+…\n🔔⏳\.$/);
            assert.match(current.caption, /…$/);
            assert.equal(current.document.file_id, 'long-ged');
            assert.equal(sent.length, beforeFiles);
            await send('/Тёзка');
            assert.match(current.text, /Тёзка[\s\S]*Тёзка/);
            assert.doesNotMatch(current.text, /<tg-spoiler>/);
            await send('/Нет');
            assert.equal(current.text, 'Ничего не найдено');
            await send('/Без даты');
            assert.match(current.text, /Без даты/);
            assert.doesNotMatch(current.text, /<tg-spoiler>/);
            await send('/Борис+Без даты 2000-01-07');
            assert.match(current.text, /^Борис\+Без даты 2000-01-07[\s\S]*<tg-spoiler>/);
            assert.equal(current.reply_markup.inline_keyboard[0][0].callback_data, 'foc:det:F1');
            assert.ok(!labels(current).flat().includes('2'));
            await send('/', { ...original, from: { ...bot, id: 1000 } });
            assert.match(current.text, /Не удалось найти цитируемую запись/);
            // Even if a later row shares the old name and date, stale controls must not pick it.
            await db.update(indi).set({ name: 'Другое имя' }).where(eq(indi.xref, 'P1')).run();
            await db.insert(indi).values({ ...people[0], xref: 'P10' }).run();
            await send('/', { ...original, text: original.text.replaceAll('&amp;', '&') });
            assert.match(current.text, /Не удалось найти цитируемую запись/);
            current = original;
            const beforeStale = edits.length;
            await tap('👀');
            assert.match(toasts.at(-1).text, /не найдено/);
            await tap('🔔');
            assert.match(toasts.at(-1).text, /устарела/);
            assert.equal(edits.length, beforeStale);
            await post({ text: '/', message_thread_id: 41, external_reply: { message_id: original.message_id } });
            assert.match(sent.at(-1).text, /Не удалось найти цитируемую запись/);
            assert.equal(sent.at(-1).message_thread_id, 41);
            await send('/');
            assert.match(current.text, /^Отправьте событие/);
            const log = (await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, chat.id)).get()).content;
            assert.match(log, /external_reply=1 slash=1[^\n]*\n[^\n]*jubilee\.reply\.external/);
            assert.match(log, /route=direct reply=0[^\n]*\n[^\n]*slash\.menu/);
        });
        console.log('jubilee-cards-ok');
    } else if (exportOrigin) {
        const { gedExportPart, indi, fam, chil, edges, focusView, runtimeJournal } = await import(new URL('schema.js', bundle));
        const { eq } = await import('./sdk-mock/db.js');
        const watchdog = await load('tasks/treeWatchdog.js');
        const calls = [], panels = new Map();
        let serial = 100, hook, corruptDownload, loseAck;
        let gedcomStepInBudget;
        const runSql = db.run.bind(db);
        db.run = async (sql, args) => {
            if (args?.[':partKind'] !== 'viewer-gedcom') return runSql(sql, args);
            assert.ok(new TextEncoder().encode(args[':partContent']).length <= 65536);
            assert.ok(new TextEncoder().encode(JSON.stringify(args)).length <= 480 * 1024);
            const result = await runSql(sql, args);
            gedcomStepInBudget?.();
            return result;
        };
        const attachments = new Map();
        const open = async () => {
            await post({ text: '/', message_thread_id: 42 });
            return serial;
        };
        const click = (panel, data, user = from, id = String(++serial)) => deliver(callback, 'callback_query',
            { id, from: user, data, message: { ...panel } }, false);
        const count = method => calls.filter(call => call.method === method).length;
        const last = method => calls.findLast(call => call.method === method)?.params;
        const next = async () => { assert.ok(pendingTasks.length); await runTask(pendingTasks.shift()); };
        const drain = async () => { while (pendingTasks.length) await next(); };
        const pause = method => {
            let enter, release;
            const entered = new Promise(resolve => { enter = resolve; });
            const blocked = new Promise(resolve => { release = resolve; });
            hook = async name => { if (name === method) { hook = undefined; enter(); await blocked; } };
            return { entered, release };
        };
        await withBotApi(async (method, params) => {
            calls.push({ method, params });
            await hook?.(method, params);
            if (method === 'getFileContent') {
                assert.ok(attachments.has(params));
                const bytes = attachments.get(params);
                return corruptDownload ? bytes.subarray(1) : bytes;
            }
            if (method === 'getChatMember') return { status: 'administrator' };
            if (method === 'answerCallbackQuery') { assert.ok(params.text); return true; }
            if (method === 'sendMessage' || method === 'sendDocument') {
                const panel = { ...params, chat, message_id: ++serial, reply_to_message: params.reply_parameters && { message_id: params.reply_parameters.message_id, chat } };
                panels.set(panel.message_id, panel);
                return panel;
            }
            const panel = panels.get(params.message_id);
            if (!panel) throw new BotApiError('message to edit not found', 400);
            if (method === 'deleteMessage') { panels.delete(params.message_id); return true; }
            if (method === 'editMessageText' && panel.document) throw new BotApiError('there is no text in the message to edit', 400);
            if (method === 'editMessageCaption' && !panel.document) throw new BotApiError('there is no caption in the message to edit', 400);
            if (method === 'editMessageMedia') {
                const file_id = `attachment-${calls.length}`;
                panel.document = { ...params.media.media, file_id, file_size: params.media.media.bytes.length };
                attachments.set(file_id, panel.document.bytes);
                panel.caption = params.media.caption;
                delete panel.text;
                if (loseAck && panel.document.filename.endsWith(loseAck)) throw new Error('Lost relay edit response');
            }
            Object.assign(panel, params);
            if (method === 'editMessageMedia' && params.media.media.filename.endsWith('.csv'))
                return { ...panel, document: { file_name: 'Древо_чата.csv' } };
            return panel;
        }, async () => {
            const empty = await open();
            const originalMarkup = panels.get(empty).reply_markup;
            for (const [format, icon, name] of [['gedcom', '🧬', 'древа'], ['links', '🔗', 'родословной росписи'],
                ['csv', '🧾', 'таблицы родословной росписи'], ['html', '🌐', 'интерактивного древа'],
                ['epub', '📖', 'электронной книги древа'], ['pdf', '🖨️', 'диаграммы родства'], ['bell', '🔔', 'списка событий']]) {
                const start = calls.length;
                await click(panels.get(empty), 'export:' + format);
                assert.equal(calls.length, start + 1, 'The callback queues without opening a separate progress post');
                if (format === 'html') {
                    await next();
                    assert.equal(pendingTasks.length, 0, 'A tree without relations needs no viewer continuation');
                }
                await drain();
                assert.equal(calls[start].params.text, `${icon} Экспорт ${name}`);
                assert.equal(calls[start + 1].params.text, icon + '⏳.');
                assert.equal(panels.get(empty).text, format === 'bell' ? 'Событий нет' : 'связей пока нет');
                assert.deepEqual(panels.get(empty).reply_markup, originalMarkup);
            }
            assert.equal(count('sendMessage'), 1);

            await post({ text: '-Анна 1970-01-07\n--Борис 2000-01-07' });
            const lostAck = panels.get(await open());
            const beforeLostAck = count('answerCallbackQuery');
            hook = method => { if (method === 'answerCallbackQuery') throw new Error('Lost callback response'); };
            await click(lostAck, 'export:links');
            hook = undefined;
            await drain();
            assert.equal(count('answerCallbackQuery'), beforeLostAck + 1);
            assert.equal(last('answerCallbackQuery').text, '🔗 Экспорт родословной росписи');
            assert.ok(lostAck.document.filename.endsWith('.gedcom'));

            const source = await open();
            const sourcePanel = panels.get(source);
            sourcePanel.reply_to_message = { message_id: 11, chat };
            const files = [['gedcom', '.ged'], ['links', '.gedcom'], ['csv', '.csv'], ['html', '.html'], ['epub', '.epub'], ['pdf', '.pdf']];
            for (const [format, ext] of files) {
                const start = count('sendMessage');
                const fromCall = calls.length;
                await click(sourcePanel, 'export:' + format);
                if (format === 'html' || format === 'epub') {
                    const now = Date.now;
                    let waitMs = 0, mediaCount = count('editMessageMedia');
                    Date.now = () => now() + waitMs;
                    try {
                        while (pendingTasks.length) {
                            await next();
                            if (count('editMessageMedia') !== mediaCount) {
                                mediaCount = count('editMessageMedia');
                                waitMs += 5100;
                            }
                        }
                    } finally { Date.now = now; }
                } else await drain();
                assert.equal(last('editMessageMedia').message_id, source);
                assert.equal(sourcePanel.document.filename, 'Древо чата' + ext, `${format}: ${sourcePanel.caption ?? sourcePanel.text}`);
                assert.ok(sourcePanel.document.bytes.length);
                assert.deepEqual(sourcePanel.reply_markup, originalMarkup);
                assert.equal(count('sendMessage'), start);
                assert.equal(count('sendDocument'), 0);
                if (format === 'html' || format === 'epub') {
                    const trace = calls.slice(fromCall);
                    const edits = trace.filter(call => call.method === 'editMessageMedia');
                    assert.deepEqual(edits.map(call => call.params.media.media.filename.split('.').at(-1)),
                        format === 'html' ? ['ged', 'html'] : ['ged', 'html', 'epub']);
                    const icon = format === 'html' ? '🌐' : '📖';
                    for (const [i, edit] of edits.slice(0, -1).entries()) {
                        const at = trace.indexOf(edit);
                        const previous = trace.slice(0, at).findLast(call => call.method === 'editMessageCaption' || call.method === 'editMessageText');
                        const caption = edit.params.media.caption;
                        assert.equal(caption, previous.params.caption ?? previous.params.text, 'Keep the same progress when swapping the attachment');
                        assert.ok(caption.startsWith(icon + '⏳.'));
                        const tick = trace.slice(at + 1, trace.indexOf(edits[i + 1])).find(call => call.method === 'editMessageCaption');
                        assert.equal(tick?.params.caption, caption + '.', 'Advance dots on the intermediate attachment');
                        assert.equal(tick.params.message_id, source);
                        assert.deepEqual(tick.params.reply_markup, originalMarkup);
                    }
                    assert.equal(edits.at(-1).params.media.caption, 'Древо чата');
                    for (const { params } of edits) {
                        assert.equal(params.message_id, source);
                        assert.deepEqual(params.reply_markup, originalMarkup);
                    }
                    assert.equal(sourcePanel.message_thread_id, 42);
                }
                if (format === 'gedcom') assert.match(new TextDecoder().decode(sourcePanel.document.bytes), /^0 HEAD\n[\s\S]+Анна[\s\S]+0 TRLR$/);
                if (format === 'csv') {
                    const log = (await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, chat.id)).get()).content;
                    assert.match(log, /export\.files\.filename\.changed method=editMessageMedia format=csv/);
                    assert.doesNotMatch(log, /Древо_чата\.csv/);
                }
            }
            const beforeBell = calls.length;
            const lastAttachment = sourcePanel.document;
            const sentBeforeBell = count('sendMessage'), mediaBeforeBell = count('editMessageMedia');
            await click(sourcePanel, 'bell');
            await drain();
            assert.equal(calls[beforeBell + 1].params.caption, '🔔⏳.');
            assert.equal(last('editMessageCaption').message_id, source);
            assert.match(last('editMessageCaption').caption, /Анна/);
            assert.equal(sourcePanel.document, lastAttachment);
            assert.deepEqual(sourcePanel.reply_to_message, { message_id: 11, chat });
            assert.deepEqual(sourcePanel.reply_markup, originalMarkup);
            assert.equal(count('sendMessage'), sentBeforeBell);
            assert.equal(count('editMessageMedia'), mediaBeforeBell);
            assert.equal(count('deleteMessage'), 0);

            for (const [extension, sequence, downloaded] of [['.ged', ['ged'], 0], ['.html', ['ged', 'html'], 1], ['.epub', ['ged', 'html', 'epub'], 2]]) {
                const panel = panels.get(await open());
                const start = calls.length;
                loseAck = extension;
                await click(panel, 'export:epub');
                await drain();
                loseAck = undefined;
                const attempted = calls.slice(start);
                assert.deepEqual(attempted.filter(call => call.method === 'editMessageMedia')
                    .map(({ params }) => params.media.media.filename.split('.').at(-1)), sequence);
                assert.equal(attempted.filter(call => call.method === 'getFileContent').length, downloaded);
                assert.ok(!attempted.some(call => call.method === 'sendDocument' || call.method === 'deleteMessage'));
                const [{ params: notice }] = attempted.filter(call => call.method === 'sendMessage');
                assert.match(notice.text, /Не удалось подтвердить публикацию/);
                assert.equal(notice.message_thread_id, 42);
                assert.equal(notice.reply_parameters.message_id, panel.message_id);
            }

            const badInput = panels.get(await open());
            corruptDownload = true;
            await click(badInput, 'export:epub');
            await drain();
            corruptDownload = false;
            assert.equal(badInput.document.filename, 'Древо чата.ged');
            assert.match(last('sendMessage').text, /Этап: render/);

            const vanished = panels.get(await open());
            await click(vanished, 'export:epub');
            while (!vanished.document) await next();
            const beforeMissingMedia = count('sendDocument');
            panels.delete(vanished.message_id);
            await drain();
            assert.equal(count('sendDocument'), beforeMissingMedia);
            assert.match(last('sendMessage').text, /Пост выгрузки недоступен/);

            const stalled = panels.get(await open());
            await click(stalled, 'export:epub');
            while (!stalled.document?.filename.endsWith('.html')) await next();
            const abandoned = pendingTasks.shift();
            const abandonedClock = Date.now;
            Date.now = () => abandonedClock() + 61000;
            try {
                const beforeWatchdog = count('sendMessage');
                await watchdog({}, { task: { name: 'treeWatchdog' } });
                await runTask(abandoned);
                await watchdog({}, { task: { name: 'treeWatchdog' } });
                assert.equal(count('sendMessage'), beforeWatchdog + 1);
                assert.match(last('sendMessage').text, /Выгрузка EPUB прервана.*Этап: render/);
                assert.equal(stalled.document.filename, 'Древо чата.html');
            } finally { Date.now = abandonedClock; }

            const failedClose = panels.get(await open());
            const alternativeClose = { ...failedClose, text: 'Карточка',
                reply_markup: { inline_keyboard: [[{ text: '🚪 Закрыть', callback_data: 'close' }]] } };
            hook = method => { if (method === 'deleteMessage') throw new BotApiError('Forbidden', 403); };
            const beforeFailedClose = count('answerCallbackQuery');
            await click(alternativeClose, 'close');
            assert.equal(count('answerCallbackQuery'), beforeFailedClose + 1);
            assert.equal(last('answerCallbackQuery').text, '🚪 Не удалось удалить сообщение');
            hook = undefined;

            const documentPanel = async () => {
                const panel = panels.get(await open());
                await click(panel, 'export:links');
                await drain();
                assert.ok(panel.document);
                return panel;
            };
            const noQuote = await documentPanel();
            const beforeRefusedCaption = count('sendMessage');
            hook = method => { if (method === 'editMessageCaption') throw new BotApiError('message can\'t be edited', 400); };
            await click(noQuote, 'export:bell');
            await drain();
            hook = undefined;
            assert.equal(count('sendMessage'), beforeRefusedCaption);
            assert.ok(panels.has(noQuote.message_id) && noQuote.document);

            const lostList = await documentPanel();
            const lostCount = count('sendMessage');
            hook = (method, params) => { if (method === 'editMessageCaption' && /Анна/.test(params.caption)) throw new Error('Lost caption response'); };
            await click(lostList, 'export:bell');
            await drain();
            hook = undefined;
            assert.equal(count('sendMessage'), lostCount);
            assert.ok(lostList.document && panels.has(lostList.message_id));

            const abortEdit = await documentPanel();
            const beforeDirectCancel = count('sendMessage');
            await click(abortEdit, 'export:bell');
            const editing = pause('editMessageCaption');
            const editTask = next();
            await editing.entered;
            await click(abortEdit, 'close');
            assert.equal(last('answerCallbackQuery').text, '❌ Экспорт отменён');
            editing.release();
            await editTask;
            assert.ok(!panels.has(abortEdit.message_id));
            assert.equal(count('sendMessage'), beforeDirectCancel, 'A cancelled direct edit must not publish a replacement');

            const refused = panels.get(await open());
            await click(refused, 'export:links');
            await next();
            hook = method => { if (method === 'editMessageMedia') throw new BotApiError('message can\'t be edited', 400); };
            await drain();
            hook = undefined;
            assert.equal(last('sendDocument').message_thread_id, 42);
            assert.deepEqual(last('sendDocument').reply_parameters, { message_id: refused.message_id });
            assert.match(last('sendDocument').document.filename, /\.gedcom$/);
            assert.deepEqual(panels.get(serial).reply_markup, originalMarkup);

            const lost = panels.get(await open());
            await click(lost, 'export:links');
            await next();
            const sends = count('sendMessage') + count('sendDocument');
            hook = method => { if (method === 'editMessageMedia') throw new Error('Lost upload response'); };
            await drain();
            assert.equal(count('sendMessage') + count('sendDocument'), sends);
            hook = undefined;

            await click(lost, 'export:links');
            await next();
            const upload = pause('editMessageMedia');
            const task = next();
            await upload.entered;
            await click(lost, 'export:bell');
            assert.match(last('answerCallbackQuery').text, /занято/);
            await click(lost, 'close', { id: 9 });
            assert.equal(last('answerCallbackQuery').text, '❌ Только инициатор операции');
            await click(lost, 'close');
            assert.equal(last('answerCallbackQuery').text, '❌ Экспорт отменён');
            upload.release();
            await task;
            assert.ok(!panels.has(lost.message_id));
            assert.equal(count('sendMessage') + count('sendDocument'), sends);

            const missing = panels.get(await open());
            await click(missing, 'export:bell');
            panels.delete(missing.message_id);
            const beforeMissing = count('sendMessage');
            await drain();
            assert.equal(count('sendMessage'), beforeMissing);

            const stale = panels.get(await open());
            await click(stale, 'export:gedcom');
            await next();
            const old = pendingTasks.shift();
            const clock = Date.now;
            Date.now = () => clock() + 61000;
            try {
                await click(stale, 'export:links');
                await drain();
                const beforeReplay = calls.length;
                await watchdog({}, { task: { name: 'treeWatchdog' } });
                await runTask(old);
                const [notice] = calls.slice(beforeReplay);
                assert.equal(calls.length, beforeReplay + 1, 'Only the watchdog notice may follow the new result');
                assert.equal(notice.method, 'sendMessage');
                assert.deepEqual(notice.params.reply_parameters, { message_id: stale.message_id, allow_sending_without_reply: true });
                assert.match(notice.params.text, /Выгрузка GEDCOM прервана/);
            } finally { Date.now = clock; }
            assert.equal(await db.$count(gedExportPart), 0);

            const large = Array.from({ length: 1800 }, (_, i) => ({ chatId: chat.id, xref: `L${i + 1}`,
                name: `Персона ${i + 1} ` + 'Я'.repeat(145), birtD: '1950-01-07', note: 'annotation text'.repeat(110) }));
            const largeKey = row => `${row.name} ${row.birtD}`;
            await db.insert(indi).values(large).run();
            await db.insert(fam).values({ chatId: chat.id, xref: 'LARGE', husb: large[0].xref }).run();
            await db.insert(chil).values(large.slice(1, 94).map(({ xref }) => ({ chatId: chat.id, fam: 'LARGE', indi: xref }))).run();
            await db.insert(edges).values(large.slice(1, 94).map(row => ({ chatId: chat.id, parent: largeKey(large[0]), child: largeKey(row), who: 'p' }))).run();
            const largeMenu = panels.get(await open());
            await click(largeMenu, 'export:html');
            await drain();
            const html = new TextDecoder().decode(largeMenu.document?.bytes);
            const tree = JSON.parse(/<script id="tree-data" type="application\/json">(.*?)<\/script>/s.exec(html)?.[1]);
            assert.ok(JSON.stringify(tree.annotations).length > 4 * 1024 * 1024);
            assert.match(tree.gedcom, /Персона 1800 /);
            assert.match(tree.gedcom, /annotation text/);
            assert.match(tree.gedcom, /1 CHIL @L94@/);
            const largeLog = (await db.select().from(runtimeJournal).get()).content;
            assert.match(largeLog, /export\.viewer\.gedcom\.yield from=0 cursor=8192\b/);
            assert.match(largeLog, /export\.viewer\.render\.stream/);
            const uploadsAfterHtml = count('editMessageMedia');
            for (let i = 0; i < 32 && await db.$count(gedExportPart); i++) await watchdog({}, { task: { name: 'treeWatchdog' } });
            assert.equal(await db.$count(gedExportPart), 0);
            assert.equal(count('editMessageMedia'), uploadsAfterHtml);

            const largeEpub = panels.get(await open());
            const largeStart = calls.length;
            await click(largeEpub, 'export:epub');
            let cutoffForced = false;
            while (pendingTasks.length) {
                const started = clock();
                gedcomStepInBudget = () => {
                    if (cutoffForced) return;
                    cutoffForced = true;
                    Date.now = () => started + 8550;
                };
                try { await next(); }
                finally { Date.now = clock; gedcomStepInBudget = undefined; }
            }
            assert.ok(cutoffForced);
            const relayLog = (await db.select().from(runtimeJournal).get()).content.split('format=epub').at(-1);
            const earlyCursor = Number(/export\.viewer\.gedcom\.yield from=0 cursor=(\d+)/.exec(relayLog)?.[1]);
            assert.ok(earlyCursor > 0 && earlyCursor < 8192);
            assert.match(relayLog, new RegExp(`export\\.viewer\\.gedcom\\.yield from=${earlyCursor} cursor=${earlyCursor + 8192}\\b`));
            const largeEdits = calls.slice(largeStart).filter(call => call.method === 'editMessageMedia').map(({ params }) => params.media.media);
            assert.deepEqual(largeEdits.map(file => file.filename.split('.').at(-1)), ['ged', 'html', 'epub']);
            assert.ok(largeEdits[1].bytes.length > 4 * 1024 * 1024);
            assert.deepEqual(largeEdits[1].bytes, largeMenu.document.bytes);
            verifyEpubZip(largeEdits[2].bytes);
            for (let i = 0; i < 32 && await db.$count(gedExportPart); i++) await watchdog({}, { task: { name: 'treeWatchdog' } });
            assert.equal(await db.$count(gedExportPart), 0);

            await db.run("UPDATE indi SET deat_d='2020-04-15' WHERE chat_id=1 AND name='Анна'");
            const focusName = '1 Анна 1970-01-07';
            for (const [format, suffix] of [['gedcom', '.ged'], ['csv', '.csv']]) {
                const target = panels.get(await open());
                Object.assign(target, { text: focusName + ' 2020-04-15', reply_to_message: { message_id: 11, chat },
                    reply_markup: { inline_keyboard: [[{ text: 'Файл', callback_data: `foc:export:${format}` }]] } });
                await db.insert(focusView).values({ chatId: chat.id, messageId: target.message_id, pkey: 'Анна 1970-01-07', radius: 1, ts: Date.now() }).run();
                await click(target, `foc:export:${format}`);
                await drain();
                assert.equal(target.document.filename, focusName + suffix);
                assert.match(target.caption, /2020-04-15/);
            }

            const beforePdf = count('editMessageMedia');
            await command('/pdf');
            assert.equal(count('editMessageMedia'), beforePdf);
            assert.match(last('editMessageText').text, /^🖨️ Лимит 1000 персон превышен\./);
            const pdfLog = (await db.select().from(runtimeJournal).get()).content.split('export.viewer.pdf.preflight').at(-1);
            assert.doesNotMatch(pdfLog, /export\.viewer\.read\.indi/);
            assert.equal(await db.$count(gedExportPart), 0);
            await db.run("DELETE FROM edges WHERE chat_id=1 AND parent LIKE 'Персона %'");
            await db.run("DELETE FROM chil WHERE chat_id=1 AND fam='LARGE'");
            await db.run("DELETE FROM fam WHERE chat_id=1 AND xref='LARGE'");
            await db.run("DELETE FROM indi WHERE chat_id=1 AND xref LIKE 'L%'");

            const hero = 'Родитель 1950-01-01', chatId = chat.id;
            const children = Array.from({ length: 1000 }, (_, i) => ({ chatId, xref: `I${i + 3}`, name: `Ребёнок ${i}`, birtD: '1980-01-01' }));
            await db.insert(indi).values([{ chatId, xref: 'I1', name: 'Родитель', birtD: '1950-01-01' },
                { chatId, xref: 'I2', name: 'Мать', birtD: '1951-01-01' }, ...children]).run();
            await db.insert(fam).values({ chatId, xref: 'F1', husb: 'I1', wife: 'I2' }).run();
            await db.insert(chil).values(children.map(({ xref }) => ({ chatId, fam: 'F1', indi: xref }))).run();
            await db.insert(edges).values(children.flatMap(({ name, birtD }) => [
                { chatId, parent: hero, child: `${name} ${birtD}`, who: 'p' },
                { chatId, parent: 'Мать 1951-01-01', child: `${name} ${birtD}`, who: 'm' },
            ])).run();
            const full = panels.get(await open());
            const focus = panels.get(await open());
            const previous = { file_id: 'previous' };
            Object.assign(focus, { text: undefined, caption: '1 ' + hero, document: previous,
                reply_markup: { inline_keyboard: [[{ text: '🖨️', callback_data: 'foc:export:pdf' }]] } });
            await db.insert(focusView).values({ chatId, messageId: focus.message_id, pkey: hero, radius: 1, ts: Date.now() }).run();
            for (const [panel, action, field] of [[full, 'export:pdf', 'text'], [focus, 'foc:export:pdf', 'caption']]) {
                const acks = count('answerCallbackQuery'), uploads = count('editMessageMedia') + count('sendDocument');
                await click(panel, action);
                await drain();
                assert.equal(panel[field], '🖨️ Лимит 1000 персон превышен.');
                assert.equal(count('answerCallbackQuery'), acks + 1);
                assert.equal(count('editMessageMedia') + count('sendDocument'), uploads);
            }
            assert.equal(focus.document, previous);
            assert.equal(await db.$count(gedExportPart), 0);
        });
    } else if (filePanels) {
        const { gedExportPart, indi, fam, chil, focusView, runtimeJournal } = await import(new URL('schema.js', bundle));
        const { eq } = await import('./sdk-mock/db.js');
        const readLog = async () => (await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, chat.id)).get()).content;
        const media = [], panelsByLabel = new Map(), edits = [], toasts = [], deletes = [], sentPanels = [];
        let id = 100, rejectCsv = true, verifyRelease = false, loseUpload = false;
        const submit = (text, fields) => deliver(message, 'message', { chat, from, text, message_id: ++id, message_thread_id: 42, ...fields }, false);
        const click = (panel, data, user = from) => deliver(callback, 'callback_query', { id: String(++id), from: user, data,
            message: { chat, message_id: panel, message_thread_id: 42 } }, false);
        const runNext = async () => {
            const input = pendingTasks.shift();
            assert.ok(input);
            await runTask(input);
            const count = media.length;
            await runTask(input);
            assert.equal(media.length, count, 'Duplicate delivery cannot repeat the upload');
        };
        const drain = async () => { while (pendingTasks.length) await runNext(); };
        await withBotApi(async (method, params) => {
            if (method === 'answerCallbackQuery') { toasts.push(params.text); return true; }
            if (method === 'sendMessage') {
                const message_id = ++id;
                sentPanels.push({ message_id, params });
                if (/^(?:🧬|🖨️|📖|🌐|🔗|🧾|🔔)⏳\.$/.test(params.text)) {
                    assert.equal(params.message_thread_id, 42);
                    panelsByLabel.set(params.text, { message_id, params });
                }
                return { message_id };
            }
            if (method === 'editMessageText') { edits.push(params); return { message_id: params.message_id }; }
            if (method === 'getChatMember') return { status: 'administrator' };
            if (method === 'getFileContent') return new TextEncoder().encode(gedTree);
            if (method === 'deleteMessage') {
                if (verifyRelease) assert.equal(await activeGates(), 0);
                deletes.push(params.message_id);
                return true;
            }
            if (method === 'editMessageReplyMarkup') {
                if (verifyRelease) assert.equal(await activeGates(), 0);
                const panel = sentPanels.find(row => row.message_id === params.message_id);
                if (panel && params.reply_markup.inline_keyboard.length) panel.params.reply_markup = params.reply_markup;
            }
            assert.notEqual(method, 'sendDocument');
            if (method === 'editMessageMedia') {
                const doc = params.media.media;
                if (doc.filename === 'Прежнее древо чата.ged') {
                    assert.equal(params.media.caption, '🧬 Резерв прежнего древа');
                    return { message_id: params.message_id };
                }
                if (doc.filename === 'Древо чата.ged') assert.equal(params.media.caption, undefined);
                if (/^Древо чата\.(?:gedcom|csv)$/.test(doc.filename)) assert.equal(params.media.caption, undefined);
                const panel = [...panelsByLabel.values()].find(p => p.message_id === params.message_id);
                assert.ok(panel);
                media.push({ name: doc.filename, id: params.message_id, bytes: doc.bytes });
                if (loseUpload) throw new Error('Connection lost after editing media');
                if (rejectCsv && doc.filename.endsWith('.csv')) throw new BotApiError('Too many requests', 429, { retry_after: 17 });
                return { message_id: params.message_id };
            }
            return true;
        }, async () => {
            await submit('-Анна 1970-01-07\n--Борис 2000-01-07');
            assert.match(await readLog(), /tree\.WO\.set operation=mutation[\s\S]+tree\.WO\.clear operation=mutation/);
            await submit('/links');
            await submit('/csv');
            assert.equal(panelsByLabel.size, 0, 'The update handler only queues the export');
            while (!delayed.length) await runNext();
            assert.deepEqual(delayed, [17]);
            assert.deepEqual([...panelsByLabel.keys()], ['🔗⏳.', '🧾⏳.']);
            assert.match(new TextDecoder().decode(media[0].bytes), /Анна/);
            const csv = panelsByLabel.get('🧾⏳.');
            const button = csv.params.reply_markup.inline_keyboard[0][0].callback_data;
            await click(csv.message_id, button, { id: 42 });
            assert.equal(toasts.at(-1), '❌ Только инициатор операции');
            failEnqueue = verifyRelease = true;
            try { await click(csv.message_id, button); }
            finally { failEnqueue = verifyRelease = false; }
            assert.equal(toasts.at(-1), '❌ Экспорт отменён');
            assert.equal(await activeGates(), 0, 'Cancellation releases before the delayed task runs');
            await drain();
            assert.deepEqual(deletes, [csv.message_id]);
            assert.equal(media.length, 2);
            assert.equal(await activeGates(), 0);
            assert.equal(await db.$count(gedExportPart), 0);
            rejectCsv = false;
            for (const [action, ext] of [['links', 'txt'], ['csv', 'csv']]) {
                const start = sentPanels.length, before = media.length;
                await click(87, 'export:' + action);
                assert.ok(toasts.at(-1));
                await drain();
                assert.equal(media.length, before + 1);
                assert.equal(media.at(-1).name, ext === 'txt' ? 'Древо чата.gedcom' : 'Древо чата.csv');
                const [panel] = sentPanels.slice(start);
                assert.equal(sentPanels.length, start + 1, 'Only the file panel is sent');
                assert.equal(panel.params.reply_parameters.message_id, 87);
                assert.match(panel.params.reply_markup.inline_keyboard[0][0].callback_data, /^xf:/);
                assert.equal(media.at(-1).id, panel.message_id);
            }
            await submit('/html');
            await drain();
            assert.match(media.at(-1).name, /\.html$/);
            await submit('/links');
            failEnqueue = true;
            try { await drain(); } finally { failEnqueue = false; }
            assert.equal(await activeGates(), 1, 'An unacknowledged handoff can still be delivered');
            const realNow = Date.now;
            Date.now = () => realNow() + 61000;
            try { await (await load('tasks/treeWatchdog.js'))({}, { task: { name: 'treeWatchdog' } }); }
            finally { Date.now = realNow; }
            assert.equal(await activeGates(), 0, 'The watchdog releases an expired handoff');
            assert.equal(await db.$count(gedExportPart), 0);
            await submit('/pdf');
            await drain();
            assert.match(media.at(-1).name, /\.pdf$/);
            assert.equal(new TextDecoder().decode(media.at(-1).bytes.subarray(0, 4)), '%PDF');
            await submit('/epub');
            await drain();
            assert.match(media.at(-1).name, /\.epub$/);
            assert.deepEqual(Array.from(media.at(-1).bytes.subarray(0, 4)), [80, 75, 3, 4]);
            const count = media.length;
            await submit('/bell');
            await drain();
            assert.equal(media.length, count);
            assert.ok(edits.some(row => /Анна/.test(row.text)));
            await click(88, 'export:gedcom');
            await click(88, 'export:html');
            await drain();
            assert.deepEqual(media.slice(count).map(file => file.name).sort(), ['Древо чата.ged', 'Древо чата.html']);

            const addressed = edits.length;
            await submit('/bell Анна 1970-01');
            assert.equal(edits.length, addressed, 'Addressed Bell is resolved only inside the queued task');
            await drain();
            assert.match(edits.at(-1)?.text, /^1 Анна 1970-01-07/);
            await submit('/gedcom2 Анна 1970-01-07');
            await drain();
            assert.match(media.at(-1).name, /\.ged$/);
            assert.match(new TextDecoder().decode(media.at(-1).bytes), /1 NAME Анна/);
            for (const [format, ext] of [['gedcom', 'ged'], ['html', 'html'], ['epub', 'epub'], ['pdf', 'pdf']]) {
                const files = media.length;
                await submit(`/${format} Анна 1970-01-07`);
                await drain();
                assert.equal(media.length, files + 1, `Upload addressed ${format} without a radius`);
                assert.ok(media.at(-1).name.endsWith('.' + ext));
            }
            const unknown = media.length;
            await submit('/csv Нет 2000-01-07');
            await drain();
            assert.equal(media.length, unknown);
            assert.equal(sentPanels.at(-1)?.params.text, 'Ничего не найдено');
            assert.equal(sentPanels.at(-1)?.params.message_thread_id, 42);

            const date = { ts: Date.now(), radius: 1, chatId: chat.id };
            const dated = 901, dateless = 902;
            await db.insert(indi).values({ chatId: chat.id, xref: 'IWB', name: 'Бездатный' }).run();
            const root = await db.select().from(indi).where(eq(indi.chatId, chat.id), eq(indi.name, 'Анна')).get();
            const child = await db.select().from(indi).where(eq(indi.chatId, chat.id), eq(indi.name, 'Борис')).get();
            const stub = await db.select().from(indi).where(eq(indi.chatId, chat.id), eq(indi.xref, 'IWB')).get();
            await db.insert(fam).values({ chatId: chat.id, xref: 'FWB', husb: stub.xref, wife: root.xref, marrD: '1995-01-07' }).run();
            await db.insert(chil).values({ chatId: chat.id, fam: 'FWB', indi: child.xref }).run();
            await db.insert(focusView).values([{ ...date, messageId: dated, pkey: 'Анна 1970-01-07' },
                { ...date, messageId: dateless, pkey: 'dateless:' + JSON.stringify([stub.xref, stub.id, stub.name]) }]).run();
            await click(dated, 'focbell');
            await click(dateless, 'dateless:bell');
            assert.equal(pendingTasks.length, 2);
            await drain();
            assert.match(edits.findLast(edit => edit.message_id === dated)?.text, /^1 Анна 1970-01-07/);
            assert.match(edits.findLast(edit => edit.message_id === dateless)?.text, /Бездатный[\s\S]+Борис/);
            await submit('/csv Бездатный+Анна 1995-01');
            await drain();
            assert.equal(media.at(-1).name, '1 Бездатный+Анна 1995-01-07.csv');
            assert.match(new TextDecoder().decode(media.at(-1).bytes), /Борис/);
            const links = edits.length;
            await submit('/links Бездатный+Анна 1995-01');
            await drain();
            assert.ok(edits.slice(links).some(edit => /Борис/.test(edit.text)));
            for (const format of ['html', 'epub', 'pdf']) {
                const files = media.length;
                await submit(`/${format}1 Бездатный+Анна 1995-01`);
                await drain();
                assert.equal(media.length, files + 1, `Upload addressed ${format} from a family`);
                assert.ok(media.at(-1).name.endsWith('.' + format));
            }

            await submit('', { document: documents[0] });
            const importSource = id - 1, importPanel = id;
            const baseline = await db.$count(indi);
            const uploads = media.length;
            await Promise.all([submit('/links'), submit('/gedcom')]);
            assert.equal(pendingTasks.length, 2, 'Readers in the same chat are admitted together');
            assert.equal(await activeGates(), 2);
            await submit('Пока занято 1990-01-01');
            assert.equal(await db.$count(indi), baseline);
            await click(importPanel, `doc:yes:${importSource}`);
            assert.match(toasts.at(-1), /занято/);
            assert.equal(pendingTasks.length, 2);
            await submit('/');
            assert.equal(await activeGates(), 2, 'Read-only commands do not consume the writer gate');
            await submit('В другом чате 1990-01-01', { chat: { ...chat, id: 77 } });
            assert.equal(await db.$count(indi), baseline + 1);
            await drain();
            assert.deepEqual(media.slice(uploads).map(file => file.name).sort(), ['Древо чата.ged', 'Древо чата.gedcom']);
            assert.equal(await activeGates(), 0);
            const log = await readLog();
            for (const kind of ['gedcom', 'export-files']) {
                const matches = [...log.matchAll(new RegExp(`tree\\.RO\\.(set|clear) operation=${kind} id=(\\w+)`, 'g'))];
                assert.ok(matches.some(([, action, id]) => action === 'set' && matches.some(([, end, other]) => end === 'clear' && other === id)));
            }
            await click(importPanel, `doc:yes:${importSource}`);
            assert.equal(toasts.at(-1), 'Начинаю замену древа');
            assert.equal(pendingTasks.length, 1);
            await Promise.all([submit('/links'), submit('/gedcom'), submit('Импорт ещё идёт 1990-01-01')]);
            assert.equal(pendingTasks.length, 1, 'Queued import excludes exports and edits');
            assert.equal(await db.$count(indi), baseline + 1);
            await drain();
            assert.equal(await activeGates(), 0);
            assert.match(await readLog(), /tree\.WO\.set operation=import attempt=(\d+)[\s\S]+tree\.WO\.clear operation=import attempt=\1 status=done/);
            await submit('/links');
            assert.equal(pendingTasks.length, 1, 'Completed import releases admission');
            await drain();

            await Promise.all([submit('/gedcom'), submit('/links')]);
            const ged = panelsByLabel.get('🧬⏳.');
            await click(ged.message_id, ged.params.reply_markup.inline_keyboard[0][0].callback_data);
            assert.equal(await activeGates(), 1, 'Cancel touches only its own export');
            await drain();
            assert.equal(await activeGates(), 0);

            await submit('-Анна 1970-01-07\n--Борис 2000-01-07');
            const attempts = media.length, notices = sentPanels.length;
            loseUpload = true;
            await submit('/links');
            await drain();
            await submit('/gedcom');
            await drain();
            assert.equal(media.length, attempts + 2, 'Neither file publication retries an ambiguous transport result');
            const lost = media.slice(attempts).map(file => file.id);
            assert.ok(lost.every(panel => !deletes.includes(panel) && !edits.some(row => row.message_id === panel && /Не удалось/.test(row.text))));
            assert.deepEqual(sentPanels.slice(notices).filter(row => /Не удалось подтвердить публикацию/.test(row.params.text)).map(row =>
                [row.params.reply_parameters.message_id, row.params.message_thread_id]), lost.map(panel => [panel, 42]));
            assert.equal(await activeGates(), 0);
            assert.equal(await db.$count(gedExportPart), 0);
        });
    } else if (errors) {
        const schema = await import(new URL('schema.js', bundle));
        const insert = db.insert.bind(db);
        db.insert = table => {
            const query = insert(table);
            return table === schema.gedImportPanel ? { values: row => row.chatId === 2
                ? { onConflictDoNothing() { return this; }, run: async () => { throw new Error('SQLITE_TOOBIG: private SQL and names'); } }
                : query.values(row) } : query;
        };
    }
    if (largeGedcom) {
        const { eq } = await import('./sdk-mock/db.js');
        const { chil, fam, indi, gedExportPart } = await import(new URL('schema.js', bundle));
        const { parseGedcom } = await import('../tgcloud/lib/parse.cjs').then(mod => mod.default);
        const other = { chatId: 2, xref: 'Other', name: 'Другой чат', birtD: '1990-01-01' };
        await db.insert(indi).values([...Array.from({ length: 5000 }, (_, n) => ({ id: 2 * n + 1, chatId: 1,
            xref: `I${n}`, name: `Персона ${n}`, birtD: n === 4999 ? '1990-12-28' : '1990-02-07',
            note: 'личное примечание ' + 'я'.repeat(60) })), other]).run();
        await db.insert(fam).values(Array.from({ length: 1700 }, (_, n) => ({ chatId: 1, xref: `F${n}`, husb: `I${n}` }))).run();
        await db.insert(chil).values(Array.from({ length: 3600 }, (_, n) => ({ chatId: 1, fam: `F${n % 1700}`, indi: `I${n + 1000}`, adopted: n === 0 }))).run();
        const reads = db.all.bind(db);
        db.all = async (sql, params) => {
            const rows = await reads(sql, params);
            if (sql.includes('ORDER BY id LIMIT :size')) {
                assert.equal(params[':size'], 2048);
                assert.ok(rows.length <= params[':size']);
            }
            return rows;
        };
        const select = db.select.bind(db);
        db.select = (...fields) => ({ from(table) {
            assert.ok(fields.length || ![indi, fam, chil].includes(table), 'Do not read a source table through the SDK');
            return select(...fields).from(table);
        } });
        const files = [];
        let failure, requestId = 100, splitBuild = false, rejectDots = false, splitLinks = false;
        const clock = Date.now;
        const run = db.run.bind(db);
        db.run = async (sql, args) => {
            const result = await run(sql, args);
            if (/INSERT INTO ged_export_part/.test(sql) && (splitBuild || splitLinks && args[':partKey']?.endsWith(':0')))
                Date.now = () => clock() + 8600;
            return result;
        };
        const topic = { chat: { ...chat, type: 'supergroup' }, message_thread_id: 42 };
        const snapshotSize = () => db.$count(indi, eq(indi.chatId, 1));
        const drain = async () => { while (pendingTasks.length) await runTask(pendingTasks.shift()); };
        const offer = async (file, confirm = true) => {
            await post({ ...topic, document: file });
            const panel = trace.findLast(row => row.method === 'sendMessage' && row.params.text.includes(file.file_name));
            if (confirm) {
                const data = panel.params.reply_markup.inline_keyboard[0][1].callback_data;
                await tap(panel.id, data);
            }
            return panel.id;
        };
        const tap = (id, data, user = from) => deliver(callback, 'callback_query', { id: `tap${++requestId}`, from: user, data,
            message: { ...topic, message_id: id } }, false);
        await withBotApi(async (method, params) => {
            const id = params.message_id ?? ++requestId;
            trace.push({ method, params, id });
            if (method === 'getFileContent') return new TextEncoder().encode(params === 'ged' ? gedTree : tree);
            if (rejectDots && method === 'editMessageText' && /^🧬⏳\.{2,}$/.test(params.text))
                throw new BotApiError('Too many requests', 429);
            if (method === 'editMessageMedia') {
                const panel = trace.find(row => row.method === 'sendMessage' && row.id === id);
                assert.equal(panel.params.message_thread_id, 42);
                assert.deepEqual(params.reply_markup.inline_keyboard, []);
                const file = params.media.media;
                if (failure && file.filename === 'Прежнее древо чата.ged') {
                    if (failure === '429') throw new BotApiError('Too many requests', 429, { retry_after: 15 });
                    return { message_id: id + 1 };
                }
                files.push({ name: file.filename, ged: new TextDecoder().decode(file.bytes), reply: panel.params.reply_parameters.message_id });
            }
            assert.notEqual(method, 'sendDocument', 'No fallback attachment outside the WB-style panel');
            return method === 'deleteMessage' ? true : { message_id: id };
        }, async () => {
            const exportStart = async () => {
                await deliver(message, 'message', { ...topic, from, message_id: ++updateId, text: '/gedcom' }, false);
                const panel = trace.findLast(row => row.method === 'sendMessage');
                assert.equal(panel.params.text, '🧬⏳.');
                return panel.id;
            };
            const firstPanel = await exportStart();
            const first = pendingTasks.shift();
            await runTask(first);
            await runTask(first);
            assert.equal(pendingTasks.length, 1);
            await post({ ...topic, text: 'Изменено во время экспорта 2000-01-01' });
            assert.match(trace.at(-1).params.text, /Древо чата занято/);
            await post({ chat: { ...chat, id: 2 }, text: '/hide1' });
            assert.doesNotMatch(trace.at(-1).params.text, /Древо чата занято/);
            splitBuild = true;
            try { await runTask(pendingTasks.shift()); }
            finally { Date.now = clock; splitBuild = false; }
            assert.ok(await db.$count(gedExportPart) > 0);
            assert.equal(files.length, 0);
            assert.equal(pendingTasks.length, 1);
            await drain();
            assert.ok(trace.some(row => row.id === firstPanel && row.params.text === '🧬⏳..'
                && row.params.reply_markup.inline_keyboard[0][0].callback_data.startsWith('gedexport:stop:')));
            const full = files.at(-1).ged;
            const parsed = parseGedcom(full);
            assert.equal(parsed.indis.length, 5000);
            assert.equal(parsed.fams.length, 1700);
            assert.equal(parsed.fams.reduce((n, family) => n + family.chil.length, 0), 3600);
            assert.match(full, /Персона 0[\s\S]+личное примечание/);
            assert.doesNotMatch(full, /Другой чат|Изменено после снимка/);
            await command('/hide1');
            rejectDots = true;
            const privatePanel = await exportStart();
            await drain();
            rejectDots = false;
            assert.equal(trace.filter(row => row.id === privatePanel && /^🧬⏳\.{2,}$/.test(row.params.text)).length, 1);
            assert.doesNotMatch(files.at(-1).ged, /личное примечание|7 FEB 1990/);
            assert.equal(parseGedcom(files.at(-1).ged).indis.length, 5000);

            const cancelled = await exportStart();
            await runTask(pendingTasks.shift());
            const stopButton = panel => trace.find(row => row.id === panel && row.method === 'editMessageReplyMarkup').params.reply_markup.inline_keyboard[0][0].callback_data;
            await tap(firstPanel, stopButton(firstPanel));
            assert.deepEqual(trace.slice(-2).map(row => row.method), ['answerCallbackQuery', 'editMessageReplyMarkup']);
            assert.equal(trace.at(-1).id, firstPanel);
            assert.deepEqual(trace.at(-1).params.reply_markup.inline_keyboard, []);
            assert.equal(await activeGates(), 1);
            await tap(cancelled, stopButton(cancelled), { id: 42 });
            assert.equal(trace.at(-1).params.text, '❌ Только инициатор операции');
            await tap(cancelled, stopButton(cancelled));
            await drain();
            assert.equal(files.length, 2);
            assert.equal(await db.$count(gedExportPart), 0);
            assert.equal(await activeGates(), 0);

            const count = files.length;
            await deliver(message, 'message', { ...topic, from, message_id: ++updateId, text: '/links' }, false);
            splitLinks = true;
            try { await runTask(pendingTasks.shift()); }
            finally { Date.now = clock; splitLinks = false; }
            assert.equal(files.length, count);
            assert.ok(await db.$count(gedExportPart) > 0);
            assert.equal(pendingTasks.length, 1);
            await drain();
            assert.equal(files.length, count + 1);
            assert.equal(files.at(-1).name, 'Древо чата.gedcom');
            assert.ok(files.at(-1).ged.includes('Персона 4999'));
            assert.doesNotMatch(files.at(-1).ged, /Другой чат/);
            assert.ok(trace.some(row => row.method === 'sendMessage' && row.params.text === '🔗⏳.'));
            assert.equal(await db.$count(gedExportPart), 0);

            const bellStart = trace.length;
            await post({ ...topic, text: '/bell' });
            await drain();
            const bell = trace.slice(bellStart).find(row => row.method === 'editMessageText' && /Персона /.test(row.params.text));
            assert.ok(bell, 'A large /bell publishes its list without reading whole tables');
            assert.ok(bell.params.text.length <= 4000);
            assert.doesNotMatch(bell.params.text, /Другой чат/);
            const { eventListText } = await import('../tgcloud/lib/tree.cjs').then(mod => mod.default);
            const { cutLines } = await import('../tgcloud/lib/flat.cjs').then(mod => mod.default);
            const mmdd = new Date(Date.now() + 3 * 3600000).toISOString().slice(5, 10);
            const events = Array.from({ length: 5000 }, (_, n) => ({ n: `Персона ${n}`, d: n === 4999 ? '1990-12-28' : '1990-02-07' }));
            assert.equal(bell.params.text, cutLines(eventListText(events, false, mmdd), 4000));
            await tap(777, 'bell');
            await drain();
            assert.equal(trace.findLast(row => row.method === 'editMessageText' && /Персона /.test(row.params.text)).params.text, bell.params.text);
            await post({ ...topic, text: '/bell2', reply_to_message: { chat: topic.chat, from, message_id: 888, text: 'Персона 0 1990-02-07' } });
            await drain();
            assert.ok(trace.some(row => row.method === 'editMessageText' && /^\d+ Персона 0 1990-02-07\n/.test(row.params.text)));
            assert.equal(files.length, count + 1, 'Bell results remain text, not attachments');

            const cancelledImport = await offer(documents[0]);
            await runTask(pendingTasks.shift());
            await runTask(pendingTasks.shift());
            const reservePanel = trace.findLast(row => row.method === 'sendMessage' && row.params.text === '🧬 Резерв прежнего древа ⏳');
            assert.equal(reservePanel.params.reply_parameters.message_id, cancelledImport);
            assert.equal(reservePanel.params.reply_markup, undefined, 'Do not show a stop button before recording the panel ID');
            const reserveButtons = trace.findLast(row => row.method === 'editMessageReplyMarkup' && row.params.message_id === reservePanel.id);
            await tap(reservePanel.id, reserveButtons.params.reply_markup.inline_keyboard[0][0].callback_data);
            await drain();
            assert.equal(await snapshotSize(), 5000);
            assert.equal(await db.$count(gedExportPart), 0);

            failure = '429';
            const panel = await offer(documents[1]);
            while (!delayed.length && pendingTasks.length) await runTask(pendingTasks.shift());
            assert.equal(delayed.at(-1), 15);
            assert.equal(await snapshotSize(), 5000);
            Date.now = () => clock() + 16000;
            failure = undefined;
            try { await drain(); }
            finally { Date.now = clock; }
            assert.equal(await snapshotSize(), 3);
            assert.equal(files.at(-1).ged, full, 'The reserve is complete even under /hide1');
            assert.equal(files.at(-1).reply, panel);
            await offer(documents[0]);
            await drain();
            assert.equal(await snapshotSize(), 1);
            assert.equal(parseGedcom(files.at(-1).ged).indis.length, 3);
            assert.equal(await db.$count(indi, eq(indi.chatId, 2)), 1);
            assert.equal(await db.$count(gedExportPart), 0);
        });
        trace.length = 0;
    } else if (deleteGedcom) {
        const { eq } = await import('./sdk-mock/db.js');
        const { indi, fam, settings, runtimeJournal, gedExportJob, gedExportPart } = await import(new URL('schema.js', bundle));
        const log = async id => (await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, id)).get())?.content ?? '';
        let failDelete = false, failRead = false, expireBuild = false, exportSeen = false;
        const select = db.select.bind(db);
        db.select = (...args) => ({ from(table) {
            if (table === fam && failRead) throw new Error('SQLITE_FULL');
            return select(...args).from(table);
        } });
        const clock = Date.now;
        const all = db.all.bind(db);
        db.all = async (sql, params) => {
            if (failRead && sql.includes('FROM indi WHERE')) throw new Error('SQLITE_FULL');
            if (expireBuild && sql.includes('FROM indi WHERE')) Date.now = () => clock() + 9001;
            return all(sql, params);
        };
        const del = db.delete.bind(db);
        db.delete = table => ({ where(...conds) {
            const run = del(table).where(...conds);
            if (table !== indi) return run;
            return { async run() {
                assert.match(await log(1), /delete\.(command\.)?clear\.indi\n$/);
                if (failDelete) throw new Error('SQLITE_BUSY');
                return run.run();
            } };
        } });
        let role = 'member', failLog = false, tapId = 0, appendDuringLog = '', ambiguousLog = false, refuseLogEdit = false;
        await withBotApi(async (method, params) => {
            trace.push({ method, params });
            if (method === 'getChatMember') return { status: role };
            if (method === 'sendDocument' && failLog) throw new BotApiError('Cannot attach log', 403);
            if (method === 'sendDocument' && ambiguousLog) return {};
            if (method === 'sendDocument' && appendDuringLog) await db.run(
                'UPDATE runtime_journal SET content=substr(content||:suffix,-64000) WHERE chat_id=:chat',
                { ':chat': params.chat_id, ':suffix': appendDuringLog });
            if (method === 'editMessageMedia') {
                if (params.media.media.filename === 'log.txt') {
                    if (ambiguousLog) return {};
                    if (refuseLogEdit) throw new BotApiError("message can't be edited", 400);
                    return { message_id: params.message_id };
                }
                assert.match(await log(1), /gedcom\.read\.indi[\s\S]+gedcom\.read\.chil[\s\S]+gedcom\.read\.fam[\s\S]+gedcom\.built from=0 cursor=\d+[\s\S]+gedcom\.upload bytes=\d+\n$/);
                exportSeen = true;
                return { message_id: params.message_id };
            }
            return { message_id: method.startsWith('editMessage') ? params.message_id : 100 + trace.length };
        }, async () => {
            const tap = (data, messageId = 35, author = from, target = chat, extra) => deliver(callback, 'callback_query', {
                id: `delete${++tapId}`, from: author, data, message: { chat: target, message_id: messageId, message_thread_id: 42,
                    caption: 'Existing caption', document: { file_id: 'existing' }, ...extra },
            });
            const toast = () => trace.findLast(row => row.method === 'answerCallbackQuery').params.text;
            const prompt = async (target = chat, author = from) => {
                const start = trace.length;
                await tap('tree:delete', 35, author, target);
                const offset = trace.findIndex((row, i) => i >= start && (row.method === 'sendDocument' || row.method === 'sendMessage' && failLog)
                    && (!failLog || row.method === 'sendMessage'));
                assert.ok(offset >= start);
                assert.equal(trace[offset].params.message_thread_id, 42);
                return { id: 101 + offset, ...trace[offset].params };
            };
            const buttons = panel => panel.reply_markup.inline_keyboard[0].map(button => button.callback_data);
            await command(tree);
            await command('/gedcom');
            assert.ok(exportSeen);
            assert.match(await log(1), /gedcom\.sent/);
            failRead = true;
            await command('/gedcom');
            failRead = false;
            assert.match(await log(1), /ERROR gedcom\.read\.indi: SQLITE_FULL/);
            assert.doesNotMatch(await log(1), /gedcom\.sent/);
            expireBuild = true;
            try { await command('/gedcom'); }
            finally { expireBuild = false; Date.now = clock; }
            assert.match(await log(1), /ERROR gedcom\.read\.chil: timeout/);
            assert.doesNotMatch(await log(1), /SQLITE_FULL/);
            const failure = trace.at(-1).params;
            assert.match(failure.text, /Не удалось продолжить выгрузку GEDCOM за 9 секунд/);
            assert.deepEqual(failure.entities, [{ type: 'bot_command', offset: failure.text.indexOf('/gedcom'), length: 7 }]);
            assert.equal(await db.$count(gedExportPart), 0);
            failEnqueue = true;
            try { await command('/gedcom'); } finally { failEnqueue = false; }
            assert.equal(await activeGates(), 1, 'A lost queue response does not revoke the queued GEDCOM export');
            const beforeWatchdog = trace.length;
            Date.now = () => clock() + 61000;
            try { await (await load('tasks/treeWatchdog.js'))({}, { task: { name: 'treeWatchdog' } }); }
            finally { Date.now = clock; }
            assert.equal(await activeGates(), 0);
            const notice = trace.slice(beforeWatchdog).find(call => call.method === 'sendMessage');
            assert.match(notice?.params.text, /Выгрузка прервана/);
            for (const old of ['del', 'del:yes', 'del:no', 'del:yes:1234567890abcdef12345678']) {
                const start = trace.length;
                await tap(old);
                assert.equal(toast(), 'Устарело');
                assert.deepEqual(trace.slice(start).at(-1), { method: 'editMessageReplyMarkup', params: {
                    chat_id: chat.id, message_id: 35, reply_markup: { inline_keyboard: [] },
                } });
            }
            assert.equal(await db.$count(indi), 3);
            const cancelled = await prompt();
            assert.equal(cancelled.document.filename, 'log.txt');
            assert.match(new TextDecoder().decode(cancelled.document.bytes), /Выгрузка|watchdog|callback_query\.end/);
            assert.equal(await log(1), '', 'Confirmed log upload consumes its snapshot and does not append itself');
            assert.match(cancelled.caption, /^Древо чата: таблица \| полей \| строк \| байт\nindi \| 20 \| 3 \| \d+\nfam \| 13 \| \d+ \| \d+\nchil \| 5 \| \d+ \| \d+\nedges \| 7 \| \d+ \| \d+\nУдалить всё древо чата\?$/);
            assert.deepEqual(cancelled.reply_markup.inline_keyboard[0].map(button => button.text), ['Да', 'Нет']);
            const [cancelYes, no] = buttons(cancelled);
            await tap(cancelYes, cancelled.id + 1);
            assert.match(toast(), /устарел/);
            await tap(cancelYes, cancelled.id, { ...from, id: 2 });
            assert.match(toast(), /устарел/);
            await tap(cancelYes, cancelled.id, from, { ...chat, id: 2 });
            assert.match(toast(), /устарел/);
            await tap(no, cancelled.id);
            assert.equal(toast(), 'Удаление отменено');
            assert.equal(trace.at(-1).method, 'editMessageReplyMarkup');
            await tap(cancelYes, cancelled.id);
            assert.match(toast(), /устарел/);
            assert.equal(await db.$count(indi), 3);

            const expiring = await prompt();
            Date.now = () => clock() + 3600001;
            try { await tap(buttons(expiring)[0], expiring.id); }
            finally { Date.now = clock; }
            assert.match(toast(), /устарел/);
            const fail = await prompt();
            failDelete = true;
            await tap(buttons(fail)[0], fail.id);
            assert.match(await log(1), /ERROR delete\.clear\.indi: SQLITE_BUSY/);
            assert.match(trace.at(-1).params.text, /Подробности: \/ → 🗑️/);
            failDelete = false;
            await tap(buttons(fail)[0], fail.id);
            assert.match(toast(), /устарел/);
            assert.equal(await db.$count(indi), 3);

            await command('/trim1');
            const other = { id: -1, type: 'supergroup' };
            await post({ chat: other, text: tree });
            const before = trace.length;
            await tap('tree:delete', 35, from, other);
            role = 'administrator';
            await tap('tree:delete', 35, from, other);
            assert.equal(toast(), '🗑️ Только владелец чата');
            assert.ok(!trace.slice(before).some(row => row.method === 'sendDocument'));
            role = 'creator';
            const groupPreview = await prompt(other);
            role = 'administrator';
            await tap(buttons(groupPreview)[0], groupPreview.id, from, other);
            assert.equal(toast(), 'Только владелец чата');
            assert.equal(await db.$count(indi, eq(indi.chatId, other.id)), 3);
            role = 'member';

            const panel = await prompt();
            const [yes] = buttons(panel);
            await db.insert(gedExportJob).values({ key: 'read:1:another-export', progress: '{}', expires: Date.now() + 60000 }).run();
            await tap(yes, panel.id);
            assert.match(toast(), /Древо чата занято/);
            await db.delete(gedExportJob).where(eq(gedExportJob.key, 'read:1:another-export')).run();
            const filesBefore = trace.filter(row => row.method === 'sendDocument').length;
            await tap(yes, panel.id);
            assert.match(await log(1), /delete\.clear\.done[\s\S]+delete\.report[\s\S]+delete\.done/);
            assert.match(new TextDecoder().decode(panel.document.bytes), /SQLITE_BUSY/, 'Downloaded log includes preceding failure');
            assert.doesNotMatch(await log(1), /SQLITE_BUSY/, 'Downloaded failure is no longer in the database');
            assert.equal(await db.$count(indi, eq(indi.chatId, chat.id)), 0);
            assert.equal(await db.$count(indi, eq(indi.chatId, other.id)), 3);
            assert.equal(await db.$count(settings, eq(settings.chatId, chat.id)), 1);
            assert.equal(trace.filter(row => row.method === 'sendDocument').length, filesBefore, 'Delete makes no backup');
            await tap(yes, panel.id);
            assert.match(toast(), /устарел/);
            appendDuringLog = 'concurrent entry\n';
            const empty = await prompt();
            appendDuringLog = '';
            assert.equal(await log(1), 'concurrent entry\n', 'Only the confirmed snapshot is removed');
            assert.equal(empty.caption, 'Древо чата: таблица | полей | строк | байт\nindi | 20 | 0 | 0\nfam | 13 | 0 | 0\nchil | 5 | 0 | 0\nedges | 7 | 0 | 0\nДрево чата пусто.');
            assert.deepEqual(empty.reply_markup.inline_keyboard, []);
            const fileCount = trace.filter(row => row.method === 'sendDocument').length;
            await command('/log');
            assert.equal(trace.filter(row => row.method === 'sendDocument').length, fileCount);
            await command(tree);
            appendDuringLog = 'x'.repeat(64000);
            await prompt();
            assert.equal(await log(1), appendDuringLog, 'Truncation during upload must not clear newer entries');
            appendDuringLog = '';
            await prompt();
            await command('/');
            ambiguousLog = true;
            const beforeAmbiguous = await log(1);
            await tap('tree:delete');
            ambiguousLog = false;
            assert.ok((await log(1)).startsWith(beforeAmbiguous), 'An unconfirmed response must not discard the journal');
            failLog = true;
            const beforeFailure = await log(1);
            const fallback = await prompt();
            failLog = false;
            assert.ok((await log(1)).startsWith(beforeFailure), 'A rejected upload must not discard the journal');
            assert.match(fallback.text, /Удалить всё древо чата\?[\s\S]+Журнал не приложен/);
            await tap(buttons(fallback)[1], fallback.id);
            assert.equal(toast(), 'Удаление отменено');
            await post({ chat: other, text: '/rm gedcom' });
            assert.match(await log(-1), /delete\.command\.denied/);
            assert.equal(await db.$count(indi, eq(indi.chatId, chat.id)), 3);
            await command('/rm gedcom');
            assert.equal(await db.$count(indi, eq(indi.chatId, chat.id)), 0);
            assert.match(await log(1), /delete\.command\.clear\.done[\s\S]+delete\.command\.done/);
            assert.doesNotMatch(await log(1), /gedcom\.read|SQLITE_BUSY/);

            await command(tree);
            await command('/');
            const menu = trace.findLast(row => row.method === 'sendMessage');
            const slashMenu = { text: menu.params.text, document: undefined, reply_markup: menu.params.reply_markup };
            assert.deepEqual(slashMenu.reply_markup.inline_keyboard.map(row => row.length), [4, 4, 3, 3]);
            assert.match(slashMenu.text, /09:00 МСК/);
            const mark = { reply_markup: slashMenu.reply_markup };
            const beforeCalendar = trace.length;
            await tap('rel:orth:shown', 48, from, other, mark);
            await tap('rel:orth:shown', 48, { ...from, id: 2 }, chat, mark);
            assert.ok(trace.slice(beforeCalendar).filter(row => row.method === 'answerCallbackQuery').every(row => /только в личном чате/.test(row.params.text)));
            assert.ok(!trace.slice(beforeCalendar).some(row => /^(?:editMessage|sendMessage)/.test(row.method)));
            await tap('rel:orth', 48, from, chat, slashMenu);
            assert.equal(toast(), '☦️ Православный календарь');
            const calendar = trace.at(-1).params;
            assert.equal(calendar.message_id, 48);
            assert.match(calendar.text, /^☦️ Православные дни/);
            assert.equal(JSON.parse((await db.select().from(settings).where(eq(settings.chatId, chat.id)).get()).config).orth, undefined);
            await tap('rel:orth:shown', 48, from, chat, { ...slashMenu, text: calendar.text, reply_markup: calendar.reply_markup });
            assert.equal(toast(), '☦️🔕 Подписка включена');
            assert.equal(JSON.parse((await db.select().from(settings).where(eq(settings.chatId, chat.id)).get()).config).orth, true);

            const beforeLostLog = trace.length;
            ambiguousLog = true;
            await tap('tree:delete', 50, from, chat, slashMenu);
            ambiguousLog = false;
            assert.ok(!trace.slice(beforeLostLog).some(row => /^send(?:Message|Document)$/.test(row.method)));
            assert.ok((await log(1)).length > 0);
            const rejectedBinding = trace.findLast(row => row.method === 'editMessageMedia').params.reply_markup;
            await tap(rejectedBinding.inline_keyboard[0][0].callback_data, 50);
            assert.match(toast(), /устарел/);

            const beforeOrigin = trace.length;
            await tap('tree:delete', 51, from, chat, slashMenu);
            const result = trace.findLast(row => row.method === 'editMessageMedia').params;
            assert.equal(result.message_id, 51);
            assert.equal(result.media.media.filename, 'log.txt');
            assert.equal(await log(1), '');
            await tap(result.reply_markup.inline_keyboard[0][1].callback_data, 51);
            assert.match(trace.at(-1).params.caption, /Удаление отменено/);
            assert.equal(trace.at(-1).params.message_id, 51);
            await tap('tree:delete', 52, from, chat, slashMenu);
            const confirmation = trace.findLast(row => row.method === 'editMessageMedia').params.reply_markup.inline_keyboard[0][0].callback_data;
            await tap(confirmation, 52);
            assert.match(trace.at(-1).params.caption, /Древо чата удалено/);
            assert.equal(await db.$count(indi, eq(indi.chatId, chat.id)), 0);
            assert.ok(!trace.slice(beforeOrigin).some(row => /^send(?:Message|Document)$/.test(row.method)));

            const beforeAlt = trace.length;
            refuseLogEdit = true;
            await tap('tree:delete', 53, from, chat, slashMenu);
            refuseLogEdit = false;
            const alt = trace.slice(beforeAlt).find(row => row.method === 'sendDocument');
            assert.equal(alt.params.message_thread_id, 42);
            assert.equal(alt.params.document.filename, 'log.txt');
        });
    } else if (watchdog) {
        const tick = await load('tasks/treeWatchdog.js');
        const { importTaskState, indi, fam, chil, edges, settings, gedExportPart } = await import(new URL('schema.js', bundle));
        const { eq } = await import('./sdk-mock/db.js');
        const clock = Date.now;
        let now = clock(), nextId = 500, failClear = false, emptyFirst = false, failNotice = false;
        const requests = [], thread = 42;
        Date.now = () => now;
        const chatOf = id => ({ id, type: 'private' });
        const rowOf = chatId => db.select().from(importTaskState).where(eq(importTaskState.chatId, chatId)).get();
        const people = async chatId => (await db.select().from(indi).where(eq(indi.chatId, chatId)).all()).map(person => person.name);
        const notices = chatId => requests.filter(([method, p]) => method === 'sendMessage' && p.chat_id === chatId && p.text.startsWith('Импорт прерван'));
        const tap = (id, panel, data) => deliver(callback, 'callback_query', { id: String(++nextId), from, data,
            message: { chat: chatOf(id), message_id: panel, message_thread_id: thread } }, false);
        const offer = async (id, fileId = 'ok') => {
            await post({ chat: chatOf(id), message_thread_id: thread, document: { file_id: fileId, file_name: 'watchdog.ged' } });
            const [, params, panel] = requests.findLast(([method, p]) => method === 'sendMessage' && p.chat_id === id && p.reply_markup?.inline_keyboard?.[0]?.[1]?.callback_data?.startsWith('doc:yes:'));
            await tap(id, panel, params.reply_markup.inline_keyboard[0][1].callback_data);
            return panel;
        };
        const seed = async (id, status, patch = {}, panelId = 200 + id) => {
            const state = { watchdog: 1, v: 3, attempt: 700 + id, step: 2, phase: 'prepare', threadId: thread, messageId: panelId,
                deadline: now - 1, text: 'Импорт прерван. Прежнее древо сохранено.', ...patch };
            await db.insert(importTaskState).values({ chatId: id, panelId, status, fromId: from.id, progress: JSON.stringify(state) }).run();
            return state;
        };
        const originalRun = db.run.bind(db);
        let waiting, unhold, captured;
        db.run = async (query, args) => {
            if (query.startsWith('DELETE FROM indi WHERE') && args[':ownerChat'] === 5 && failClear) throw new Error('SQLITE_IOERR');
            if (query.startsWith('INSERT INTO indi ') && args[':ownerChat'] === 6 && waiting) {
                const signal = waiting;
                waiting = undefined;
                signal();
                await new Promise(resolve => { unhold = resolve; });
                const result = await originalRun(query, args);
                captured = result.rowsAffected;
                return result;
            }
            return originalRun(query, args);
        };
        try {
            await withBotApi(async (method, params) => {
                const id = params?.message_id ?? ++nextId;
                requests.push([method, params, id]);
                if (method === 'getFileContent') return new TextEncoder().encode(emptyFirst ? '# invalid' : gedTree);
                if (method === 'editMessageReplyMarkup' && params.message_id === 204) throw new BotApiError('message to edit not found', 400);
                if (method === 'sendMessage' && params.text?.startsWith('Импорт прерван') && failNotice) throw new Error('reply lost');
                if (method === 'getChatMember') return { status: 'creator' };
                if (method === 'deleteMessage') return true;
                return { message_id: id };
            }, async () => {
                for (let id = 1; id <= 8; id++) await db.insert(indi).values({ chatId: id, xref: 'old', name: 'Прежний' }).run();
                await db.insert(settings).values({ chatId: 3, config: '{"bell":false}' }).run();
                await db.insert(fam).values({ chatId: 3, xref: 'F1' }).run();
                await db.insert(chil).values({ chatId: 3, fam: 'F1', indi: 'old' }).run();
                await db.insert(edges).values({ chatId: 3, parent: 'old', child: 'X', who: 'p' }).run();
                await seed(1, 'queued', { deadline: now + 61000, notBefore: now + 1000 }); // Durable handoff; no enqueue.
                await seed(2, 'applying', { phase: 'clear', mutated: false });
                const changed = await seed(3, 'applying', { phase: 'write', mutated: true, backup: { messageId: 77 } });
                await db.insert(gedExportPart).values({ key: `output:3:203:${changed.attempt}`, kind: 'output', seq: 0, content: 'tmp', expires: now + 100000 }).run();
                await seed(4, 'applying', { phase: 'report', mutated: true });
                await seed(5, 'applying', { phase: 'clear', mutated: true, backup: { messageId: 91 } });
                await seed(7, 'applying', { watchdog: undefined, phase: 'clear', mutated: true });
                await seed(9, 'cleanup_pending', { outcome: 'failed' });
                failClear = true;
                await tick();
                assert.equal((await rowOf(1)).status, 'queued');
                assert.deepEqual(await people(2), ['Прежний']);
                assert.deepEqual(await people(3), []);
                for (const table of [fam, chil, edges]) assert.equal(await db.$count(table, eq(table.chatId, 3)), 0);
                assert.equal(await db.$count(gedExportPart), 0);
                assert.equal((await db.select().from(settings).where(eq(settings.chatId, 3)).get()).config, '{"bell":false}');
                assert.equal(notices(3)[0][1].text, 'Импорт прерван. Древо очищено. Загрузите исходный файл заново.');
                assert.deepEqual(notices(3)[0][1].reply_parameters, { message_id: 203, allow_sending_without_reply: true });
                assert.equal(notices(3)[0][1].message_thread_id, thread);
                assert.equal(notices(9).length, 1, 'Successful panel cleanup never replaces a watchdog notice');
                assert.deepEqual(notices(9)[0][1].reply_parameters, { message_id: 209, allow_sending_without_reply: true });
                assert.ok(!requests.some(([method, params]) => method === 'editMessageText' && params.message_id === 209));
                assert.ok(requests.some(([method, params]) => method === 'sendMessage' && params.chat_id === 4 && /Запись древа завершилась/.test(params.text)));
                assert.deepEqual(await people(4), ['Прежний']);
                assert.equal((await rowOf(5)).status, 'cleanup_pending');
                assert.deepEqual(await people(7), ['Прежний']);
                now += 61001;
                failNotice = true;
                await tick();
                failNotice = false;
                now += 60000;
                await tick();
                assert.equal(notices(1).length, 1, 'A possibly delivered notification is never replayed');
                assert.equal(notices(9).length, 1);
                assert.equal((await rowOf(5)).status, 'needs_replacement');
                assert.match(notices(5)[0][1].text, /очистку подтвердить не удалось/);
                await tap(5, 999, 'tree:delete');
                assert.ok(requests.some(([method, params]) => method === 'sendDocument' && params.chat_id === 5 && params.document.filename === 'log.txt'));
                failClear = false;
                emptyFirst = true;
                await offer(5, 'invalid');
                while (pendingTasks.length) await runTask(pendingTasks.shift());
                assert.equal((await rowOf(5)).status, 'needs_replacement');
                assert.deepEqual(await people(5), ['Прежний']);
                emptyFirst = false;
                await offer(5);
                const last = requests.length;
                while (pendingTasks.length) await runTask(pendingTasks.shift());
                assert.equal((await rowOf(5)).status, 'done');
                assert.deepEqual(await people(5), ['Галина']);
                assert.ok(!requests.slice(last).some(([, p]) => p?.media?.media?.filename === 'Прежнее древо чата.ged'));

                await offer(6);
                while (JSON.parse((await rowOf(6)).progress).phase !== 'write') await runTask(pendingTasks.shift());
                const blocked = new Promise(resolve => { waiting = resolve; });
                const late = runTask(pendingTasks.shift());
                await blocked;
                // No catch/finally from the interrupted isolate has run, and the SQL is still in flight.
                now += 18001;
                await tick();
                assert.equal((await rowOf(6)).status, 'failed');
                unhold();
                await late;
                assert.equal(captured, 0);
                assert.deepEqual(await people(6), []);
                assert.deepEqual(await people(8), ['Прежний']);
                now += 86400001;
                await tick();
                assert.equal(await rowOf(6), null);
                assert.equal((await rowOf(7)).status, 'applying', 'Unversioned records are never swept');
            });
        } finally { Date.now = clock; }
        console.log('import-watchdog-ok');
    } else if (batches) {
        const { indi, fam, chil, edges, runtimeJournal, importTaskPart, importTaskState } = await import(new URL('schema.js', bundle));
        const { eq } = await import('./sdk-mock/db.js');
        const tables = [indi, fam, chil, edges];
        const nameAt = i => 'Person ' + i.toString(26).replace(/./g, digit => String.fromCharCode(65 + Number.parseInt(digit, 26)));
        const large = '-Родитель 1920-01-01\n' + Array.from({ length: 5256 }, (_, i) => `--${nameAt(i)} 1970-01-01\n`).join('');
        let inputText, panel, measuring = false, expectDirectBatches = false, reads = 0;
        let interrupted = [], forced = new Set(), restoreClock = () => {};
        const largest = new Map();
        const writes = new Map(), labels = new Map([[indi, 'persons'], [fam, 'families'], [chil, 'children'], [edges, 'edges']]);
        const select = db.select.bind(db);
        const update = db.update.bind(db);
        const exhaustBudget = () => {
            const realNow = Date.now;
            Date.now = () => realNow() + 9001;
            restoreClock = () => { Date.now = realNow; };
        };
        let interruptedUpdate = false;
        let familyUpdates = 0;
        let lastIntent, savedBatches = 0;
        db.update = table => {
            const query = update(table);
            if (measuring && table === importTaskState) return { set: fields => ({ where(...conditions) {
                const stmt = query.set(fields).where(...conditions);
                return { async run() {
                    const result = await stmt.run();
                    const pending = JSON.parse(fields.progress ?? '{}').pending;
                    if (result.rowsAffected === 1 && pending?.kind === 'batch') lastIntent = pending;
                    return result;
                } };
            } }) };
            return query;
        };
        const run = db.run.bind(db);
        const durableSteps = [];
        db.run = async (query, params) => {
            const result = await run(query, params);
            if (measuring && query.startsWith('INSERT INTO runtime_journal')) durableSteps.push(params[':text']);
            const name = /^(?:INSERT INTO|UPDATE) (indi|fam|chil|edges)\b/.exec(query)?.[1];
            const table = tables.find(table => table.__name === name);
            if (!table) return result;
            if (query.startsWith('UPDATE')) {
                if (expectDirectBatches && table === fam) familyUpdates++;
                if (expectDirectBatches && !interruptedUpdate && [indi, chil].includes(table)) {
                    interruptedUpdate = true;
                    exhaustBudget();
                }
                return result;
            }
            assert.match(query, /EXISTS \(SELECT 1 FROM import_task_state/);
            const values = Object.entries(params).filter(([key]) => key.startsWith(':v'));
            const size = values.filter(([key]) => key.endsWith('_0')).length;
            if (expectDirectBatches) {
                assert.ok(size <= 100 && values.length <= 900);
                assert.ok(new TextEncoder().encode(JSON.stringify(values.map(([, value]) => value))).length <= 480 * 1024);
                largest.set(table, Math.max(largest.get(table) ?? 0, size));
                if (!forced.has(table)) { forced.add(table); exhaustBudget(); interrupted.push(table); }
            }
            if (measuring) {
                const label = labels.get(table);
                const { number, count } = writes.get(label) ?? { number: 0, count: 0 };
                assert.equal(lastIntent?.identities.length, size, 'Save the batch identities before each insert');
                lastIntent = null;
                savedBatches++;
                writes.set(label, { number: number + 1, count: count + size });
            }
            return result;
        };
        db.select = (...args) => {
            const query = select(...args);
            return { from(table) { if (measuring && tables.includes(table)) reads++; return query.from(table); } };
        };
        await withBotApi(async (method, params) => {
            if (method === 'getFileContent') return new TextEncoder().encode(inputText);
            if (method === 'deleteMessage') return true;
            if (method === 'getChatMember') return { status: 'member' };
            if (measuring && method === 'editMessageText' && params.text.startsWith('✅ древо:'))
                assert.match(durableSteps.at(-1), /import\.report/);
            const row = { method, params, messageId: params.message_id ?? trace.length + 101 };
            trace.push(row);
            if (method === 'sendMessage' && params.reply_markup?.inline_keyboard?.[0]?.[1]?.callback_data?.startsWith('doc:')) panel = row;
            return { message_id: row.messageId };
        }, async () => {
            const snapshot = id => Promise.all(tables.map(async table => (await db.select().from(table).where(eq(table.chatId, id)).all())
                .map(({ id, chatId, ...row }) => Object.fromEntries(Object.entries(row).filter(([key, v]) => v != null && !(key === 'adopted' && !v))))));
            const importFile = async (format, text, id, oldVersion = false, name = 'tree.' + format) => {
                inputText = text;
                const target = { id, type: 'private' };
                await post({ chat: target, document: { file_id: 'fixture', file_name: name } });
                forced = new Set();
                interrupted = [];
                interruptedUpdate = false;
                expectDirectBatches = true;
                try {
                    await deliver(callback, 'callback_query', { id: 'tap', from, data: panel.params.reply_markup.inline_keyboard[0][1].callback_data,
                        message: { chat: target, message_id: panel.messageId } }, false);
                    if (oldVersion) {
                        const job = await select().from(importTaskState).where(eq(importTaskState.chatId, id)).get();
                        await update(importTaskState).set({ progress: JSON.stringify({ ...JSON.parse(job.progress), v: 2 }) })
                            .where(eq(importTaskState.chatId, id)).run();
                    }
                    while (pendingTasks.length) {
                        try { await runTask(pendingTasks.shift()); } finally { restoreClock(); }
                    }
                    assert.deepEqual(interrupted, tables);
                    if (format === 'ged') assert.ok(interruptedUpdate);
                } finally { expectDirectBatches = false; }
            };
            for (const [i, [format, text]] of importFixtures.entries()) {
                await post({ chat: { id: i + 10, type: 'private' }, text });
                await importFile(format, text, i + 20);
                assert.deepEqual(await snapshot(i + 20), await snapshot(i + 10));
                await post({ chat: { id: i + 40, type: 'private' }, text: '/trim1' });
                await importFile(format, text, i + 40);
            }
            assert.equal(familyUpdates, 0, 'New families must not be updated after their insert');
            assert.equal(largest.get(fam), 2, 'Consecutive new marriages share an insert');
            await importFile('gedcom', repeatedWeddings, 35, true);
            assert.equal(familyUpdates, 2, 'Version 2 preserves INSERT + UPDATE and its cursor');
            assert.deepEqual(await snapshot(35), await snapshot(22));
            // Exercise both limits without duplicating the large legacy fixture's I/O.
            const medium = '-Родитель 1920-01-01\n' + Array.from({ length: 201 }, (_, i) => `--${nameAt(i)} 1970-01-01\n`).join('');
            await importFile('gedcom', medium, 34);
            const direct = await snapshot(34);
            assert.deepEqual(direct.map(rows => rows.length), [202, 1, 201, 201]);
            assert.equal(largest.get(indi), 47);
            assert.equal(largest.get(chil), 100);
            assert.equal(largest.get(edges), 100);
            await db.insert(runtimeJournal).values({ chatId: 30, content: 'ДО ИМПОРТА' }).run();
            await db.insert(runtimeJournal).values({ chatId: 31, content: 'Соседний чат' }).run();
            measuring = true;
            await importFile('gedcom', large, 30);
            measuring = false;
            const [people, families, children, links] = await snapshot(30);
            assert.equal(people.length, 5257);
            assert.equal(people.at(-1).name, nameAt(5255));
            assert.equal(families.length, 1);
            assert.equal(children.length, 5256);
            assert.equal(links.length, 5256);
            // The guarded SQL mirror makes extra continuations possible on a loaded host.
            assert.ok(reads < 150, `Expected bounded table reads, got ${reads}`);
            const totalBatches = [...writes.values()].reduce((sum, batch) => sum + batch.number, 0);
            assert.ok(totalBatches < 400);
            assert.equal(savedBatches, totalBatches);
            const doneSteps = ['import.write.done', 'import.report', 'import.done'];
            const positions = doneSteps.map(step => durableSteps.findIndex(text => text.includes(`ms ${step}\n`) || text.includes(`ms ${step} `)));
            assert.ok(positions[0] >= 0 && positions[0] < positions[1] && positions[1] < positions[2]);
            assert.ok(!trace.some(row => row.params.document?.filename === 'log.txt' || row.params.text?.includes('import.clear')));
            assert.ok(!trace.some(row => /import\.(?:prepare\.|apply\.(?:persons|estimated|families|children|edges|adoptions)\b)/.test(row.params.text ?? '')));
            assert.ok(!trace.some(row => row.method === 'editMessageText' && /\n\.{1,3}$/.test(row.params.text ?? '')));
            assert.ok(!trace.some(row => row.params.text?.startsWith('Импорт +')));
            const diagnostics = (id, type = 'private') => deliver(callback, 'callback_query', { id: `stats-${id}`, from,
                data: 'tree:delete', message: { chat: { id, type }, message_id: 200 } });
            await diagnostics(30);
            const { document, caption } = trace.at(-1).params;
            assert.equal(document.filename, 'log.txt');
            assert.match(caption, /indi \| 20 \| 5257 \| \d+/);
            assert.doesNotMatch(caption, /ged_drops|runtime_journal/);
            const content = new TextDecoder().decode(document.bytes);
            const newImportLog = await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, 20)).get();
            assert.match(newImportLog.content, /callback_query\.start[\s\S]+import\.confirmed[\s\S]+import\.task\.start/);
            assert.doesNotMatch(newImportLog.content, /message\.start|import\.pending\.ready/);
            assert.match(newImportLog.content, /phase=prepare[\s\S]+phase=backup[\s\S]+phase=clear[\s\S]+phase=write[\s\S]+import\.report/);
            assert.doesNotMatch(newImportLog.content, /import\.apply\.chart/);
            assert.match(content, /import\.write\.indi cursor=47 rows=47/);
            assert.match(content, /import\.done\n/);
            assert.match(content, /import\.write\.done[\s\S]+import\.report[\s\S]+import\.done/);
            assert.doesNotMatch(content, /Родитель|Person |ДО ИМПОРТА|Соседний чат/);
            await diagnostics(31);
            assert.equal(new TextDecoder().decode(trace.at(-1).params.document.bytes), 'Соседний чат');
            await diagnostics(1);
            assert.equal(new TextDecoder().decode(trace.at(-1).params.document.bytes), 'Журнала пока нет.\n');
            assert.match(trace.at(-1).params.caption, /indi \| 20 \| 0 \| 0/);
            await diagnostics(-30, 'supergroup');
            assert.match(trace.at(-1).params.text, /Только владелец чата/);
            await db.update(runtimeJournal).set({ content: 'OUTDATED' + 'x'.repeat(63993) }).where(eq(runtimeJournal.chatId, 31)).run();
            await post({ chat: { id: 31, type: 'private' }, text: '/' });
            const retained = await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, 31)).get();
            assert.equal(retained.content.length, 64000);
            assert.doesNotMatch(retained.content, /OUTDATED/);
            assert.match(retained.content, /message\.end ok/);
        });
    } else if (panels) {
        const longText = `${tree}\n${('# проверка ' + 'x'.repeat(80) + '\r\n').repeat(24000)}-Хвост 1985-01-01\r\n`;
        const large = new TextEncoder().encode(longText);
        let mode, pendingRace;
        const { gedImportPanel, indi, importTaskState, runtimeJournal } = await import(new URL('schema.js', bundle));
        const { eq } = await import('./sdk-mock/db.js');
        const insert = db.insert.bind(db);
        db.insert = table => {
            const query = insert(table);
            if (table === gedImportPanel) {
                const values = query.values;
                query.values = row => {
                    assert.deepEqual(Object.keys(row).sort(), ['chatId', 'fileId', 'fileName', 'fromId', 'panelId', 'sourceId']);
                    const statement = values(row);
                    const run = statement.run;
                    statement.run = async () => {
                        if (mode === 'no-write') throw new Error('SQLITE_FULL');
                        return run();
                    };
                    return statement;
                };
            }
            return query;
        };
        let restoreClock = () => {};
        const runSql = db.run.bind(db);
        db.run = async (query, args) => {
            if (!query.startsWith('INSERT INTO indi ') || !query.includes('FROM import_task_state')) return runSql(query, args);
            if (mode === 'no-apply') throw new Error('SQLITE_FULL');
            const result = await runSql(query, args);
            if (mode === 'committed-without-reply') throw new Error('SQLITE_IOERR');
            if (mode === 'stop-write') await pendingRace();
            if (mode === 'yield-write') {
                const realNow = Date.now;
                Date.now = () => realNow() + 9001;
                restoreClock = () => { Date.now = realNow; };
                mode = undefined;
            }
            return result;
        };
        const doc = { file_id: 'large', file_name: 'probe.gedcom' };
        let reserveWait = false;
        await withBotApi(async (method, params) => {
            if (method === 'getFileContent') {
                const saved = await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, chat.id)).get();
                assert.match(saved.content, /import\.task\.queued[\s\S]+import\.task\.start[\s\S]+import\.download\.start/);
                trace.push({ method, fileId: params });
                if (mode === 'no-read') throw new BotApiError('private file_id', 503);
                if (mode === 'invalid') return new TextEncoder().encode('# empty');
                if (mode === 'race') { mode = undefined; await pendingRace(); }
                if (mode === 'stop-reading') await pendingRace();
                return large;
            }
            const messageId = params.message_id ?? trace.length + 101;
            trace.push({ method, messageId, text: params.text, markup: params.reply_markup, filename: (params.document ?? params.media?.media)?.filename, thread: params.message_thread_id });
            if (mode === 'no-dots' && params.text === '🧬 Идёт замена древа ⏳.') throw new BotApiError('Too many requests', 429);
            if (mode === 'no-send' && params.reply_markup?.inline_keyboard?.[0]?.[1]?.callback_data?.startsWith('doc:'))
                throw new BotApiError('Cannot send panel', 403);
            if (method === 'deleteMessage') {
                if (mode === 'no-delete') throw new BotApiError('Cannot delete panel', 403);
                return true;
            }
            if (params.media?.media?.filename === 'Прежнее древо чата.ged') {
                const saved = await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, chat.id)).get();
                assert.match(saved.content, /gedcom\.snapshot[\s\S]+gedcom\.build[\s\S]+gedcom\.built[\s\S]+gedcom\.upload/);
                if (mode === 'no-backup') throw new BotApiError('Backup unavailable', 403);
                if (mode === 'stop-backup') await pendingRace();
                if (mode === 'slow-backup') {
                    const clock = Date.now;
                    Date.now = () => clock() + 5200;
                    restoreClock = () => { Date.now = clock; };
                    reserveWait = true;
                }
            }
            assert.ok(!params.text?.includes('Резерв прежнего древа (текстом)'), 'Do not fall back to a text backup');
            return { message_id: messageId };
        }, async () => {
            await command('Прежний 1940-01-01');
            const people = async () => (await db.select().from(indi).where(eq(indi.chatId, chat.id)).all()).map(row => row.name).sort();
            const pending = () => db.select().from(gedImportPanel).where(eq(gedImportPanel.chatId, chat.id)).get();
            const tap = (panel, yes = 1, drain = true) => deliver(callback, 'callback_query', { id: 'test', from, data: panel.markup.inline_keyboard[0][yes].callback_data,
                message: { chat, message_id: panel.messageId, message_thread_id: 42 } }, drain);
            const stop = notice => tap(notice, 0, false);
            const offer = async () => {
                const start = trace.length;
                const previous = await people();
                await post({ document: doc });
                assert.deepEqual(await people(), previous, 'The upload must not touch the tree');
                const messages = trace.slice(start);
                assert.ok(!messages.some(row => row.method === 'getFileContent' || row.filename === 'Прежнее древо чата.ged'));
                const prompt = messages.find(row => row.markup?.inline_keyboard?.[0]?.[1]?.callback_data?.startsWith('doc:'));
                assert.deepEqual(prompt.markup.inline_keyboard[0].map(button => button.text), ['Нет', 'Да']);
                assert.match(prompt.text, /^📄 Файл probe\.gedcom\. Заменить/);
                return prompt;
            };
            mode = 'no-write';
            await offer();
            assert.equal(await pending(), null);
            let panel;
            await deliver(callback, 'callback_query', { id: 'old', from, data: 'ged:rep', message: { chat, message_id: 25 } });
            assert.match(trace.at(-1).text, /Перешлите файл/);
            const before = trace.filter(row => row.method === 'getFileContent').length;
            mode = undefined;
            const first = await offer();
            failEnqueue = true;
            await tap(first, 1, false);
            assert.match(trace.at(-1).text, /Не удалось поставить импорт в очередь/);
            assert.equal(pendingTasks.length, 0);
            assert.equal(await pending(), null);
            failEnqueue = false;
            await tap(first, 1, false);
            assert.equal(pendingTasks.length, 0);
            const retry = await offer();
            await tap(retry, 1, false);
            assert.deepEqual(await people(), ['Прежний']);
            assert.equal(trace.filter(row => row.method === 'getFileContent').length, before);
            assert.equal(pendingTasks.length, 1);
            assert.equal(trace.at(-1).text, '🧬 Идёт замена древа ⏳');
            assert.equal(trace.at(-1).messageId, retry.messageId);
            mode = 'no-send';
            await offer();
            assert.equal((await pending()).panelId, retry.messageId);
            mode = 'no-delete';
            const second = await offer();
            mode = undefined;
            panel = await offer();
            await runTask(pendingTasks.shift());
            for (const stale of [first, second]) await tap(stale);
            await tap(panel, 0);
            assert.equal(trace.filter(row => row.method === 'getFileContent').length, before);
            assert.equal(await pending(), null);

            panel = await offer();
            await tap(panel, 1, false);
            const cancelled = trace.at(-1);
            await stop(cancelled);
            await runTask(pendingTasks.shift());
            assert.equal(trace.filter(row => row.method === 'getFileContent').length, before);
            assert.deepEqual(await people(), ['Прежний']);

            panel = await offer();
            await tap(panel, 1, false);
            const stoppedDuringRead = trace.at(-1);
            await stop(cancelled);
            assert.equal(trace.at(-1).text, '❌ Кнопка недоступна');
            mode = 'stop-reading';
            pendingRace = () => stop(stoppedDuringRead);
            await runTask(pendingTasks.shift());
            assert.equal(await pending(), null);
            assert.deepEqual(await people(), ['Прежний']);

            mode = 'stop-backup';
            panel = await offer();
            await tap(panel, 1, false);
            const stoppedDuringBackup = trace.at(-1);
            pendingRace = () => stop(stoppedDuringBackup);
            await runTask(pendingTasks.shift());
            await runTask(pendingTasks.shift());
            await runTask(pendingTasks.shift());
            await runTask(pendingTasks.shift());
            assert.equal(await pending(), null);
            assert.deepEqual(await people(), ['Прежний']);

            mode = 'no-dots';
            panel = await offer();
            await tap(panel);
            assert.deepEqual(await people(), ['Анна', 'Борис', 'Вера', 'Хвост']);
            const quietPanel = trace.filter(row => row.messageId === panel.messageId);
            assert.equal(quietPanel.filter(row => /^🧬 Идёт замена древа ⏳\./.test(row.text ?? '')).length, 1);
            assert.ok(quietPanel.some(row => row.text?.startsWith('✅ древо:')));
            mode = undefined;
            await command('/rm gedcom');
            await command('Прежний 1940-01-01');

            mode = 'slow-backup';
            panel = await offer();
            await tap(panel, 1, false);
            await runTask(pendingTasks.shift());
            const startBackup = trace.length;
            try { for (let i = 0; i < 3; i++) await runTask(pendingTasks.shift()); } finally { restoreClock(); }
            assert.ok(reserveWait && trace.slice(startBackup).some(row => row.messageId === panel.messageId
                && row.text === '🧬 Идёт замена древа ⏳..'));
            mode = undefined;
            while (pendingTasks.length) await runTask(pendingTasks.shift());
            await command('/rm gedcom');
            await command('Прежний 1940-01-01');

            panel = await offer();
            await tap(panel, 1, false);
            const writeStop = trace.at(-1);
            for (let i = 0; i < 5; i++) await runTask(pendingTasks.shift());
            mode = 'stop-write';
            pendingRace = () => stop(writeStop);
            const afterStart = trace.length;
            await runTask(pendingTasks.shift());
            assert.equal(pendingTasks.length, 0);
            assert.ok(trace.slice(afterStart).some(row => row.text === '❌ Остановка импорта запрошена'));
            assert.match(trace.at(-1).text, /Древо очищено/);
            assert.deepEqual(await people(), []);
            assert.equal(await pending(), null);
            mode = undefined;
            for (const action of ['yes', 'no', 'resume']) {
                const data = writeStop.markup.inline_keyboard[0][0].callback_data.replace('job:stop:', `job:${action}:`);
                await deliver(callback, 'callback_query', { id: 'old-recovery', from, data,
                    message: { chat, message_id: panel.messageId, message_thread_id: 42 } }, false);
                assert.match(trace.at(-1).text, /Запрос устарел/);
            }
            assert.equal(pendingTasks.length, 0);
            await command('Прежний 1940-01-01');

            for (mode of ['no-read', 'invalid']) {
                panel = await offer();
                await tap(panel);
                assert.match(trace.at(-1).text, /Прежнее древо цело/);
                assert.equal(await pending(), null);
                assert.deepEqual(await people(), ['Прежний']);
            }
            mode = 'race';
            panel = await offer();
            let newest;
            pendingRace = async () => { newest = await offer(); };
            await tap(panel);
            assert.equal((await pending()).panelId, newest.messageId);
            assert.deepEqual(await people(), ['Прежний']);
            mode = undefined;
            panel = await offer();
            await tap(panel, 1, false);
            for (let i = 0; i < 5; i++) await runTask(pendingTasks.shift());
            const write = pendingTasks.shift();
            mode = 'yield-write';
            failEnqueue = true;
            try { await runTask(write); } finally { restoreClock(); failEnqueue = false; }
            await runTask(write); // An obsolete step cannot write again.
            const lost = await db.select().from(importTaskState).where(eq(importTaskState.chatId, chat.id)).get();
            if (lost.status === 'cleanup_pending') {
                const watchdog = await load('tasks/treeWatchdog.js');
                const clock = Date.now;
                Date.now = () => clock() + 35000;
                try { await watchdog(); } finally { Date.now = clock; }
            }
            assert.deepEqual(await people(), []);
            assert.equal(await pending(), null);
            await command('/rm gedcom');
            await command('Прежний 1940-01-01');
            panel = await offer();
            await tap(panel, 1, false);
            for (let i = 0; i < 5; i++) await runTask(pendingTasks.shift());
            mode = 'committed-without-reply';
            await assert.rejects(runTask(pendingTasks.shift()), /SQLITE_IOERR/);
            mode = undefined;
            assert.deepEqual(await people(), []);
            const lock = await db.select().from(importTaskState).where(eq(importTaskState.chatId, chat.id)).get();
            const progress = JSON.parse(lock.progress);
            assert.equal(lock.status, 'failed');
            assert.equal(progress.pending, null);
            assert.match(trace.at(-1).text, /Древо очищено/);
            assert.equal(trace.at(-1).messageId, panel.messageId);
            await command('Прежний 1940-01-01');
            for (mode of ['no-backup', 'success', 'no-apply']) {
                panel = await offer();
                const calls = trace.filter(row => row.method === 'getFileContent').length;
                if (mode === 'no-apply') await assert.rejects(tap(panel), /SQLITE_FULL/);
                else await tap(panel);
                if (mode !== 'no-backup') await tap(panel);
                assert.equal(trace.filter(row => row.method === 'getFileContent').length, calls + (mode === 'no-backup' ? 1 : 2));
                assert.equal(await pending(), null);
                const expected = mode === 'success' ? ['Анна', 'Борис', 'Вера', 'Хвост'] : mode === 'no-backup' ? ['Прежний'] : [];
                assert.deepEqual(await people(), expected);
            }
        });
    } else await withBotApi(async (method, params) => {
        const messageId = params.message_id ?? 101 + trace.length;
        if ((fileImport || errors) && method === 'getFileContent') {
            trace.push({ method, params });
            if (params === 'missing') throw new BotApiError('private file_id or token', 400);
            return new TextEncoder().encode(params === 'ged' ? gedTree : '\uFEFF' + tree);
        }
        assert.ok(['sendMessage', 'editMessageText', 'editMessageReplyMarkup'].includes(method)
            || (fileImport || errors || legacy) && ['sendDocument', 'answerCallbackQuery', 'deleteMessage', 'editMessageMedia'].includes(method), `Unexpected Bot API call: ${method}`);
        if (!errors && method !== 'answerCallbackQuery') assert.equal(params.chat_id, chat.id);
        trace.push({ method, params, messageId });
        return method === 'deleteMessage' ? true : { message_id: messageId };
    }, async () => {
        const tap = (prompt, id, user = from) => deliver(callback, 'callback_query', { id, from: user,
            data: prompt.params.reply_markup.inline_keyboard[0][1].callback_data,
            message: { chat: prompt.chat ?? chat, message_id: prompt.messageId,
                ...(prompt.params.message_thread_id ? { is_topic_message: true, message_thread_id: prompt.params.message_thread_id } : {}) } });
        if (errors) {
            const incoming = (chatId, file, size) => post({ chat: { id: chatId, type: 'supergroup' },
                is_topic_message: true, message_thread_id: 10 + chatId,
                document: { ...file, file_name: 'private name.ged', file_size: size } });
            await Promise.all([
                incoming(2, documents[0], 1900000),
                incoming(3, documents[2], 123),
                incoming(4, documents[2], 456),
            ]);
            const promptFor = id => {
                const prompt = trace.find(row => row.params.chat_id === id && row.params.reply_markup);
                return { ...prompt, chat: { id, type: 'supergroup' } };
            };
            await tap(promptFor(3), 'wrong-user', { id: 99 });
            assert.equal(trace.filter(row => row.method === 'getFileContent').length, 0);
            await Promise.all([tap(promptFor(3), 'fail-download-3'), tap(promptFor(4), 'fail-download-4')]);
            await deliver(callback, 'callback_query', { id: 'failed-callback', from, data: 'ged:rep', message: { chat, message_id: 25 } });
            await post({ document: { file_id: 'txt', file_name: 'ignored.txt' } });
            return;
        }
        if (dateless) {
            await command(gedWithDateless);
            await command('/Бездатный ~I42');
            return;
        }
        if (legacy) {
            const panel = { chat, message_id: 25 };
            await deliver(callback, 'callback_query', { id: 'legacy', from, data: 'ged:rep', message: panel });
            await deliver(callback, 'callback_query', { id: 'stale', from, data: 'ged:rep', message: panel });
            return;
        }
        for (const text of input) await command(text);
        if (!fileImport) return;
        for (const document of documents.slice(0, 2)) {
            await post({ document });
            const prompt = trace.at(-1);
            assert.ok(prompt.params.text.includes('Файл ' + document.file_name) && !prompt.params.text.startsWith('💥'), prompt.params.text);
            await tap(prompt, document.file_id);
            await command('/bell');
        }
        await post({ document: documents[2] });
        await tap(trace.at(-1), 'missing');
        assert.match(trace.findLast(row => row.method === 'editMessageText').params.text, /Не удалось скачать файл\. Прежнее древо цело/);
        await command('/bell');
    });
    console.log('TRACE ' + JSON.stringify(trace));
} else {
    test('EPUB DEFLATE slices form one raw stream, including incompressible bytes', async () => {
        const { default: { deflatePart } } = await import('../tgcloud/lib/epub-deflate.cjs');
        const random = i => createHash('sha256').update(String(i)).digest();
        const noisy = NodeBuffer.concat(Array.from({ length: 1024 }, (_, i) => random(i)));
        const inputs = [noisy, ...Array.from({ length: 256 }, (_, i) => noisy.subarray(i, i * 2 + 1)),
            NodeBuffer.alloc(32768, 65), noisy];
        const stream = NodeBuffer.concat([...inputs.map(deflatePart), NodeBuffer.from([1, 0, 0, 255, 255])]);
        assert.deepEqual(inflateRawSync(stream), NodeBuffer.concat(inputs));
    });

    test('built tgcloud relays focused HTML, EPUB and PDF export across durable tasks', t => {
        const dir = mkdtempSync(join(tmpdir(), 'lr-tgcloud-viewer-relay-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const out = execFileSync(process.execPath, ['dev/tgcloud-check.mjs', '--run-bundle', '--viewer-relay'], {
            cwd: repo, encoding: 'utf8', timeout: 240000, env: { ...process.env, LR_DEV_DB: join(dir, 'cloud.json') },
        });
        t.diagnostic(out.split('\n').find(line => line.startsWith('viewer-relay-ms ')));
    });

    test('built tgcloud returns jubilee cards for resolved events and preserves their controls', t => {
        const temp = mkdtempSync(join(tmpdir(), 'lr-tgcloud-jubilee-'));
        t.after(() => rmSync(temp, { recursive: true, force: true }));
        const out = execFileSync(process.execPath, ['dev/tgcloud-check.mjs', '--run-bundle', '--jubilee-cards'], {
            env: { ...process.env, LR_DEV_DB: join(temp, 'db.json') }, encoding: 'utf8', timeout: 30000,
        });
        assert.match(out, /jubilee-cards-ok/);
    });

    test('built tgcloud publishes unfocused slash menu exports on their source panel', () => {
        execFileSync(process.execPath, ['dev/tgcloud-check.mjs', '--run-bundle', '--export-origin'], {
            cwd: repo, encoding: 'utf8', timeout: 120000, env: { ...process.env, LR_DEV_DB: ':memory:' },
        });
    });

    test('built tgcloud retries and cancels individual export panels, preserving text and binary files', t => {
        const dir = mkdtempSync(join(tmpdir(), 'lr-tgcloud-export-files-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        execFileSync(process.execPath, ['dev/tgcloud-check.mjs', '--run-bundle', '--export-panels'], {
            cwd: repo, encoding: 'utf8', timeout: 35000, env: { ...process.env, LR_DEV_DB: join(dir, 'cloud.json') },
        });
    });

    test('built tgcloud exports and reserves a 5,000-person tree across background calls', t => {
        const dir = mkdtempSync(join(tmpdir(), 'lr-tgcloud-large-gedcom-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        execFileSync(process.execPath, ['dev/tgcloud-check.mjs', '--run-bundle', '--large-gedcom'], {
            cwd: repo, encoding: 'utf8', timeout: 120000, env: { ...process.env, LR_DEV_DB: join(dir, 'cloud.json') },
        });
    });

    test('built tgcloud traces GEDCOM and tree clearing, including /rm gedcom', t => {
        const dir = mkdtempSync(join(tmpdir(), 'lr-tgcloud-delete-gedcom-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        execFileSync(process.execPath, ['dev/tgcloud-check.mjs', '--run-bundle', '--delete-gedcom'], {
            cwd: repo, encoding: 'utf8', timeout: 30000, env: { ...process.env, LR_DEV_DB: join(dir, 'cloud.json') },
        });
    });
    test('built tgcloud opens the exact card of a person without a date', t => {
        const dir = mkdtempSync(join(tmpdir(), 'lr-tgcloud-dateless-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const out = execFileSync(process.execPath, ['dev/tgcloud-check.mjs', '--run-bundle', '--dateless'], {
            cwd: repo, encoding: 'utf8', timeout: 30000, env: { ...process.env, LR_DEV_DB: join(dir, 'cloud.json') },
        });
        const trace = JSON.parse(out.split('\n').find(line => line.startsWith('TRACE ')).slice(6));
        assert.equal(trace.at(-1).method, 'sendMessage');
        const { text, reply_markup: markup } = trace.at(-1).params;
        assert.ok(text.includes('Бездатный ~I42'), text);
        const buttons = markup.inline_keyboard.flat().map(button => button.text);
        assert.ok(buttons.includes('🔔'));
        assert.doesNotMatch(buttons.join(' '), /👀|🌙/u);
    });

    test('built tgcloud handles a text tree and bell like local TG and WB', t => {
        const dir = mkdtempSync(join(tmpdir(), 'lr-tgcloud-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const run = (args, options) => execFileSync(process.execPath, args,
            { cwd: repo, encoding: 'utf8', timeout: 30000, ...options });
        const out = run(['dev/tgcloud-check.mjs', '--run-bundle'], { env: { ...process.env, LR_DEV_DB: join(dir, 'cloud.json') } });
        const cloud = JSON.parse(out.split('\n').find(line => line.startsWith('TRACE ')).slice(6));

        function report(trace, loading = '🔔⏳.') {
            const changes = trace.filter(row => row.method === 'editMessageText').map(row => row.params.text);
            assert.equal(changes[0], 'Событий нет');
            const summary = trace.find(row => row.method === 'sendMessage' && /^✅ древо: персон 3\b/.test(row.params.text))?.params.text;
            assert.ok(summary, 'No three-person import confirmation');
            const list = changes.at(-1);
            assert.doesNotMatch(list, /🔔⏳/u);
            for (const person of names) assert.equal(list.split(person).length - 1, 1, person);
            assert.equal(trace.filter(row => row.method === 'sendMessage' && row.params.text === loading).length, 2);
            return { summary, list };
        }
        const expected = report(cloud);
        for (const platform of ['local', 'wb']) {
            const trace = join(dir, `${platform}.jsonl`);
            const output = run(['dev/repl.mjs', `--${platform}`, '--private', '--fresh'], {
                input: input.map(text => text.replaceAll('\n', '\\n')).join('\n') + '\n',
                env: { ...process.env, LR_DEV_TRACE: trace,
                    LR_TG_LOCAL_DEV_DB: join(dir, 'tg.db'), LR_WB_DEV_DB: join(dir, 'wb.db') },
            });
            assert.doesNotMatch(output, /ERROR:/);
            assert.deepEqual(report(readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse)), expected);
        }
    });

    test('tgcloud deploy guards reject wrong targets, incomplete snapshots and unsuccessful status', () => {
        assert.doesNotThrow(() => checkTarget('app123:fixture', 'app123'));
        assert.throws(() => checkTarget('app456:fixture', 'app123'), /matching/);
        assert.throws(() => checkTarget('', ''), /matching/);
        const schema = new Map([['schema.js', 'schema']]);
        const local = new Map([...schema, ['handlers/message.js', 'handler']]);
        assert.doesNotThrow(() => checkSnapshot(new Map(), local, 0));
        assert.doesNotThrow(() => checkSnapshot(schema, local, 1));
        assert.doesNotThrow(() => checkSnapshot(local, local, 2, true));
        assert.throws(() => checkSnapshot(schema, local, 2), /Unresolved/);
        assert.throws(() => checkSnapshot(schema, local, 1, true), /do not match/);
        const changed = new Map([...local, ['handlers/message.js', 'manual edit']]);
        assert.doesNotThrow(() => checkSnapshot(changed, local, 2));
        assert.throws(() => checkSnapshot(changed, local, 2, true), /do not match/);

        const source = "export const indi = table('indi', {}, () => ({ uq: uniqueIndex('uq_indi') }));";
        const initial = 'Schema out of sync — 2 changes:\n'
            + '  +  indi            new table\n  +  indi.uq_indi    new index\n\n'
            + '@@ indi: new table @@\n CREATE TABLE indi (id INTEGER);\n\n'
            + '@@ indi.uq_indi: new index @@\n CREATE UNIQUE INDEX uq_indi ON indi (id);\n\n(dry-run — nothing was applied)';
        assert.doesNotThrow(() => checkMigration(initial, source, true, true, true));
        assert.throws(() => checkMigration(initial, source, true), /Unexpected/);
        assert.throws(() => checkMigration(initial.replaceAll('uq_indi', 'unknown'), source, true, true, true), /Unexpected/);
        assert.throws(() => checkMigration(initial.replaceAll('new table', 'drop table'), source, true, true, true), /Unexpected/);
        assert.throws(() => checkMigration(initial + '\n Warning: requires manual approval', source, true, true, true), /Unexpected/);
        assert.throws(() => checkMigration(initial), /not in sync/);
        assert.doesNotThrow(() => checkMigration('No schema changes. Database is in sync with the deployed tgcloud/schema.js.\n'));
        assert.doesNotThrow(() => checkMigration('No schema changes. Database is in sync with your local tgcloud/schema.js.\n', source, true));

        const webhook = 'Webhook:\n  url:              https://example.invalid/\n  allowed updates:  message, callback_query\n'
            + '  pending updates:  0\n  ✓ in sync with your deployed handlers\n';
        assert.doesNotThrow(() => checkWebhook(webhook));
        assert.throws(() => checkWebhook(webhook.replace('✓ in sync', '✗ OUT OF SYNC')), /not in sync/);
        assert.throws(() => checkWebhook(webhook.replace(', callback_query', '')), /expected update types/);
    });

    test('built tgcloud downloads, confirms and replaces from both file formats without timers', t => {
        const dir = mkdtempSync(join(tmpdir(), 'lr-tgcloud-files-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const out = execFileSync(process.execPath, ['dev/tgcloud-check.mjs', '--run-bundle', '--files'], {
            cwd: repo, encoding: 'utf8', timeout: 30000, env: { ...process.env, LR_DEV_DB: join(dir, 'cloud.json') },
        });
        const trace = JSON.parse(out.split('\n').find(line => line.startsWith('TRACE ')).slice(6));
        assert.deepEqual(trace.filter(row => row.method === 'getFileContent').map(row => row.params),
            ['ged', 'ged', 'txt', 'txt', 'missing']);
        for (const [i, document] of documents.slice(0, 2).entries()) {
            const toast = trace.findIndex(row => row.method === 'answerCallbackQuery' && row.params.callback_query_id === document.file_id);
            const applied = trace.findIndex((row, at) => at > toast && row.method === 'editMessageText'
                && row.params.text.startsWith('✅ древо: персон ' + (i ? 3 : 1)));
            assert.equal(trace[toast]?.params.text, 'Начинаю замену древа');
            assert.ok(toast >= 0 && toast < applied);
        }
        const reports = trace.filter(row => row.method === 'editMessageText' && /^Галина |^Анна |^Борис |^Вера /.test(row.params.text));
        assert.equal(reports.length, 4);
        assert.match(reports[1].params.text, /Галина 1980-04-10/);
        assert.doesNotMatch(reports[1].params.text, /Анна/);
        assert.doesNotMatch(reports[2].params.text, /Галина/);
        for (const name of names) assert.ok(reports[2].params.text.includes(name));
        assert.equal(reports[3].params.text, reports[2].params.text);
        assert.ok(!trace.some(row => row.params?.text?.startsWith('Импорт +')));
        assert.equal(trace.filter(row => row.params.media?.media?.filename === 'Прежнее древо чата.ged').length, 2);
        assert.ok(!trace.some(row => row.params.text?.includes('Резерв прежнего древа (текстом)')));
    });

    test('built tgcloud handles pre-import errors without sending log.txt or exposing error details', t => {
        const dir = mkdtempSync(join(tmpdir(), 'lr-tgcloud-errors-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const run = spawnSync(process.execPath, ['dev/tgcloud-check.mjs', '--run-bundle', '--errors'], {
            cwd: repo, encoding: 'utf8', timeout: 30000, env: { ...process.env, LR_DEV_DB: join(dir, 'cloud.json') },
        });
        assert.equal(run.status, 0, run.stderr);
        const trace = JSON.parse(run.stdout.split('\n').find(line => line.startsWith('TRACE ')).slice(6));
        assert.ok(trace.some(row => row.method === 'answerCallbackQuery' && row.params.callback_query_id === 'failed-callback' && row.params.text));
        assert.match(run.stderr, /import\.panel\.save: SQLITE_TOOBIG/);
        assert.match(run.stderr, /import\.download: code=400/);
        assert.doesNotMatch(run.stderr, /private|Tester|Галина|file_id|token/);
        assert.ok(!trace.some(row => row.method === 'sendDocument'));
    });

    test('built tgcloud stores one file reference and imports the complete flat file after confirmation', t => {
        const dir = mkdtempSync(join(tmpdir(), 'lr-tgcloud-panels-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const out = execFileSync(process.execPath, ['dev/tgcloud-check.mjs', '--run-bundle', '--panels'], {
            cwd: repo, encoding: 'utf8', timeout: 30000, env: { ...process.env, LR_DEV_DB: join(dir, 'cloud.json') },
        });
        const trace = JSON.parse(out.split('\n').find(line => line.startsWith('TRACE ')).slice(6));
        const stored = JSON.parse(readFileSync(join(dir, 'cloud.json'), 'utf8')).runtime_journal.find(row => row.chatId === 1);
        assert.match(stored.content, /ERROR import\.write\.indi batch from=1 rows=4: SQLITE_FULL/);
        assert.match(stored.content, /import\.backup\.sent[\s\S]+import\.clear\.start[\s\S]+import\.clear\.done[\s\S]+import\.write\.indi/);
        const report = trace.findIndex(row => row.text?.startsWith('✅ древо: персон 4'));
        assert.ok(report > 0);
        assert.ok(trace.slice(0, report).some(row => row.filename === 'Прежнее древо чата.ged'));
        assert.ok(trace.some(row => row.filename === 'Прежнее древо чата.ged' && trace.some(panel => panel.method === 'sendMessage'
            && panel.messageId === row.messageId && panel.text === '🧬 Резерв прежнего древа ⏳' && panel.thread === 42)));
        assert.ok(!trace.some(row => row.text === 'Импорт поставлен в очередь.'));
        assert.ok(trace.some(row => row.text === '💥 Не удалось выложить резерв. Прежнее древо цело. Для новой попытки перешлите файл.'));
        assert.equal(trace[report].text, '✅ древо: персон 4, семей 2, детей 2');
        assert.ok(!trace.some(row => row.text?.startsWith('Импорт +')));
        assert.ok(!trace.some(row => row.method === 'editMessageText' && /\n\.{1,3}$/.test(row.text ?? '')));
        assert.ok(!trace.some(row => /Частичный импорт|Прежнее древо очищено\.|Начало росписи сохранено/.test(row.text ?? '')));
        assert.ok(!trace.some(row => /import\.clear/.test(row.text ?? '')));
        assert.equal(trace.filter(row => row.filename === 'log.txt').length, 0, 'Import failures do not send a journal');
    });

    test('built tgcloud rejects pre-upgrade import buttons without reading obsolete storage', t => {
        const dir = mkdtempSync(join(tmpdir(), 'lr-tgcloud-legacy-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const out = execFileSync(process.execPath, ['dev/tgcloud-check.mjs', '--run-bundle', '--legacy'], {
            cwd: repo, encoding: 'utf8', timeout: 30000, env: { ...process.env, LR_DEV_DB: join(dir, 'cloud.json') },
        });
        const trace = JSON.parse(out.split('\n').find(line => line.startsWith('TRACE ')).slice(6));
        assert.equal(trace.filter(row => row.method === 'editMessageText' && /^✅ древо:/.test(row.params.text)).length, 0);
        assert.ok(trace.some(row => row.method === 'answerCallbackQuery' && row.params.callback_query_id === 'stale'
            && /Перешлите файл/.test(row.params.text)));
        assert.ok(!trace.some(row => row.method === 'getFileContent'));
    });

    test('built watchdog recovers lost import calls and fences SQL arriving after takeover', t => {
        const dir = mkdtempSync(join(tmpdir(), 'lr-tgcloud-watchdog-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const out = execFileSync(process.execPath, ['dev/tgcloud-check.mjs', '--run-bundle', '--import-watchdog'], {
            cwd: repo, encoding: 'utf8', timeout: 30000, env: { ...process.env, LR_DEV_DB: join(dir, 'cloud.json') },
        });
        assert.match(out, /import-watchdog-ok/);
    });

    test('built tgcloud preserves tree data and batches 5257 persons without per-person database reads', t => {
        const dir = mkdtempSync(join(tmpdir(), 'lr-tgcloud-batches-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const out = execFileSync(process.execPath, ['dev/tgcloud-check.mjs', '--run-bundle', '--batches'], {
            cwd: repo, encoding: 'utf8', timeout: 60000, env: { ...process.env, LR_DEV_DB: join(dir, 'cloud.json') },
        });
        const cloud = JSON.parse(readFileSync(join(dir, 'cloud.json'), 'utf8'));
        const trace = JSON.parse(out.split('\n').find(line => line.startsWith('TRACE ')).slice(6));
        for (const [i, [format, text]] of importFixtures.entries()) {
            const fixture = join(dir, `fixture.${format}`);
            writeFileSync(fixture, text);
            for (const trim of [0, 1]) {
                const dbFile = join(dir, 'wb.db');
                const logs = join(dir, `wb-${i}-${trim}.jsonl`);
                const output = execFileSync(process.execPath, ['dev/repl.mjs', '--wb', '--private', '--fresh'], {
                    cwd: repo, encoding: 'utf8', timeout: 30000, env: { ...process.env, LR_WB_DEV_DB: dbFile, LR_DEV_TRACE: logs },
                    input: `/trim${trim}\n!${format === 'ged' ? 'ged' : 'txt'} ${fixture}\n/4 2\n`,
                });
                assert.doesNotMatch(output, /ERROR:/);
                const chatId = (trim ? 40 : 20) + i;
                const db = new DatabaseSync(dbFile, { readOnly: true });
                const normalize = rows => rows.map(row => JSON.stringify(Object.entries(row)
                    .filter(([key, value]) => !['id', 'chat', 'chat_id', 'cmid'].includes(key) && value != null && !(key === 'adopted' && !value)).sort())).sort();
                try {
                    for (const table of ['indi', 'fam', 'chil', 'edges']) {
                        const localRows = db.prepare(`SELECT * FROM ${table === 'edges' ? 'links' : table}`).all().map(row => {
                            if (table !== 'edges') return row;
                            const { p, c, fam, pairCand, ...rest } = row;
                            return { ...rest, parent: p, child: c, fam_xref: fam, pair_cand: pairCand };
                        });
                        const defaults = table === 'chil' ? { adopted: false } : table === 'fam' ? { adhoc: false } : {};
                        const cloudRows = (cloud[table] ?? []).filter(row => row.chatId === chatId).map(row => Object.fromEntries(
                            Object.entries({ ...defaults, ...row }).map(([key, value]) => [key.replace(/[A-Z]/g, c => '_' + c.toLowerCase()),
                                typeof value === 'boolean' ? Number(value) : value])));
                        assert.deepEqual(normalize(cloudRows), normalize(localRows), `${format}, trim${trim}, ${table}`);
                    }
                } finally { db.close(); }
                const reports = rows => rows.filter(({ method, params }) => method === 'editMessageText' && params.text.startsWith('✅ древо:'));
                const wb = readFileSync(logs, 'utf8').trim().split('\n').map(JSON.parse);
                assert.equal(reports(trace.filter(row => row.params.chat_id === chatId))[0]?.params.text, reports(wb)[0]?.params.text);
                assert.ok(reports(wb).length, output);
            }
        }
    });

    test('pinned CLI publishes schema, migrates, then deploys the bundle and schedules to a mock cloud', { timeout: 120000 }, async t => {
        const staging = mkdtempSync(join(tmpdir(), 'lr-tgcloud-deploy-'));
        t.after(() => rmSync(staging, { recursive: true, force: true }));
        const dir = join(staging, '.tgcloud', 'build');
        mkdirSync(dir, { recursive: true });
        cpSync(bundle, join(dir, 'tgcloud'), { recursive: true });
        cpSync(new URL('../tgcloud.jsonc', bundle), join(dir, 'tgcloud.jsonc'));
        const expectedSchedules = {
            'tree-watchdog': { task: 'treeWatchdog', cron: '* * * * *' },
            'daily-today': { task: 'dailyToday', cron: '0 6 * * *' },
        };
        let revision = 1, modules = { schema: starterSchema }, migrated = false, synced = true, migrationStatus = 'warning';
        let race = false, drift = false, unexpectedMigration = false, cleanup = false;
        let schedules = {}, reportSchedules = true, reportTasks = false, ignoreSchedules = false, taskReads = 0;
        const scheduleSnapshot = () => reportSchedules ? { schedules } : {};
        const writes = [];
        const changes = () => unexpectedMigration ? [{ kind: 'drop_table', table: 'indi', status: 'bad', sql: 'DROP TABLE indi' }]
            : migrated ? [] : cleanup ? [{ kind: 'drop_table', table: 'ged_drops', status: 'warning', sql: 'DROP TABLE ged_drops' }]
            : [{ kind: 'create_table', table: 'indi', status: migrationStatus,
            sql: 'CREATE TABLE indi (id INTEGER)' }];
        const server = createServer(async (req, res) => {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
            const reply = result => res.end(JSON.stringify({ ok: true, result }));
            if (req.url === '/capabilities') return reply({});
            switch (`${req.method} ${req.url}`) {
            case 'GET /app123/manage/get': return reply({ revision, ...scheduleSnapshot(),
                canonical_modules: drift ? { ...modules, 'lib/other': 'drift' } : modules });
            case 'GET /app123/manage/tasks':
                taskReads++;
                return reply(reportTasks ? { schedules: Object.fromEntries(Object.entries(schedules).map(([name, schedule]) =>
                    [name, { ...schedule, next_run: 1893456000, running: false, paused: false }])) } : {});
            case 'GET /app123/manage/migrate': return reply({ db_changes: changes() });
            case 'POST /app123/manage/migrate':
                if (body.dry_run) return reply({ db_changes: changes() });
                assert.equal(body.schema, readFileSync(new URL('schema.js', bundle), 'utf8'), 'Apply only the checked local schema');
                writes.push(['migrate', body.apply]);
                migrated = true;
                return reply({});
            case 'POST /app123/manage/deploy':
                assert.ok(Number.isInteger(body.expected_revision), 'Never use --force');
                if (race) {
                    race = false;
                    schedules = { ...schedules, concurrent: { task: 'external', cron: '0 0 * * *' } };
                    revision++;
                }
                if (body.expected_revision !== revision) {
                    res.statusCode = 409;
                    return res.end(JSON.stringify({ ok: false, description: 'revision conflict' }));
                }
                const write = ['deploy', body.expected_revision, body.manifest];
                if (body.manifest) modules = Object.fromEntries(body.manifest.map(name => [name, body.changed_sources[name] ?? modules[name]]));
                if ('schedules' in body) {
                    write.push(body.schedules);
                    if (!ignoreSchedules) schedules = Object.fromEntries(Object.entries(body.schedules)
                        .map(([name, schedule]) => [name, { ...schedule, input: {}, enabled: true }]));
                }
                writes.push(write);
                return reply({ revision: ++revision, canonical_modules: modules, ...scheduleSnapshot() });
            case 'GET /app123/manage/webhook':
                return reply({ url: 'https://example.invalid/app123', allowed_updates: ['message', 'callback_query'], in_sync: synced });
            default:
                res.statusCode = 404;
                return res.end(JSON.stringify({ ok: false }));
            }
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        t.after(() => new Promise(resolve => server.close(resolve)));
        const run = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e',
            'import { deploy } from "./dev/deploy-tgcloud.mjs"; deploy(process.argv[1]);', dir], {
            cwd: repo, timeout: 20000, env: { ...process.env, TGCLOUD_TOKEN: 'app123:fixture', TGCLOUD_APP_ID: 'app123',
                TGCLOUD_BETA: '0', TG_CLOUD_API_URL: `http://127.0.0.1:${server.address().port}` },
        });
        await assert.rejects(run(), /Unexpected migration changes|Cloud database is not in sync after migration/);
        assert.ok(writes.length <= 1 && writes.every(row => row[0] === 'deploy' && row[2].join() === 'schema'),
            'A skipped migration never publishes handlers');
        migrationStatus = 'good';
        const { stdout } = await run();
        assert.match(stdout, /cloud revision 3; schema, schedules and webhook in sync/);
        assert.ok(existsSync(join(dir, '.tgcloud', 'remote', 'schema.js')));
        assert.ok(!existsSync(join(staging, '.tgcloud', 'remote')), 'Do not treat the service directory as the project root');
        assert.doesNotMatch(stdout, /app123|fixture/);
        assert.deepEqual(writes.slice(0, 2), [['deploy', 1, ['schema']], ['migrate', ['create_table:indi']]]);
        assert.deepEqual(writes[2].slice(0, 2), ['deploy', 2]);
        assert.ok(writes[2][2].includes('handlers/message') && writes[2][2].includes('handlers/callback_query'));
        assert.ok(writes[2][2].includes('tasks/importTree'));
        assert.ok(writes[2][2].includes('tasks/treeWatchdog') && writes[2][2].includes('tasks/dailyToday'));
        assert.deepEqual(writes[2][3], expectedSchedules);

        synced = false;
        await assert.rejects(run(), /Webhook is not in sync/);
        assert.equal(writes.length, 3, 'An identical rerun does not write modules or schema');
        synced = true;
        modules['handlers/message'] = 'Manual edit before fetch';
        modules['lib/other'] = 'Remote-only module';
        unexpectedMigration = true;
        await assert.rejects(run(), /Unexpected migration changes/);
        assert.equal(writes.length, 3, 'The migration guard runs before writes');
        unexpectedMigration = false;
        schedules = {};
        race = true;
        await assert.rejects(run(), /tgcloud push failed/);
        assert.equal(writes.length, 3, 'A concurrent deployment does not overwrite the newer revision');
        await assert.rejects(run(), /Unexpected schedule; refusing to replace cloud schedules/);
        assert.deepEqual(schedules.concurrent, { task: 'external', cron: '0 0 * * *' });
        delete schedules.concurrent;
        await run();
        assert.equal(writes.length, 4);
        assert.ok(!Object.hasOwn(modules, 'lib/other'), 'GitHub is the source of deployed modules');
        drift = true;
        // Fetch observes a change before and again after the push; the final comparison must fail.
        await assert.rejects(run(), /Published cloud modules do not match/);
        drift = false;
        cleanup = true;
        migrated = false;
        modules['handlers/message'] = 'Previous handlers';
        const start = writes.length;
        await run();
        assert.equal(writes[start][0], 'deploy');
        assert.ok(writes[start][2].includes('handlers/message'));
        assert.deepEqual(writes[start + 1], ['migrate', ['drop_table:ged_drops']]);

        const stable = writes.length;
        const installed = schedules;
        const foreign = { ...schedules, foreign: { task: 'external', cron: '0 0 * * *' } };
        schedules = foreign;
        await assert.rejects(run(), /Unexpected schedule; refusing to replace cloud schedules/);
        assert.deepEqual(schedules, foreign);
        schedules = { ...installed, 'daily-today': { ...installed['daily-today'], enabled: false } };
        await assert.rejects(run(), /Unexpected schedule definition/);
        // A fresh response without schedules must not trust the on-disk snapshot from that last run.
        reportSchedules = false;
        await assert.rejects(run(), /Missing cloud schedule snapshot/);
        assert.equal(writes.length, stable, 'Schedule preflight must run before any writes');
        reportTasks = true;
        await assert.rejects(run(), /Unexpected schedule definition/);
        assert.equal(writes.length, stable);
        schedules = { ...installed, foreign: { task: 'external', cron: '0 0 * * *' } };
        await assert.rejects(run(), /Unexpected schedule; refusing to replace cloud schedules/);
        assert.equal(writes.length, stable);
        schedules = installed;
        modules['handlers/message'] = 'Previous handlers';
        const beforeTaskReads = taskReads;
        assert.match((await run()).stdout, /schema, schedules and webhook in sync/);
        assert.ok(taskReads - beforeTaskReads >= 2, 'Read schedules before and after publishing');
        reportSchedules = true;
        schedules = {};
        ignoreSchedules = true;
        await assert.rejects(run(), /Schedule set does not match/);
        assert.deepEqual(writes.at(-1).slice(2), [undefined, expectedSchedules]);
    });

    test('guarded migrations allow only the expected new table or an already synchronized schema', () => {
        const schema = readFileSync(new URL('schema.js', bundle), 'utf8');
        const continuation = 'Schema out of sync — 2 changes:\n  +  ged_export_job   new table\n  +  import_task_state.progress   new column\n\n@@ ged_export_job: new table @@\n@@ import_task_state.progress: new column @@';
        assert.doesNotThrow(() => checkMigration(continuation, schema, true));
        assert.throws(() => checkMigration(continuation.replaceAll('import_task_state.progress', 'settings.config'), schema, true), /Unexpected/);
        const cleanup = 'Schema out of sync — 2 changes:\n  ✗  import_task_part  drop table\n  ✗  settings.orth  drop column\n\n@@ import_task_part: drop table @@\n@@ settings.orth: drop column @@\n  Warning: data will be removed';
        assert.equal(checkMigration(cleanup, schema, true), 'drop');
        assert.throws(() => checkMigration(cleanup.replaceAll('settings.orth', 'settings.config'), schema, true), /Unexpected/);
        for (const table of ['ged_import_panel', 'runtime_journal', 'import_task_state', 'daily_today_work', 'daily_today_delivery']) {
            const output = `Schema out of sync — 1 change:\n  +  ${table}   new table\n\n@@ ${table}: new table @@`;
            assert.doesNotThrow(() => checkMigration(output, schema, true));
            assert.doesNotThrow(() => checkMigration(output, schema, false, true));
            assert.doesNotThrow(() => checkMigration('No schema changes. Database is in sync with the deployed tgcloud/schema.js.',
                schema, false, true));
            assert.throws(() => checkMigration(output.replaceAll(table, 'ged_drops'), schema, true), /Unexpected/);
        }
        for (const [table, index] of [['daily_today_work', 'uq_daily_today_work'], ['daily_today_work', 'uq_daily_today_wake'],
            ['daily_today_delivery', 'uq_daily_today_delivery']]) {
            const output = `Schema out of sync — 1 change:\n  +  ${table}.${index}   new index\n\n@@ ${table}.${index}: new index @@`;
            assert.doesNotThrow(() => checkMigration(output, schema, true));
            assert.throws(() => checkMigration(output.replaceAll(index, 'uq_other'), schema, true), /Unexpected/);
        }
    });
}
