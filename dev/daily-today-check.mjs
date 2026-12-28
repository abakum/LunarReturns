import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const bundle = new URL('../.tgcloud/build/tgcloud/', import.meta.url);
const source = existsSync(new URL('tasks/dailyToday.js', bundle)) ? bundle : new URL('../tgcloud/', import.meta.url);
const dir = mkdtempSync(join(tmpdir(), 'lr-daily-today-'));
process.env.LR_DEV_DB = join(dir, 'db.json');
const hooks = registerHooks({ resolve(specifier, ctx, next) {
    if (ctx.parentURL?.startsWith(source.href) && (specifier === 'sdk' || specifier === 'sdk/db')) {
        return next(new URL(`./sdk-mock/${specifier === 'sdk' ? 'index' : 'db'}.js`, import.meta.url).href, ctx);
    }
    return next(specifier, ctx);
} });
const { db, BotApiError, withBotApi, withTaskQueue } = await import('./sdk-mock/index.js');
const { fam, indi, settings, dailyTodayWork, dailyTodayDelivery, importTaskState, runtimeJournal } = await import(new URL('schema.js', source));
const { default: dailyToday, sweepDailyToday } = await import(new URL('tasks/dailyToday.js', source));
const { default: manualToday } = await import(new URL('tasks/manualToday.js', source));
const { default: treeWatchdog } = await import(new URL('tasks/treeWatchdog.js', source));
const { default: message } = await import(new URL('handlers/message.js', source));
const { eq } = await import('./sdk-mock/db.js');
after(() => { hooks.deregister(); rmSync(dir, { force: true, recursive: true }); });

async function withManualQueue(run) {
    const queue = [];
    return withTaskQueue((name, input, options) => {
        assert.equal(name, 'manualToday');
        queue.push({ input, at: Date.now() + (options?.delay ?? 0) * 1000 });
    }, async () => {
        const drain = async () => {
            for (let i = 0; i < 60; i++) {
                const at = queue.findIndex(work => work.at <= Date.now());
                if (at < 0) return;
                const [{ input }] = queue.splice(at, 1);
                await Promise.all([manualToday(input), manualToday(input)]);
            }
            assert.fail('Unexpected manual Today continuation loop');
        };
        return run(drain, queue);
    });
}

