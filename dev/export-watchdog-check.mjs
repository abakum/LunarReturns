import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const bundle = new URL('../tgcloud/', import.meta.url);
const sdkUrl = 'data:text/javascript,' + encodeURIComponent(`export const { api, db } = globalThis.exportWatchdogTestSdk;`);
const realImport = specifier => import(new URL(specifier, bundle));

test('export watchdog fences lost steps, preserves publication and reaps boundedly', async t => {
    const sql = new DatabaseSync(':memory:');
    t.after(() => sql.close());
    sql.exec(`CREATE TABLE ged_export_job (job_key TEXT PRIMARY KEY, progress TEXT NOT NULL, expires INTEGER NOT NULL);
        CREATE TABLE ged_export_part (job_key TEXT, kind TEXT, seq INTEGER, content TEXT, expires INTEGER, UNIQUE(job_key,kind,seq));
        CREATE TABLE runtime_journal (chat_id INTEGER PRIMARY KEY, content TEXT);`);
    const calls = [], messages = [];
    let loseNotice = false, rateLimitNotice = false, deferredRun;
    const db = {
        async run(query, args) {
            if (deferredRun && /INSERT INTO ged_export_part/.test(query)) await deferredRun;
            return { rowsAffected: Number(sql.prepare(query).run(args).changes) };
        },
        async all(query, args) { return sql.prepare(query).all(args); },
        select() { return { from: () => ({ where: key => ({ get: () => sql.prepare('SELECT job_key AS key,progress,expires FROM ged_export_job WHERE job_key=?').get(key) }) }) }; },
    };
    const api = {
        async editMessageReplyMarkup(params) {
            calls.push(params);
            if (params.message_id === 42) throw Object.assign(new Error('message to edit not found'), { code: 400 });
        },
        async sendMessage(params) {
            messages.push(params);
            if (loseNotice) throw new Error('Connection lost after sending');
            if (rateLimitNotice) throw Object.assign(new Error('Rate limited'), { code: 429, parameters: { retry_after: 3 } });
            return { message_id: 1000 + messages.length };
        },
    };
    globalThis.exportWatchdogTestSdk = { api, db };
    const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
        if (!context.parentURL?.startsWith(bundle.href)) return nextResolve(specifier, context);
        if (specifier === 'sdk') return { url: sdkUrl, shortCircuit: true };
        if (specifier === 'sdk/db') return { url: 'data:text/javascript,export const eq=(a,b)=>b', shortCircuit: true };
        if (specifier === '../schema.js') return { url: 'data:text/javascript,export const gedExportJob={key:true},runtimeJournal={}', shortCircuit: true };
        if (specifier === './gedcom-job.js') return { url: 'data:text/javascript,export const emptyButtons={inline_keyboard:[]},gedcomBudget=9000', shortCircuit: true };
        return nextResolve(specifier, context);
    } });
    t.after(() => { hooks.deregister(); delete globalThis.exportWatchdogTestSdk; });
    const w = await realImport('lib/export-watchdog.js');
    const errors = [];
    const journal = { step() {}, error(_stage, err) { errors.push(err); } };
    let now = 100000;
    const realNow = Date.now;
    Date.now = () => now;
    t.after(() => { Date.now = realNow; });
    const read = (chat, id) => db.select().from().where(`read:${chat}:${id}`).get();
    const life = (chat, id) => w.exportState(read(chat, id)).lifecycle;
    const start = (chatId, id, overrides) => w.createExport(chatId, id, { status: 'files', ...overrides });
    const claim = row => { const { chatId, id, step, attempt, status, panelId } = w.exportState(row); return w.claimExport(chatId, id, step, attempt, status, panelId); };
    const write = (row, seq = 0) => {
        const owner = w.exportSqlOwner(row);
        return db.run(`INSERT INTO ged_export_part SELECT :partKey,'bytes',:seq,'data',180000 WHERE (${owner.sql})`,
            { ...owner.args, ':partKey': w.exportPartPrefix(w.exportState(row)) + '0', ':seq': seq });
    };
    const run = await claim(await start(1, 'cut', { threadId: 9, parent: 42, files: {
        0: { panel: 43, phase: 'done', confirmed: true }, 1: { panel: 44, phase: 'publishing' },
    } }));
    assert.ok(run);
    const sibling = await start(1, 'sibling');
    const other = await start(2, 'cut');
    assert.equal((await write(run)).rowsAffected, 1);
    assert.equal((await write(await claim(other))).rowsAffected, 1);
    await w.nextExport(read(2, 'cut'), w.exportState(read(2, 'cut')), now + 120000);
    let unblock;
    deferredRun = new Promise(resolve => { unblock = resolve; });
    const lateInsert = write(run, 1);
    now += 17999;
    await w.sweepExportWatchdog(journal);
    assert.equal(life(1, 'cut'), 'running');
    now++;
    loseNotice = true;
    await w.sweepExportWatchdog(journal);
    unblock();
    deferredRun = null;
    assert.equal((await lateInsert).rowsAffected, 0);
    assert.equal(life(1, 'cut'), 'failed');
    assert.equal(life(1, 'sibling'), 'queued');
    assert.equal(life(2, 'cut'), 'queued');
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM ged_export_part').get().n, 1);
    assert.deepEqual(calls.map(c => c.message_id), [42, 44]);
    assert.deepEqual(messages[0].reply_parameters, { message_id: 42, allow_sending_without_reply: true });
    assert.equal(messages[0].message_thread_id, 9);
    assert.match(messages[0].text, /Не удалось подтвердить/);
    assert.equal(w.exportState(read(1, 'cut')).notice, 'unconfirmed');
    assert.equal(await start(1, 'cut'), null, 'A replay cannot overwrite cleanup or tombstones');
    await w.sweepExportWatchdog(journal);
    assert.equal(messages.length, 1);
    loseNotice = false;
    const active = await claim(sibling);
    now += 9010;
    const lostHandoff = await w.nextExport(active, w.exportState(active));
    assert.ok(lostHandoff);
    assert.equal(await claim(active), null);
    now += 31000;
    await w.sweepExportWatchdog(journal);
    assert.equal(life(1, 'sibling'), 'queued');
    now += 30000;
    await w.sweepExportWatchdog(journal);
    assert.equal(life(1, 'sibling'), 'failed');
    assert.match(messages[1].text, /Выгрузка прервана/);
    assert.equal(messages[1].reply_parameters, undefined);
    assert.equal(await claim(read(2, 'cut')), null, 'Retry cannot start before notBefore');
    now = 225000;
    const successor = await claim(read(2, 'cut'));
    assert.ok(successor);
    const terminal = await w.finishExport(successor, journal, 'done');
    assert.ok(terminal);
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM ged_export_part').get().n, 0);
    now += 86400001;
    await w.sweepExportWatchdog(journal);
    assert.equal(read(1, 'cut'), undefined);
    assert.equal(read(2, 'cut'), undefined);
    const reused = await start(1, 'cut');
    assert.ok(reused);
    assert.equal(await claim(run), null, 'A stale delivery cannot claim a reused ID after retention');
    assert.equal(errors.length, 1);

    const large = await claim(await start(16, 'large', { threadId: 55, files: { 0: { panel: 98, phase: 'ready' } } }));
    for (let seq = 0; seq < 75; seq++) await write(large, seq);
    now += 18000;
    await w.sweepExportWatchdog(journal);
    assert.equal(life(16, 'large'), 'cleanup_pending');
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM ged_export_part').get().n, 11);
    assert.equal(w.exportState(read(16, 'large')).notice, 'sent', 'Report while blocks remain');
    const afterLargeNotice = messages.length;
    assert.equal(await start(16, 'large'), null, 'Admission cannot overwrite pending cleanup');
    await w.sweepExportWatchdog(journal);
    assert.equal(life(16, 'large'), 'failed');
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM ged_export_part').get().n, 0);
    assert.equal(messages.length, afterLargeNotice);
    assert.deepEqual(messages.at(-1).reply_parameters, { message_id: 98, allow_sending_without_reply: true });
    assert.equal(messages.at(-1).message_thread_id, 55);

    const origin = { kind: 'callback', origin: true, source: 70, threadId: 11, format: 'epub' };
    const stale = await claim(await start(23, 'stale', { ...origin, textPublication: 'sending', files: { 0: { panel: 70, phase: 'publishing' } } }));
    assert.equal(await start(23, 'repeat', origin), null, 'Panel ownership is exclusive even for two chat readers');
    assert.ok(await start(23, 'sibling-panel', { ...origin, source: 71 }));
    assert.equal((await write(stale)).rowsAffected, 1);
    now += 18001;
    const latest = await start(23, 'latest', origin);
    assert.ok(latest, 'An expired panel lease does not block a successor');
    const history = calls.length;
    await w.sweepExportWatchdog(journal);
    assert.equal(calls.length, history, 'Watchdog cannot touch a panel used by a newer attempt');
    assert.deepEqual(messages.at(-1).reply_parameters, { message_id: 70, allow_sending_without_reply: true });
    assert.equal(messages.at(-1).message_thread_id, 11);
    assert.match(messages.at(-1).text, /Не удалось подтвердить публикацию/);
    assert.match(sql.prepare('SELECT content FROM runtime_journal WHERE chat_id=23').get().content, /id=stale watchdog=running step=0/);
    assert.equal(life(23, 'stale'), 'failed');
    assert.equal(life(23, 'latest'), 'queued');
    assert.equal((await write(stale, 1)).rowsAffected, 0);
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM ged_export_part').get().n, 0);

    await claim(await start(24, 'epub', origin));
    const epubNotices = () => messages.filter(message => message.chat_id === 24);
    now += 18001;
    rateLimitNotice = true;
    await w.sweepExportWatchdog(journal);
    await w.sweepExportWatchdog(journal);
    assert.equal(epubNotices().length, 1);
    assert.match(epubNotices()[0].text, /Выгрузка EPUB прервана/);
    now += 3000;
    await w.sweepExportWatchdog(journal);
    now += 3000;
    await w.sweepExportWatchdog(journal);
    assert.equal(w.exportState(read(24, 'epub')).notice, 'failed');
    rateLimitNotice = false;
    await w.sweepExportWatchdog(journal);
    assert.equal(epubNotices().length, 3);

    await claim(await start(25, 'published', { ...origin, confirmed: true }));
    now += 18001;
    await w.sweepExportWatchdog(journal);
    assert.equal(life(25, 'published'), 'done');
    assert.equal(messages.find(message => message.chat_id === 25)?.text, 'Выгрузка опубликована.');
});
