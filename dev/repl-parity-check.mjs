import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('Telegram and WB REPL agree on quotes, focus, toast and deletion with platform-specific jubilees', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'lr-repl-parity-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const run = (...args) => execFileSync(process.execPath, ['dev/repl.mjs', '--fresh', '--private', ...args], {
        cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 15000,
        input: `/Нет 1963-09-27\nАнна 2000-01-07\n/Анна\n/6 1\n/6 1\n/6 10\n/4 ${args.includes('--wb') ? 4 : 1}\n/Анна\n`,
        env: { ...process.env, LR_TG_LOCAL_DEV_DB: join(dir, 'tg.db'), LR_WB_DEV_DB: join(dir, 'wb.db'), TG_TOKEN: '', WBCHAT_BOT_TOKEN: '' },
    });
    const telegram = run('--local'), wb = run('--wb');
    for (const output of [telegram, wb]) {
        assert.match(output, /\[2\] sendMessage: \(в ответ №1\)\n    Ничего не найдено/);
        assert.match(output, /\[4\] sendMessage: \(в ответ №3\)/);
        assert.match(output, /\[6\] sendMessage: \(в ответ №5\)/);
        assert.match(output, /\[6\] текст →\n    1 Анна 2000-01-07/);
        assert.deepEqual(Array.from(output.matchAll(/toast: (.+)/g), match => match[1]),
            ['👀 События подробно', '🌙 Сводка событий', '❌ Закрываю', '👎 Событие удалено']);
        assert.match(output, /\[6\] deleteMessage/);
        assert.match(output, /\[4\] текст →\n    🗑 Событие удалено: Анна 2000-01-07\n    клавиатура убрана/);
        assert.match(output, /\[8\] sendMessage: \(в ответ №7\)\n    Ничего не найдено/);
        assert.doesNotMatch(output, /ERROR:/);
    }
    assert.match(telegram, /\[4.1\] 👎/);
    assert.match(wb, /\[4.1\] 👀.*\[4.4\] 👎/);
});