test('daily Today: nominal MSK time, paging, subscriptions, recovery, safe publishing and cleanup', async t => {
    const day = '2030-01-07', tick = Date.parse(day + 'T06:00:00Z');
    const schedule = { task: { name: 'dailyToday', schedule: { name: 'daily-today', time: tick / 1000 } } };
    const run = input => dailyToday(input, { task: { name: 'dailyToday' } });
    const queue = [], seen = [];
    let lostEnqueue = true, until = 0;
    const transport = async (method, { chat_id, text, document }) => {
        if (method === 'sendDocument') {
            assert.equal(chat_id, 13);
            assert.equal(document.filename, 'Сегодня.txt');
            seen.push({ chat: chat_id, text: 'unconfirmed document', at: Date.now() });
            return {};
        }
        assert.equal(method, 'sendMessage');
        seen.push({ chat: chat_id, text, at: Date.now() });
        if (chat_id === 3) throw new BotApiError('Forbidden', 403);
        if (chat_id === 4 && Date.now() < until) throw new BotApiError('Too Many Requests', 429, { retry_after: 75 });
        if (chat_id === 5) throw new Error('Acknowledgement lost');
        return { message_id: seen.length };
    };
    t.mock.timers.enable({ apis: ['Date'], now: tick + 15 * 3600000 + 30000 }); // Next MSK day already started.
    const setNow = ms => t.mock.timers.setTime(ms);
    const drain = async () => {
        for (let i = 0; i < 100; i++) {
            const index = queue.findIndex(job => job.at <= Date.now());
            if (index < 0) return;
            const [{ input }] = queue.splice(index, 1);
            await Promise.all([run(input), run(input)]);
        }
        assert.fail('Unexpected self-enqueue loop');
    };
    const birthday = (chatId, xref = 'I1', date = '1980-01-07', label = 'Birthday') => ({ chatId, xref, name: label, birtD: date });
    await db.insert(indi).values([birthday(-100, 'I1', '1980-01-07', 'NegativeChat'), ...Array.from({ length: 6 }, (_, i) => birthday(1, `I${i + 1}`)),
        birthday(1, 'I7', '1980-01-08', 'WrongDay'), birthday(2, 'I1', '1980-01-07', 'BellDisabled'), birthday(3), birthday(4), birthday(5), birthday(7),
        birthday(8, 'I1', '1980-01-08', 'NotAnAnniversary'), birthday(9, 'I1', '1980-01-07', 'Recovered'),
        birthday(10, 'I1', '1980-01-07', 'Locked'), birthday(11, 'I1', '1980-01-07', 'UnverifiedTree'), birthday(12),
        birthday(13, 'I1', '1980-01-07', '<&>'.repeat(1500))]).run();
    await db.insert(fam).values({ chatId: 1, xref: 'F1', husb: 'I1', wife: 'I2', marrD: '2010-01-07' }).run();
    const all = db.all.bind(db), scans = [];
    t.mock.method(db, 'all', async (sql, args) => {
        if (args?.[':mmdd'] && args[':chat'] === 1 && sql.includes('FROM indi WHERE') && args[':size'] > 4)
            throw new Error('SQLITE_TOOBIG');
        const rows = await all(sql, args);
        if (args?.[':mmdd'] && args[':chat'] === 1) scans.push({ sql, mmdd: args[':mmdd'], rows: rows.length, after: args[':after'] });
        return rows;
    });
    await db.insert(settings).values([
        { chatId: 2, config: '{"bell":false,"orth":true}' }, { chatId: 6, config: '{"bell":false}' },
        { chatId: 10, config: '{"orth":true}' },
    ]).run();
    await db.run(`INSERT INTO ged_export_job (job_key,progress,expires) VALUES (:key,:value,:time)`,
        { ':key': 'chat:10', ':value': '{"status":"update"}', ':time': Date.now() + 30000 });
    await db.insert(importTaskState).values([
        { chatId: 11, panelId: 8, fromId: 11, status: 'needs_replacement', progress: '{"watchdog":1}' },
        { chatId: 12, panelId: 9, fromId: 12, status: 'cleanup_pending', progress: '{"watchdog":1,"deadline":0}' },
    ]).run();

    await withTaskQueue((name, input, options) => {
        assert.equal(name, 'dailyToday');
        if (lostEnqueue) throw new Error('SDK enqueue refused');
        queue.push({ input, at: Date.now() + (options?.delay ?? 0) * 1000 });
    }, () => withBotApi(transport, async () => {
        until = Date.now() + 75000;
        await dailyToday({}, schedule);
        assert.equal(queue.length, 0);
        lostEnqueue = false;
        await sweepDailyToday();
        await dailyToday({}, schedule);
        assert.equal(queue.length, 1, 'duplicate cron must not restart scan');
        // Simulate an isolate lost after persisting one send claim and before recording its result.
        await db.insert(dailyTodayDelivery).values({ day, chatId: 9, part: 'p:I1', attempt: 1, status: 'sending' }).run();
        await drain();
        const forChat = chat => seen.filter(send => send.chat === chat).map(send => send.text);
        assert.equal(forChat(-100).length, 2, 'negative group id included');
        assert.equal(forChat(1).length, 8, 'six birthdays, one wedding and one summary across multiple steps');
        assert.deepEqual(scans.map(scan => [scan.sql.includes('FROM indi WHERE'), scan.mmdd, scan.rows]),
            [[true, '01-07', 4], [true, '01-07', 2], [false, '01-07', 1]], 'Publish steps reuse the snapshot, not the tree query');
        assert.ok(scans[1].after > 0);
        assert.equal((await db.all('SELECT kind FROM ged_export_part WHERE job_key LIKE :key', { ':key': `daily:${day}:1:%` })).length, 0);
        assert.match(forChat(1)[0], /Birthday 1980-01-07 50/);
        assert.match(forChat(1).at(-1), /Сейчас 2030-01-07 09:00/);
        assert.equal(forChat(2).length, 1);
        assert.match(forChat(2)[0], /Рождество Христово/);
        assert.equal(forChat(4).length, 1);
        assert.equal(forChat(6).length, 0);
        assert.equal(forChat(7).length, 2, 'one chat failure does not prevent other deliveries');
        assert.equal(forChat(8).length, 0, 'no separate summary without an eligible event');
        assert.ok(!forChat(9).some(text => text.includes('Recovered')), 'in-flight claim must never be blindly resent');
        assert.equal(forChat(10).length, 1, 'calendar is independent of the import gate');
        assert.match(forChat(10)[0], /Рождество Христово/);
        assert.equal(forChat(11).length, 0, 'tree in recovery is not read or published');
        assert.equal(forChat(12).length, 0, 'expired cleanup deadline does not make an unverified tree safe');
        assert.equal(forChat(13).length, 2, 'oversized part uses one document and never sends a fallback after an unconfirmed result');

        setNow(until - 1000);
        await sweepDailyToday();
        await drain();
        assert.equal(forChat(4).length, 1, 'retry_after cannot be bypassed by watchdog scans');
        assert.equal(forChat(10).length, 2, 'released reader gate resumes the anniversary without repeating the calendar');
        setNow(until);
        await drain();
        assert.equal(forChat(4).length, 3, 'retry only the rejected part and complete the rest');
        assert.equal(forChat(5).filter(text => text.includes('Birthday')).length, 1, 'unknown acknowledgement must not retry');
        assert.equal(forChat(11).length, 0);
        const marks = await db.select().from(dailyTodayDelivery).all();
        assert.ok(marks.some(row => row.chatId === 4 && row.part === 'p:I1' && row.status === 'sent' && row.attempt === 2 && row.messageId > 0));
        assert.ok(marks.some(row => row.chatId === 5 && row.part === 'p:I1' && row.status === 'unknown' && row.attempt === 1));
        assert.ok(marks.some(row => row.chatId === 13 && row.part === 'p:I1' && row.status === 'unknown' && row.attempt === 1));

        await withManualQueue(async drainManual => {
            await message({ chat: { id: 6, type: 'private' }, from: { id: 6 }, message_id: 1, text: '/today',
                date: Math.floor(Date.now() / 1000) }, { update: { update_id: 1 } });
            await drainManual();
        });
        assert.match(forChat(6)[0], /Сейчас 2030-01-08 00:01/, 'manual command still sends the current empty summary');
        await sweepDailyToday();
        assert.ok((await db.select().from(dailyTodayDelivery).all()).length, 'retain previous MSK date until next tick');
        const count = seen.length;
        setNow(tick + 86400000);
        await sweepDailyToday();
        await dailyToday({}, schedule);
        await drain();
        assert.equal(seen.length, count, 'after retention the older schedule cannot restart');
        assert.equal((await db.select().from(dailyTodayDelivery).all()).length, 0);
        assert.equal((await db.select().from(dailyTodayWork).all()).length, 0);
    }));
});

