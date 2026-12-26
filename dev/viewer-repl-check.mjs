import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { parseGedcom, parseTree, NOT_FOR_GRAFT } from '../tgcloud/lib/parse.cjs';
import { checkChartLimit } from '../tgcloud/lib/chart.cjs';
import { checkEpubLimit } from '../tgcloud/lib/epub.cjs';
import { normalizeSettings, settingPatch } from '../tgcloud/lib/settings.cjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const largeGed = '0 @I@ INDI\r\n'.repeat(10000);
assert.doesNotThrow(() => checkChartLimit(1000));
assert.throws(() => checkChartLimit(1001), /PDF: лимит 1000 персон.*1001/);
assert.doesNotThrow(() => checkEpubLimit(largeGed));
assert.throws(() => checkEpubLimit(largeGed + '0 @LAST@ INDI'), /EPUB: лимит 10000 персон.*10001/);
const configDb = new DatabaseSync(':memory:');
configDb.exec("CREATE TABLE settings(chat INTEGER PRIMARY KEY, config TEXT NOT NULL DEFAULT '{}')");
const patchConfig = (chat, key, value) => {
    const { initial, expression, params } = settingPatch(key, value);
    return configDb.prepare(`INSERT INTO settings(chat,config) VALUES(?,?)
        ON CONFLICT(chat) DO UPDATE SET config=${expression} RETURNING config`).get(chat, initial, ...params).config;
};
for (const raw of ['{}', 'broken', '[true]', '"false"']) {
    assert.equal(normalizeSettings(raw).bell, true);
    assert.equal(normalizeSettings(raw).pdf, false);
    configDb.prepare('INSERT OR REPLACE INTO settings VALUES(1,?)').run(raw);
    assert.deepEqual(JSON.parse(patchConfig(1, 'bell', false)), { bell: false });
}
configDb.exec(`UPDATE settings SET config='{"future":{"x":1},"orth":"false","bell":false}' WHERE chat=1`);
assert.equal(normalizeSettings(patchConfig(1, 'orth')).orth, true);
assert.equal(normalizeSettings(patchConfig(1, 'orth')).orth, false);
patchConfig(1, 'trim', true);
patchConfig(2, 'html', true);
assert.deepEqual(JSON.parse(patchConfig(1, 'html', true)),
    { future: { x: 1 }, orth: false, bell: false, trim: true, html: true });
assert.equal(normalizeSettings(patchConfig(2, 'epub', true)).trim, false);
configDb.close();
const tmp = fs.mkdtempSync('/tmp/kilo/lr-viewer-repl-');
console.log('Artifacts and logs: ' + tmp);
const migrationDb = path.join(tmp, 'settings-migration.db');
const legacySettings = new DatabaseSync(migrationDb);
legacySettings.exec(`CREATE TABLE settings(chat INTEGER PRIMARY KEY, orth INTEGER DEFAULT 0,
    islam INTEGER, bud INTEGER, cath INTEGER, jud INTEGER, fynny INTEGER, trim INTEGER, bell INTEGER);
    INSERT INTO settings VALUES(1,1,1,1,1,1,1,1,0);
    CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
    INSERT INTO meta VALUES('checkedDate','2026-11-20');`);
legacySettings.close();
for (const restart of [false, true]) {
    execFileSync(process.execPath, ['-e', "require('./lunarreturns.js').__test.personRows(1)"], {
        cwd: root, env: { ...process.env, LR_DB: migrationDb },
    });
    const db = new DatabaseSync(migrationDb);
    assert.deepEqual(db.prepare('PRAGMA table_info(settings)').all().map(row => row.name), ['chat', 'config']);
    assert.deepEqual(JSON.parse(db.prepare('SELECT config FROM settings WHERE chat=1').get().config), restart ? { html: true } : {});
    assert.equal(db.prepare("SELECT v FROM meta WHERE k='checkedDate'").get().v, '2026-11-20');
    if (!restart) db.prepare('UPDATE settings SET config=? WHERE chat=1').run('{"html":true}');
    db.close();
}
const preload = path.join(tmp, 'offline.cjs');
// Inject faults only in child-process mocks, never in production source files.
fs.writeFileSync(preload, `
const fs = require('node:fs');
const fail = process.env.VIEWER_FAIL;
const { isMainThread } = require('node:worker_threads');
if (isMainThread && process.env.LR_VK_TRACE && process.argv[1]?.endsWith('vk-repl.mjs')) {
    process.env.VK_TOKEN = 'repl-token';
    process.env.VK_GROUP_ID = '99';
    require(${JSON.stringify(path.join(root, 'lunarreturns.js'))}).__test.setWorkerTestOptions({
        execArgv: ['--require', __filename], env: { LR_VK_TRACE: process.env.LR_VK_TRACE, VIEWER_FAIL: fail || '' },
    });
}
if (!isMainThread && process.env.LR_VK_TRACE) {
    const viewer = require(${JSON.stringify(path.join(root, 'tgcloud/lib/viewer.cjs'))});
    const annotate = viewer.viewerAnnotations;
    viewer.viewerAnnotations = (...args) => {
        fs.appendFileSync(process.env.LR_VK_TRACE, JSON.stringify({ method: 'viewerAnnotations' }) + '\\n');
        return annotate(...args);
    };
}
if (fail === 'generation') {
    const epub = require(${JSON.stringify(path.join(root, 'tgcloud/lib/epub.cjs'))});
    epub.viewerEpub = () => { throw new Error('injected viewer generation'); };
}
if (fail === 'limits') {
    const chart = require(${JSON.stringify(path.join(root, 'tgcloud/lib/chart.cjs'))});
    const epub = require(${JSON.stringify(path.join(root, 'tgcloud/lib/epub.cjs'))});
    const checkChart = chart.checkChartLimit, checkEpub = epub.checkEpubLimit;
    chart.checkChartLimit = () => checkChart(1001);
    epub.checkEpubLimit = (_, format) => checkEpub('0 @I@ INDI\\n'.repeat(10001), format);
    chart.chartPdf = epub.viewerEpub = () => { throw new Error('Unexpected render after limit'); };
}
Object.defineProperty(globalThis, '__tgdev', { configurable: true, set(value) {
    const original = value.onApi;
    let sent;
    const cancel = async (message, data, user = 1) => {
        const handler = (await import(${JSON.stringify(path.join(root, 'tgcloud/handlers/callback_query.js'))})).default;
        await handler({ id: 'cancel-probe', from: { id: user }, message, data }, {});
    };
    value.onApi = (method, params) => {
        const doc = params.document ?? params.media?.media;
        fs.appendFileSync(process.env.VIEWER_TG_TRACE, JSON.stringify({ method, params: {
            ...params, ...(doc ? { document: { filename: doc.filename, type: doc.type } } : {}),
            ...(method === 'editMessageMedia' ? { media: { type: params.media.type, caption: params.media.caption } } : {})
        } }) + '\\n');
        if (fail === 'cannot-delete' && method === 'deleteMessage') throw new Error('injected delete failure');
        if (method === 'sendDocument' && (fail === 'cancel-pack' && doc.filename.endsWith('.ged.csv')
            || fail === 'cancel-dna' && doc.filename.endsWith('.html'))) {
            return (async () => {
                await cancel({ chat: sent[0].chat, message_id: params.reply_parameters.message_id },
                    fail === 'cancel-pack' ? sent[1] : 'close');
                return original(method, params);
            })();
        }
        if (method === 'editMessageMedia' && /^(?:cancel-before$|cancel-during$|http-)/.test(fail)) return (async () => {
            if (fail.startsWith('http-')) {
                const { BotApiError } = await import(${JSON.stringify(path.join(root, 'node_modules/sdk/index.js'))});
                throw new BotApiError('injected Telegram failure', Number(fail.slice(5)));
            }
            if (fail === 'cancel-before') return original(method, params);
            const [message, data] = sent;
            await cancel(message, data, 2);
            await cancel(message, data);
            await cancel(message, data);
            return original(method, params);
        })();
        if (doc && fail && doc.filename.endsWith('.' + fail)) throw new Error('injected ' + fail + ' delivery');
        const result = original(method, params);
        if (method === 'sendMessage') {
            const data = params.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data;
            sent = [result, data];
            if (fail === 'cancel-before' && data?.startsWith('work:cancel:'))
                return cancel(result, data).then(() => result);
        }
        return result;
    };
    Object.defineProperty(globalThis, '__tgdev', { configurable: true, writable: true, value });
} });
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
    if (!/^http:\\/\\/127\\.0\\.0\\.1:/.test(String(url))) throw new Error('External network forbidden: ' + url);
    const file = options?.body?.get?.('file');
    if (file && fail && file.name.endsWith('.' + fail)) {
        fs.appendFileSync(process.env.LR_VK_TRACE, JSON.stringify({ method: 'injected', filename: file.name }) + '\\n');
        return Response.json({ error: 'injected ' + fail + ' delivery' }, { status: 400 });
    }
    return originalFetch(url, options);
};
`);

function run(platform, name, commands, failure = '', {
    database = name, fresh = true, chat, backupFailure = '', vkWait = 6000, tgPrivate = true,
} = {}) {
    const prefix = path.join(tmp, platform + '-' + name);
    const db = path.join(tmp, platform + '-' + database);
    const trace = prefix + '.jsonl';
    const startedAt = Date.now();
    const result = spawnSync(process.execPath, ['--require', preload,
        platform === 'tg' ? 'dev/repl.mjs' : 'dev/vk-repl.mjs', ...(fresh ? ['--fresh'] : []),
        ...(chat ? ['--chat', String(chat)] : []),
        ...(platform === 'tg' && tgPrivate ? ['--private'] : [])], {
        cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 48 * 1024 * 1024,
        input: [...commands, ...(platform === 'vk' && vkWait ? [`!wait ${vkWait}`] : [])].join('\n') + '\n',
        env: { ...process.env, TG_TOKEN: '', VK_TOKEN: '', TMPDIR: tmp,
            LR_DEV_DB: db + '.json', LR_DB: db + '.db', LR_VKOFF: process.env.LR_VKOFF || '1453',
            LR_VK_TRACE: trace, VIEWER_TG_TRACE: trace, VIEWER_FAIL: failure,
            LR_BACKUP_FAIL: backupFailure, LR_CSV_FAIL: '', LR_TXT_FAIL: '', LR_UPLOAD_FAIL1: '', LR_EDIT_FAIL1: '' },
    });
    const log = result.stdout + result.stderr;
    fs.writeFileSync(prefix + '.log', log);
    assert.equal(result.status, 0, log);
    assert.doesNotMatch(log, /ERROR:|TypeError|ReferenceError|External network forbidden/);
    if (!failure) assert.doesNotMatch(log, /💥|viewer:|doc upload:/);
    const events = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const files = platform === 'tg'
        ? [...log.matchAll(/    → (.+)\n/g)].map(m => ({ name: path.basename(m[1]), bytes: fs.readFileSync(m[1]) }))
        : events.filter(e => e.method === 'upload').map(e => {
            const bytes = Buffer.from(e.base64, 'base64');
            const split = bytes.indexOf('\r\n\r\n');
            const end = bytes.lastIndexOf('\r\n--');
            const name = bytes.subarray(0, split).toString().match(/filename="([^"]+)"/)[1];
            return { name, bytes: bytes.subarray(split + 4, end), startedAt };
        });
    return { log, events, files };
}

