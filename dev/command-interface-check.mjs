import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const platforms = { vk: ['dev/vk-repl.mjs', '--long-poll'],
    tg: ['dev/repl.mjs', '--local', '--private'], wb: ['dev/repl.mjs', '--wb', '--private'] };

async function run(t, platform, input, options = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'lr-command-interface-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'trace.jsonl'), dbPath = join(dir, 'bot.db');
    const output = execFileSync(process.execPath, [...platforms[platform], '--fresh'], {
        cwd: new URL('../', import.meta.url), input, encoding: 'utf8', timeout: 20000,
        env: { ...process.env, LR_DB: dbPath, LR_TG_LOCAL_DEV_DB: dbPath, LR_WB_DEV_DB: dbPath,
            LR_VK_TRACE: file, LR_DEV_TRACE: file, LR_VKOFF: '742', ...options },
    });
    assert.doesNotMatch(output, /ERROR:/);
    const trace = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
    const sent = text => trace.find(row => row.method === 'sent' && row.text.startsWith(text));
    const call = (methods, match) => trace.findIndex(row => methods.includes(row.method) && match(row));
    return { trace, sent, call, dbPath };
}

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

for (const platform of Object.keys(platforms)) {
    test(`${platform}: quoted import, backup before result, bell and unsuccessful search`, async t => {
        const { trace, sent, call, dbPath } = await run(t, platform,
            '/bell\nАнна 1970-01-07\n!txt dev/fixtures/Romanov_family.ged.txt\n/6 2\n/bell\n/НетТакойЗаписи\n');
        const prompt = sent('📄 Файл '), backup = sent('🧬 Резерв прежнего дерева ⏳');
        const send = text => call(['messages.send', 'sendMessage'], ({ params }) => (params.message ?? params.text).startsWith(text));
        const quote = ({ params }) => params.reply_parameters?.message_id ?? Number(params.reply_to ?? JSON.parse(params.forward ?? '{}').conversation_message_ids?.[0]);
        assert.ok(quote(trace[send('📄 Файл ')]) > 0);
        assert.ok([prompt.message_id, prompt.global_id].includes(quote(trace[send('🧬 Резерв прежнего дерева ⏳')])));
        const toast = call(['messages.sendMessageEventAnswer', 'answerCallbackQuery'], ({ params }) => /идёт замена/.test(params.event_data ?? params.text));
        const edit = (id, pattern) => call(['messages.edit', 'editMessageText'], ({ params }) =>
            Number(params.conversation_message_id ?? params.message_id) === id && pattern.test(params.message ?? params.text));
        const progress = edit(prompt.message_id, /^Идёт замена/);
        const published = call(['messages.edit', 'editMessageMedia'], ({ params, file }) =>
            params.attachment && /^🧬 Резерв/.test(params.message) || /-old\.ged$/.test(file ?? ''));
        const result = edit(prompt.message_id, /древо: персон 57, семей 13, детей 43/);
        assert.ok(toast >= 0 && toast < progress && progress < published && published < result);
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
            'Анна 1970-01-07\n!ged dev/fixtures/fam-nodate.ged\n!txt dev/fixtures/Romanov_family.ged.txt\n/4 2\n/4 1\n/6 1\n');
        const newer = sent('📄 Файл ');
        const toasts = trace.filter(row => ['messages.sendMessageEventAnswer', 'answerCallbackQuery'].includes(row.method))
            .map(({ params }) => params.event_data ? JSON.parse(params.event_data).text : params.text);
        assert.deepEqual(toasts.map(text => text.toLowerCase()), [
            'запрос устарел или недоступен', 'запрос устарел или недоступен', 'не добавлено',
        ]);
        assert.ok(trace.some(row => ['messages.edit', 'editMessageText'].includes(row.method)
            && Number(row.params.conversation_message_id ?? row.params.message_id) === newer.message_id
            && (row.params.message ?? row.params.text).startsWith('Файл не добавлен:')));
        assert.ok(!trace.some(row => row.file || row.method === 'upload'));
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
            assert.deepEqual(db.prepare('SELECT name FROM indi').all().map(row => row.name), ['Анна']);
            assert.equal(db.prepare('SELECT count(*) AS n FROM lr_import').get().n, 0);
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
}