test('scheduled Today starts a new collection if the tree reader lease was lost', async t => {
    const day = '2030-01-07', tick = Date.parse(day + 'T06:00:00Z'), chatId = -218;
    t.mock.timers.enable({ apis: ['Date'], now: tick });
    const input = { day, chatId };
    await db.insert(dailyTodayWork).values({ ...input, step: 0, wakeAt: tick }).run();
    const birthday = name => ({ chatId, xref: 'I1', name, birtD: '1980-01-07' });
    await db.insert(indi).values(birthday('BeforeReplacement')).run();
    const all = db.all.bind(db), pages = [];
    t.mock.method(db, 'all', (sql, args) => {
        if (args?.[':chat'] === chatId && args[':mmdd'] && sql.includes('FROM indi WHERE')) {
            if (args[':size'] > 1) throw new Error('SQLITE_TOOBIG');
            pages.push(args[':after']);
        }
        return all(sql, args);
    });
    const queue = [], sent = [];
    await withTaskQueue((name, job) => { if (name === 'dailyToday' && job.chatId === chatId) queue.push(job); },
        () => withBotApi(async (_, args) => { sent.push(args.text); return { message_id: sent.length }; }, async () => {
            await dailyToday(input);
            assert.deepEqual(pages, [0]);
            assert.equal(sent.length, 0);
            const old = queue.shift();
            t.mock.timers.setTime(tick + 61000);
            await db.delete(indi).where(eq(indi.chatId, chatId)).run();
            await db.insert(indi).values(birthday('AfterReplacement')).run();
            await dailyToday(old);
            for (let i = 0; queue.length && i < 10; i++) await dailyToday(queue.shift());
            assert.equal(queue.length, 0);
            assert.deepEqual(pages.slice(0, 2), [0, 0], 'Do not resume a cursor under a new reader');
            assert.equal(sent.length, 2);
            assert.match(sent[0], /AfterReplacement/);
            assert.doesNotMatch(sent.join('\n'), /BeforeReplacement/);
            await sweepDailyToday();
            t.mock.timers.setTime(tick + 86400000);
            await sweepDailyToday();
            const orphan = await db.all('SELECT kind FROM ged_export_part WHERE job_key LIKE :key', { ':key': `daily:${day}:${chatId}:%` });
            assert.equal(orphan.length, 0);
        }));
});

