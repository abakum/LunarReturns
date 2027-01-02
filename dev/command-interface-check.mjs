import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createStore } from '../tgcloud/lib/local-sqlite.cjs';
import { unzipSync } from 'fflate';
import vkTap from '../vk/handlers/message_event.js';

const platforms = { vk: ['dev/vk-repl.mjs', '--long-poll'],
    tg: ['dev/repl.mjs', '--local', '--private'], wb: ['dev/repl.mjs', '--wb', '--private'] };
const wbReplacement = '🧬 Идёт замена древа ⏳';

test('local TG: /gedcom0 and /html0 by reply or address export only the unlimited focus', async t => {
    const { trace, sent } = await run(t, 'tg', [
        'Герой 1950-01-07', '>2 /gedcom9', '>2 /gedcom0', '/gedcom0 Герой 1950-01-07', '/gedcom',
        '/gedcom0', '/gedcom0 Неизвестный 1900-01-01', '/gedcom0@other_bot Герой 1950-01-07',
        '/gedcom0 Боковая родня+Супруга родни 1980-01-07', '/gedcom0 ТолькоГод 1800', '/gedcom0 Дубль 1900-01-01',
        '>2 /html0', '/html0 Герой 1950-01-07', '/html0 Боковая родня+Супруга родни 1980-01-07',
        '/html0', '/html0 Неизвестный 1900-01-01', '/html0 Дубль 1900-01-01',
        '/hide1', '/gedcom0 Герой 1950-01-07', '/html0 Герой 1950-01-07', '',
    ].join('\n'), {}, undefined, db => {
        db.exec(`INSERT INTO lr_poll_state(id,bot_id,offset) VALUES(1,999,0);
            INSERT INTO indi(chat,xref,name,birt_d,note) VALUES (1,'P0','Герой','1950-01-07','Секрет'),
                (1,'PA','Предок','1920-01-07',NULL),(1,'PB','Боковая родня','1953-01-07',NULL),
                (1,'PS','Супруга родни','1955-01-07',NULL),(1,'PP','Родитель супруги','1925-01-07',NULL),
                (1,'PO','Посторонний','1960-01-07',NULL);
            INSERT INTO indi(chat,xref,name) VALUES (1,'PN','Бездатная родня');
            INSERT INTO indi(chat,xref,name,birt_d,birt_abt) VALUES (1,'PY','ТолькоГод','1800-01-01',2),
                (1,'PD1','Дубль','1900-01-01',0),(1,'PD2','Дубль','1900-01-01',0);
            INSERT INTO fam(chat,xref,husb,wife,marr_d) VALUES (1,'FA','PA',NULL,NULL),(1,'FB','PB','PS','1980-01-07'),(1,'FC','PP',NULL,NULL);
            INSERT INTO chil(chat,fam,indi) VALUES (1,'FA','P0'),(1,'FA','PB'),(1,'FB','PN'),(1,'FC','PS');
            INSERT INTO links(chat,p,c) VALUES (1,'Предок 1920-01-07','Герой 1950-01-07'),
                (1,'Предок 1920-01-07','Боковая родня 1953-01-07'),(1,'Родитель супруги 1925-01-07','Супруга родни 1955-01-07');`);
        const person = db.prepare('INSERT INTO indi(chat,xref,name,birt_d) VALUES(1,?,?,?)');
        const family = db.prepare('INSERT INTO fam(chat,xref,husb) VALUES(1,?,?)');
        const child = db.prepare('INSERT INTO chil(chat,fam,indi) VALUES(1,?,?)');
        const edge = db.prepare('INSERT INTO links(chat,p,c) VALUES(1,?,?)');
        for (let i = 1; i <= 11; i++) {
            const date = `${1950 + 2 * i}-01-07`;
            person.run('P' + i, 'Потомок ' + i, date);
            family.run('F' + i, 'P' + (i - 1));
            child.run('F' + i, 'P' + i);
            edge.run(`${i === 1 ? 'Герой' : `Потомок ${i - 1}`} ${1950 + 2 * (i - 1)}-01-07`, `Потомок ${i} ${date}`);
        }
        db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES ('checkedDate',?)").run(new Date(Date.now() + 10800000).toISOString().slice(0, 10));
    });
    const attachments = trace.filter(row => row.method === 'editMessageMedia');
    const html = attachments.filter(row => row.file.endsWith('.html'));
    const originals = html.map(row => attachments.find(part => part.params.message_id === row.params.message_id && part.file.endsWith('.ged')));
    const files = attachments.filter(row => row.file.endsWith('.ged') && !originals.includes(row));
    assert.deepEqual(files.map(row => row.file), ['9 Герой 1950-01-07.ged', 'Герой 1950-01-07.ged',
        'Герой 1950-01-07.ged', 'Древо чата.ged', 'Боковая родня+Супруга родни 1980-01-07.ged', 'ТолькоГод 1800-01-01.ged', 'Герой 1950-.ged']);
    const [bounded, quoted, addressed, whole, family, approximate, hidden] = files.map(row => Buffer.from(row.base64, 'base64').toString());
    assert.equal(quoted, addressed);
    assert.doesNotMatch(bounded, /^1 NAME Потомок 11$/m);
    for (const name of ['Предок', 'Боковая родня', 'Супруга родни', 'Бездатная родня', 'Потомок 11'])
        assert.ok(quoted.includes(`1 NAME ${name}\n`), name);
    assert.doesNotMatch(quoted, /Посторонний|Родитель супруги/);
    assert.match(whole, /1 NAME Посторонний/);
    assert.match(family, /1 NAME Родитель супруги/);
    assert.match(family, /1 NAME Потомок 11\n/);
    assert.doesNotMatch(family, /Посторонний/);
    assert.match(approximate, /2 DATE 1800\n/);
    assert.doesNotMatch(hidden, /Секрет/);
    assert.ok(sent('Отправьте /gedcom0 в ответ на карточку'));
    assert.ok(sent('Отправьте /html0 в ответ на карточку'));
    assert.ok(sent('Найдено несколько записей.'));
    assert.ok(!attachments.some(row => row.params.message_id === 2));
    assert.deepEqual(html.map(row => row.file), ['Герой 1950-01-07.html', 'Герой 1950-01-07.html',
        'Боковая родня+Супруга родни 1980-01-07.html', 'Герой 1950-.html']);
    for (const [i, row] of html.entries()) {
        const original = originals[i];
        assert.equal(original.file, row.file.replace(/\.html$/, '.ged'));
        assert.ok(attachments.indexOf(original) < attachments.indexOf(row));
        const data = JSON.parse(Buffer.from(row.base64, 'base64').toString().match(/<script id="tree-data" type="application\/json">(.*?)<\/script>/s)[1]);
        assert.equal(data.gedcom, Buffer.from(original.base64, 'base64').toString());
        assert.equal(data.gedcom, [quoted, addressed, family, hidden][i]);
        assert.equal(data.heroXref, i === 2 ? 'PB' : 'P0');
    }
});

