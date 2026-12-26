import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createStore } from '../tgcloud/lib/local-sqlite.cjs';
import { unzipSync } from 'fflate';

const platforms = { vk: ['dev/vk-repl.mjs', '--long-poll'],
    tg: ['dev/repl.mjs', '--local', '--private'], wb: ['dev/repl.mjs', '--wb', '--private'] };
const wbReplacement = '🧬 Идёт замена древа ⏳';

async function run(t, platform, input, options = {}, group, seed) {
    const dir = await mkdtemp(join(tmpdir(), 'lr-command-interface-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'trace.jsonl'), dbPath = join(dir, 'bot.db');
    if (group || seed) {
        const store = createStore(dbPath);
        try {
            if (group) store.qr("INSERT INTO lr_group_access(chat_id,status) VALUES (?,'approved')", group);
            seed?.(store.sq());
        }
        finally { store.close(); }
    }
    const output = execFileSync(process.execPath, [...platforms[platform], ...(group ? ['--chat', String(group)] : seed ? [] : ['--fresh'])], {
        cwd: new URL('../', import.meta.url), input, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, LR_DB: dbPath, LR_TG_LOCAL_DEV_DB: dbPath, LR_WB_DEV_DB: dbPath,
            LR_VK_TRACE: file, LR_DEV_TRACE: file, LR_VKOFF: '742', ...options },
    });
    assert.doesNotMatch(output, /ERROR:/);
    const trace = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
    const sent = text => trace.find(row => row.method === 'sent' && row.text.startsWith(text));
    const call = (methods, match) => trace.findIndex(row => methods.includes(row.method) && match(row));
    return { trace, sent, call, dbPath };
}

test('large flat replacement writes the same tree in VK, local TG and WB', { timeout: 60000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'lr-large-flat-replacement-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'large.ged.txt');
    const nameAt = i => `Person ${i.toString(26).replace(/./g, digit => String.fromCharCode(65 + Number.parseInt(digit, 26)))}`;
    await writeFile(file, '-Родитель 1920-01-01\n'
        + Array.from({ length: 1000 }, (_, i) => `--${nameAt(i)} 1970-01-01\n`).join(''));
    let expected;
    for (const platform of Object.keys(platforms)) {
        // VK and local TG open a separate parse indicator before offering the large document.
        const { trace, dbPath } = await run(t, platform, `!txt ${file}\n/${platform === 'wb' ? 2 : 3} 2\n`);
        assert.ok(trace.some(row => /✅ древо: персон 1001, семей 1, детей 1000/.test(row.params?.text ?? row.params?.message ?? '')));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
            assert.equal(db.prepare('SELECT name FROM indi ORDER BY rowid DESC LIMIT 1').get().name, nameAt(999));
            // Relation IDs and traversal order differ between SDK adapters; compare actual relationships.
            const order = { indi: 'xref', fam: 'xref', chil: 'fam, indi', links: 'p, c' };
            const rows = Object.fromEntries(Object.entries(order).map(([table, by]) =>
                [table, db.prepare(`SELECT * FROM ${table} ORDER BY ${by}`).all().map(({ id, ...row }) => row)]));
            assert.deepEqual(Object.values(rows).map(table => table.length), [1001, 1, 1000, 1000]);
            if (expected) for (const table of Object.keys(order)) assert.deepEqual(rows[table], expected[table], `${platform}: ${table}`);
            else expected = rows;
        } finally { db.close(); }
    }
});

test('VK does not move an ID-bound confirmation onto a fallback message', async t => {
    const { sent, trace, dbPath } = await run(t, 'vk', 'Анна 1970-01-07\n/\n/4 1\n', { LR_PARITY_CONFIRM_FAIL: '1' });
    assert.ok(trace.some(row => row.method === 'messages.edit' && row.params.message.startsWith('Удалить все события чата?')));
    assert.ok(sent('Не удалось открыть подтверждение.'));
    const fallback = trace.find(row => row.method === 'messages.send' && row.params.message.startsWith('Не удалось открыть подтверждение.'));
    assert.equal(fallback.params.keyboard, undefined);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
        assert.equal(db.prepare('SELECT count(*) AS n FROM lr_delete').get().n, 0);
        assert.equal(db.prepare('SELECT count(*) AS n FROM indi').get().n, 1);
    } finally { db.close(); }
});