test('manual Today identifies routing, both admission failures, reads and Bot API outcomes', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-01-07T07:23:00Z') });
    const calls = [];
    let failure;
    const post = async (id, message_id, fields = {}, local) => withManualQueue(async drain => {
        await message({
        chat: { id, type: id < 0 ? 'supergroup' : 'private' }, from: { id: 1 }, message_id,
        ...(id < 0 ? { message_thread_id: 42 } : {}), ...fields,
        }, { update: { update_id: message_id + 500 }, ...(local ? { local: {} } : {}) });
        await drain();
    });
    const log = async id => (await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, id)).get())?.content ?? '';
    const seed = (chatId, xref, name) => ({ chatId, xref, name, birtD: '1980-01-07' });
    const day = '2030-01-07';
    await db.insert(settings).values({ chatId: 201, config: '{"bell":false}' }).run();
    await db.insert(indi).values([seed(-202, 'I1', 'BirthFixture'), seed(-202, 'I2', 'SpouseFixture'), seed(-202, 'I3', '<&>'.repeat(1500))]).run();
    await db.insert(fam).values({ chatId: -202, xref: 'F1', husb: 'I1', wife: 'I2', marrD: '2010-01-07' }).run();
    await db.insert(settings).values({ chatId: -202, config: '{"orth":true}' }).run();
    await db.run('INSERT INTO ged_export_job (job_key,progress,expires) VALUES (:key,:value,:time)',
        { ':key': 'chat:-203', ':value': '{"status":"update"}', ':time': Date.now() + 30000 });
    await db.insert(importTaskState).values({ chatId: -204, panelId: 7, fromId: 1, status: 'needs_replacement', progress: '{"watchdog":1}' }).run();
    await withBotApi(async (method, params) => {
        calls.push({ method, ...params });
        if (params.chat_id === -202) assert.match(await log(-202), /today\.send part=1 table=indi/, 'Persist send start before calling Bot API');
        if (failure && method === failure.method) throw failure.error;
        return { message_id: calls.length + 1000 };
    }, async () => {
        const text = { text: '/today', entities: [{ type: 'bot_command' }] };
        await post(201, 31, text);
        assert.match(calls.at(-1).text, /Сейчас 2030-01-07 10:23/);
        assert.match(await log(201), /message\.route id=31\b[^\n]*text=1 caption=0 document=0 bot_command=1 today=1 route=task/);
        assert.match(await log(201), /today\.gate\.acquired[\s\S]*today\.accept[\s\S]*today\.read[\s\S]*today\.render[\s\S]*today\.send[\s\S]*today\.delivery part=1 method=message result=confirmed/);
        assert.match(await log(201), /today\.read\.settings\.done bell=0/);
        assert.doesNotMatch(await log(201), /today\.read\.(?:indi|fam)/);
        await post(201, 31, text);
        assert.equal(calls.filter(call => call.chat_id === 201).length, 1, 'Same update is idempotent');
        await post(201, 32, text);
        assert.equal(calls.filter(call => call.chat_id === 201).length, 2);

        await post(-202, 33, { ...text, text: '/today@Test_Bot' });
        const group = calls.filter(call => call.chat_id === -202);
        assert.equal(group.length, 5);
        assert.ok(group.every(call => call.message_thread_id === 42));
        assert.ok(group.some(call => call.text?.includes('BirthFixture+SpouseFixture')));
        assert.ok(group.some(call => call.text?.includes('Рождество Христово')));
        assert.ok(group.some(call => call.method === 'sendDocument' && call.document.filename === 'Сегодня.txt'));
        const groupLog = await log(-202);
        assert.match(groupLog, /method=document result=confirmed/);
        assert.doesNotMatch(groupLog, /BirthFixture|SpouseFixture|Test_Bot|Рождество/);

        await post(-203, 34, text);
        await post(-204, 35, text);
        for (const [chatId, cause] of [[-203, 'gate'], [-204, 'import']]) {
            assert.match(calls.find(call => call.chat_id === chatId).text, /Древо чата занято/);
            assert.equal(calls.find(call => call.chat_id === chatId).message_thread_id, 42);
            assert.match(await log(chatId), new RegExp(`today\\.blocked reason=${cause}[\\s\\S]*today\\.blocked\\.delivery result=confirmed`));
            assert.doesNotMatch(await log(chatId), /today\.read|today\.render/);
        }

        await post(-205, 36, { caption: '/today PRIVATE_CAPTION', caption_entities: [{ type: 'bot_command' }],
            document: { file_name: 'private.bin' } });
        assert.match(await log(-205), /message\.route id=36\b[^\n]*text=0 caption=1 document=1 bot_command=1 today=0 route=writer/);
        assert.doesNotMatch(await log(-205), /PRIVATE_CAPTION|private\.bin/);
        assert.ok(!calls.some(call => call.chat_id === -205));

        failure = { method: 'sendMessage', error: new BotApiError('private failure detail', 403) };
        await post(-206, 37, text);
        assert.match(await log(-206), /today\.send part=1 table=summary[\s\S]*ERROR today\.send: code=403/);
        assert.doesNotMatch(await log(-206), /private failure detail|result=confirmed/);
        assert.equal(calls.filter(call => call.chat_id === -206).length, 1);
        failure = undefined;

        const all = db.all.bind(db);
        t.mock.method(db, 'all', (sql, ...args) => {
            if (sql.includes('FROM indi WHERE')) throw new Error('SQLITE_IOERR private row');
            return all(sql, ...args);
        });
        await post(-209, 40, text);
        t.mock.restoreAll();
        assert.match(await log(-209), /ERROR today\.read\.indi\.page number=1 after=0 limit=2048 start: SQLITE_IOERR/);
        assert.doesNotMatch(await log(-209), /private row/);
        assert.equal(calls.at(-1).text, 'Не удалось подготовить сводку /today.');
        assert.equal(calls.at(-1).message_thread_id, 42);

        for (const chatId of [-210, -211]) await db.insert(indi).values(seed(chatId, 'I1', '<&>'.repeat(1500))).run();
        failure = { method: 'sendDocument', error: new BotApiError('private rejection detail', 400) };
        await post(-210, 41, text);
        const rejected = calls.filter(call => call.chat_id === -210);
        assert.deepEqual(rejected.map(call => call.method), ['sendDocument', 'sendMessage', 'sendMessage']);
        assert.match(rejected[1].text, /Не удалось выложить файл/);
        assert.ok(rejected.every(call => call.message_thread_id === 42));
        failure = { method: 'sendDocument', error: new Error('Acknowledgement lost') };
        await post(-211, 42, text);
        assert.deepEqual(calls.filter(call => call.chat_id === -211).map(call => call.method), ['sendDocument', 'sendMessage']);
        assert.match(calls.at(-1).text, /Не удалось подтвердить/);
        failure = undefined;

        await post(207, 38, text, true);
        assert.equal(await log(207), '');
        assert.match(calls.at(-1).text, new RegExp(`Сейчас ${day}`));
        assert.equal(await db.$count(dailyTodayWork), 0);
        assert.equal(await db.$count(dailyTodayDelivery), 0);
    });
});