function worksheet(row) {
    let bytes = Buffer.from(row.base64, 'base64');
    if (row.method === 'upload') {
        const start = bytes.indexOf(Buffer.from([80, 75, 3, 4]));
        const end = bytes.lastIndexOf(Buffer.from([80, 75, 5, 6]));
        assert.ok(start >= 0 && end > start);
        bytes = bytes.subarray(start, end + 22);
    }
    return Buffer.from(unzipSync(bytes)['xl/worksheets/sheet1.xml']).toString();
}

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
    return { trace, sent, call, dbPath, output };
}

test('PDF menu and focused exports report the person limit in VK, local TG and WB', { timeout: 60000 }, async t => {
    for (const platform of Object.keys(platforms)) {
        const vk = platform === 'vk';
        const { trace } = await run(t, platform,
            `/\n/2 7\n/Родитель\n${vk ? '/5 4' : '/4 8'}\n`, {}, undefined, db => {
                db.exec(`INSERT INTO lr_poll_state(id,bot_id,offset) VALUES(1,${vk ? 99 : 999},0);
                    INSERT INTO indi(chat,xref,name,birt_d) VALUES (1,'P1','Родитель','1950-01-01'),(1,'P2000','Посторонний','1980-01-01');
                    INSERT INTO fam(chat,xref,husb) VALUES(1,'F1','P1');
                    WITH RECURSIVE nums(n) AS (VALUES(2) UNION ALL SELECT n+1 FROM nums WHERE n<1001)
                    INSERT INTO indi(chat,xref,name,birt_d) SELECT 1,'P'||n,'Ребёнок '||n,'1980-01-01' FROM nums;
                    INSERT INTO chil(chat,fam,indi) SELECT 1,'F1',xref FROM indi WHERE chat=1 AND name LIKE 'Ребёнок %';
                    INSERT INTO links(chat,p,c) SELECT 1,'Родитель 1950-01-01',name||' '||birt_d FROM indi WHERE chat=1 AND name LIKE 'Ребёнок %';`);
                db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES ('checkedDate',?)").run(new Date(Date.now() + 10800000).toISOString().slice(0, 10));
            });
        const status = trace.map(row => row.params?.caption ?? row.params?.message ?? row.params?.text)
            .filter(text => text?.startsWith('🖨️ Лимит'));
        assert.deepEqual(status, Array(2).fill('🖨️ Лимит 1000 персон превышен.'), platform);
        assert.ok(!trace.some(row => row.method === 'upload' || row.method === 'editMessageMedia'), platform);
        assert.equal(trace.filter(row => ['messages.sendMessageEventAnswer', 'answerCallbackQuery'].includes(row.method)).length, 2, platform);
    }
});

