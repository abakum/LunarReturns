import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../.tgcloud/build', import.meta.url));
const cli = fileURLToPath(new URL('../node_modules/@tgcloud/cli/bin/tgcloud.js', import.meta.url));
const starterSchema = readFileSync(new URL('../node_modules/@tgcloud/cli/src/templates/schema.js', import.meta.url), 'utf8');

// Explicitly reviewed additions to an existing database, including interrupted schema pushes.
const approvedAdditions = [
    'ged_import_panel:new table',
    'runtime_journal:new table',
    'import_task_state:new table',
    'import_task_part:new table',
    'import_task_state.progress:new column',
    'ged_export_job:new table',
    'ged_export_part:new table',
    '*.uq_ged_export_part:new index',
];

export function checkTarget(token, app) {
    assert.ok(/^app\d+$/.test(app ?? '') && /^app\d+:[A-Za-z0-9_-]+$/.test(token ?? '') && token.split(':')[0] === app,
        'Set TGCLOUD_TOKEN and matching TGCLOUD_APP_ID for the test app');
}

export function checkSnapshot(remote, local, count, exact = false) {
    assert.equal(remote.size, count, 'Unresolved or incomplete cloud snapshot; refusing to deploy');
    if (exact) assert.ok(remote.size === local.size && [...remote].every(([name, text]) => local.get(name) === text),
        'Published cloud modules do not match the build');
}

export function checkMigration(output, schema, local = false, preview = local, initial = false) {
    const target = local ? 'your local tgcloud/schema.js' : 'the deployed tgcloud/schema.js';
    if (output.split('\n').includes(`No schema changes. Database is in sync with ${target}.`)) return;
    assert.ok(preview, 'Cloud database is not in sync after migration');
    const allowed = new Set(approvedAdditions);
    if (initial) {
        for (const match of schema.matchAll(/\btable\('([\w]+)'/g)) allowed.add(`${match[1]}:new table`);
        for (const match of schema.matchAll(/\b(?:uniqueIndex|index)\('([\w]+)'/g)) allowed.add(`*.${match[1]}:new index`);
    }
    const lines = output.split('\n');
    const brief = lines.findIndex(line => /^Schema out of sync .+ \d+ changes?:$/.test(line));
    const count = Number(lines[brief]?.match(/(\d+) changes?:$/)?.[1]);
    const rows = lines.slice(brief + 1, brief + 1 + count);
    const cards = lines.filter(line => line.startsWith('@@ '));
    assert.ok(count > 0 && cards.length === count && rows.length === count && rows.every((row, i) => {
        const match = /^  \+  (\w+(?:\.\w+)?)\s+new (table|index|column)$/.exec(row);
        if (!match || cards[i] !== `@@ ${match[1]}: new ${match[2]} @@`) return false;
        return allowed.delete(`${match[1]}:new ${match[2]}`)
            || initial && match[2] === 'index' && match[1].includes('.') && allowed.delete(`*.${match[1].split('.')[1]}:new index`);
    }) && !lines.some(line => /^\s*(?:warning:|action:)/i.test(line)), 'Unexpected migration changes; refusing to deploy');
}

export function checkWebhook(output) {
    const allowed = output.match(/^  allowed updates:\s+(.*)$/m)?.[1].split(', ').sort().join(',');
    assert.ok(/^  ✓ in sync with your deployed handlers$/m.test(output) && allowed === 'callback_query,message',
        'Webhook is not in sync with the expected update types');
}

export function deploy(root = project) {
    const { TGCLOUD_TOKEN: token, TGCLOUD_APP_ID: app, GITHUB_SHA: sha } = process.env;
    checkTarget(token, app);
    const conceal = text => text?.toString().replaceAll(token, '[redacted]').replaceAll(app, '[app]') ?? '';
    function run(...args) {
        let stdout;
        try {
            stdout = execFileSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', timeout: 60000,
                env: { ...process.env, FORCE_COLOR: '0', TGCLOUD_ASSUME_TTY: '0', TGCLOUD_DEBUG: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (err) {
            console.error(conceal(err.stdout) + conceal(err.stderr));
            throw new Error(`tgcloud ${args.join(' ')} failed (exit ${err.status ?? 'unknown'})`);
        }
        console.log(conceal(stdout).trim());
        return stdout;
    }
    const modules = dir => new Map(readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter(entry => !entry.isDirectory()).map(entry => {
            assert.ok(entry.isFile(), 'Unexpected module entry');
            const file = join(entry.parentPath, entry.name);
            return [file.slice(dir.length + 1), readFileSync(file, 'utf8')];
        }));
    const local = modules(join(root, 'tgcloud'));
    const schema = local.get('schema.js');
    assert.ok(typeof schema === 'string', 'Missing built schema');
    const state = join(root, '.tgcloud');
    const fetchSnapshot = exact => {
        const fetched = run('fetch');
        const match = fetched.match(/^Snapshot updated .+ (\d+) modules? \(revision (\d+)\)$/m);
        assert.ok(match && !fetched.includes('the server sent no source for'), 'Could not verify the cloud snapshot and revision');
        assert.ok(!existsSync(join(state, 'static.json')), 'Unexpected cloud Mini App');
        if (existsSync(join(state, 'schedules.json')))
            assert.equal(Object.keys(JSON.parse(readFileSync(join(state, 'schedules.json'), 'utf8'))).length, 0, 'Unexpected cloud schedules');
        const remote = modules(join(state, 'remote'));
        checkSnapshot(remote, local, Number(match[1]), exact);
        return { revision: match[2], remote };
    };
    const { remote } = fetchSnapshot(false);
    const initial = remote.size === 0 || remote.size === 1 && [starterSchema, schema].includes(remote.get('schema.js'));
    checkMigration(run('migrate', '--local', '--dry-run'), schema, true, true, initial);
    run('push', 'schema');
    checkMigration(run('migrate', '--dry-run'), schema, false, true, initial);
    run('migrate', '--local', '--safe');
    checkMigration(run('migrate', '--dry-run'));
    run('push');
    const { revision } = fetchSnapshot(true);
    checkWebhook(run('webhook'));
    console.log(`tgcloud deployed: checkout ${sha ?? 'unknown'}, cloud revision ${revision}; schema and webhook in sync`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) deploy();