test('manual Today sends the summary in the originating forum topic', async () => {
    const calls = [];
    await withBotApi(async (method, params) => {
        calls.push({ method, ...params });
        return { message_id: 1 };
    }, () => withManualQueue(async drain => {
        await message({ chat: { id: -208, type: 'supergroup' }, from: { id: 1 }, message_id: 39,
            message_thread_id: 42, text: '/today' }, { update: { update_id: 539 } });
        assert.equal(calls.length, 0, 'Update only enqueues');
        await drain();
    }));
    assert.equal(calls.length, 1);
    assert.match(calls[0].text, /^Сейчас /);
    assert.equal(calls[0].message_thread_id, 42);
});

test('manual Today reads a large cloud tree in pages without truncating anniversaries', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-01-07T20:59:58Z') });
    const chatId = -212, count = 5119;
    await db.insert(indi).values(Array.from({ length: count }, (_, i) => ({ chatId, xref: `I${i + 1}`,
        name: i === count - 1 ? 'LastBirthday' : `Fixture ${i}`, birtD: i === count - 1 ? '1980-01-07' : i === 0 ? '1980-08-01' : '1900-01-01',
        note: '😀Ё"\n'.repeat(32) }))).run();
    await db.insert(indi).values({ chatId, xref: 'spouse', name: 'DatelessSpouse' }).run();
    await db.insert(indi).values({ chatId, xref: 'old', name: 'OldBirthday', birtD: '1899-12-26' }).run();
    await db.insert(fam).values(Array.from({ length: 1762 }, (_, i) => ({ chatId, xref: `F${i}`,
        husb: `I${count}`, wife: 'spouse', ...(i >= 1760 ? { marrD: '2010-01-07' } : {}) }))).run();
    const select = db.select.bind(db), all = db.all.bind(db), pages = [];
    t.mock.method(db, 'select', (...fields) => {
        const query = select(...fields);
        return { ...query, from(table) {
            if (table === indi || table === fam) throw new Error('SQLITE_TOOBIG whole tree');
            return query.from(table);
        } };
    });
    t.mock.method(db, 'all', async (sql, args) => {
        const table = / FROM (indi|fam|chil|edges)\b/.exec(sql)?.[1];
        if (table) {
            assert.ok(['indi', 'fam'].includes(table));
            assert.equal(args[':chat'], chatId);
            assert.match(sql, /id>:after AND (?:fam\.marr_d|birt_d) IS NOT NULL AND \(.+substr\(.+\)=:mmdd\) ORDER BY (?:fam\.)?id LIMIT :size$/);
            assert.equal(args[':mmdd'], '01-07');
            if (table === 'fam') assert.match(sql, /LEFT JOIN indi h ON h\.chat_id=fam\.chat_id AND h\.xref=fam\.husb/);
            assert.doesNotMatch(sql, /json_array| OVER \(/i);
            pages.push({ table, ...args });
            const accepted = table === 'indi' ? 1024 : 2048;
            const number = pages.filter(page => page.table === table && page[':size'] <= accepted).length;
            if (args[':size'] === accepted && (number === 1 || number === 5)) {
                const row = await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, chatId)).get();
                assert.ok(row.content.includes(`today.read.${table}.page number=${number} after=${args[':after']} limit=${accepted} start`),
                    'Checkpoint must be persisted before the page query');
            }
            if (args[':size'] > accepted) throw new Error('SQLITE_TOOBIG page');
        }
        return all(sql, args);
    });
    const output = [];
    await withBotApi(async (method, params) => {
        assert.equal(method, 'sendMessage');
        assert.equal(params.message_thread_id, 42);
        output.push(params.text);
        return { message_id: output.length };
    }, () => withManualQueue(async (drain, queue) => {
        await message({ chat: { id: chatId, type: 'supergroup' }, from: { id: 1 }, message_id: 43,
            message_thread_id: 42, text: '/today' }, { update: { update_id: 543 } });
        assert.deepEqual(pages, []);
        await manualToday(queue.shift().input); // Settings alone.
        assert.deepEqual(pages, []);
        await manualToday(queue.shift().input); // One successful page (plus explicit size retry).
        assert.equal(pages.length, 2);
        assert.equal(output.length, 0);
        t.mock.timers.setTime(Date.parse('2030-01-07T21:00:02Z'));
        await drain();
    }));
    assert.equal(output.length, 4, 'birthdays in both calendar styles, deduplicated wedding and summary');
    assert.match(output[0], /LastBirthday 1980-01-07/);
    assert.match(output[1], /OldBirthday/);
    assert.match(output[2], /LastBirthday\+DatelessSpouse 2010-01-07/);
    assert.match(output[3], /Сейчас 2030-01-07 23:59/);
    const peopleReads = pages.filter(page => page.table === 'indi');
    assert.deepEqual(peopleReads.slice(0, 2).map(page => [page[':size'], page[':after']]), [[2048, 0], [1024, 0]]);
    assert.ok(peopleReads.at(-1)[':after'] > 0);
    const familyReads = pages.filter(page => page.table === 'fam');
    assert.deepEqual(familyReads.map(page => page[':size']), [2048]);
    const entry = await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, chatId)).get();
    assert.match(entry.content, /today\.read\.settings[\s\S]*today\.render\.calendar[\s\S]*today\.read\.indi[\s\S]*today\.read\.fam[\s\S]*today\.send/);
    assert.doesNotMatch(entry.content, /today\.snapshot/);
    assert.match(entry.content, /today\.read\.indi\.page number=1 after=0 limit=2048 resize next_limit=1024 sql_ms=\d+/);
    assert.match(entry.content, /today\.read\.indi\.page number=2 after=\d+ limit=1024 ok rows=1024 next_after=\d+ sql_ms=\d+/);
    assert.match(entry.content, /today\.read\.indi\.done pages=5 rows=1023 ms=\d+/);
    assert.match(entry.content, /today\.read\.fam\.done pages=1 rows=2 ms=\d+/);
    assert.match(entry.content, /today\.stage table=fam candidates=2/);
});