test('large flat replacement writes the same tree in VK, local TG and WB', { timeout: 60000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'lr-large-flat-replacement-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'large.ged.txt');
    const nameAt = i => `Person ${i.toString(26).replace(/./g, digit => String.fromCharCode(65 + Number.parseInt(digit, 26)))}`;
    await writeFile(file, '-Родитель 1920-01-01\n'
        + Array.from({ length: 1000 }, (_, i) => `--${nameAt(i)} 1970-01-01\n`).join(''));
    let expected;
    for (const platform of Object.keys(platforms)) {
        const { trace, dbPath, output } = await run(t, platform, `Анна 1900-01-03\n!txt ${file}\n/4 2\n/bell\n`);
        assert.ok(trace.some(row => /✅ древо: персон 1001, семей 1, детей 1000/.test(row.params?.text ?? row.params?.message ?? '')));
        assert.match(output, /🔔⏳[\s\S]*Родитель/);
        if (process.env.LR_MEASURE_IMPORT === '1') {
            const timings = output.split('\n').filter(line => line.startsWith('import timing:') && /"stage":"(?:download|parse|backup_total|transaction)"/.test(line));
            assert.equal(timings.length, 4, `${platform}: one measurement per phase`);
            console.log(`${platform}: ${timings.join(' | ')}`);
        }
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
    assert.ok(trace.some(row => row.method === 'messages.edit' && row.params.message.endsWith('Удалить всё древо чата?')));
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
    const { sent, call } = await run(t, 'vk', '/\n/2 8\n', { LR_PARITY_DELETE_FAIL: '1' }, 2000000001);
    const toast = call(['messages.sendMessageEventAnswer'], ({ params }) => /Закрываю/.test(params.event_data));
    const edit = call(['messages.edit'], ({ params }) => JSON.parse(params.keyboard ?? '{}').buttons?.length === 0);
    const deletion = call(['messages.delete'], () => true);
    assert.ok(toast >= 0 && toast < edit && edit < deletion);
    assert.ok(sent('Клавиатура убрана, но сообщение удалить не удалось.'));
});

test('VK acknowledges HTML cancellation once and does not publish the file', async t => {
    const { trace } = await run(t, 'vk', '-Анна 1970-01-07\\n--Борис 2000-01-07\n/\n/4 5\n', { LR_PARITY_EXPORT_CANCEL: '1' });
    const answers = trace.filter(row => row.method === 'messages.sendMessageEventAnswer' && row.params.event_id === 'parity-export-cancel');
    assert.equal(answers.length, 1);
    assert.equal(JSON.parse(answers[0].params.event_data).text, '❌ Экспорт отменён');
    assert.ok(trace.some(row => row.method === 'export_aborted'));
    assert.ok(!trace.some(row => row.method === 'docs.save' || row.method === 'messages.edit' && row.params.attachment));
});

test('VK personal calendar swaps the help keyboard and restores it on Back', async t => {
    const { trace, sent, dbPath } = await run(t, 'vk', 'Анна 1970-01-07\n/\n/4 9 12345\n/4 9\n/4 2\n/4 2 12345\n/4 2\n/4 1\n/4 9\n/4 7\n/rm gedcom\n');
    const panel = sent('Отправьте событие');
    const initial = trace.find(row => row.method === 'messages.send' && row.params.message === panel.text).params;
    const changes = trace.filter(row => row.method === 'messages.edit' && Number(row.params.conversation_message_id) === panel.message_id);
    const buttons = data => JSON.parse(data).buttons.map(row => row.map(button => button.action.label));
    assert.equal(changes.length, 5, 'Unauthorized taps do not edit the panel');
    assert.equal(changes[0].params.message, panel.text);
    assert.equal(Number(changes[0].params.keep_forward_messages), 1);
    assert.equal(Number(changes[0].params.keep_snippets), 1);
    assert.deepEqual(buttons(changes[0].params.keyboard).map(row => row.length), [1, 3, 3]);
    assert.deepEqual(buttons(changes[0].params.keyboard)[0], ['↩️']);
    assert.equal(buttons(changes[0].params.keyboard)[2].at(-1), '❌');
    assert.match(changes[1].params.message, /Православные дни/i);
    assert.equal(changes[1].params.message, changes[2].params.message);
    assert.notDeepEqual(buttons(changes[1].params.keyboard), buttons(changes[2].params.keyboard));
    assert.equal(changes[3].params.message, changes[2].params.message, 'Back preserves the displayed calendar');
    assert.equal(changes[3].params.keyboard, initial.keyboard);
    const toasts = trace.filter(row => row.method === 'messages.sendMessageEventAnswer').map(row => JSON.parse(row.params.event_data).text);
    assert.equal(toasts.length, 8);
    assert.ok(toasts.includes('☦️ Православный календарь'));
    assert.ok(toasts.includes('☦️🔕 Подписка включена'));
    assert.ok(trace.some(row => row.method === 'messages.delete' && Number(row.params.conversation_message_ids) === panel.message_id));
    assert.equal(toasts.filter(text => /только в личном чате/.test(text)).length, 2);
    assert.ok(toasts.every(text => text.trim()));
    assert.ok(sent('Для удаления древа откройте'));
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
        assert.equal(db.prepare('SELECT name FROM indi').get().name, 'Анна');
        assert.equal(JSON.parse(db.prepare('SELECT config FROM settings').get().config).orth, true);
    } finally { db.close(); }
});

test('VK calendar and Back keep text and attachments without sending a replacement post', async () => {
    const o = { peer_id: 42, user_id: 42, conversation_message_id: 10, event_id: 'event' };
    const current = { conversation_message_id: 10, text: 'Результат выгрузки\nhttps://example.org',
        attachments: [{ type: 'doc', doc: { owner_id: -99, id: 7, access_key: 'test' } }, { type: 'link', link: {} }] };
    for (const [action, keyboard] of [['menu:calendar', 'calendar'], ['menu:main', 'main']])
    for (const mode of ['ok', 'missing', 'unsupported', 'refused']) {
        const calls = [];
        const deps = {
            unpay: value => value, cancelDnaExport: () => null, relKeyboard: () => 'calendar', peerKeyboard: async () => 'main',
            answerEvent: async (_id, _user, _peer, text) => calls.push(['toast', text]),
            vkApi: async (method, params) => {
                calls.push([method, params]);
                if (method === 'messages.getByConversationMessageId') return { items: mode === 'missing' ? [] : [mode === 'unsupported'
                    ? { ...current, attachments: [{ type: 'sticker', sticker: { sticker_id: 1 } }] } : current] };
                if (mode === 'refused') throw new Error('Cannot edit message');
            },
            editOrigin: () => assert.fail('Switching the keyboard must not replace the post'),
        };
        await vkTap({ ...o, payload: { c: action } }, { deps, peerId: o.peer_id });
        assert.deepEqual(calls.slice(0, 2).map(([method]) => method), ['toast', 'messages.getByConversationMessageId']);
        assert.ok(calls[0][1]);
        if (mode === 'missing' || mode === 'unsupported') assert.equal(calls.length, 2);
        else assert.deepEqual(calls.slice(2), [['messages.edit', { peer_id: 42, conversation_message_id: 10,
            message: current.text, attachment: 'doc-99_7_test', keep_forward_messages: 1, keep_snippets: 1, keyboard }]]);
    }
});