let bookCount = 0;
function readBook(book) {
    const bookPath = path.join(tmp, `book-${++bookCount}.epub`);
    fs.writeFileSync(bookPath, book.bytes);
    assert.equal(book.bytes.readUInt32LE(0), 0x04034b50);
    assert.equal(book.bytes.readUInt16LE(8), 0, 'First ZIP entry must be stored');
    assert.equal(book.bytes.subarray(30, 30 + book.bytes.readUInt16LE(26)).toString(), 'mimetype');
    const filename = book.name.replace(/\.epub$/, '.xhtml');
    const extract = entry => execFileSync('unzip', ['-p', bookPath, entry], { encoding: 'utf8' });
    assert.equal(extract('mimetype'), 'application/epub+zip');
    const href = encodeURIComponent(filename);
    assert.ok(extract('EPUB/package.opf').includes(`href="${href}"`));
    assert.ok(extract('EPUB/nav.xhtml').includes(`href="${href}"`));
    // Info-ZIP builds differ in how they decode Unicode names; check the flags and bytes directly.
    const bytes = book.bytes;
    let xhtml;
    for (let at = bytes.readUInt32LE(bytes.length - 6); bytes.readUInt32LE(at) === 0x02014b50;) {
        const nameLength = bytes.readUInt16LE(at + 28);
        if (bytes.subarray(at + 46, at + 46 + nameLength).toString() === 'EPUB/' + filename) {
            assert.equal(!!(bytes.readUInt16LE(at + 8) & 0x0800), /[^\x00-\x7f]/.test(filename));
            assert.equal(bytes.readUInt16LE(at + 10), 8, 'XHTML must be Deflate-compressed');
            const local = bytes.readUInt32LE(at + 42);
            assert.equal(!!(bytes.readUInt16LE(local + 6) & 0x0800), /[^\x00-\x7f]/.test(filename));
            const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
            xhtml = inflateRawSync(bytes.subarray(start, start + bytes.readUInt32LE(at + 20))).toString();
            break;
        }
        at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    }
    assert.ok(xhtml, 'Missing Unicode XHTML entry');
    const fallback = xhtml.match(/<p id="status" role="status">(.*?)<\/p>/s)?.[1];
    assert.ok(fallback?.includes(`<code>EPUB/${filename}</code>`));
    assert.ok(fallback.includes('href="https://github.com/readium/kotlin-toolkit/releases"'));
    assert.ok(fallback.includes('href="https://www.thoriumreader.com/en/download/"'));
    assert.match(xhtml, /connect-src 'none'/);
    const data = JSON.parse(xhtml.match(/<script id="tree-data" type="application\/json"><!\[CDATA\[(.*?)\]\]><\/script>/s)[1]);
    return { ...data, chartBars: [...xhtml.matchAll(/data-xref="([^"]+)" aria-label="Роспись: ([^"]+)" data-bar=""/g)]
        .map(([, id, name]) => ({ id, name })), xhtml };
}