test('shared tree reads stop when the platform rejects even one row', async t => {
    const chatId = -213;
    const all = db.all.bind(db), attempts = [];
    t.mock.method(db, 'all', (sql, args) => {
        if (sql.includes('FROM indi WHERE')) {
            assert.equal(args[':after'], 0);
            attempts.push(args[':size']);
            throw new Error('SQLITE_TOOBIG page');
        }
        return all(sql, args);
    });
    await withBotApi(async (method, params) => {
        assert.equal(method, 'sendMessage');
        assert.equal(params.text, 'Не удалось подготовить сводку /today.');
        return { message_id: 1 };
    }, () => withManualQueue(async drain => {
        await message({ chat: { id: chatId, type: 'supergroup' }, from: { id: 1 }, message_id: 44,
            text: '/today' }, { update: { update_id: 544 } });
        await drain();
    }));
    const row = await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, chatId)).get();
    assert.deepEqual(attempts, [2048, 1024, 512, 256, 128, 64, 32, 16, 8, 4, 2, 1]);
    assert.match(row.content, /ERROR today\.read\.indi\.page number=1 after=0 limit=1 start: SQLITE_TOOBIG/);
    assert.doesNotMatch(row.content, /today\.read\.indi\.page[^\n]+ ok/);
});

test('manual Today watchdog retires lost enqueue and in-flight delivery; 429 resumes safely', async t => {
    const start = Date.parse('2030-01-07T07:23:00Z');
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const log = async id => (await db.select().from(runtimeJournal).where(eq(runtimeJournal.chatId, id)).get())?.content ?? '';
    const post = id => message({ chat: { id, type: 'supergroup' }, from: { id: 1 }, message_id: 51,
        message_thread_id: 42, text: '/today' }, { update: { update_id: 551 } });
    const parts = id => db.all('SELECT kind FROM ged_export_part WHERE job_key LIKE :prefix', { ':prefix': `export:${id}:%` });
    const jobs = id => db.all('SELECT progress,expires FROM ged_export_job WHERE job_key=:id', { ':id': `read:${id}:today:51` });
    const sent = [], hold = Promise.withResolvers(), called = Promise.withResolvers();
    let rateLimited = false;
    await withBotApi(async (method, args) => {
        assert.equal(method, 'sendMessage');
        assert.equal(args.message_thread_id, 42);
        sent.push(args);
        if (args.chat_id === -215 && args.text.startsWith('Сейчас')) {
            called.resolve();
            await hold.promise;
        }
        if (args.chat_id === -216 && !rateLimited) {
            rateLimited = true;
            throw new BotApiError('Not yet', 429, { retry_after: 75 });
        }
        return { message_id: sent.length };
    }, async () => {
        await withTaskQueue(() => { throw new Error('lost enqueue'); }, () => post(-214));
        assert.equal(sent.length, 0);
        assert.equal(JSON.parse((await jobs(-214))[0].progress).lifecycle, 'queued');
        await withManualQueue(async (drain, queue) => {
            await post(-215);
            while (queue.length && !(await parts(-215)).length) await manualToday(queue.shift().input);
            await manualToday(queue.shift().input); // No people.
            await manualToday(queue.shift().input); // No weddings.
            const [{ input }] = queue.splice(0, 1);
            const late = manualToday(input);
            await called.promise;
            assert.equal(JSON.parse((await jobs(-215))[0].progress).textPublication, 'sending');
            t.mock.timers.setTime(start + 61000);
            await treeWatchdog();
            await manualToday(input);
            assert.equal(sent.filter(args => args.chat_id === -215 && args.text.startsWith('Сейчас')).length, 1);
            assert.equal((await parts(-215)).length, 0);
            assert.equal((await jobs(-215))[0].expires, 0);
            assert.match(await log(-215), /operation=today[^\n]+watchdog=running/);
            assert.match(await log(-214), /operation=today[^\n]+watchdog=queued/);
            assert.match(sent.find(args => args.chat_id === -214).text, /прервана/);
            const notice = sent.find(args => args.chat_id === -215 && !args.text.startsWith('Сейчас'));
            assert.match(notice.text, /Не удалось подтвердить/);
            assert.equal(notice.reply_parameters.message_id, 51);
            hold.resolve();
            await late;
            assert.equal((await jobs(-215))[0].expires, 0, 'Late worker cannot reacquire a retired job');

            await post(-216);
            await drain();
            const at = queue[0].at;
            assert.equal(at, Date.now() + 75000);
            await manualToday(queue[0].input);
            assert.equal(sent.filter(args => args.chat_id === -216).length, 1);
            t.mock.timers.setTime(at);
            await drain();
            assert.equal(sent.filter(args => args.chat_id === -216).length, 2);
            assert.equal(JSON.parse((await jobs(-216))[0].progress).lifecycle, 'done');
            assert.equal((await parts(-216)).length, 0);
        });
    });
});

