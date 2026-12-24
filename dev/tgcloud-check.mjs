import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import { checkMigration, checkSnapshot, checkTarget, checkWebhook } from './deploy-tgcloud.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const bundle = new URL('../.tgcloud/build/tgcloud/', import.meta.url);
const starterSchema = readFileSync(new URL('../node_modules/@tgcloud/cli/src/templates/schema.js', import.meta.url), 'utf8');
const names = ['Анна 1950-01-07', 'Борис 1970-02-08', 'Вера 2000-03-09'];
const tree = names.map((name, i) => '-'.repeat(i + 1) + name).join('\n');
const input = ['/bell', tree, '/bell'];

if (process.argv[2] === '--run-bundle') {
    delete process.env.TG_TOKEN;
    const { withBotApi } = await import('./sdk-mock/index.js');
    // Resolve the same SDK mock that the compiled modules will import.
    const { registerHooks } = await import('node:module');
    registerHooks({ resolve(specifier, context, nextResolve) {
        if (context.parentURL?.startsWith(bundle.href) && (specifier === 'sdk' || specifier === 'sdk/db')) {
            return nextResolve(new URL(`./sdk-mock/${specifier === 'sdk' ? 'index' : 'db'}.js`, import.meta.url).href, context);
        }
        return nextResolve(specifier, context);
    } });
    for (const name of ['process', 'Buffer', 'fetch', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
        'queueMicrotask', 'structuredClone', 'URL', 'URLSearchParams', 'AbortController', 'AbortSignal',
        'atob', 'btoa', 'Blob', 'FormData', 'Headers', 'Request', 'Response', 'ReadableStream', 'navigator']) delete globalThis[name];
    const load = async name => (await import(new URL(name, bundle))).default;
    const message = await load('handlers/message.js');
    assert.equal(typeof await load('handlers/callback_query.js'), 'function');
    const trace = [];
    const chat = { id: 1, type: 'private', first_name: 'Tester' };
    const from = { id: 1, is_bot: false, first_name: 'Tester' };
    await withBotApi((method, params) => {
        assert.ok(['sendMessage', 'editMessageText'].includes(method), `Unexpected Bot API call: ${method}`);
        assert.equal(params.chat_id, chat.id);
        trace.push({ method, params });
        return { message_id: params.message_id ?? 100 + trace.length };
    }, async () => {
        for (const [i, text] of input.entries()) {
            const payload = { message_id: i + 1, date: Math.floor(Date.now() / 1000), chat, from, text };
            if (text.startsWith('/')) payload.entities = [{ type: 'bot_command', offset: 0, length: text.length }];
            await message(payload, { update: { update_id: i + 1, message: payload } });
        }
    });
    console.log('TRACE ' + JSON.stringify(trace));
} else {
    test('built tgcloud handles a text tree and bell like local TG and WB', t => {
        const dir = mkdtempSync(join(tmpdir(), 'lr-tgcloud-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const run = (args, options) => execFileSync(process.execPath, args,
            { cwd: repo, encoding: 'utf8', timeout: 30000, ...options });
        const out = run(['dev/tgcloud-check.mjs', '--run-bundle'], { env: { ...process.env, LR_DEV_DB: join(dir, 'cloud.json') } });
        const cloud = JSON.parse(out.split('\n').find(line => line.startsWith('TRACE ')).slice(6));

        function report(trace) {
            const changes = trace.filter(row => row.method === 'editMessageText').map(row => row.params.text);
            assert.equal(changes[0], 'Событий нет');
            const summary = trace.find(row => row.method === 'sendMessage' && /^✅ древо: персон 3\b/.test(row.params.text))?.params.text;
            assert.ok(summary, 'No three-person import confirmation');
            const list = changes.at(-1);
            assert.doesNotMatch(list, /🔔⏳/u);
            for (const person of names) assert.equal(list.split(person).length - 1, 1, person);
            assert.equal(trace.filter(row => row.method === 'sendMessage' && row.params.text === '🔔⏳').length, 2);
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

    test('tgcloud deploy guards reject wrong targets, disallowed drift and unsuccessful status', () => {
        assert.doesNotThrow(() => checkTarget('app123:fixture', 'app123'));
        assert.throws(() => checkTarget('app456:fixture', 'app123'), /matching/);
        assert.throws(() => checkTarget('', ''), /matching/);
        const schema = new Map([['schema.js', 'schema']]);
        const local = new Map([...schema, ['handlers/message.js', 'handler']]);
        assert.doesNotThrow(() => checkSnapshot(new Map(), local, 0));
        assert.doesNotThrow(() => checkSnapshot(schema, local, 1));
        assert.doesNotThrow(() => checkSnapshot(local, local, 2, true));
        assert.throws(() => checkSnapshot(schema, local, 2), /Unresolved/);
        assert.throws(() => checkSnapshot(schema, local, 1, true), /different module set/);
        assert.throws(() => checkSnapshot(new Map([['schema.js', 'other']]), local, 1), /unexpected/);
        assert.throws(() => checkSnapshot(new Map([['handlers/message.js', 'handler']]), local, 1), /different module set/);
        const starter = new Map([['schema.js', starterSchema]]);
        assert.doesNotThrow(() => checkSnapshot(starter, local, 1));
        assert.throws(() => checkSnapshot(starter, local, 1, true), /unexpected/);
        assert.throws(() => checkSnapshot(starter, local, 2), /Unresolved/);
        assert.throws(() => checkSnapshot(new Map([...starter, ['handlers/message.js', 'handler']]), local, 2), /unexpected/);
        assert.throws(() => checkSnapshot(new Map([['schema.js', starterSchema + '// edited\n']]), local, 1), /unexpected/);

        const source = "export const indi = table('indi', {}, () => ({ uq: uniqueIndex('uq_indi') }));";
        const initial = 'Schema out of sync — 2 changes:\n'
            + '  +  indi            new table\n  +  indi.uq_indi    new index\n\n'
            + '@@ indi: new table @@\n CREATE TABLE indi (id INTEGER);\n\n'
            + '@@ indi.uq_indi: new index @@\n CREATE UNIQUE INDEX uq_indi ON indi (id);\n\n(dry-run — nothing was applied)';
        assert.doesNotThrow(() => checkMigration(initial, source, true));
        assert.throws(() => checkMigration(initial.replaceAll('uq_indi', 'unknown'), source, true), /Unexpected/);
        assert.throws(() => checkMigration(initial.replaceAll('new table', 'drop table'), source, true), /Unexpected/);
        assert.throws(() => checkMigration(initial + '\n Warning: requires manual approval', source, true), /Unexpected/);
        assert.throws(() => checkMigration(initial), /not in sync/);
        assert.doesNotThrow(() => checkMigration('No schema changes. Database is in sync with the deployed tgcloud/schema.js.\n'));
        assert.doesNotThrow(() => checkMigration('No schema changes. Database is in sync with your local tgcloud/schema.js.\n', source, true));

        const webhook = 'Webhook:\n  url:              https://example.invalid/\n  allowed updates:  message, callback_query\n'
            + '  pending updates:  0\n  ✓ in sync with your deployed handlers\n';
        assert.doesNotThrow(() => checkWebhook(webhook));
        assert.throws(() => checkWebhook(webhook.replace('✓ in sync', '✗ OUT OF SYNC')), /not in sync/);
        assert.throws(() => checkWebhook(webhook.replace(', callback_query', '')), /expected update types/);
    });

    test('pinned CLI publishes schema, migrates, then deploys the bundle to a mock cloud', async t => {
        const dir = mkdtempSync(join(tmpdir(), 'lr-tgcloud-deploy-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        mkdirSync(join(dir, '.tgcloud'));
        cpSync(bundle, join(dir, 'tgcloud'), { recursive: true });
        let revision = 1, modules = { schema: starterSchema }, migrated = false, synced = true, migrationStatus = 'warning';
        const writes = [];
        const changes = () => migrated ? [] : [{ kind: 'create_table', table: 'indi', status: migrationStatus,
            sql: 'CREATE TABLE indi (id INTEGER)' }];
        const server = createServer(async (req, res) => {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
            const reply = result => res.end(JSON.stringify({ ok: true, result }));
            if (req.url === '/capabilities') return reply({});
            switch (`${req.method} ${req.url}`) {
            case 'GET /app123/manage/get': return reply({ revision, canonical_modules: modules });
            case 'GET /app123/manage/migrate': return reply({ db_changes: changes() });
            case 'POST /app123/manage/migrate':
                if (body.dry_run) return reply({ db_changes: changes() });
                writes.push(['migrate', body.apply]);
                migrated = true;
                return reply({});
            case 'POST /app123/manage/deploy':
                writes.push(['deploy', body.expected_revision, body.manifest]);
                modules = Object.fromEntries(body.manifest.map(name => [name, body.changed_sources[name] ?? modules[name]]));
                return reply({ revision: ++revision, canonical_modules: modules });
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
        await assert.rejects(run(), /Cloud database is not in sync after migration/);
        assert.deepEqual(writes, [['deploy', 1, ['schema']]], 'A skipped migration never publishes handlers');
        migrationStatus = 'good';
        const { stdout } = await run();
        assert.match(stdout, /cloud revision 3; schema and webhook in sync/);
        assert.doesNotMatch(stdout, /app123|fixture/);
        assert.deepEqual(writes.slice(0, 2), [['deploy', 1, ['schema']], ['migrate', ['create_table:indi']]]);
        assert.deepEqual(writes[2].slice(0, 2), ['deploy', 2]);
        assert.ok(writes[2][2].includes('handlers/message') && writes[2][2].includes('handlers/callback_query'));

        synced = false;
        await assert.rejects(run(), /Webhook is not in sync/);
        assert.equal(writes.length, 3, 'An identical rerun does not write modules or schema');
        modules['lib/other'] = 'Unexpected source';
        await assert.rejects(run(), /unexpected cloud modules/);
        assert.equal(writes.length, 3, 'An unexpected remote module prevents all writes');
    });
}