test('VK reports a failed delete even when the group keyboard was removed', async t => {
    const { sent, call } = await run(t, 'vk', '/\n/2 4\n', { LR_PARITY_DELETE_FAIL: '1' }, 2000000001);
    const toast = call(['messages.sendMessageEventAnswer'], ({ params }) => /Закрываю/.test(params.event_data));
    const edit = call(['messages.edit'], ({ params }) => JSON.parse(params.keyboard ?? '{}').buttons?.length === 0);
    const deletion = call(['messages.delete'], () => true);
    assert.ok(toast >= 0 && toast < edit && edit < deletion);
    assert.ok(sent('Клавиатура убрана, но сообщение удалить не удалось.'));
});

for (const platform of Object.keys(platforms)) {
    for (const type of ['ged', 'txt']) test(`${platform}: ${type} write failure restores all tree tables`, async t => {
        let before;
        const snapshot = db => Object.fromEntries(['indi', 'fam', 'chil', 'links'].map(table =>
            [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
        const file = type === 'ged' ? 'fam-nodate.ged' : 'Romanov_family.ged.txt';
        const { trace, dbPath } = await run(t, platform, `!${type} dev/fixtures/${file}\n/2 2\n/bell\n`, {}, undefined, db => {
            db.exec(`INSERT INTO lr_poll_state (id,bot_id,offset) VALUES (1,${platform === 'vk' ? 99 : 999},0);
                INSERT INTO indi(chat,xref,name,birt_d) VALUES(1,'P1','Родитель','1950-01-01'),(1,'P2','Ребёнок','1980-01-01');
                INSERT INTO fam(chat,xref,husb) VALUES(1,'F1','P1');
                INSERT INTO chil(chat,fam,indi) VALUES(1,'F1','P2');
                INSERT INTO links(chat,p,c) VALUES(1,'Родитель 1950-01-01','Ребёнок 1980-01-01');
                CREATE TRIGGER reject_replacement BEFORE INSERT ON indi WHEN NEW.chat=1
                BEGIN SELECT RAISE(ABORT,'injected replacement write failure'); END;`);
            const day = new Date(Date.now() + 10800000).toISOString().slice(0, 10);
            db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES ('checkedDate',?)").run(day);
            before = snapshot(db);
        });
        const edits = trace.filter(row => ['messages.edit', 'editMessageText'].includes(row.method));
        const failure = edits.findIndex(({ params }) => /прежнее древо сохранено/.test(params.message ?? params.text));
        assert.ok(failure >= 0);
        const params = edits[failure].params;
        if (platform === 'wb') assert.deepEqual(params.reply_markup.inline_keyboard[0].map(({ text }) => text), ['Нет', 'Да']);
        else assert.deepEqual(params.reply_markup?.inline_keyboard ?? JSON.parse(params.keyboard ?? '{}').buttons, []);
        assert.ok(edits.slice(failure + 1).some(({ params }) => /Родитель 1950-01-01/.test(params.message ?? params.text)));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.deepEqual(snapshot(db), before); } finally { db.close(); }
    });
    test(`${platform}: quoted import, backup before result, bell and unsuccessful search`, async t => {
        const { trace, sent, call, dbPath } = await run(t, platform,
            '/bell\nАнна 1970-01-07\n!txt dev/fixtures/Romanov_family.ged.txt\n/6 2\n!retap\n/bell\n/НетТакойЗаписи\n');
        const prompt = sent('📄 Файл '), backup = sent('🧬 Резерв прежнего древа ⏳');
        const send = text => call(['messages.send', 'sendMessage'], ({ params }) => (params.message ?? params.text).startsWith(text));
        const quote = ({ params }) => params.reply_parameters?.message_id ?? Number(params.reply_to ?? JSON.parse(params.forward ?? '{}').conversation_message_ids?.[0]);
        assert.ok(quote(trace[send('📄 Файл ')]) > 0);
        assert.ok([prompt.message_id, prompt.global_id].includes(quote(trace[send('🧬 Резерв прежнего древа ⏳')])));
        const toast = call(['messages.sendMessageEventAnswer', 'answerCallbackQuery'], ({ params }) => /идёт замена/.test(params.event_data ?? params.text));
        const edit = (id, pattern) => call(['messages.edit', 'editMessageText'], ({ params }) =>
            Number(params.conversation_message_id ?? params.message_id) === id && pattern.test(params.message ?? params.text));
        const progress = edit(prompt.message_id, platform === 'wb' ? /^🧬 Идёт замена древа ⏳$/ : /^Идёт замена/);
        const published = call(['messages.edit', 'editMessageMedia'], ({ params, file }) =>
            params.attachment && /^🧬 Резерв/.test(params.message) || file === 'Прежнее древо чата.ged');
        const result = edit(prompt.message_id, /древо: персон 57, семей 13, детей 43/);
        assert.ok(toast >= 0 && toast < progress && progress < published && published < result);
        assert.ok(call(['messages.sendMessageEventAnswer', 'answerCallbackQuery'], ({ params }) =>
            /запрос устарел или недоступен/i.test(params.event_data ?? params.text)) > result);
        const progressEdits = trace.filter(row => ['messages.edit', 'editMessageText'].includes(row.method)
            && (platform === 'wb' ? row.params.text?.startsWith(wbReplacement) : /^Идёт замена/.test(row.params.message ?? row.params.text)));
        assert.equal(progressEdits.filter(row => platform !== 'wb' || row.params.text === wbReplacement).length, 1);
        if (platform === 'wb') assert.ok(progressEdits.every(({ params }, index) => params.message_id === prompt.message_id
            && params.text === wbReplacement + '.'.repeat(index)
            && params.reply_markup.inline_keyboard[0][0].text === '❌'));
        const markup = trace[result].params.reply_markup ?? JSON.parse(trace[result].params.keyboard ?? '{}');
        assert.deepEqual(markup.inline_keyboard ?? markup.buttons, []);
        const bell = trace.filter(row => row.method === 'sent' && row.text.startsWith('🔔⏳')).at(-1);
        assert.ok(trace.findIndex(row => ['messages.edit', 'editMessageText'].includes(row.method)
            && [bell.message_id, bell.global_id].includes(Number(row.params.conversation_message_id ?? row.params.message_id))
            && /Екатерина Алексеевна Романова/.test(row.params.message ?? row.params.text)) > result);
        const notFound = send('Ничего не найдено');
        assert.ok(notFound > result && quote(trace[notFound]) > 0);
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
            assert.equal(db.prepare('SELECT count(*) AS n FROM indi').get().n, 57);
            assert.equal(db.prepare('SELECT count(*) AS n FROM lr_import').get().n, 0);
        } finally { db.close(); }
    });

    test(`${platform}: rejected backup leaves the original tree intact`, async t => {
        const { trace, sent, dbPath } = await run(t, platform,
            'Анна 1970-01-07\n!ged dev/fixtures/fam-nodate.ged\n/4 2\n', { LR_PARITY_BACKUP_REJECT: '1' });
        const prompt = sent('🧬 Файл ');
        assert.ok(trace.some(({ method, params }) => ['messages.edit', 'editMessageText'].includes(method)
            && Number(params.conversation_message_id ?? params.message_id) === prompt.message_id
            && /прежнее древо цело/.test(params.message ?? params.text)));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.deepEqual(db.prepare('SELECT name FROM indi').all().map(row => row.name), ['Анна']); }
        finally { db.close(); }
    });

    test(`${platform}: cancelling a backup retry stops publication and preserves the old tree`, async t => {
        const { trace, sent, dbPath } = await run(t, platform,
            'Анна 1970-01-07\n!ged dev/fixtures/fam-nodate.ged\n/4 2\n/bell\n',
            { LR_PARITY_BACKUP_RETRY: '1', LR_PARITY_BACKUP_CANCEL: '1' });
        const backup = sent('🧬 Резерв прежнего древа ⏳');
        assert.ok(backup);
        const toast = trace.findIndex(row => ['messages.sendMessageEventAnswer', 'answerCallbackQuery'].includes(row.method)
            && Object.values(row.params).includes('parity-backup-cancel')
            && /отменена/.test(row.params.event_data ?? row.params.text));
        const deletion = trace.findIndex(row => ['messages.delete', 'deleteMessage'].includes(row.method)
            && Number(row.params.conversation_message_ids ?? row.params.message_id) === backup.message_id);
        assert.ok(toast >= 0 && deletion > toast);
        assert.equal(trace.filter(row => row.method === 'messages.edit' && row.params.attachment && row.params.message === '🧬 Резерв прежнего древа'
            || row.method === 'editMessageMedia' && row.file === 'Прежнее древо чата.ged').length, 1);
        assert.ok(!trace.some(row => /^✅ древо:/.test(row.params?.text ?? row.params?.message ?? '')));
        assert.ok(trace.some(row => ['messages.edit', 'editMessageText'].includes(row.method)
            && /^Анна 1970-01-07/.test(row.params.message ?? row.params.text)));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.deepEqual(db.prepare('SELECT name FROM indi').all().map(row => row.name), ['Анна']); }
        finally { db.close(); }
    });

    test(`${platform}: lost import report cannot cause the same import to run twice`, async t => {
        const { trace, dbPath } = await run(t, platform,
            'Анна 1970-01-07\n!ged dev/fixtures/fam-nodate.ged\n/4 2\n!retap\n', { LR_PARITY_REPORT_FAIL: '1' });
        const text = row => row.params?.message ?? row.params?.text ?? '';
        assert.equal(trace.filter(row => ['messages.edit', 'editMessageText'].includes(row.method)
            && (platform === 'wb' ? text(row) === wbReplacement : /^Идёт замена/.test(text(row)))).length, 1);
        assert.ok(trace.some(row => ['messages.edit', 'editMessageText'].includes(row.method) && /^✅ древо:/.test(text(row))));
        assert.ok(trace.some(row => ['messages.sendMessageEventAnswer', 'answerCallbackQuery'].includes(row.method)
            && /запрос устарел или недоступен/i.test(row.params.event_data ?? row.params.text)));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
            assert.equal(db.prepare('SELECT count(*) AS n FROM indi').get().n, 7);
            assert.equal(db.prepare('SELECT count(*) AS n FROM lr_import').get().n, 0);
        } finally { db.close(); }
    });

    test(`${platform}: a temporary backup refusal retries in the same panel before replacement`, async t => {
        const { trace, sent, dbPath } = await run(t, platform, 'Анна 1970-01-07\n!ged dev/fixtures/fam-nodate.ged\n/4 2\n',
            { LR_PARITY_BACKUP_RETRY: '1' });
        const backup = sent('🧬 Резерв прежнего древа ⏳');
        const publish = trace.map((row, i) => ({ ...row, i })).filter(row =>
            row.method === 'messages.edit' && row.params.attachment && row.params.message === '🧬 Резерв прежнего древа'
            || row.method === 'editMessageMedia' && row.file === 'Прежнее древо чата.ged');
        assert.equal(publish.length, 2);
        assert.ok(publish.every(row => [backup.message_id, backup.global_id].includes(Number(row.params.conversation_message_id ?? row.params.message_id))));
        const resultIndex = trace.findIndex(row => /^✅ древо:/.test(row.params?.text ?? row.params?.message ?? ''));
        assert.ok(resultIndex > publish.at(-1).i);
        const points = trace.slice(0, publish.at(-1).i).filter(({ method, params }) => ['messages.edit', 'editMessageText'].includes(method)
            && [backup.message_id, backup.global_id].includes(Number(params.conversation_message_id ?? params.message_id))
            && /⏳\.+$/.test(params.message ?? params.text));
        assert.ok(points.length > 0, 'retry or worker must show actual progress on the backup panel');
        for (const { params } of points) {
            const kb = params.reply_markup ?? JSON.parse(params.keyboard ?? '{}');
            assert.ok((kb.inline_keyboard ?? kb.buttons).flat().some(button => (button.text ?? button.action.label) === '❌'));
        }
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.equal(db.prepare('SELECT count(*) AS n FROM indi').get().n, 7); }
        finally { db.close(); }
    });

    test(`${platform}: ambiguous search and unresolved export reply never change or export the tree`, async t => {
        const { trace, dbPath } = await run(t, platform,
            'Анна 1970-01-07\nАнна 1980-01-07\n/Анна\n/\n>8 /html1\n');
        assert.ok(trace.some(row => ['messages.send', 'sendMessage'].includes(row.method)
            && /Не удалось найти цитируемую запись/.test(row.params.message ?? row.params.text)));
        assert.ok(trace.some(row => ['messages.send', 'sendMessage'].includes(row.method)
            && /Анна 1970-01-07[^]*Анна 1980-01-07|Анна 1980-01-07[^]*Анна 1970-01-07/.test(row.params.message ?? row.params.text)));
        assert.ok(!trace.some(row => row.file || row.method === 'upload'));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.deepEqual(db.prepare('SELECT birt_d FROM indi ORDER BY birt_d').all().map(row => row.birt_d), ['1970-01-07', '1980-01-07']); }
        finally { db.close(); }
    });

    test(`${platform}: empty bell keeps the help panel and does not change settings`, async t => {
        const { sent, trace, dbPath } = await run(t, platform, '/\n/2 2\n');
        const panel = sent('Отправьте событие');
        const callbacks = trace.filter(row => ['messages.sendMessageEventAnswer', 'answerCallbackQuery'].includes(row.method));
        assert.equal(callbacks.length, 1);
        assert.match(callbacks[0].params.event_data ?? callbacks[0].params.text, /событий нет/i);
        assert.ok(!trace.some(row => ['messages.edit', 'editMessageText'].includes(row.method)
            && [panel.message_id, panel.global_id].includes(Number(row.params.message_id ?? row.params.conversation_message_id))));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.equal(db.prepare('SELECT count(*) AS n FROM settings').get().n, 0); }
        finally { db.close(); }
    });

    test(`${platform}: close acknowledges before deletion and reports API refusal`, async t => {
        const { sent, call } = await run(t, platform, '/\n/2 10\n', { LR_PARITY_DELETE_FAIL: '1' });
        const toast = call(['messages.sendMessageEventAnswer', 'answerCallbackQuery'], ({ params }) => /Закрываю/.test(params.event_data ?? params.text));
        const deletion = call(['messages.delete', 'deleteMessage'], ({ params }) =>
            Number(params.conversation_message_ids ?? params.message_id) === sent('Отправьте событие').message_id);
        assert.ok(toast >= 0 && toast < deletion);
        assert.ok(sent('Не удалось удалить сообщение.'));
    });

    test(`${platform}: empty chat export acknowledges once before updating the panel`, async t => {
        const { sent, trace, call } = await run(t, platform, '/\n/2 3\n');
        const toasts = ['messages.sendMessageEventAnswer', 'answerCallbackQuery'];
        const toast = call(toasts, ({ params }) => /роспись древа чата/.test(params.event_data ?? params.text));
        const result = call(['messages.edit', 'editMessageText'], ({ params }) =>
            Number(params.conversation_message_id ?? params.message_id) === sent('Отправьте событие').message_id
            && (params.message ?? params.text).includes('(древо пусто)'));
        assert.ok(toast >= 0 && result > toast);
        assert.equal(trace.filter(row => toasts.includes(row.method)).length, 1);
        assert.ok(!trace.some(row => row.file || row.method === 'upload'));
    });

    test(`${platform}: outdated import buttons do not replace the current tree`, async t => {
        const { sent, trace, dbPath } = await run(t, platform,
            'Анна 1970-01-07\n!ged dev/fixtures/fam-nodate.ged\n!txt dev/fixtures/Romanov_family.ged.txt\n'
            + (platform === 'wb' ? '/6 1\n!retap\n' : '/4 2\n/4 1\n/6 1\n'));
        const newer = sent('📄 Файл ');
        const toasts = trace.filter(row => ['messages.sendMessageEventAnswer', 'answerCallbackQuery'].includes(row.method))
            .map(({ params }) => params.event_data ? JSON.parse(params.event_data).text : params.text);
        assert.deepEqual(toasts.map(text => text.toLowerCase()), platform === 'wb'
            ? ['не добавлено', 'запрос устарел или недоступен']
            : ['запрос устарел или недоступен', 'запрос устарел или недоступен', 'не добавлено']);
        if (platform !== 'wb') assert.ok(trace.some(row => ['messages.edit', 'editMessageText'].includes(row.method)
            && Number(row.params.conversation_message_id ?? row.params.message_id) === newer.message_id
            && (row.params.message ?? row.params.text).startsWith('Файл не добавлен:')));
        if (platform === 'wb') {
            assert.deepEqual(trace.filter(row => row.method === 'deleteMessage').map(row => row.params.message_id), [sent('🧬 Файл ').message_id, newer.message_id]);
            assert.ok(!trace.some(row => row.method === 'getFile'));
        }
        assert.ok(!trace.some(row => row.file || row.method === 'upload'));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const people = db.prepare('SELECT name FROM indi').all().map(row => row.name);
            assert.deepEqual(people, ['Анна']);
            assert.equal(db.prepare('SELECT count(*) AS n FROM lr_import').get().n, 0);
            if (platform === 'wb') assert.equal(db.prepare('SELECT count(*) AS n FROM lr_import_panel').get().n, 0);
        } finally { db.close(); }
    });

    test(`${platform}: commands quoting a focused export keep the same person`, async t => {
        const { trace, dbPath } = await run(t, platform, 'Анна 1970-01-07\n>2 /gedcom1\n>4 /\n>4 /bell1\n>4 /html1\n');
        const files = trace.filter(row => row.method === 'editMessageMedia'
            || row.method === 'messages.edit' && row.params.attachment && /^1 Анна/.test(row.params.message));
        assert.equal(files.length, 2);
        for (const row of files) assert.match(row.caption ?? row.params.message, /^1 Анна 1970-01-07/);
        const edits = trace.filter(row => ['editMessageText', 'messages.edit'].includes(row.method));
        assert.ok(edits.some(({ params }) => (params.text ?? params.message) === '1 Анна 1970-01-07'));
        assert.ok(edits.some(({ params }) => /^1 Анна 1970-01-07\nАнна 1970-01-07/.test(params.text ?? params.message)));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.deepEqual(db.prepare('SELECT name FROM indi').all().map(row => row.name), ['Анна']); }
        finally { db.close(); }
    });

    test(`${platform}: file replies inherit radius and reject an obsolete key`, async t => {
        const { trace, dbPath } = await run(t, platform,
            '-Анна 1950-01-07\\n--Борис 1970-01-07\\n---Вера 2000-01-07\nАнна 1950-01-07\n>4 /gedcom2\n>6 /html\n>6 /html1\n>4 Мария 1950-01-07\n>6 /html\n');
        const files = trace.filter(row => row.method === 'editMessageMedia'
            || row.method === 'messages.edit' && row.params.attachment && /^\d Анна/.test(row.params.message));
        assert.deepEqual(files.map(row => (row.caption ?? row.params.message).split('\n')[0]), [
            '2 Анна 1950-01-07', '2 Анна 1950-01-07', '1 Анна 1950-01-07',
        ]);
        const html = trace.filter(row => row.base64 && (platform === 'vk' ? row.method === 'upload' && row.body.includes('.zip"')
            : row.method === 'editMessageMedia' && row.file?.endsWith('.html'))).map(row => {
            const bytes = Buffer.from(row.base64, 'base64');
            if (platform !== 'vk') return bytes.toString();
            const start = bytes.indexOf(Buffer.from([80, 75, 3, 4]));
            assert.ok(start >= 0);
            const end = bytes.lastIndexOf(Buffer.from([80, 75, 5, 6]));
            assert.ok(end > start);
            return Buffer.from(Object.values(unzipSync(bytes.subarray(start, end + 22)))[0]).toString();
        });
        assert.equal(html.length, 2);
        const ged = html.map(file => JSON.parse(/id="tree-data" type="application\/json">(.*?)<\/script>/s.exec(file)[1]).gedcom);
        assert.match(ged[0], /^1 NAME Вера$/m);
        assert.doesNotMatch(ged[1], /^1 NAME Вера$/m);
        assert.ok(trace.some(row => ['messages.send', 'sendMessage'].includes(row.method)
            && /Не удалось найти цитируемую запись/.test(row.params.message ?? row.params.text)));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.deepEqual(db.prepare('SELECT name FROM indi ORDER BY birt_d').all().map(row => row.name), ['Мария', 'Борис', 'Вера']); }
        finally { db.close(); }
    });

    test(`${platform}: focused bell uses the selected radius without changing subscriptions`, async t => {
        const { trace, dbPath } = await run(t, platform,
            '-Анна 1950-01-07\\n--Борис 1970-01-07\\n---Вера 2000-01-07\nПосторонний 1960-01-07\nАнна 1950-01-07\n/6 1\n/6 4\n');
        const list = trace.filter(row => ['messages.edit', 'editMessageText'].includes(row.method))
            .map(row => row.params.message ?? row.params.text ?? '').find(text => /^2 Анна 1950-01-07\n/.test(text) && text.includes('Вера'));
        assert.ok(list);
        assert.match(list, /Борис 1970-01-07/);
        assert.doesNotMatch(list, /Посторонний/);
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.equal(db.prepare('SELECT count(*) AS n FROM settings').get().n, 0); } finally { db.close(); }
    });

    for (const origin of ['other-chat', 'other-bot']) test(`${platform}: refuses an export reply with origin ${origin}`, async t => {
        const { trace, dbPath } = await run(t, platform, 'Анна 1970-01-07\n>2 /gedcom1\n>4 /html\n', { LR_PARITY_QUOTE: origin });
        assert.ok(trace.some(row => ['messages.send', 'sendMessage'].includes(row.method)
            && /Не удалось найти цитируемую запись/.test(row.params.message ?? row.params.text)));
        assert.equal(trace.filter(row => row.method === 'upload' || row.method === 'editMessageMedia').length, 1);
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.deepEqual(db.prepare('SELECT name FROM indi').all().map(row => row.name), ['Анна']); }
        finally { db.close(); }
    });

    test(`${platform}: exact command from a conflict list opens the selected xref`, async t => {
        const { trace, dbPath } = await run(t, platform,
            '/Анна 1970-01-07\n/Анна ~p:I2 1970-01-07\n', {}, undefined, db => {
                db.exec(`INSERT INTO lr_poll_state(id,bot_id,offset) VALUES(1,${platform === 'vk' ? 99 : 999},0);
                    INSERT INTO indi(chat,xref,name,birt_d) VALUES(1,'I1','Анна','1970-01-07'),(1,'I2','Анна','1970-01-07');`);
                db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES ('checkedDate',?)").run(new Date(Date.now() + 10800000).toISOString().slice(0, 10));
            });
        const output = trace.map(row => row.params?.message ?? row.params?.text ?? '');
        const list = output.findIndex(text => text.includes('/Анна ~p:I1 1970-01-07') && text.includes('/Анна ~p:I2 1970-01-07'));
        const card = output.findIndex(text => text === '1 Анна ~p:I2 1970-01-07');
        assert.ok(list >= 0 && list < card);
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.equal(db.prepare('SELECT count(*) AS n FROM indi').get().n, 2); } finally { db.close(); }
    });

    test(`${platform}: DNA exports distinguish chat scope from focus and flat branch`, async t => {
        const { trace, dbPath } = await run(t, platform,
            '-Анна 1970-01-07\\n--Борис 2000-01-07\nПосторонний 1960-01-07\n/gedcom1\n/\n/8 3\n!wait-dna\n/Анна\n/11 4\n!wait-dna\n/11 5\n');
        const ged = trace.filter(row => row.base64 && /\.ged(?:"|$)/.test(row.file ?? row.body ?? ''))
            .map(row => Buffer.from(row.base64, 'base64').toString('utf8'));
        assert.equal(ged.length, 2);
        assert.match(ged[0], /1 NAME Посторонний/);
        assert.match(ged[1], /1 NAME Анна/);
        assert.doesNotMatch(ged[1], /1 NAME Посторонний/);
        const branch = trace.filter(row => row.base64 && /\.ged\.txt(?:"|$)/.test(row.file ?? row.body ?? ''))
            .map(row => Buffer.from(row.base64, 'base64').toString('utf8'));
        assert.ok([...branch, ...trace.filter(row => ['messages.edit', 'editMessageText'].includes(row.method))
            .map(row => row.params.text ?? row.params.message ?? '')].some(text =>
            /^-Анна/m.test(text) && /^--Борис/m.test(text) && !text.includes('Посторонний')));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.equal(db.prepare('SELECT count(*) AS n FROM indi').get().n, 3); }
        finally { db.close(); }
    });

    test(`${platform}: an explicit HTML refusal preserves the successful GEDCOM export`, async t => {
        const { trace, sent, call } = await run(t, platform,
            '-Анна 1970-01-07\\n--Борис 2000-01-07\n/gedcom1\n/html1\n/\n/8 3\n!wait-dna\n',
            { LR_PARITY_EXPORT_REJECT: '1' });
        const panel = sent('Отправьте событие');
        const ged = call(['messages.edit', 'editMessageMedia'], ({ params, file }) =>
            params.attachment && Number(params.conversation_message_id) === panel.message_id || /\.ged$/.test(file ?? ''));
        const refused = trace.findIndex(row => row.method === 'export_rejected');
        const report = call(['messages.edit', 'editMessageText'], ({ params }) =>
            /Не удалось выложить файлы:[\s\S]*HTML/.test(params.message ?? params.text));
        assert.ok(ged >= 0 && ged < refused && refused < report);
        assert.equal(trace.filter(row => row.method === 'export_rejected').length, 1);
        assert.ok(!trace.some(({ method }) => ['messages.delete', 'deleteMessage'].includes(method)));
        if (platform === 'vk') assert.equal(trace[report].params.attachment, trace[ged].params.attachment);
    });

    test(`${platform}: cancelling DNA during HTML upload does not republish attachments`, async t => {
        const { trace, sent } = await run(t, platform,
            '-Анна 1970-01-07\\n--Борис 2000-01-07\n/gedcom1\n/html1\n/\n/8 3\n!wait-dna\n',
            { LR_PARITY_EXPORT_CANCEL: '1' });
        const panel = sent('Отправьте событие');
        const first = trace.findIndex(row => row.method === 'messages.edit' && row.params.attachment
            && Number(row.params.conversation_message_id) === panel.message_id || row.method === 'editMessageMedia' && /\.ged$/.test(row.file ?? ''));
        const abort = trace.findIndex(row => row.method === 'export_aborted');
        assert.ok(first >= 0 && abort > first);
        assert.ok(trace.some(row => ['messages.sendMessageEventAnswer', 'answerCallbackQuery'].includes(row.method)
            && Object.values(row.params).includes('parity-export-cancel') && /отмен/i.test(row.params.event_data ?? row.params.text)));
        assert.ok(!trace.slice(abort + 1).some(row => row.method === 'editMessageMedia' || row.method === 'upload'));
        if (platform === 'vk') {
            assert.ok(trace.some(row => row.method === 'messages.edit' && row.params.message === 'Выгрузка отменена.'
                && row.params.attachment === trace[first].params.attachment));
            assert.ok(!trace.some(row => row.method === 'messages.delete'));
        } else {
            const gedId = Number(trace[first].params.message_id);
            assert.ok(!trace.some(row => row.method === 'deleteMessage' && row.params.message_id === gedId));
        }
    });
}