test('manual Today retains the earliest wedding key across task pages', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-01-07T07:23:00Z') });
    const chatId = -217;
    await db.insert(indi).values([{ chatId, xref: 'h', name: 'Husband' }, { chatId, xref: 'w', name: 'Wife' }]).run();
    await db.insert(fam).values([
        { chatId, xref: 'f1', husb: 'h', wife: 'w', marrD: '2010-01-07', marrAbt: 3 },
        { chatId, xref: 'f2', husb: 'h', wife: 'w', marrD: '2010-01-07' },
        { chatId, xref: 'f3', husb: 'h', wife: 'w', marrD: '2012-01-07' },
    ]).run();
    const all = db.all.bind(db);
    t.mock.method(db, 'all', (sql, args) => {
        if (sql.includes('FROM fam LEFT JOIN') && args[':size'] > 1) throw new Error('SQLITE_TOOBIG');
        return all(sql, args);
    });
    const sent = [];
    await withBotApi(async (_, params) => { sent.push(params.text); return { message_id: sent.length }; }, () => withManualQueue(async drain => {
        await message({ chat: { id: chatId, type: 'private' }, from: { id: 1 }, message_id: 52, text: '/today' });
        await drain();
    }));
    assert.equal(sent.length, 2);
    assert.match(sent[0], /Husband\+Wife 2012-01-07/);
    assert.match(sent[1], /^Сейчас /);
});