function readHtml(platform, file, title) {
    assert.ok(file, `Missing HTML: ${title}`);
    let bytes = file.bytes;
    if (platform === 'tg') {
        assert.equal(file.name, title + '.html');
    } else {
        assert.equal(file.name, title + '.zip');
        const end = bytes.length - 22;
        assert.equal(bytes.readUInt32LE(end), 0x06054b50);
        assert.equal(bytes.readUInt16LE(end + 10), 1, 'The ZIP contains only the HTML file');
        const central = bytes.readUInt32LE(end + 16);
        assert.equal(bytes.readUInt32LE(central), 0x02014b50);
        assert.equal(bytes.readUInt32LE(central + 42), 0);
        assert.equal(bytes.readUInt32LE(0), 0x04034b50);
        const dosTime = bytes.readUInt16LE(10), dosDate = bytes.readUInt16LE(12);
        assert.equal(bytes.readUInt32LE(central + 12), bytes.readUInt32LE(10));
        const modified = new Date(1980 + (dosDate >> 9), ((dosDate >> 5) & 15) - 1, dosDate & 31,
            dosTime >> 11, (dosTime >> 5) & 63, (dosTime & 31) * 2);
        assert.ok(modified >= file.startedAt - 2000 && modified <= Date.now(), `Unexpected HTML mtime: ${modified}`);
        const length = bytes.readUInt16LE(26);
        const name = Buffer.from(title + '.html');
        assert.deepEqual(bytes.subarray(30, 30 + length), name);
        assert.deepEqual(bytes.subarray(central + 46, central + 46 + bytes.readUInt16LE(central + 28)), name);
        assert.equal(!!(bytes.readUInt16LE(6) & 0x0800), /[^\x00-\x7f]/.test(title));
        assert.equal(!!(bytes.readUInt16LE(central + 8) & 0x0800), /[^\x00-\x7f]/.test(title));
        assert.equal(bytes.readUInt16LE(8), 8);
        assert.equal(bytes.readUInt16LE(central + 10), 8, 'HTML must be Deflate-compressed');
        const start = 30 + length + bytes.readUInt16LE(28);
        bytes = inflateRawSync(bytes.subarray(start, start + bytes.readUInt32LE(central + 20)));
    }
    const html = bytes.toString();
    assert.match(html, /^<!doctype html>/i);
    assert.match(html, /<noscript>[^<]*JavaScript[^<]*браузер[^<]*<\/noscript>/);
    assert.doesNotMatch(html, /readium\/kotlin-toolkit|thoriumreader\.com|<!\[CDATA\[/i);
    assert.match(html, /connect-src 'none'/);
    assert.match(html, /<svg[^>]*\bid="life-chart"/);
    const script = html.match(/<script id="tree-data" type="application\/json">(.*?)<\/script>/s);
    assert.ok(script, 'Missing embedded tree data');
    return { bytes, data: JSON.parse(script[1]) };
}

function compareChart(payload, pdf) {
    const text = execFileSync('pdftotext', ['-layout', '-', '-'], { input: pdf.bytes, encoding: 'utf8' });
    assert.ok(payload.chartBars.length);
    for (const { name } of payload.chartBars) assert.ok(text.includes(name), 'Missing from PDF: ' + name);
    return text;
}

function checkHiddenExports() {
    const year = new Date().getFullYear();
    const source = path.join(tmp, 'hide-living.ged');
    const coords = 'https://ya.ru/maps/?pt=33.821283,48.466825&z=13';
    fs.writeFileSync(source, [
        '0 HEAD', '1 CHAR UTF-8',
        '0 @LIVE@ INDI', '1 NAME Живой', '1 SEX M', '1 BIRT', '2 DATE 1 JAN 2000', '3 TIME 00:47', '2 PLAC UTC+5',
        '2 NOTE PRIVATEBIRTH', '1 NOTE PRIVATEPERSON', '2 CONT PRIVATEMORE',
        ...Array.from({ length: 6 }, (_, i) => `1 NOTE PRIVATEOVERFLOW${i} ${'x'.repeat(750)}`),
        '1 RESI', '2 DATE FROM 8 APR 2003 TO 9 MAY 2016', '2 PLAC Public Town',
        '3 MAP', '4 LATI N48.466825', '4 LONG E33.821283', '2 NOTE PRIVATEEVENT',
        '0 @DEAD@ INDI', '1 NAME Живой', '1 SEX F', '1 BIRT', '2 DATE 6 FEB 1980', '1 DEAT y', '2 PLAC Death Town',
        '0 @STUB@ INDI', '1 NAME Бездатный', '1 SEX F', '1 NOTE PRIVATESTUB',
        '0 @EST@ INDI', '1 NAME Оценка', '1 SEX M', '1 BIRT', '2 DATE EST 4 MAR 1736', '1 NOTE PUBLICEST',
        '0 @OLDEST@ INDI', '1 NAME Предок без даты', '1 SEX F', '1 NOTE PUBLICANCESTOR',
        '0 @YEARANCHOR@ INDI', '1 NAME Опорный год', '1 BIRT', '2 DATE 1234',
        '0 @ESTYEAR@ INDI', '1 NAME Оценочный год', '1 SEX F',
        '0 @ESTMONTH@ INDI', '1 NAME Оценочный месяц',
        '0 @OLD@ INDI', '1 NAME Век', '1 BIRT', `2 DATE 7 NOV ${year - 100}`, '1 NOTE PUBLICCENTURY',
        '0 @YOUNG@ INDI', '1 NAME Безвек', '1 BIRT', `2 DATE ABT DEC ${year - 99}`, '1 NOTE PRIVATE99',
        '0 @YEAR@ INDI', '1 NAME Только год', '1 BIRT', '2 DATE 2001',
        '0 @YEARABT@ INDI', '1 NAME Около года', '1 BIRT', '2 DATE ABT 2002',
        '0 @CAUSE@ INDI', '1 NAME Причина', '1 BIRT', '2 DATE 7 FEB 1990', '1 DEAT', '2 CAUS Public cause',
        '0 @F1@ FAM', '1 HUSB @LIVE@', '1 WIFE @STUB@', '1 MARR', '2 DATE CAL 18 AUG 2018',
        '2 PLAC Wedding Town', '2 NOTE PRIVATEWEDDING', '1 NOTE PRIVATEFAMILY',
        '0 @F2@ FAM', '1 HUSB @LIVE@', '1 WIFE @DEAD@', '1 DIV', '2 DATE AFT 19 SEP 2020',
        '0 @F3@ FAM', '1 HUSB @EST@', '1 WIFE @OLDEST@', '1 MARR', '2 DATE 5 MAY 1756',
        '1 NOTE PUBLICOLDFAMILY',
        '0 @F4@ FAM', '1 HUSB @YEARANCHOR@', '1 WIFE @ESTYEAR@', '1 CHIL @ESTMONTH@', '1 MARR', '2 DATE MAY 1253',
        '0 TRLR',
    ].join('\n'));

    const exact = /PRIVATE\w+|00:47|2000-01-01|1999-12-31|2003-04-08|2016-05-09|2018-08-18|2020-09-19|1 JAN 2000|8 APR 2003|9 MAY 2016|18 AUG 2018|19 SEP 2020|ABT DEC \d{4}/;
    const attachment = (result, suffix) => {
        const files = result.files.filter(f => f.name.endsWith(suffix) && f.name !== 'Прежнее древо чата.ged');
        assert.equal(files.length, 1, result.log);
        return files[0];
    };
    const texts = result => result.events.map(e => e.params?.text ?? e.params?.message ?? '').join('\n');
    const pdfAnnotations = pdf => [...pdf.bytes.toString('latin1').matchAll(/<FEFF([a-f0-9]+)>/gi)]
        .map(([, data]) => Buffer.from(data, 'hex').swap16().toString('utf16le')).join('\n');
    const tap = ([, n, b]) => `/${n} ${b}`;
    const checkGed = text => {
        const ged = parseGedcom(text);
        const byId = id => ged.indis.find(p => p.__xref === id);
        for (const [id, expected] of [
            ['LIVE', ['2000-01-01', 2]], ['DEAD', ['1980-02-06', undefined]], ['EST', ['1736-03-04', 15]],
            ['STUB', ['1999-01-01', 17]], ['OLDEST', ['1736-03-04', 15]],
            ['ESTYEAR', ['1234-01-01', 17]], ['ESTMONTH', ['1254-05-01', 16]],
            ['OLD', [`${year - 100}-11-07`, undefined]], ['YOUNG', [`${year - 99}-01-01`, 5]],
            ['YEAR', ['2001-01-01', 2]], ['YEARABT', ['2002-01-01', 5]],
            ['CAUSE', ['1990-02-07', undefined]],
        ]) {
            const p = byId(id);
            assert.deepEqual([p.birt.date, p.birt.abt], expected, id);
        }
        assert.equal(byId('LIVE').birt.time, undefined);
        assert.match(text, /2 DATE FROM 2003\b[\s\S]*2 DATE TO 2016\b/);
        assert.match(text, /2 DATE CAL 2018\n2 PLAC Wedding Town/);
        assert.match(text, /2 DATE AFT 2020/);
        assert.match(text, /3 MAP\n4 LATI N48\.466825\n4 LONG E33\.821283/);
        assert.match(text, /1 DEAT Y\n2 PLAC Death Town/);
        assert.equal(byId('DEAD').deat.date, undefined);
        assert.match(text, /PUBLICCENTURY/);
        assert.match(text, /2 DATE EST 4 MAR 1736\n1 NOTE PUBLICEST/);
        assert.match(text, /2 DATE EST 4 MAR 1736\n1 NOTE PUBLICANCESTOR/);
        assert.match(text, /2 DATE 5 MAY 1756\n1 NOTE PUBLICOLDFAMILY/);
        assert.match(text, /2 CAUS Public cause/);
        assert.equal(byId('CAUSE').deat.yes, true);
        assert.equal(byId('CAUSE').deat.date, undefined);
        assert.doesNotMatch(text, /^2 DATE (?:\w+ )?\d{4}-$/m);
        assert.doesNotMatch(text, exact);
    };
    const checkViewer = ({ gedcom, keys, births, annotations, hiddenMarriages }, markup, hero = null) => {
        assert.equal(births.LIVE, '2000-');
        assert.deepEqual(hiddenMarriages, { F1: '2018' });
        assert.ok(!Object.hasOwn(keys, 'LIVE'));
        assert.match(keys.DEAD, /1980-02-06$/);
        assert.doesNotMatch(JSON.stringify({ gedcom, keys, births, annotations }) + markup, exact);
        assert.match(markup, /id="touch-tip"[^\n]*<a href="https:\/\/github\.com\/abakum\/LunarReturns\/blob\/main\/-%2B%3D\.md#поля-персоны"/);
        assert.doesNotMatch(markup, /id="birth-legend"/);
        assert.match(markup, /data-xref="LIVE"[^>]*data-birth="2000-"/);
        assert.equal(births.DEAD, '1980-02-06');
        if (!hero) {
            assert.equal(births.YEAR, '2001');
            assert.equal(births.YEARABT, '2002?');
            assert.equal(births.YOUNG, `${year - 99}-`);
            assert.equal(births.EST, '1736-03-04~');
            assert.equal(births.OLDEST, '1736-03-04~');
            assert.equal(births.ESTYEAR, '1234~');
            assert.equal(births.ESTMONTH, '1254-05~');
            assert.equal(births.STUB, '1999-', 'Import assigned a day-precision EST date to this spouse');
            assert.ok(annotations.DEAD.some(row => row.xref === 'LIVE' && /2000-$/.test(row.text)));
        }
        assert.ok(annotations.LIVE.some(row => row.links?.some(link => link.href === coords)));
        assert.match(annotations.LIVE.find(row => row.hero).text, /Живой 2000-(?:\s|$)/);
        if (hero) assert.equal(hero, 'LIVE');
    };
    const rendered = {};
    for (const platform of ['tg', 'vk']) {
        // Source message numbers are identical in both REPLs before attachment delivery.
        const quick = { vkWait: 1000 };
        const base = run(platform, 'hide-baseline', [`!ged ${source}`, '/2 2', '/start', '/gedcom', '/HiDe1@lunarreturns_bot', '/start'], '', quick);
        const full = attachment(base, '.ged').bytes.toString();
        assert.match(full, /1 JAN 2000\n3 TIME 00:47/);
        assert.match(full, /PRIVATEBIRTH/);
        assert.match(full, /2 DATE EST 4 MAR 1736\n1 NOTE PUBLICANCESTOR/);
        assert.match(texts(base), /\(hide=0\)[\s\S]*\(hide=1\)/);
        assert.doesNotMatch(texts(base), /Ничего не найдено/);
        const resume = { ...quick, database: 'hide-baseline', fresh: false };
        const personSearch = '/Живой 1999-12-31';
        const direct = run(platform, 'hide-direct', [personSearch, '/start', '/gedcom', '/html',
            '>2 /gedcom1', '>2 /html1', '>2 /epub1', '>2 /pdf1'], '', resume);
        assert.match(texts(direct), /Живой[^\n]*1999-12-31/);
        assert.match(texts(direct), /\(hide=1\)/);
        const chatTitle = 'Древо чата';
        const focusTitle = '1 Живой 2000-';
        const fullGed = direct.files.find(f => f.name === chatTitle + '.ged');
        assert.ok(fullGed, direct.log);
        rendered[platform] = fullGed.bytes.toString();
        checkGed(rendered[platform]);
        for (const title of [chatTitle, focusTitle]) {
            const html = readHtml(platform, direct.files.find(f => f.name === title + (platform === 'tg' ? '.html' : '.zip')), title);
            checkViewer(html.data, html.bytes.toString(), html.data.heroXref);
            assert.equal(html.data.heroXref, title === focusTitle ? 'LIVE' : null);
            assert.equal(html.data.gedcom, direct.files.find(f => f.name === title + '.ged').bytes.toString());
        }
        const book = attachment(direct, '.epub');
        assert.equal(book.name, focusTitle + '.epub');
        const payload = readBook(book);
        checkViewer(payload, payload.xhtml, payload.heroXref);
        const opf = execFileSync('unzip', ['-p', path.join(tmp, `book-${bookCount}.epub`), 'EPUB/package.opf'], { encoding: 'utf8' });
        assert.doesNotMatch(opf, /<dc:date>|2000-01-01|1999-12-31/);
        const pdf = attachment(direct, '.pdf');
        assert.equal(pdf.name, focusTitle + '.pdf');
        const pdfText = compareChart(payload, pdf);
        assert.match(pdfText, /2000-/);
        assert.doesNotMatch(pdfText, exact);
        const rawPdf = pdf.bytes.toString('latin1');
        const utf16 = pdfAnnotations(pdf);
        assert.match(utf16, /Живой 2000-/);
        assert.match(utf16, /Wedding Town/);
        assert.doesNotMatch(utf16, exact);
        assert.doesNotMatch(rawPdf, /\/(?:M|CreationDate) \(D:(?:20000101|19991231)/);
        const descriptions = direct.events.filter(e => e.method === (platform === 'tg' ? 'editMessageMedia' : 'docs.save'))
            .map(e => [e.params.media?.caption, e.params.document?.filename, e.params.title].join(' ')).join('\n');
        assert.match(descriptions, /1 Живой 2000-/);
        assert.doesNotMatch(descriptions, exact);

        const historical = run(platform, 'hide-historical', [`!ged ${source}`, '/2 2', '/hide1',
            '/Предок без даты 1736-03-04~', '>6 /epub1', '>6 /pdf1'], '', quick);
        const historicalBook = attachment(historical, '.epub');
        const historicalPdf = attachment(historical, '.pdf');
        for (const file of [historicalBook, historicalPdf]) assert.match(file.name, /^1 Предок без даты 1736-03-04\./);
        const historicalPayload = readBook(historicalBook);
        assert.equal(historicalPayload.heroXref, 'OLDEST');
        assert.equal(historicalPayload.births.OLDEST, '1736-03-04~');
        assert.match(historicalPayload.gedcom, /2 DATE EST 4 MAR 1736\n1 NOTE PUBLICANCESTOR/);
        assert.match(pdfAnnotations(historicalPdf), /Предок без даты 1736-03-04~\nPUBLICANCESTOR/);

        const menu = run(platform, 'hide-menu', ['/'], '', resume);
        const chatButton = [...menu.log.matchAll(/\[(\d+)\.(\d+)\] 🧬/g)].at(-1);
        assert.ok(chatButton, menu.log);
        const dna = run(platform, 'hide-dna', ['/', '/gedcom1', tap(chatButton)], '', resume);
        assert.equal(attachment(dna, '.ged').bytes.toString(), rendered[platform]);
        const flat = attachment(dna, '.ged.txt').bytes.toString();
        assert.ok(flat.startsWith('\uFEFF' + NOT_FOR_GRAFT + '\n'));
        assert.match(flat, /Живой(?: ~LIVE)? 2000- \(UTC\+5\)/);
        assert.match(flat, /Около года(?: ~YEARABT)? 2002\?(?:\s|$)/);
        const parsedFlat = parseTree(flat.replace(/^\uFEFF/, ''));
        assert.deepEqual(parsedFlat.errors, []);
        const livingRow = parsedFlat.persons.find(p => p.rec.n.startsWith('Живой') && p.rec.abt === 2);
        assert.deepEqual([livingRow.rec.d, livingRow.rec.plac], ['2000-01-01', 'UTC+5']);
        assert.match(flat, / \/(?= \(| \^|\r?$)/m);
        assert.match(flat, /2018= \(Wedding Town\)/);
        assert.match(flat, /Предок без даты(?: ~OLDEST)? 1736-03-04~[^\n]*PUBLICANCESTOR/);
        assert.match(flat, /Оценочный год 1234~(?:\s|$)/);
        assert.match(flat, /Оценочный месяц 1254-05~(?:\s|$)/);
        assert.doesNotMatch(flat, exact);
        assert.match(texts(dna), /2020-09-19>/, 'DNA chat preview still has original dates');

        const focusButton = direct.log.match(/\[2\.(\d+)\] 🧬/);
        assert.ok(focusButton, direct.log);
        const focusDna = run(platform, 'hide-focus-dna', [personSearch, '/html1', '/2 ' + focusButton[1]], '', resume);
        const focusGed = attachment(focusDna, '.ged');
        const focusFlat = attachment(focusDna, '.ged.txt');
        assert.equal(focusGed.name, focusTitle + '.ged');
        assert.equal(focusFlat.name, focusTitle + '.ged.txt');
        assert.deepEqual(focusGed.bytes, direct.files.find(f => f.name === focusGed.name).bytes);
        assert.ok(focusFlat.bytes.toString().startsWith('\uFEFF' + NOT_FOR_GRAFT + '\n'));
        assert.doesNotMatch(focusFlat.bytes.toString(), exact);
        const focusHtml = readHtml(platform, attachment(focusDna, platform === 'tg' ? '.html' : '.zip'), focusTitle);
        assert.equal(focusHtml.data.gedcom, focusGed.bytes.toString());
        checkViewer(focusHtml.data, focusHtml.bytes.toString(), 'LIVE');
        assert.match(texts(focusDna), /1 Живой 1999-12-31/);

        const other = run(platform, 'hide-other-chat', [`!ged ${source}`, '/2 2', '/start', '/gedcom'], '', { ...resume, chat: 2 });
        assert.match(texts(other), /\(hide=0\)/);
        assert.equal(attachment(other, '.ged').bytes.toString(), full);
        const backup = run(platform, 'hide-backup', [`!ged ${source}`, '/2 2'], '', resume);
        assert.equal(backup.files.find(f => f.name === 'Прежнее древо чата.ged')?.bytes.toString(), full);
        const fallback = run(platform, 'hide-backup-fallback', [`!ged ${source}`, '/2 2'], 'backup', { ...resume, backupFailure: 'document', vkWait: 6000 });
        if (platform === 'tg') {
            assert.match(texts(fallback), /Резерв прежнего древа \(текстом\)/);
            assert.match(texts(fallback), /1 JAN 2000\n3 TIME 00:47/);
            assert.match(texts(fallback), /PRIVATEPERSON/);
        } else {
            assert.match(texts(fallback), /замена отменена, прежнее древо цело/);
            assert.doesNotMatch(texts(fallback), /Резерв прежнего древа \(текстом\)|PRIVATEPERSON/);
        }
        const restored = run(platform, 'hide-disabled', ['/start', '>2 /hIdE0@lunarreturns_bot', '/start', '/gedcom', '/links'], '', resume);
        assert.match(texts(restored), /\(hide=1\)[\s\S]*\(hide=0\)/);
        assert.equal(attachment(restored, '.ged').bytes.toString(), full);
        for (const [suffix, upload] of [['.ged', '!ged'], ['.ged.txt', '!txt']]) {
            const file = path.join(tmp, platform + '-death-roundtrip' + suffix);
            fs.writeFileSync(file, attachment(restored, suffix).bytes);
            const round = run(platform, 'death-roundtrip-' + suffix.slice(1), [`${upload} ${file}`, '/2 2', '/gedcom'], '', quick);
            const p = parseGedcom(attachment(round, '.ged').bytes.toString()).indis.find(p => p.birt?.date === '1980-02-06');
            assert.deepEqual([p.deat.yes, p.deat.date, p.deat.time], [true, undefined, undefined]);
        }
        console.log(platform + ': hide persists per chat; GED/HTML/EPUB/PDF, DNA register and full backup OK');
    }
    assert.equal(rendered.tg, rendered.vk, 'Protected GED exports must match between platforms');
}

if (process.argv.includes('--hide-only')) {
    checkHiddenExports();
    process.exit(0);
}

function checkPayloads(platform, result, focused, radius = 1) {
    const ged = result.files.find(f => f.name.endsWith('.ged'));
    const pdf = result.files.find(f => f.name.endsWith('.pdf'));
    const books = result.files.filter(f => f.name.endsWith('.epub'));
    assert.ok(ged && pdf && books.length === 1, 'Wrong artifacts: ' + result.files.map(f => f.name));
    assert.ok(result.files.every(f => !/\.(?:html|zip)$/.test(f.name)));
    assert.match(pdf.bytes.toString('ascii', 0, 8), /^%PDF-/);
    assert.equal(books[0].name, focused ? `${radius} Павел I Петрович Романов 1754-09-20.epub` : 'Древо чата.epub');
    const data = readBook(books[0]);
    compareChart(data, pdf);
    assert.equal(data.gedcom, ged.bytes.toString(), 'Viewer must embed exactly the exported GED');
    assert.ok(Object.keys(data.annotations).length);
    const rows = Object.values(data.annotations).flat();
    assert.ok(rows.some(row => /Романов/.test(row.text)));
    if (!focused && data.gedcom.includes('2 TYPE Постриг')) {
        const annotations = rows.filter(row => row.hero).map(row => row.text).join('\n');
        assert.match(annotations, /Событие: Постриг 1698 в монашестве Маргарита/);
        assert.match(annotations, /Титул: Царь всея Руси 1682\[ соправитель Петра I/);
        assert.match(annotations, /Титул: Царь всея Руси 1696\] соправитель Петра I/);
        assert.match(annotations, /Похоронен: 1886 \(Петропавловский собор, Санкт-Петербург\) перезахоронен/);
        const peter = Object.values(data.annotations).find(lines => lines.some(row => row.hero && /^[-=]*Пётр I Алексеевич /.test(row.text)));
        assert.ok(peter, 'Peter I must have an annotation');
        assert.notEqual(peter[0].hero, true, 'Peter I stays below his parents');
        assert.equal(peter.filter(row => row.hero).length, 1);
        assert.match(peter.find(row => row.hero).text, /1672-05-30 \(Преображенское, Москва, Русское царство\) 1725-01-28/);
        assert.ok(peter.some(row => row.text === '++1689-01-27 (Преображенское, Москва, Русское царство)'));
        assert.ok(peter.some(row => row.xref && row.text === 'Евдокия Фёдоровна Лопухина 1669-07-30' && row.kinship === 'жена'));
        assert.ok(peter.some(row => row.xref && row.text === 'Павел Петрович Романов 1693-01'));
        assert.ok(peter.some(row => row.text === '+++1711-10-14'));
        assert.ok(peter.some(row => row.xref && row.text === 'Наталья Петровна Романова 1713-03-03'));
        const alexey = Object.values(data.annotations).find(lines => lines.some(row => row.hero && /Алексей Михайлович Тишайший/.test(row.text)));
        const natalya = Object.values(data.annotations).find(lines => lines.some(row => row.hero && /Наталья Кирилловна Нарышкина/.test(row.text)));
        assert.match(natalya?.[0].text ?? '', /^=Наталья Кирилловна Нарышкина /);
        assert.equal(natalya[1].text, '+1671-01-22 (Москва, Русское царство)');
        assert.match(natalya[2].text, /^Алексей Михайлович Тишайший /);
        assert.equal(natalya[2].kinship, 'муж');
        assert.equal(natalya.filter(row => row.xref === natalya[2].xref).length, 1);
        assert.ok(!natalya.some(row => row.text.includes('1648-01-16')));
        assert.ok(natalya.some(row => row.xref && /^Пётр I Алексеевич /.test(row.text)));
        assert.ok(natalya.some(row => row.text === '++1689-01-27'));
        assert.ok(alexey?.[0].hero);
        assert.match(alexey[0].text, /^-Алексей Михайлович Тишайший.*\nТитул:/s);
        assert.equal(alexey.filter(row => row.hero).length, 1);
        for (const [date, spouse, child] of [
            ['1648-01-16', 'Мария Ильинична Милославская', 'Дмитрий Алексеевич Романов'],
            ['1671-01-22', 'Наталья Кирилловна Нарышкина', 'Пётр I Алексеевич Великий Романов'],
        ]) {
            const wedding = alexey.findIndex(row => row.text === '+' + date + ' (Москва, Русское царство)');
            assert.ok(wedding > 0);
            assert.ok(alexey[wedding + 1].text.startsWith(spouse));
            assert.equal(alexey[wedding + 1].prefix, '');
            assert.ok(alexey[wedding + 2].text.startsWith(child));
            assert.equal(alexey[wedding + 2].prefix, '--');
        }
    }
    for (const id of Object.keys(data.annotations)) {
        assert.ok(data.gedcom.includes('0 @' + id + '@ INDI') || data.xhtml.includes(`data-xref="${id}"`));
    }
    for (const row of rows.filter(row => row.xref)) {
        assert.ok(Object.hasOwn(data.annotations, row.xref));
        assert.ok(!row.hero);
        assert.ok(row.kinship, `Missing kinship label: ${row.text}`);
        assert.doesNotMatch(row.text, /\n| \(/);
    }
    const count = [...data.gedcom.matchAll(/^0 @[^@]+@ INDI$/gm)].length;
    if (focused) {
        assert.ok(count > 0 && count < 57, 'Focused export must be a subset: ' + count);
        assert.ok(data.heroXref);
        assert.ok(data.gedcom.includes('0 @' + data.heroXref + '@ INDI'));
        const heroRecord = data.gedcom.split('0 @' + data.heroXref + '@ INDI')[1].split('\n0 ')[0];
        assert.match(heroRecord, /Павел I/);
    } else {
        assert.equal(count, 57);
        assert.equal(data.heroXref, null);
    }
    if (platform === 'tg') {
        const documents = result.events.filter(e => e.method === 'sendDocument');
        assert.ok(documents.every(e => e.params.reply_parameters?.message_id && e.params.reply_parameters.allow_sending_without_reply === false));
        assert.equal(documents.find(e => e.params.document.filename.endsWith('.epub')).params.document.type, 'application/epub+zip');
    } else {
        const edits = result.events.filter(e => e.method === 'messages.edit' && e.params.attachment);
        assert.ok(edits.length >= 3);
        assert.ok(edits.some(e => e.params.message && !e.params.message.includes('⏳') && e.params.attachment.split(',').length >= 3));
    }
    return data.gedcom;
}

const setup = ['!ged dev/fixtures/Romanov_family.ged', '/2 2'];
if (process.argv.includes('--tg-cancel-only')) {
    const formats = ['/html', '/epub', '/pdf', '/gedcom'];
    const success = run('tg', 'work-success', [...setup, '/Павел I', ...formats, ...formats.map(c => `>4 ${c}2`)]);
    const docs = success.events.filter(e => e.method === 'editMessageMedia');
    assert.equal(docs.length, 8);
    assert.equal(new Set(docs.map(e => e.params.message_id)).size, 8);
    assert.deepEqual(docs.slice(0, 4).map(e => e.params.document.type),
        ['text/html', 'application/epub+zip', 'application/pdf', 'text/plain']);
    for (const { params } of docs) {
        assert.match(success.log, new RegExp(`\\[${params.message_id}\\] sendMessage:\\n +[^\\n]*⏳`));
        assert.deepEqual(params.reply_markup.inline_keyboard, []);
    }
    assert.ok(!success.events.some(e => e.method === 'sendDocument'));

    for (const failure of ['http-429', 'http-503', 'cancel-before', 'cancel-during']) {
        const failed = run('tg', failure, [...setup, '/html'], failure, { tgPrivate: failure !== 'cancel-during' });
        assert.equal(failed.events.filter(e => e.method === 'editMessageMedia').length, 1);
        assert.ok(!failed.events.some(e => e.method === 'sendDocument'));
        assert.equal(failed.files.length, 0);
        if (failure.startsWith('http-')) assert.match(failed.log, /Не удалось выгрузить HTML/);
        else {
            assert.doesNotMatch(failed.log, /Не удалось выгрузить HTML/);
            assert.match(failed.log, /работа отменена/);
            if (failure === 'cancel-during') {
                assert.match(failed.log, /Только инициатор операции/);
                assert.equal(failed.events.filter(e => e.method === 'deleteMessage').length, 2);
            }
        }
    }

    const flat = run('tg', 'cancel-flat', [...setup, '/csv1', '/links'], 'cancel-pack');
    assert.deepEqual(flat.files.map(f => f.name), ['Древо чата.ged.txt']);
    assert.ok(flat.events.some(e => e.method === 'deleteMessage'));
    assert.ok(flat.events.filter(e => e.method === 'sendDocument').every(e => e.params.reply_parameters.allow_sending_without_reply === false));
    for (const long of [false, true]) {
        const children = Array.from({ length: long ? 150 : 1 }, (_, i) => `--Потомок${i} Длинное Имя 2000-01-01`);
        const branch = run('tg', 'links-branch-' + long, [
            ['-Отец 1950-01-01', '+1970-01-01', 'Мать 1952-01-01', ...children].join('\\n'),
            'Отец 1950-01-01', '>3 /links',
        ]);
        assert.equal(branch.files.length, long ? 1 : 0);
        if (long) assert.equal(branch.events.find(e => e.method === 'sendDocument').params.reply_parameters.allow_sending_without_reply, false);
        else assert.match(branch.log, /-Отец 1950-01-01/);
    }
    const dna = run('tg', 'cancel-dna', [...setup, '/gedcom1', '/html1', '/Павел I', '/8 8', '/html'], 'cancel-dna');
    assert.deepEqual(dna.files.map(f => path.extname(f.name)), ['.ged', '.html'], dna.log);
    assert.ok(dna.events.some(e => e.method === 'deleteMessage'));

    const closeInput = ['Иван 1950-01-02', '/'];
    const panel = run('tg', 'close-button', closeInput);
    const button = panel.log.match(/\[(\d+)\.(\d+)\] ❌/);
    assert.ok(button, panel.log);
    const close = `/${button[1]} ${button[2]}`;
    const closed = run('tg', 'close-panel', [...closeInput, close, '/Иван']);
    assert.match(closed.log, new RegExp(`\\[${button[1]}\\] deleteMessage`));
    assert.match(closed.log, /Иван 1950-01-02/);
    const cannot = run('tg', 'close-failure', [...closeInput, close], 'cannot-delete');
    assert.match(cannot.log, /Не удалось удалить сообщение/);
    assert.doesNotMatch(cannot.log, /клавиатура убрана|toast: закрыто/);

    const fixture = path.join(tmp, 'close-dateless.ged');
    fs.writeFileSync(fixture, ['0 HEAD', '1 CHAR UTF-8', '0 @I1@ INDI', '1 NAME Иван', '1 BIRT', '2 DATE 2 JAN 1950',
        '0 @I42@ INDI', '1 NAME Бездатный', '1 SEX M', '0 @I4@ INDI', '1 NAME Бездатный', '1 SEX F',
        '0 @F1@ FAM', '1 HUSB @I42@', '1 WIFE @I4@', '0 TRLR'].join('\n'));
    const dt = ['!ged ' + fixture, '/2 2', '/Бездатный ~I42', '/Бездатный ~I4'];
    const before = run('tg', 'close-dateless-before', dt);
    const datelessButton = before.log.match(/\[4\.(\d+)\] ❌/);
    assert.ok(datelessButton, before.log);
    const after = run('tg', 'close-dateless-after', [...dt, `/4 ${datelessButton[1]}`]);
    assert.match(after.log, /\[4\] deleteMessage/);
    const dump = name => JSON.parse(fs.readFileSync(path.join(tmp, 'tg-close-dateless-' + name + '.json')));
    assert.deepEqual(dump('after').indi, dump('before').indi);
    assert.deepEqual(dump('after').focus_view.map(v => v.messageId), [6]);
    console.log('TG: single-attempt document edits, work cancellation, strict flat replies and panel close OK');
    process.exit(0);
}
const bundle = ['/gedcom1', '/pdf1', '/epub1'];
const longFocus = path.join(tmp, 'long-focus.ged');
fs.writeFileSync(longFocus, fs.readFileSync(path.join(root, 'dev/fixtures/Romanov_family.ged'), 'utf8')
    .replace(/^(1 NAME [^\r\n]+)(\r?\n)/gm, (_, name, newline) => `${name}${newline}1 NOTE ${'Длинное примечание. '.repeat(60)}${newline}`));
const legacy = path.join(tmp, 'maps-ansi.ged');
const coords = 'https://ya.ru/maps/?pt=33.821283,48.466825&z=13';
fs.writeFileSync(legacy, Buffer.concat([
    Buffer.from('0 HEAD\n1 CHAR ANSI\n0 @I@ INDI\n1 NAME '), Buffer.from([0xcf, 0xe5, 0xf2, 0xf0, 0xee, 0xe2]),
    Buffer.from('\n1 BIRT\n2 DATE 1 JAN 1940\n2 PLAC\n3 MAP\n4 LATI N48.466825\n4 LONG E33.821283\n'
        + '2 NOTE birthnote\n1 DEAT\n2 CAUS fever\n1 RESI\n2 DATE 1921\n2 PLAC Town & district\n'
        + '0 @C@ INDI\n1 NAME Child\n1 BIRT\n2 DATE 1 JAN 1970\n0 @F@ FAM\n1 HUSB @I@\n1 CHIL @C@\n0 TRLR\n'),
]));
const outputs = {};
const flatOutputs = {};
const htmlOutputs = {};
const metadataOnly = process.argv.includes('--metadata-only');
const searchOnly = process.argv.includes('--person-search-only');
const searchFixture = path.join(tmp, 'person-search.ged');
fs.writeFileSync(searchFixture, [
    '0 HEAD', '1 CHAR UTF-8',
    '0 @I1@ INDI', '1 NAME Дометий Муквич', '1 BIRT', '2 DATE 4 AUG 1913',
    '0 @I4720@ INDI', '1 NAME Дометий Муквич', '1 BIRT', '2 DATE 4 AUG 1913',
    '0 @I2@ INDI', '1 NAME Мария Доценко', '1 BIRT', '2 DATE EST 1 JAN 1878',
    '0 @I2276@ INDI', '1 NAME Мария Доценко', '1 BIRT', '2 DATE EST 1 JAN 1878',
    '0 @I42@ INDI', '1 NAME Бездатный', '1 SEX M',
    '0 @I4@ INDI', '1 NAME Бездатный', '1 SEX F',
    '0 @F1@ FAM', '1 HUSB @I42@', '1 WIFE @I4@', '0 TRLR',
].join('\n'));
for (const platform of ['tg', 'vk']) {
    if (!metadataOnly && !process.argv.includes('--loading-only')) {
        const database = 'person-search';
        const result = run(platform, database, ['!ged ' + searchFixture, '/2 2', '/html', '/epub']);
        const html = readHtml(platform, result.files.find(f => /\.(?:html|zip)$/.test(f.name)), 'Древо чата').data;
        const book = readBook(result.files.find(f => f.name.endsWith('.epub')));
        assert.deepEqual(html.keys, book.keys);
        const [ordinary, duplicate, estimated, dateless, otherStub] = ['I1', 'I4720', 'I2276', 'I42', 'I4'].map(x => html.keys[x]);
        assert.equal(ordinary, '/Дометий Муквич 1913-08-04');
        assert.equal(duplicate, '/Дометий Муквич ~I4720 1913-08-04');
        assert.equal(estimated, '/Мария Доценко ~I2276 1878-01-01~');
        assert.equal(dateless, '/Бездатный ~I42');
        assert.equal(otherStub, '/Бездатный ~I4');
        const before = platform === 'tg' ? JSON.parse(fs.readFileSync(path.join(tmp, 'tg-' + database + '.json'))).indi
            : new DatabaseSync(path.join(tmp, 'vk-' + database + '.db'), { readOnly: true });
        const rows = platform === 'tg' ? before : before.prepare('SELECT * FROM indi ORDER BY rowid').all();
        const stale = ordinary.replace('1913-08-04', '1913-08-05');
        const lookup = run(platform, 'person-lookup', [ordinary, duplicate, estimated, dateless, otherStub, stale,
            '/8 2', '/8 4', '/10 5'], '',
            { database, fresh: false });
        const replies = lookup.events.filter(e => e.method === (platform === 'tg' ? 'sendMessage' : 'messages.send'))
            .map(e => ({ text: e.params.text ?? e.params.message, keyboard: e.params.reply_markup ?? JSON.parse(e.params.keyboard || 'null') }));
        const edits = lookup.events.filter(e => e.method === (platform === 'tg' ? 'editMessageText' : 'messages.edit'));
        for (const [i, key] of [ordinary, duplicate, estimated].entries()) {
            assert.ok(replies[i].text.includes(key.slice(1, key.lastIndexOf(' '))), lookup.log);
            const panel = edits.find(({ params }) => (params.text ?? params.message) === replies[i].text.replace(/\n⏳$/, ''));
            const keyboard = replies[i].keyboard ?? panel?.params.reply_markup ?? JSON.parse(panel?.params.keyboard || 'null');
            assert.match(JSON.stringify(keyboard), /👀/);
        }
        for (const [i, key] of [dateless, otherStub].entries()) {
            assert.ok(replies[i + 3].text.includes(key.slice(1)), lookup.log);
            const keyboard = JSON.stringify(replies[i + 3].keyboard);
            assert.doesNotMatch(keyboard, /👀|🌙/);
            for (const button of ['🔔', '🧬', '-+=', '👎', '❌']) assert.ok(keyboard.includes(button), keyboard);
        }
        assert.equal(replies.at(-1).text, 'Ничего не найдено');
        assert.match(lookup.log, /в радиусе нет событий/);
        assert.ok(lookup.events.some(e => (e.params?.text ?? e.params?.message ?? '').includes('Бездатный ~I42')
            && !JSON.stringify(e.params?.reply_markup ?? e.params?.keyboard ?? '').includes('👀')));
        const after = platform === 'tg' ? JSON.parse(fs.readFileSync(path.join(tmp, 'tg-' + database + '.json'))).indi
            : before.prepare('SELECT * FROM indi ORDER BY rowid').all();
        assert.deepEqual(rows, after, 'Copied searches must not mutate people');
        if (platform === 'vk') before.close();
        console.log(platform + ': copied HTML/EPUB person keys and read-only search: OK');
        if (searchOnly) continue;
    }
    if (metadataOnly) {
        const result = run(platform, 'export-metadata', [...setup, '/Павел I', '/epub', '>4 /epub1', '>4 /epub2',
            '/pdf', '>4 /pdf1', '>4 /pdf2']);
        const books = result.files.filter(f => f.name.endsWith('.epub'));
        const pdfs = result.files.filter(f => f.name.endsWith('.pdf'));
        assert.equal(books.length, 3, result.log);
        assert.equal(pdfs.length, 3, result.log);
        for (const [radius, label] of ['Древо чата', 'родители-дети', 'деды-внуки'].entries()) {
            const book = books[radius];
            compareChart(readBook(book), pdfs[radius]);
            const opf = execFileSync('unzip', ['-p', path.join(tmp, `book-${bookCount}.epub`), 'EPUB/package.opf'], { encoding: 'utf8' });
            const info = execFileSync('pdfinfo', ['-'], { input: pdfs[radius].bytes, encoding: 'utf8' });
            if (radius) {
                assert.equal(book.name, `${radius} Павел I Петрович Романов 1754-09-20.epub`);
                assert.match(opf, /<dc:title>Павел I Петрович Романов<\/dc:title>/);
                assert.match(opf, /<dc:date>1754-09-20<\/dc:date>/);
                assert.doesNotMatch(opf, /subtitle|title-type/);
                assert.deepEqual([...opf.matchAll(/<dc:creator>(.*?)<\/dc:creator>/g)].map(m => m[1]),
                    ['Пётр III Фёдорович Романов', 'Екатерина II Алексеевна Великая Ангальт-Цербстская']);
                assert.ok(opf.includes(`<dc:description>Радиус родства ${radius}: ${label}.</dc:description>`));
                assert.match(pdfs[radius].bytes.toString('latin1'), /<< \/Title <FEFF[a-f0-9]+> \/CreationDate \(D:17540920\)/);
                assert.match(info, /^Title:\s+Павел I Петрович Романов$/m);
                assert.match(info, /^CreationDate:.*\b1754\b/m);
                assert.match(info, /^Author:\s+Пётр III Фёдорович Романов; Екатерина II Алексеевна Великая Ангальт-Цербстская$/m);
                assert.ok(info.match(/^Subject:\s+(.*)$/m)?.[1] === `Радиус родства ${radius}: ${label}.`, info);
            } else {
                assert.equal(book.name, `${label}.epub`);
                assert.ok(opf.includes(`<dc:title>${label}</dc:title>`));
                assert.doesNotMatch(opf, /title-type|<dc:description>|<dc:creator>|<dc:date>/);
                assert.match(info, /^Title:\s+Древо чата$/m);
                assert.doesNotMatch(info, /^(Author|Subject|CreationDate):/m);
            }
        }
        console.log(platform + ': EPUB and PDF metadata for the full tree and radii 1 and 2: OK');
        continue;
    }
    const waiting = run(platform, 'command-loading', [...setup, '/Павел I',
        '>4 /bell2', '>4 /pdf2', '>4 /epub2', '>4 /gedcom2', '>4 /links']);
    const messageText = e => e.params?.text || e.params?.message || '';
    const sendMethod = platform === 'tg' ? 'sendMessage' : 'messages.send';
    const editMethod = platform === 'tg' ? 'editMessageText' : 'messages.edit';
    for (const label of ['🔔', '🖨️', '📖', '🧬', '-+=']) {
        const hold = waiting.events.findIndex(e => e.method === sendMethod && messageText(e).endsWith(label + '⏳'));
        assert.ok(hold >= 0, 'missing progress for ' + label);
        const ext = { '🖨️': '.pdf', '📖': '.epub', '🧬': '.ged' }[label];
        if (ext) {
            const file = waiting.events.findIndex(e => platform === 'tg'
                ? e.method === 'editMessageMedia' && e.params.document.filename.endsWith(ext)
                : e.method === 'upload' && e.body.includes(ext + '"'));
            assert.ok(file > hold, label + ': show progress before upload');
            if (platform === 'tg') {
                assert.match(waiting.events[hold].params.reply_markup.inline_keyboard[0][0].callback_data, /^work:cancel:\d+$/);
                assert.deepEqual(waiting.events[file].params.reply_markup.inline_keyboard, []);
            } else assert.ok(waiting.events.some((e, i) => i > file && e.method === 'messages.delete'));
        } else {
            const final = waiting.events.findIndex((e, i) => i > hold && e.method === editMethod
                && /^\d Павел I[^\n]*\n/.test(messageText(e)) && !messageText(e).includes('⏳'));
            assert.ok(final > hold, label + ': replace progress with output');
        }
    }
    if (process.argv.includes('--loading-only')) {
        console.log(platform + ': command loading indicators and cleanup OK');
        continue;
    }
    const deepGed = path.join(tmp, 'command-radii.ged');
    const ancestor = i => 'Ancestor' + String(i).padStart(2, '0');
    const ancestors = Array.from({ length: 10 }, (_, i) => ancestor(i + 1));
    fs.writeFileSync(deepGed, ['0 HEAD', '1 CHAR UTF-8',
        ...['RadiusHero', ...ancestors, 'Unrelated'].flatMap((name, i) =>
            [`0 @I${i}@ INDI`, `1 NAME ${name}`, '1 SEX M', '1 BIRT', `2 DATE 1 JAN ${2000 - i * 25}`]),
        ...ancestors.flatMap((_, i) => [`0 @F${i}@ FAM`, `1 HUSB @I${i + 1}@`, `1 CHIL @I${i}@`]),
        '0 TRLR', ''].join('\r\n'));
    const commandSetup = ['!ged ' + deepGed, '/2 2', '/RadiusHero', '>4 /BeLl9@lunarreturns_bot', '/Unrelated'];
    const radiusProbe = run(platform, 'command-radius-probe', commandSetup, '', { vkWait: 0 });
    const bellAnchor = radiusProbe.log.match(/^\[(\d+)\][^\n]*\n +9 RadiusHero 2000-01-01/m)?.[1];
    assert.ok(bellAnchor, radiusProbe.log);
    assert.match(radiusProbe.log, /\[4\.\d+\] 5(?:️⃣)?(?=\s|$)/u);
    assert.doesNotMatch(radiusProbe.log, /\[4\.\d+\] [6-9](?:️⃣)?(?=\s|$)/u);
    const shortAnchor = radiusProbe.log.match(/^\[(\d+)\] sendMessage:[^\n]*\n +1 Unrelated 1725-01-01$/m)?.[1];
    assert.ok(shortAnchor, radiusProbe.log);

    const formatsByExtension = { gedcom: '.ged', epub: '.epub', pdf: '.pdf', html: platform === 'tg' ? '.html' : '.zip' };
    const commands = ['bell', ...Object.keys(formatsByExtension)];
    const radii = run(platform, 'command-radii', [...commandSetup,
        ...[5, 6, 7, 8, 9].flatMap(r => commands.map(c => `>${r === 6 ? bellAnchor : 4} /${c}${r}`)),
        `>${bellAnchor} /html`, `>${bellAnchor} /bell`, `>${shortAnchor} /bell9`, '>4 /html#1 /fynny0',
        ...commands.flatMap(c => [`/${c}9`, `>1 /${c}9`, `>4 /${c}10`]), '>1 /html0'], '', { vkWait: 0 });
    const bellTexts = radii.events.filter(e => e.method === editMethod).map(messageText);
    const assertMembers = (text, radius, wholeChat = false) => {
        assert.match(text, /\bRadiusHero\b/);
        for (let i = 1; i <= 10; i++) {
            const re = new RegExp(`\\b${ancestor(i)}\\b`);
            if (i <= radius) assert.match(text, re);
            else assert.doesNotMatch(text, re);
        }
        if (wholeChat) assert.match(text, /\bUnrelated\b/);
        else assert.doesNotMatch(text, /\bUnrelated\b/);
    };
    for (const r of [1, 5, 6, 7, 8, 9]) {
        const text = bellTexts.find(text => text.startsWith(`${r} RadiusHero 2000-01-01\n`));
        assert.ok(text, radii.log);
        assertMembers(text, r);
    }
    assertMembers(bellTexts.find(text => !/^\d /.test(text) && text.includes('Unrelated')), 10, true);
    assert.ok(bellTexts.some(text => text.startsWith('1 Unrelated ')), radii.log);
    assert.equal((radii.log.match(/Не удалось найти цитируемую запись/g) || []).length, commands.length);
    assert.match(radii.log, /Отправьте переключатель без ответа/);
    assert.ok(bellTexts.some(text => text.startsWith('/html#1 /fynny0\n') && text.includes('Ничего не найдено')), radii.log);
    assert.doesNotMatch(radii.log, /Ежедневные оповещения о годовщинах (?:включены|выключены)|🧬 (?:GEDCOM|EPUB|PDF|HTML):/);
    if (platform === 'vk') {
        const zip = radii.files.find(f => f.name.endsWith('.zip'));
        assert.ok(zip, radii.log);
        const dir = fs.mkdtempSync(path.join(tmp, 'unzip-'));
        const archive = path.join(dir, 'html.zip');
        fs.writeFileSync(archive, zip.bytes);
        execFileSync('unzip', ['-q', archive, '-d', dir]);
        const { mtimeMs } = fs.statSync(path.join(dir, zip.name.replace(/\.zip$/, '.html')));
        assert.ok(mtimeMs >= zip.startedAt - 2000 && mtimeMs <= Date.now());
    }
    for (const [format, ext] of Object.entries(formatsByExtension)) {
        const files = radii.files.filter(f => f.name.endsWith(ext));
        assert.equal(files.length, format === 'html' ? 7 : 6, radii.log);
        for (const [i, file] of files.entries()) {
            const wholeChat = i === files.length - 1;
            const r = wholeChat ? 10 : Math.min(i + 5, 9);
            const title = wholeChat ? 'Древо чата' : `${r} RadiusHero 2000-01-01`;
            const members = format === 'gedcom' ? file.bytes.toString()
                : format === 'html' ? readHtml(platform, file, title).data.gedcom
                : format === 'epub' ? readBook(file).gedcom
                : execFileSync('pdftotext', ['-layout', '-', '-'], { input: file.bytes, encoding: 'utf8' });
            assertMembers(members, r, wholeChat);
        }
    }
    console.log(platform + ': five text commands at radii 5–9, reply inheritance and whole-chat routing: OK');
    const verifyMapBook = result => {
        const book = result.files.find(f => f.name.endsWith('.epub'));
        assert.ok(book, result.log);
        const data = readBook(book);
        assert.match(data.gedcom, /1 NAME Петров[\s\S]*2 PLAC\n3 MAP\n4 LATI N48\.466825\n4 LONG E33\.821283\n2 NOTE birthnote\n1 DEAT Y\n2 CAUS fever/);
        const row = Object.values(data.annotations).flat().find(row => row.hero && row.text.includes('Петров'));
        assert.doesNotMatch(row.text, /https:\/\//);
        assert.deepEqual(row.links.map(l => [row.text.slice(l.start, l.end), l.href]), [
            ['(48.466825, 33.821283)', coords], ['(Town & district)', 'https://ya.ru/maps/?text=Town%20%26%20district'],
        ]);
    };
    const mapped = run(platform, 'maps-ansi', [`!ged ${legacy}`, '/2 2', '/bell', '/links', '/gedcom', '/epub', '/pdf']);
    verifyMapBook(mapped);
    const mapPdf = mapped.files.find(f => f.name.endsWith('.pdf'));
    assert.ok(mapPdf, mapped.log);
    const comments = [...mapPdf.bytes.toString('latin1').matchAll(/\n<FEFF([a-f0-9]+)>\nendobj/g)]
        .map(([, hex]) => Buffer.from(hex, 'hex').swap16().toString('utf16le')).join('\n');
    assert.ok(comments.includes('(48.466825, 33.821283) ' + coords));
    assert.doesNotMatch(comments, /https:\/\/ya\.ru\/maps\/\?text=/);
    const flat = mapped.files.find(f => f.name.endsWith('.ged.txt'));
    assert.ok(flat?.bytes.toString().includes(coords));
    const flatMap = path.join(tmp, platform + '-maps.ged.txt');
    fs.writeFileSync(flatMap, flat.bytes);
    verifyMapBook(run(platform, 'maps-flat', [`!txt ${flatMap}`, '/2 2', '/epub']));
    const onlyGed = result => {
        assert.equal(result.files.length, 1, result.log);
        assert.match(result.files[0].name, /\.ged$/);
        assert.ok(!result.events.some(e => e.method === 'viewerAnnotations'));
        return result.files[0].bytes.toString();
    };
    const full = run(platform, 'full', [...setup, '/bell', '/gedcom']);
    assert.match(full.log, /✅ древо: персон 57, семей 13, детей 43/);
    assert.match(full.log, /bell chat: 67->67 строк/);
    outputs[platform] = onlyGed(full);
    const menu = run(platform, 'chat-menu', [...setup, '/']);
    const chatButton = [...menu.log.matchAll(/\[(\d+)\.(\d+)\] 🧬/g)].at(-1);
    assert.ok(chatButton, menu.log);
    const tap = `/${chatButton[1]} ${chatButton[2]}`;
    const chatTap = run(platform, 'chat-button', [...setup, '/', ...bundle, tap]);
    assert.equal(checkPayloads(platform, chatTap, false), outputs[platform]);
    if (platform === 'vk') {
        const progress = chatTap.events.filter(e => e.method === 'messages.edit' && e.params?.attachment && e.params.message?.includes('⏳'));
        assert.deepEqual(progress.map(e => e.params.attachment.split(',').length), [1, 2, 3, 4]);
        assert.equal(chatTap.events.filter(e => e.method === 'viewerAnnotations').length, 1);
    }
    assert.deepEqual(chatTap.files.map(f => path.extname(f.name)).sort(), ['.epub', '.ged', '.pdf', '.txt']);
    assert.match(outputs[platform], /1 EVEN\n2 TYPE Постриг\n2 DATE 1698\n2 NOTE в монашестве Маргарита/);
    assert.match(outputs[platform], /1 TITL Царь всея Руси\n2 DATE FROM 1682\n2 NOTE соправитель Петра I\n1 TITL Царь всея Руси\n2 DATE TO 1696\n2 NOTE соправитель Петра I/);
    const romanovFlat = run(platform, 'flat-full', ['!txt dev/fixtures/Romanov_family.ged.txt', '/2 2', '/bell', '/gedcom']);
    assert.match(romanovFlat.log, /✅ древо: персон 57, семей 13, детей 43/);
    assert.match(romanovFlat.log, /bell chat: 67->67 строк/);
    flatOutputs[platform] = onlyGed(romanovFlat);
    const focus = run(platform, 'focus-reply', [...setup, '/Павел I', '>4 /gedcom1']);
    const radiusOne = onlyGed(focus);
    const books = run(platform, 'epub', [...setup, '/Павел I', '/epub', '>4 /epub', '>4 /epub2', '>4 /gedcom2']);
    const epubs = books.files.filter(f => f.name.endsWith('.epub'));
    assert.equal(epubs.length, 3, books.log);
    assert.equal(books.files.filter(f => f.name.endsWith('.ged')).length, 1, 'Only /gedcom2 attaches GEDCOM');
    assert.equal(books.files.filter(f => f.name.endsWith('.pdf')).length, 0);
    if (platform === 'tg') {
        const docs = books.events.filter(e => e.method === 'editMessageMedia' && e.params.document.filename.endsWith('.epub'));
        assert.equal(docs.length, 3);
        assert.ok(docs.every(e => e.params.document.type === 'application/epub+zip' && e.params.message_id));
    }
    const radiusTwo = books.files.find(f => f.name.endsWith('.ged')).bytes.toString();
    for (const [index, expected] of [outputs[platform], radiusOne, radiusTwo].entries()) {
        assert.equal(epubs[index].name, index ? `${index} Павел I Петрович Романов 1754-09-20.epub` : 'Древо чата.epub');
        const payload = readBook(epubs[index]);
        assert.equal(payload.gedcom, expected);
        assert.equal(Boolean(payload.heroXref), index > 0);
        if (index > 0) assert.match(payload.annotations[payload.heroXref].find(row => row.hero).text, /Павел I/);
    }
    const button = [...focus.log.matchAll(/\[4\.(\d+)\] 🧬/g)].at(-1);
    assert.ok(button, focus.log);
    const radiusButton = [...focus.log.matchAll(/\[4\.(\d+)\] 2(?=\s|$)/g)].at(-1);
    assert.ok(radiusButton, focus.log);
    const bellButton = [...focus.log.matchAll(/\[4\.(\d+)\] 🔔/g)].at(-1);
    assert.ok(bellButton, focus.log);
    const select = '/4 ' + radiusButton[1];
    const focusTap = '/4 ' + button[1];
    const isFocusEdit = e => platform === 'tg'
        ? e.method === 'editMessageText' && e.params.message_id === 4
        : e.method === 'messages.edit' && e.params.conversation_message_id === '12';
    const focusEdits = events => events.filter(isFocusEdit).map(messageText);
    const switched = run(platform, 'select-radius', [...setup, '/Павел I', select]);
    const toast = switched.events.findIndex(({ method, params }) => platform === 'tg'
        ? method === 'answerCallbackQuery' && params.text === 'деды-внуки'
        : method === 'messages.sendMessageEventAnswer' && JSON.parse(params.event_data).text === 'деды-внуки');
    assert.ok(toast >= 0, switched.log);
    const beforeTap = switched.events.slice(0, toast);
    const initialHeader = '1 Павел I Петрович Романов 1754-09-20 1801-03-11';
    assert.ok(beforeTap.some(e => e.method === (platform === 'tg' ? 'sendMessage' : 'messages.send')
        && messageText(e) === initialHeader + (platform === 'tg' ? '\n⏳' : '')), switched.log);
    assert.deepEqual(focusEdits(beforeTap), platform === 'tg' ? [initialHeader] : []);
    assert.deepEqual(focusEdits(switched.events.slice(toast + 1)), ['2 Павел I Петрович Романов 1754-09-20 1801-03-11']);
    const rang = run(platform, 'ring-selected-radius', [...setup, '/Павел I', select, '/4 ' + bellButton[1]]);
    const bellEdits = focusEdits(rang.events);
    assert.match(bellEdits.at(-2), /^2 Павел I[^\n]*\n🔔⏳$/);
    assert.match(bellEdits.at(-1), /^2 Павел I[^\n]*\n[\s\S]+/);
    assert.doesNotMatch(bellEdits.at(-1), /⏳/);

    const filesOf = result => result.files.map(f => f.name.match(/(?:\.ged\.txt|\.[^.]+)$/)[0]);
    const htmlExt = platform === 'tg' ? '.html' : '.zip';
    const chatTitle = 'Древо чата';
    const focusTitle = radius => `${radius} Павел I Петрович Романов 1754-09-20`;
    const editsFor = (result, tapCommand) => {
        const n = Number(tapCommand.match(/^\/(\d+)/)[1]);
        // VK gives bot messages a separate conversation ID sequence starting at 11.
        const cmid = 10 + [...result.log.matchAll(/^\[(\d+)\] sendMessage:/gm)].filter(match => Number(match[1]) <= n).length;
        return result.events.filter(e => e.method === editMethod && (platform === 'tg'
            ? e.params.message_id === n
            : e.params.conversation_message_id === String(cmid)) && messageText(e) && !messageText(e).includes('⏳'));
    };
    const checkRegisterFile = file => {
        assert.deepEqual(file.bytes.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
        assert.match(file.bytes.toString(), /Романов/);
    };
    const short = run(platform, 'register-short', ['Ада Байрон 1815-12-10', '/']);
    const shortButton = [...short.log.matchAll(/\[(\d+)\.(\d+)\] 🧬/g)].at(-1);
    assert.ok(shortButton, short.log);
    const shortTap = `/${shortButton[1]} ${shortButton[2]}`;
    const register = run(platform, 'register-unlinked', ['Ада Байрон 1815-12-10', '/', shortTap]);
    assert.deepEqual(register.files, []);
    assert.match(messageText(editsFor(register, shortTap).at(-1) || {}), /Ада Байрон 1815-12-10/);
    const overflow = run(platform, 'register-focus-overflow', [`!ged ${longFocus}`, '/2 2', '/Павел I', select, focusTap]);
    assert.deepEqual(filesOf(overflow), ['.ged.txt'], overflow.log);
    checkRegisterFile(overflow.files[0]);
    const longText = overflow.files[0].bytes.toString();
    assert.match(longText, /^\uFEFF#not for cut and graft\n/);
    const preview = messageText(editsFor(overflow, focusTap).at(-1) || {});
    assert.match(preview, /^2 Павел I[^\n]*\n#not for cut and graft\n[\s\S]*✂️$/);
    assert.ok(preview.length <= 4000 && longText.length > 4000);

    const wait = platform === 'vk' ? ['!wait 3500'] : [];
    const formats = run(platform, 'live-format-flags', [...setup, '/', tap, ...wait,
        ...bundle, '/HtMl1@lunarreturns_bot', tap, ...wait,
        '/gedcom0', '/pdf0', '/epub0', tap, ...wait, '/html0', tap]);
    const uploadedFormats = filesOf(formats);
    assert.equal(uploadedFormats.length, 9, formats.log);
    for (const [start, expected] of [[0, ['.ged.txt']], [1, ['.ged.txt', '.ged', '.pdf', '.epub', htmlExt]],
        [6, ['.ged.txt', htmlExt]], [8, ['.ged.txt']]]) {
        assert.deepEqual(uploadedFormats.slice(start, start + expected.length).sort(), expected.sort(), formats.log);
    }
    const confirmations = formats.events.filter(e => e.method === sendMethod).map(messageText);
    for (const key of ['GEDCOM', 'PDF', 'EPUB', 'HTML']) {
        assert.ok(confirmations.some(text => new RegExp(`^🧬 ${key}: включ[её]н`, 'i').test(text)));
        assert.ok(confirmations.some(text => new RegExp(`^🧬 ${key}: выключ[её]н`, 'i').test(text)));
    }
    const chatFinal = editsFor(formats, tap);
    assert.equal(chatFinal.length, 4, formats.log);
    assert.ok(chatFinal.every(e => messageText(e).includes('✂️') && messageText(e).length <= 4000));
    if (platform === 'vk') {
        assert.deepEqual(chatFinal.map(e => e.params.attachment?.split(',').length), [1, 5, 2, 1]);
    }
    const registers = formats.files.filter(f => f.name.endsWith('.ged.txt'));
    for (const file of registers) {
        checkRegisterFile(file);
        assert.deepEqual(file.bytes, registers[0].bytes);
    }
    const htmlFiles = formats.files.filter(f => f.name.endsWith(htmlExt));
    const mixedHtml = readHtml(platform, htmlFiles[0], chatTitle);
    const htmlOnly = readHtml(platform, htmlFiles[1], chatTitle);
    assert.ok(htmlOnly.bytes.equals(mixedHtml.bytes), 'PDF and EPUB flags must not affect standalone HTML');
    const { gedcom, heroXref, annotations, births, keys, xhtml } = readBook(formats.files.find(f => f.name.endsWith('.epub')));
    assert.match(xhtml, /<svg[^>]*\bid="life-chart"/);
    const undatedDeaths = parseGedcom(gedcom).indis.filter(p => p.deat?.yes && !p.deat.date).map(p => p.__xref);
    assert.deepEqual(mixedHtml.data, { gedcom, heroXref, annotations, births, keys,
        ...(undatedDeaths.length ? { undatedDeaths } : {}) });
    assert.ok(Object.values(births).includes('1754-09-20'));
    assert.equal(gedcom, outputs[platform]);
    assert.equal(heroXref, null);
    assert.ok(Object.keys(annotations).length > 0);

    const replies = run(platform, 'html-reply-and-focus', [...setup, '/Павел I', select,
        '>4 /html', '>4 /HtMl1@lunarreturns_bot', '>4 /html2', '>1 /html1', focusTap, ...wait,
        '/html1', '>4 /html0', focusTap, ...wait, '/html0', focusTap, ...wait, '/html']);
    assert.deepEqual(filesOf(replies), Array(5).fill(htmlExt), replies.log);
    assert.match(replies.log, /Не удалось найти цитируемую запись/);
    assert.match(replies.log, /Отправьте переключатель без ответа/);
    const focusFinal = editsFor(replies, focusTap).filter(e => messageText(e).includes('#not for cut and graft'));
    assert.equal(focusFinal.length, 3, replies.log);
    assert.ok(focusFinal.every(e => /^2 Павел I.*\n#not for cut and graft\n/.test(messageText(e))));
    if (platform === 'vk') {
        assert.equal(focusFinal[1].params.attachment?.split(',').length, 1);
        assert.equal(focusFinal[2].params.attachment, '', 'The old VK attachment must be cleared explicitly');
    }
    const replyHtml = replies.files.slice(0, 4).map((f, i) => readHtml(platform, f, focusTitle(i === 1 ? 1 : 2)));
    for (const [i, { data }] of replyHtml.entries()) {
        assert.equal(data.gedcom, i === 1 ? radiusOne : radiusTwo);
        assert.ok(data.heroXref);
        assert.match(data.annotations[data.heroXref].find(row => row.hero).text, /Павел I/);
    }
    assert.ok(replyHtml[0].bytes.equals(replyHtml[2].bytes), 'Inherited and explicit radius 2 must match');
    assert.ok(replyHtml[0].bytes.equals(replyHtml[3].bytes), 'The focus button and reply must export the same HTML');
    assert.ok(readHtml(platform, replies.files.at(-1), chatTitle).bytes.equals(mixedHtml.bytes), 'One-shot HTML ignores flags');
    if (platform === 'tg') {
        const docs = [...formats.events, ...replies.events].filter(e => e.params.document?.filename.endsWith('.html'));
        assert.equal(docs.length, 7);
        assert.ok(docs.every(e => e.params.document.type === 'text/html' && (e.method === 'editMessageMedia'
            ? e.params.message_id : e.params.reply_parameters?.allow_sending_without_reply === false)));
    }
    htmlOutputs[platform] = [mixedHtml.bytes, ...replyHtml.slice(0, 2).map(html => html.bytes)];

    const recordReply = run(platform, 'html-and-bell-record-reply', ['Иван 1950-01-02',
        '-Иван 1950-01-02\\n+1973-06-10\\nМария 1952-02-03\\n--Пётр 1975-03-04',
        '>1 /html1', '/bell0', '>1 /bell0', '>1 /bell1', '/bell']);
    assert.deepEqual(filesOf(recordReply), [htmlExt], recordReply.log);
    const recordData = readHtml(platform, recordReply.files[0], '1 Иван 1950-01-02').data;
    assert.match(recordData.annotations[recordData.heroXref].find(row => row.hero).text, /Иван 1950-01-02/);
    const recordMessages = recordReply.events.filter(e => e.method === sendMethod).map(messageText);
    assert.equal(recordMessages.filter(text => /^Ежедневные оповещения о годовщинах /.test(text)).length, 1);
    assert.ok(recordMessages.includes('Ежедневные оповещения о годовщинах выключены.'));
    assert.match(recordReply.log, /Отправьте переключатель без ответа/);
    assert.match(recordReply.log, /bell text: Иван 1950-01-02 радиус 1/);
    assert.match(recordReply.log, /bell chat: [1-9]\d*->[1-9]\d* строк/);

    const linksButton = [...menu.log.matchAll(/\[(\d+)\.(\d+)\] -\+=/g)].find(match => match[1] === chatButton[1]);
    assert.ok(linksButton, menu.log);
    const stored = run(platform, 'store-html-flag', ['/html1']);
    assert.deepEqual(filesOf(stored), [], 'A format toggle must not export');
    const persisted = run(platform, 'persisted-html', [...setup, '/', tap], '', { database: 'store-html-flag', fresh: false });
    assert.deepEqual(filesOf(persisted).sort(), ['.ged.txt', htmlExt].sort(), persisted.log);
    const otherChat = run(platform, 'isolated-chat', [...setup, '/', tap, ...wait, `/${linksButton[1]} ${linksButton[2]}`],
        '', { database: 'store-html-flag', fresh: false, chat: 2 });
    assert.deepEqual(filesOf(otherChat).sort(), ['.csv', '.ged.txt', '.ged.txt'], otherChat.log);
    const plain = bytes => bytes.toString().replace(/^\uFEFF(?:#not for cut and graft\n)?/, '');
    for (const file of otherChat.files.filter(f => f.name.endsWith('.ged.txt'))) {
        assert.equal(plain(file.bytes), plain(registers[0].bytes), 'The full register must match the -+= export');
    }

    const inherited = run(platform, 'export-radius', [...setup, '/Павел I', '/4 ' + radiusButton[1],
        '>4 /epub', '>4 /epub1', '>4 /pdf', '>4 /pdf1', '>4 /gedcom', '!wait 300', '>4 /gedcom1', '!wait 300', '/pdf']);
    const inheritedBooks = inherited.files.filter(f => f.name.endsWith('.epub'));
    const inheritedGeds = inherited.files.filter(f => f.name.endsWith('.ged'));
    const inheritedPdfs = inherited.files.filter(f => f.name.endsWith('.pdf'));
    assert.equal(inheritedBooks.length, 2, inherited.log);
    assert.equal(inheritedGeds.length, 2, inherited.log);
    assert.equal(inheritedPdfs.length, 3, inherited.log);
    assert.equal(inheritedPdfs.filter(f => f.name === 'Древо чата.pdf').length, 1);
    for (const [r, ged] of [[1, radiusOne], [2, radiusTwo]]) {
        const atRadius = files => files.filter(f => f.name.startsWith(r + ' Павел I '));
        assert.equal(atRadius(inheritedGeds)[0].bytes.toString(), ged);
        assert.equal(atRadius(inheritedBooks).length, 1);
        const payload = readBook(atRadius(inheritedBooks)[0]);
        assert.equal(payload.gedcom, ged);
        const pdfs = atRadius(inheritedPdfs);
        assert.equal(pdfs.length, 1);
        assert.match(compareChart(payload, pdfs[0]), /Павел I/);
    }
    const limited = run(platform, 'export-limits', [...setup, '/', ...bundle, '/html1', tap], 'limits');
    assert.doesNotMatch(limited.log, /Unexpected render/);
    assert.ok(limited.files.some(f => f.name.endsWith('.ged')));
    assert.ok(limited.files.every(f => !/\.(?:pdf|epub|html|zip)$/.test(f.name)));
    const messages = limited.events.map(e => e.params?.text || e.params?.message || '').join('\n');
    assert.match(messages, /PDF: лимит 1000 персон.*1001/);
    assert.match(messages, /EPUB: лимит 10000 персон.*10001/);
    assert.match(messages, /HTML: лимит 10000 персон.*10001/);
    const notice = limited.events.findIndex(e => (e.params?.message || e.params?.text)?.startsWith('💥 Диаграмма не построена:'));
    const finished = limited.events.findIndex(e => (e.params?.message || e.params?.text)?.includes('EPUB: лимит'));
    assert.ok(notice >= 0 && notice < finished, 'PDF failure notice must precede the final export edit');
    const tapped = run(platform, 'focus-button', [...setup, '/Павел I', ...bundle, '/4 ' + button[1]]);
    assert.equal(checkPayloads(platform, tapped, true), radiusOne);
    const finalized = tapped.events.filter(e => ['editMessageText', 'messages.edit'].includes(e.method))
        .filter(e => platform === 'tg' ? e.params.message_id === 4 : e.params.conversation_message_id === '12');
    assert.ok(finalized.length);
    assert.ok(!(finalized.at(-1).params.text || finalized.at(-1).params.message).includes('⏳'));
    assert.ok(platform === 'tg' ? finalized.at(-1).params.reply_markup : finalized.at(-1).params.keyboard);
    for (const failure of ['epub', 'ged', 'pdf', 'generation']) {
        const failed = run(platform, 'fail-' + failure, [...setup, '/Павел I', ...bundle, '/4 ' + button[1]], failure);
        assert.match(failed.log, /injected/);
        const missing = failure === 'generation' ? 'epub' : failure;
        const expected = ['ged', 'pdf', 'epub'].filter(e => e !== missing);
        for (const e of expected) assert.ok(failed.files.some(f => f.name.endsWith('.' + e)), e + ' lost after ' + failure);
        assert.ok(!failed.files.some(f => f.name.endsWith('.' + missing)));
        const edits = failed.events.filter(e => ['editMessageText', 'messages.edit'].includes(e.method));
        const finalText = edits.at(-1).params.text || edits.at(-1).params.message;
        assert.ok(failed.events.some(e => /Не удалось выложить файлы|Диаграмма не построена/.test(messageText(e))));
        assert.ok(!finalText.includes('⏳'));
        assert.ok(platform === 'tg' ? edits.at(-1).params.reply_markup : edits.at(-1).params.keyboard);
    }
    console.log(platform + ': Romanov GED/flat import and bell, DNA register and flags, HTML transport/replies, isolated failures OK');
}
if (!searchOnly && !metadataOnly && !process.argv.includes('--loading-only')) {
    assert.equal(outputs.tg, outputs.vk, 'Full GED exports must match between platforms');
    assert.equal(flatOutputs.tg, flatOutputs.vk, 'Full flat-import GED exports must match between platforms');
    for (const [i, bytes] of htmlOutputs.tg.entries()) {
        assert.ok(bytes.equals(htmlOutputs.vk[i]), `Standalone HTML bytes must match between transports (sample ${i + 1})`);
    }
    console.log('Mirrored viewer REPL checks: OK');
}