test('VK rejects calendar opens and legacy religion toggles even for a group owner', async () => {
    const answers = [];
    const peerId = 2000000001, userId = 42;
    const deps = { unpay: JSON.parse, answerEvent: async (_id, _user, _peer, text) => answers.push(text),
        setChatSetting: () => assert.fail('A group callback must not change settings'),
        editOrigin: () => assert.fail('A group callback must not edit the menu') };
    for (const payload of [{ c: 'menu:calendar' }, { c: 'menu:main' }, { rel: 'orth' }, { rel: 'orth', shown: true }, 'rel:orth'])
        await vkTap({ peer_id: peerId, user_id: userId, event_id: 'event', conversation_message_id: 10, payload: JSON.stringify(payload) },
            { deps, peerId, ownerId: userId });
    assert.equal(answers.length, 5);
    assert.ok(answers.every(text => /только в личном чате/.test(text)));
});

test('VK eyes reaction keeps the focus keyboard when opening or collapsing event details', async t => {
    const { trace, sent, output } = await run(t, 'vk', [
        '-Анна 1950-01-07\\n--Борис 1970-01-07\\n---Вера 1990-01-07\\n----Галина 2010-01-07\\n-----Дарья 2030-01-07\\n------Елена 2050-01-07',
        'Анна 1950-01-07', '!eyes 4', '/4 9', '!eyes 4 off', '',
    ].join('\n'));
    const card = sent('Анна 1950-01-07');
    assert.ok(card, output);
    const edits = trace.filter(row => row.method === 'messages.edit' && Number(row.params.conversation_message_id) === card.message_id);
    const labels = edit => JSON.parse(edit.params.keyboard).buttons.map(row => row.map(button => button.action.label));
    const focusRows = [['🔗', '2', '3', '4', '5'], ['🧬', '🌐', '🖨️', '🔔', '❌']];
    const original = trace.find(row => row.method === 'messages.send' && row.params.message === card.text);
    assert.deepEqual(labels(original), focusRows);
    assert.deepEqual(labels(edits[0]), focusRows);
    assert.match(edits[0].params.message, /^Анна 1950-01-07/);
    assert.ok(edits.some(edit => /^1 Анна 1950-01-07/.test(edit.params.message)), 'Bell opens the radius-1 list');
    assert.equal(edits.at(-1).params.message, card.text, 'Removing the reaction collapses only the text');
    assert.deepEqual(labels(edits.at(-1)), focusRows);
    assert.match(output, /reaction снята: сжато/);
});

