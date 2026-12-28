import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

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
const { fam, indi, settings, dailyTodayWork, dailyTodayDelivery, importTaskState } = await import(new URL('schema.js', source));
const { default: dailyToday, sweepDailyToday } = await import(new URL('tasks/dailyToday.js', source));
const { default: message } = await import(new URL('handlers/message.js', source));

test('daily Today: nominal MSK time, paging, subscriptions, recovery, safe publishing and cleanup', async t => {
    t.after(() => { hooks.deregister(); rmSync(dir, { force: true, recursive: true }); });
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

        await message({ chat: { id: 6, type: 'private' }, from: { id: 6 }, message_id: 1, text: '/today',
            date: Math.floor(Date.now() / 1000) }, { update: { update_id: 1 } });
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
