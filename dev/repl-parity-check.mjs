import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('Telegram and WB REPL show identical quotes, buttons, toast and deletion', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'lr-repl-parity-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const input = '/Нет 1963-09-27\nАнна 2000-01-07\n/Анна\n/6 2\n/6 6\n/4 1\n/Анна\n';
    const run = (...args) => execFileSync(process.execPath, ['dev/repl.mjs', '--fresh', '--private', ...args], {
        cwd: new URL('../', import.meta.url), input, encoding: 'utf8', timeout: 15000,
        env: { ...process.env, LR_TG_LOCAL_DEV_DB: join(dir, 'tg.db'), LR_WB_DEV_DB: join(dir, 'wb.db'), TG_TOKEN: '', WBCHAT_BOT_TOKEN: '' },
    });
    const telegram = run('--local'), wb = run('--wb');
    const transcript = output => output.slice(output.indexOf('[1] ты:'));
    assert.equal(transcript(wb), transcript(telegram));
    assert.match(wb, /\[2\] sendMessage: \(в ответ №1\)\n    Ничего не найдено/);
    assert.match(wb, /\[4\] sendMessage: \(в ответ №3\)/);
    assert.match(wb, /\[6\] sendMessage: \(в ответ №5\)/);
    assert.match(wb, /\[6\] текст →\n    1 Анна 2000-01-07/);
    assert.match(wb, /\[6\] текст →\n    Анна 2000-01-07 \d+/);
    assert.match(wb, /toast: \S/);
    assert.match(wb, /\[6\] deleteMessage/);
    assert.match(wb, /\[4\] текст →\n    🗑 Событие удалено: Анна 2000-01-07\n    клавиатура убрана/);
    assert.match(wb, /\[8\] sendMessage: \(в ответ №7\)\n    Ничего не найдено/);
    assert.doesNotMatch(wb, /ERROR:/);
});