test('WB jubilee starts with fourteen focus buttons and keeps them after details', async t => {
    const { trace, sent } = await run(t, 'wb', [
        '-Анна 1950-01-07\\n--Борис 1970-01-07\\n---Вера 1990-01-07\\n----Галина 2010-01-07\\n-----Дарья 2030-01-07\\n------Елена 2050-01-07',
        'Анна 1950-01-07', '/4 1', '/4 1', '/4 13', '',
    ].join('\n'));
    const card = sent('Анна 1950-01-07');
    assert.ok(card);
    const original = trace.find(({ method, params }) => method === 'sendMessage' && params.text === card.text);
    const edits = trace.filter(({ method, params }) => method === 'editMessageText' && params.message_id === card.message_id);
    const labels = ({ params }) => params.reply_markup.inline_keyboard.map(row => row.map(button => button.text));
    const rows = [['👀', '🔗', '🧾', '👎'], ['2', '3', '4', '5'], ['🧬', '🌐'], ['📖', '🖨️', '🔔', '❌']];
    assert.deepEqual(labels(original), rows);
    assert.deepEqual(labels(edits[0]), [['🌙', ...rows[0].slice(1)], ...rows.slice(1)]);
    assert.deepEqual(labels(edits[1]), rows);
    assert.match(edits[0].params.text, /#\d{4}г/);
    assert.doesNotMatch(edits[0].params.text, /<tg-spoiler>/);
    assert.equal(edits[1].params.text, original.params.text);
    assert.match(edits[1].params.text, /<tg-spoiler>/);
    assert.deepEqual(labels(edits.at(-1)), rows);
    assert.match(edits.at(-1).params.text, /^1 Анна 1950-01-07[\s\S]*Борис/);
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
        const markup = params.reply_markup?.inline_keyboard ?? JSON.parse(params.keyboard ?? '{}').buttons;
        assert.deepEqual(markup[0].map(button => button.text ?? button.action.label), ['Нет', 'Да']);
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
        const toast = call(['messages.sendMessageEventAnswer', 'answerCallbackQuery'], ({ params }) => /Начинаю замену древа/.test(params.event_data ?? params.text));
        const edit = (id, pattern) => call(['messages.edit', 'editMessageText'], ({ params }) =>
            Number(params.conversation_message_id ?? params.message_id) === id && pattern.test(params.message ?? params.text));
        const progress = edit(prompt.message_id, platform === 'vk' ? /^Идёт замена/ : /^🧬 Идёт замена древа ⏳$/);
        const published = call(['messages.edit', 'editMessageMedia'], ({ params, file }) =>
            params.attachment && /^🧬 Резерв/.test(params.message) || file === 'Прежнее древо чата.ged');
        const result = edit(prompt.message_id, /древо: персон 57, семей 13, детей 43/);
        assert.ok(toast >= 0 && toast < progress && progress < published && published < result);
        const downloads = trace.map((row, index) => row.method === 'document_download' ? index : -1).filter(i => i >= 0);
        assert.equal(downloads.length, 1);
        assert.ok(toast < downloads[0] && downloads[0] < published);
        assert.ok(call(['messages.sendMessageEventAnswer', 'answerCallbackQuery'], ({ params }) =>
            /запрос устарел или недоступен/i.test(params.event_data ?? params.text)) > result);
        const progressEdits = trace.filter(row => ['messages.edit', 'editMessageText'].includes(row.method)
            && (platform === 'vk' ? /^Идёт замена/.test(row.params.message) : row.params.text?.startsWith(wbReplacement)));
        assert.equal(progressEdits.filter(row => platform === 'vk' || row.params.text === wbReplacement).length, 1);
        if (platform !== 'vk') assert.ok(progressEdits.every(({ params }, index) => params.message_id === prompt.message_id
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
            && (platform === 'vk' ? /^Идёт замена/.test(text(row)) : text(row) === wbReplacement)).length, 1);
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

    test(`${platform}: empty bell keeps the source panel and does not change settings`, async t => {
        const { sent, trace, dbPath } = await run(t, platform, '/\n/2 8\n');
        const panel = sent('Отправьте событие');
        const callbacks = trace.filter(row => ['messages.sendMessageEventAnswer', 'answerCallbackQuery'].includes(row.method));
        assert.equal(callbacks.length, 1);
        assert.ok(callbacks.every(({ params }) => (params.event_data ?? params.text).trim()));
        if (platform === 'tg') {
            const result = trace.find(row => row.method === 'editMessageText' && row.params.text === 'Событий нет');
            assert.equal(result?.params.message_id, panel.message_id);
            assert.deepEqual(result.params.reply_markup, trace.find(row => row.method === 'sendMessage'
                && row.params.text.startsWith('Отправьте событие')).params.reply_markup);
        }
        assert.ok(trace.some(row => (row.params?.message ?? row.params?.text) === 'Событий нет'));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.equal(db.prepare('SELECT count(*) AS n FROM settings').get().n, 0); }
        finally { db.close(); }
    });

    test(`${platform}: close acknowledges before deletion and reports API refusal`, async t => {
        const { sent, call } = await run(t, platform, `/\n/2 ${platform === 'vk' ? 10 : 14}\n`, { LR_PARITY_DELETE_FAIL: '1' });
        const toast = call(['messages.sendMessageEventAnswer', 'answerCallbackQuery'], ({ params }) => /Закрываю/.test(params.event_data ?? params.text));
        const deletion = call(['messages.delete', 'deleteMessage'], ({ params }) =>
            Number(params.conversation_message_ids ?? params.message_id) === sent('Отправьте событие').message_id);
        assert.ok(toast >= 0 && toast < deletion);
        assert.ok(sent('Не удалось удалить сообщение.'));
    });

    test(`${platform}: empty chat export acknowledges once before updating the panel`, async t => {
        const { trace, call } = await run(t, platform, '/\n/2 3\n');
        const toasts = ['messages.sendMessageEventAnswer', 'answerCallbackQuery'];
        const toast = call(toasts, ({ params }) => /Экспорт/.test(params.event_data ?? params.text));
        const result = call(['messages.edit', 'editMessageText'], ({ params }) =>
            /связей пока нет|древо пусто/i.test(params.message ?? params.text));
        assert.ok(toast >= 0 && result > toast);
        assert.equal(trace.filter(row => toasts.includes(row.method)).length, 1);
        assert.ok(!trace.some(row => row.file || row.method === 'upload'));
    });

    test(`${platform}: outdated import buttons do not replace the current tree`, async t => {
        const { sent, trace, dbPath } = await run(t, platform,
            'Анна 1970-01-07\n!ged dev/fixtures/fam-nodate.ged\n!txt dev/fixtures/Romanov_family.ged.txt\n/6 1\n!retap\n');
        const newer = sent('📄 Файл ');
        const toasts = trace.filter(row => ['messages.sendMessageEventAnswer', 'answerCallbackQuery'].includes(row.method))
            .map(({ params }) => params.event_data ? JSON.parse(params.event_data).text : params.text);
        assert.deepEqual(toasts.map(text => text.toLowerCase()), ['файл не добавлен', 'запрос устарел или недоступен']);
        if (platform !== 'vk') {
            assert.deepEqual(trace.filter(row => row.method === 'deleteMessage').map(row => row.params.message_id), [sent('🧬 Файл ').message_id, newer.message_id]);
        } else {
            assert.deepEqual(trace.filter(row => row.method === 'messages.delete').map(row => Number(row.params.conversation_message_ids)),
                [sent('🧬 Файл ').message_id, newer.message_id]);
        }
        assert.ok(!trace.some(row => ['document_download', 'getFile'].includes(row.method)));
        assert.ok(!trace.some(row => row.file || row.method === 'upload'));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const people = db.prepare('SELECT name FROM indi').all().map(row => row.name);
            assert.deepEqual(people, ['Анна']);
            assert.equal(db.prepare('SELECT count(*) AS n FROM lr_import').get().n, 0);
            assert.equal(db.prepare('SELECT count(*) AS n FROM lr_import_panel').get().n, 0);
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
            '-Анна 1950-01-07\\n--Борис 1970-01-07\\n---Вера 2000-01-07\nПосторонний 1960-01-07\nАнна 1950-01-07\n'
                  + (platform === 'wb' ? '/6 5\n/6 10\n' : platform === 'vk' ? '/6 2\n/6 6\n' : '/6 1\n/6 10\n'));
        const toasts = trace.filter(row => ['messages.sendMessageEventAnswer', 'answerCallbackQuery'].includes(row.method))
            .map(({ params }) => params.event_data ? JSON.parse(params.event_data).text : params.text);
        assert.deepEqual(toasts, ['2: деды-внуки', '🔔 Экспорт списка событий']);
        if (platform === 'vk') {
            const update = trace.find(row => row.method === 'messages.edit' && row.params.message === '2 Анна 1950-01-07');
            assert.deepEqual(JSON.parse(update.params.keyboard).buttons.map(row => row.map(button => button.action.label)),
                [['🔗', '1'], ['🧬', '🌐', '🖨️', '🔔', '❌']]);
        }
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

    test(`${platform}: standalone exports distinguish chat scope, focus and full branch`, async t => {
        const focus = platform === 'vk' ? 9 : 8;
        const { trace, dbPath } = await run(t, platform,
            `-Анна 1950-01-07 2020-04-15\\n--Борис 1970-01-07\\n---Вера 2000-01-07\nПосторонний 1960-01-07\n/gedcom\n/Анна\n>${focus} /gedcom1\n>${focus} /csv\n>${focus} /links\n`
            + '/html2 Анна 1950-01-07\n/pdf2 Анна 1950-01-07\n/epub2 Анна 1950-01-07\n');
        const filename = row => row.file ?? /filename="([^"]+)"/.exec(row.body ?? '')?.[1];
        assert.deepEqual(trace.filter(row => row.base64).map(filename).filter(Boolean), [
            'Древо чата.ged', '1 Анна 1950-01-07.ged', '1 Анна 1950-01-07.csv',
            `2 Анна 1950-01-07.${platform === 'vk' ? 'zip' : 'html'}`, '2 Анна 1950-01-07.pdf', '2 Анна 1950-01-07.epub',
        ]);
        if (platform === 'vk') {
            const bytes = Buffer.from(trace.find(row => filename(row)?.endsWith('.zip')).base64, 'base64');
            const from = bytes.indexOf(Buffer.from([80, 75, 3, 4]));
            const end = bytes.lastIndexOf(Buffer.from([80, 75, 5, 6]));
            assert.ok(from >= 0 && end > from);
            const entries = unzipSync(bytes.subarray(from, end + 22));
            assert.deepEqual(Object.keys(entries), ['2 Анна 1950-01-07.html']);
            assert.match(Buffer.from(Object.values(entries)[0]).toString(), /<title>2 Анна 1950-01-07<\/title>/);
        }
        const ged = trace.filter(row => row.base64 && /\.ged(?:"|$)/.test(row.file ?? row.body ?? ''))
            .map(row => Buffer.from(row.base64, 'base64').toString('utf8'));
        assert.equal(ged.length, 2);
        assert.match(ged[0], /1 NAME Посторонний/);
        assert.match(ged[1], /1 NAME Анна/);
        assert.match(ged[1], /1 DEAT\n2 DATE 15 APR 2020/);
        assert.doesNotMatch(ged[1], /1 NAME (?:Посторонний|Вера)/);
        const branch = trace.filter(row => row.base64 && /\.csv(?:"|$)/.test(row.file ?? row.body ?? ''))
            .map(row => Buffer.from(row.base64, 'base64').toString('utf8'));
        assert.equal(branch.length, 1);
        assert.match(branch[0], /Анна[\s\S]*Борис[\s\S]*Вера/);
        assert.doesNotMatch(branch[0], /Посторонний/);
        assert.ok(trace.filter(row => ['messages.edit', 'editMessageText'].includes(row.method))
            .map(row => row.params.text ?? row.params.message ?? '').some(text =>
            /^-Анна/m.test(text) && /^--Борис/m.test(text) && !text.includes('Посторонний')));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.equal(db.prepare('SELECT count(*) AS n FROM indi').get().n, 4); }
        finally { db.close(); }
    });

    test(`${platform}: slash menu links and spreadsheet buttons follow the GEDCOM panel flow`, async t => {
        const { trace, sent } = await run(t, platform, '-Анна 1970-01-07\\n--Борис 2000-01-07\n/\n/4 2\n/4 3\n/4 4\n');
        const docs = trace.filter(row => row.base64 && /\.(?:ged|gedcom|ged\.txt|csv|xlsx)(?:"|$)/.test(row.file ?? row.body ?? ''));
        assert.equal(docs.length, 3);
        for (const [file, suffix] of docs.map((doc, i) => [doc, ['.ged', '.gedcom', '.xlsx'][i]])) {
            assert.doesNotMatch(file.file ?? file.body ?? '', /\.ged\.csv(?:"|$)/);
            assert.ok((file.file ?? file.body).includes('Древо чата' + suffix));
            assert.match(suffix === '.xlsx' ? worksheet(file) : Buffer.from(file.base64, 'base64').toString('utf8'), /Анна[\s\S]*Борис/);
            if (suffix === '.xlsx') assert.match(worksheet(file), /<autoFilter ref="A1:[A-Z]+\d+"\/>/);
        }
        const menu = sent('Отправьте событие');
        if (platform === 'vk') {
            assert.equal(trace.filter(row => row.method === 'messages.edit' && row.params.attachment
                && Number(row.params.conversation_message_id) === menu.message_id).length, 3);
        } else {
            assert.ok(!trace.some(row => row.method === 'sendMessage' && row.params.reply_parameters?.message_id === menu.message_id));
            assert.ok(docs.every(row => row.method === 'editMessageMedia' && Number(row.params.message_id) === menu.message_id && !row.caption));
            if (platform === 'tg') {
                const original = trace.find(row => row.method === 'sendMessage' && row.params.text.startsWith('Отправьте событие'));
                for (const doc of docs) assert.deepEqual(doc.params.reply_markup, original.params.reply_markup);
                assert.deepEqual(trace.filter(row => row.method === 'editMessageCaption' && /^[🔗🧾]⏳\.$/u.test(row.params.caption))
                    .map(row => row.params.caption), ['🔗⏳.', '🧾⏳.']);
            }
        }
        const toasts = trace.filter(row => ['messages.sendMessageEventAnswer', 'answerCallbackQuery'].includes(row.method))
            .map(({ params }) => params.event_data ? JSON.parse(params.event_data).text : params.text);
        assert.deepEqual(toasts.map(text => text.split(' ', 1)[0]), ['🧬', '🔗', '🧾']);
    });

    test(`${platform}: export commands show format icons with a first dot before publication`, async t => {
        const { trace, call } = await run(t, platform,
            '-Анна 1970-01-07\\n--Борис 2000-01-07\n/html\n/pdf\n/epub\n/links\n/csv\n');
        let previous = -1;
        for (const [icon, suffix] of [['🌐', platform === 'vk' ? '.zip' : '.html'], ['🖨️', '.pdf'], ['📖', '.epub'], ['🔗', '.gedcom'], ['🧾', '.csv']]) {
            const progress = call(['messages.send', 'sendMessage'], ({ params }) => (params.message ?? params.text) === icon + '⏳.');
            const file = trace.findIndex(row => row.base64 && (row.file?.endsWith(suffix) || row.body?.includes(suffix + '"')));
            assert.ok(previous < progress && progress < file, `${suffix}: show progress before publication`);
            previous = file;
        }
        assert.ok(!trace.some(row => ['messages.sendMessageEventAnswer', 'answerCallbackQuery'].includes(row.method)));
    });

    if (platform === 'tg') test('tg: slash menu publishes all seven exports and keeps the final attachment with Bell', async t => {
        const { trace, sent } = await run(t, platform,
            '-Анна 1970-01-07\\n--Борис 2000-01-07\n/\n/4 2\n/4 3\n/4 4\n/4 5\n/4 6\n/4 7\n/4 8\n');
        const panel = sent('Отправьте событие');
        const files = trace.filter(row => row.method === 'editMessageMedia');
        assert.deepEqual(files.map(row => row.file), ['.ged', '.gedcom', '.xlsx', '.html', '.epub', '.pdf']
            .map(ext => 'Древо чата' + ext));
        assert.ok(files.every(row => row.params.message_id === panel.message_id));
        assert.match(Buffer.from(files[3].base64, 'base64').toString(), /Анна/);
        assert.equal(Buffer.from(files[4].base64, 'base64').subarray(0, 2).toString(), 'PK');
        assert.equal(Buffer.from(files[5].base64, 'base64').subarray(0, 4).toString(), '%PDF');
        assert.deepEqual(trace.filter(row => row.method === 'answerCallbackQuery').map(row => row.params.text), [
            '🧬 Экспорт древа', '🔗 Экспорт родословной росписи', '🧾 Экспорт таблицы родословной росписи',
            '🌐 Экспорт интерактивного древа', '📖 Экспорт электронной книги древа', '🖨️ Экспорт диаграммы родства', '🔔 Экспорт списка событий',
        ]);
        const result = trace.findLast(row => row.method === 'editMessageCaption' && /Анна/.test(row.params.caption) && /Борис/.test(row.params.caption));
        assert.ok(result);
        assert.equal(result.params.message_id, panel.message_id);
        assert.deepEqual(result.params.reply_markup, files[0].params.reply_markup);
        assert.ok(!trace.slice(trace.indexOf(files.at(-1)) + 1).some(row => ['sendMessage', 'deleteMessage', 'editMessageMedia'].includes(row.method)));
    });

    test(`${platform}: /xlsx and /csv retain whole-chat and reply scopes and privacy`, async t => {
        const person = platform === 'vk' ? 7 : 6;
        const { trace } = await run(t, platform,
            '-Анна 1950-01-07 ^скрыто\\n--Борис 1970-01-07\nВера 2000-01-07\n/Анна\n/xlsx\n/csv\n'
            + `>${person} /xlsx\n>${person} /csv\n/hide1\n>${person} /xlsx\n`);
        const filename = row => row.file ?? /filename="([^"]+)"/.exec(row.body ?? '')?.[1];
        const files = trace.filter(row => row.base64 && /\.(xlsx|csv)$/.test(filename(row)));
        assert.deepEqual(files.map(filename), ['Древо чата.xlsx', 'Древо чата.csv', '1 Анна 1950-01-07.xlsx',
            '1 Анна 1950-01-07.csv', '1 Анна 1950-.xlsx']);
        assert.match(worksheet(files[0]), /Вера/);
        assert.match(worksheet(files[2]), /Анна[\s\S]*скрыто[\s\S]*Борис/);
        assert.doesNotMatch(worksheet(files[2]), /Вера/);
        for (const i of [0, 2]) {
            let csv = Buffer.from(files[i + 1].base64, 'base64').toString();
            if (platform === 'vk') csv = csv.slice(csv.indexOf('\r\n\r\n') + 4, csv.lastIndexOf('\r\n--'));
            const expected = csv.replace(/^\uFEFF/, '').split('\n').map(line => line.split('\t'));
            const sheet = worksheet(files[i]);
            const rows = [...sheet.matchAll(/<row r="\d+">(.*?)<\/row>/gs)];
            const [, header] = rows.shift();
            assert.match(header, /r="A1" t="inlineStr"[^>]*><is><t xml:space="preserve">00001<\/t>/);
            assert.match(header, /r="B1" t="inlineStr"[^>]*><is><t xml:space="preserve">00000<\/t>/);
            assert.match(header, /r="I1"[^>]*><is><t xml:space="preserve">ID семьи<\/t>/);
            assert.ok(sheet.includes(`<autoFilter ref="A1:I${expected.length + 1}"/>`));
            assert.equal(rows.length, expected.length);
            for (const [j, [, row]] of rows.entries()) {
                const actual = Array(expected[j].length).fill('');
                for (const [, col, value] of row.matchAll(/<c r="([A-Z]+)\d+" t="inlineStr"><is><t xml:space="preserve">(.*?)<\/t><\/is><\/c>/gs)) {
                    const index = [...col].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
                    actual[index] = value;
                }
                assert.deepEqual(actual, expected[j]);
            }
        }
        assert.match(worksheet(files[4]), />1950</);
        assert.doesNotMatch(worksheet(files[4]), /1950-01-07|скрыто|Вера/);
    });

    if (platform === 'tg') test('tg: slash by reply keeps every focused export on its card', async t => {
        const { trace } = await run(t, platform,
            '-Анна 1950-01-07 2020-04-15\\n--Борис 1970-01-07\\n---Вера 2000-01-07\nПосторонний 1960-01-07\n/Анна\n>6 /\n'
            + '/8 1\n/8 1\n/8 6\n/8 2\n/8 3\n/8 7\n/8 8\n/8 9\n/8 10\n/8 1\n/8 1\n/8 5\n/8 6\n/8 10\n');
        const opened = trace.findIndex(row => row.method === 'editMessageText' && row.params.message_id === 8);
        assert.ok(opened >= 0);
        const taps = trace.slice(opened + 1);
        assert.ok(!taps.some(row => ['sendMessage', 'sendDocument', 'deleteMessage'].includes(row.method)));
        const files = taps.filter(row => row.method === 'editMessageMedia');
        const extensions = files.map(row => /\.(?:xlsx|ged|html|epub|pdf)$/.exec(row.file)?.[0]);
        assert.deepEqual(extensions, ['.ged', '.xlsx', '.html', '.epub', '.pdf', '.ged']);
        assert.deepEqual(files.map(row => row.file), extensions.map((ext, i) => `${i === 5 ? 2 : 1} Анна 1950-01-07${ext}`));
        assert.match(files[0].caption, /2020-04-15/);
        const edits = taps.filter(row => row.method.startsWith('editMessage'));
        assert.ok(edits.every(row => row.params.message_id === 8));
        const [detail, summary] = edits.map(row => row.params.text);
        assert.match(detail, /#\d{4}г/);
        assert.doesNotMatch(detail, /<tg-spoiler>/);
        assert.match(summary, /#\d{4}г[\s\S]*<tg-spoiler>/);
        assert.ok(files.slice(0, -1).every(row => /^1 Анна/.test(row.caption)));
        assert.ok(files.slice(0, -1).every(row => JSON.stringify(row.params.reply_markup) === JSON.stringify(trace[opened].params.reply_markup)));
        const text = i => Buffer.from(files[i].base64, 'base64').toString();
        assert.match(text(0), /1 NAME Борис/);
        assert.doesNotMatch(text(0), /1 NAME (?:Вера|Посторонний)/);
        assert.match(worksheet(files[1]), /Анна[\s\S]*Борис[\s\S]*Вера/);
        assert.doesNotMatch(worksheet(files[1]), /Посторонний/);
        assert.match(text(5), /1 NAME Вера/);
        assert.doesNotMatch(text(5), /1 NAME Посторонний/);
        const captions = edits.filter(row => row.method === 'editMessageCaption').map(row => row.params.caption);
        assert.ok(captions.some(caption => /^1 Анна.*\n🔗⏳\.$/.test(caption)));
        assert.ok(captions.some(caption => /^1 Анна.*\n-Анна/m.test(caption) && caption.includes('Вера')));
        assert.ok(captions.some(caption => /^1 Анна.*\n/.test(caption) && caption.includes('Борис') && !caption.includes('Вера') && !caption.includes('--')));
        assert.ok(captions.some(caption => /^2 Анна.*\n/.test(caption) && caption.includes('Вера') && !caption.includes('Посторонний')));
        assert.ok(edits.some(row => row.method === 'editMessageCaption' && row.params.reply_markup.inline_keyboard.flat().some(button => button.text === '🌙')));
        assert.ok(captions.some(caption => /#\d{4}г[\s\S]*<tg-spoiler>/.test(caption)));
        const toasts = taps.filter(row => row.method === 'answerCallbackQuery');
        assert.equal(toasts.length, 14);
        assert.deepEqual(toasts.slice(0, 2).map(row => row.params.text), ['👀 События подробно', '🌙 Сводка событий']);
        assert.ok(toasts.every(row => row.params.text.trim()));
    });

    if (platform === 'tg') test('tg: focused long Links attaches the full branch to the card', async t => {
        const root = 'Анна Иванова 1950-01-07';
        const { trace, sent } = await run(t, platform, '/\n/2 2\n/Анна\n/4 2\n', {}, undefined, db => {
            db.exec("INSERT INTO lr_poll_state(id,bot_id,offset) VALUES(1,999,0); INSERT INTO indi(chat,xref,name,birt_d,deat_d) VALUES(1,'P1','Анна Иванова','1950-01-07','2020-04-15')");
            const person = db.prepare("INSERT INTO indi(chat,xref,name,birt_d) VALUES(1,?,?,'1970-01-07')");
            const link = db.prepare('INSERT INTO links(chat,p,c) VALUES(1,?,?)');
            for (let i = 0; i < 70; i++) {
                const name = `Ребёнок ${i} ${'Я'.repeat(65)}`;
                person.run(`C${i}`, name);
                link.run(root, `${name} 1970-01-07`);
            }
            db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES ('checkedDate',?)").run(new Date(Date.now() + 10800000).toISOString().slice(0, 10));
        });
        const empty = trace.find(row => row.method === 'editMessageText' && row.params.text === 'связей пока нет');
        assert.equal(empty.params.message_id, sent('Отправьте событие').message_id);
        const files = trace.filter(row => row.method === 'editMessageMedia');
        assert.equal(files.length, 1);
        assert.equal(files[0].params.message_id, sent('1 Анна').message_id);
        assert.equal(files[0].file, `1 ${root}.gedcom`);
        assert.match(files[0].caption, /2020-04-15/);
        assert.match(files[0].caption, /✂️$/);
        assert.ok(files[0].caption.length <= 1024);
        assert.match(Buffer.from(files[0].base64, 'base64').toString(), /Ребёнок 69/);
    });
}
