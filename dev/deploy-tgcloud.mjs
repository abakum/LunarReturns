import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { normalizeSchedules, stripJsonc } from '../node_modules/@tgcloud/cli/src/core/project-config.js';

const project = fileURLToPath(new URL('../.tgcloud/build', import.meta.url));
const cli = fileURLToPath(new URL('../node_modules/@tgcloud/cli/bin/tgcloud.js', import.meta.url));
const tasksApi = new URL('../node_modules/@tgcloud/cli/src/api/endpoints.js', import.meta.url).href;
const starterSchema = readFileSync(new URL('../node_modules/@tgcloud/cli/src/templates/schema.js', import.meta.url), 'utf8');
const expectedSchedules = {
    'tree-watchdog': { task: 'treeWatchdog', cron: '* * * * *' },
    'daily-today': { task: 'dailyToday', cron: '0 6 * * *' },
};

// Explicitly reviewed additions to an existing database, including interrupted schema pushes.
const approvedAdditions = [
    'ged_import_panel:new table',
    'runtime_journal:new table',
    'import_task_state:new table',
    'import_task_state.progress:new column',
    'ged_export_job:new table',
    'ged_export_part:new table',
    '*.uq_ged_export_part:new index',
    'daily_today_work:new table',
    'daily_today_delivery:new table',
    'daily_today_work.uq_daily_today_work:new index',
    'daily_today_work.uq_daily_today_wake:new index',
    'daily_today_delivery.uq_daily_today_delivery:new index',
];
const approvedDrops = [
    'import_task_part:drop table', 'ged_drops:drop table',
    ...['orth', 'islam', 'bud', 'cath', 'jud', 'fynny', 'trim', 'bell'].map(name => `settings.${name}:drop column`),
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

function checkSchedules(schedules, exact = false, taskStatus = false) {
    assert.ok(schedules && typeof schedules === 'object' && !Array.isArray(schedules), 'Missing or invalid cloud schedule snapshot');
    const normalized = normalizeSchedules(schedules);
    for (const [name, schedule] of Object.entries(schedules)) {
        assert.ok(Object.hasOwn(expectedSchedules, name), 'Unexpected schedule; refusing to replace cloud schedules');
        const expected = { input: {}, enabled: true, ...expectedSchedules[name] };
        const definition = normalized[name];
        if (definition && taskStatus) {
            for (const field of ['next_run', 'running', 'paused']) delete definition[field];
        }
        const differences = [...Object.keys(expected), ...Object.keys(definition ?? {}).filter(key => !Object.hasOwn(expected, key))]
            .filter(key => !isDeepStrictEqual(definition?.[key], expected[key]));
        assert.ok(definition && isDeepStrictEqual(definition, expected),
            `Unexpected schedule definition for ${name} (${differences.join(', ')}); refusing to replace cloud schedules`);
    }
    if (exact) assert.equal(Object.keys(schedules).length, Object.keys(expectedSchedules).length, 'Schedule set does not match the expected schedules');
}

export function checkMigration(output, schema, local = false, preview = local, initial = false) {
    const target = local ? 'your local tgcloud/schema.js' : 'the deployed tgcloud/schema.js';
    if (output.split('\n').includes(`No schema changes. Database is in sync with ${target}.`)) return 'none';
    assert.ok(preview, 'Cloud database is not in sync after migration');
    const allowed = new Set(approvedAdditions);
    if (initial) {
        for (const match of schema.matchAll(/\btable\('([\w]+)'/g)) {
            if (!approvedDrops.includes(`${match[1]}:drop table`)) allowed.add(`${match[1]}:new table`);
        }
        for (const match of schema.matchAll(/\b(?:uniqueIndex|index)\('([\w]+)'/g)) {
            if (!approvedDrops.some(drop => drop.endsWith(`.${match[1]}:drop index`))) allowed.add(`*.${match[1]}:new index`);
        }
    }
    const lines = output.split('\n');
    const brief = lines.findIndex(line => /^Schema out of sync .+ \d+ changes?:$/.test(line));
    const count = Number(lines[brief]?.match(/(\d+) changes?:$/)?.[1]);
    const rows = lines.slice(brief + 1, brief + 1 + count);
    const cards = lines.filter(line => line.startsWith('@@ '));
    const dropping = rows.some(row => row.startsWith('  ✗  '));
    const drops = new Set(approvedDrops);
    if (dropping) {
        assert.ok(!initial && count > 0 && cards.length === count && rows.length === count && rows.every((row, i) => {
            const m = /^  ✗  (\w+(?:\.\w+)?)\s+drop (table|column|index)$/.exec(row);
            return m && cards[i] === `@@ ${m[1]}: drop ${m[2]} @@` && drops.delete(`${m[1]}:drop ${m[2]}`);
        }) && !lines.some(line => /^\s*action:/i.test(line)), 'Unexpected migration changes; refusing to deploy');
        return 'drop';
    }
    assert.ok(count > 0 && cards.length === count && rows.length === count && rows.every((row, i) => {
        const match = /^  \+  (\w+(?:\.\w+)?)\s+new (table|index|column)$/.exec(row);
        if (!match || cards[i] !== `@@ ${match[1]}: new ${match[2]} @@`) return false;
        return allowed.delete(`${match[1]}:new ${match[2]}`)
            || initial && match[2] === 'index' && match[1].includes('.') && allowed.delete(`*.${match[1].split('.')[1]}:new index`);
    }) && !lines.some(line => /^\s*(?:warning:|action:)/i.test(line)), 'Unexpected migration changes; refusing to deploy');
    return 'add';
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
    assert.ok(!existsSync(join(root, 'tgcloud.json')), 'Unexpected tgcloud.json alongside the built tgcloud.jsonc');
    const config = JSON.parse(stripJsonc(readFileSync(join(root, 'tgcloud.jsonc'), 'utf8')));
    assert.ok(config && !Object.hasOwn(config, 'static'), 'Unexpected Mini App config');
    checkSchedules(config.schedules, true);
    for (const { task } of Object.values(expectedSchedules)) assert.ok(local.has(`tasks/${task}.js`), `Missing built task ${task}`);
    const state = join(root, '.tgcloud');
    // The CLI selects the closest ancestor containing .tgcloud, even when cwd is set.
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const schedules = join(state, 'schedules.json');
    const checkScheduleSnapshot = exact => {
        let snapshot;
        const taskStatus = !existsSync(schedules);
        if (!taskStatus) snapshot = JSON.parse(readFileSync(schedules, 'utf8'));
        else {
            // Some servers return schedules through GET /tasks but omit them from the module snapshot.
            try {
                snapshot = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
                    `import { getTasks } from ${JSON.stringify(tasksApi)};
                    const response = await getTasks(process.env.TGCLOUD_TOKEN);
                    console.log(JSON.stringify(response?.schedules ?? null));`],
                { cwd: root, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] }));
            } catch (error) {
                throw new Error('Missing cloud schedule snapshot: GET /tasks failed; refusing to deploy');
            }
            assert.ok(snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot),
                'Missing cloud schedule snapshot: GET /tasks did not return schedules; refusing to deploy');
        }
        checkSchedules(snapshot, exact, taskStatus);
    };
    const fetchSnapshot = exact => {
        // CLI fetch leaves the previous file untouched if the server omits schedules.
        rmSync(schedules, { force: true });
        const fetched = run('fetch');
        const match = fetched.match(/^Snapshot updated .+ (\d+) modules? \(revision (\d+)\)$/m);
        assert.ok(match && !fetched.includes('the server sent no source for'), 'Could not verify the cloud snapshot and revision');
        assert.ok(!existsSync(join(state, 'static.json')), 'Unexpected cloud Mini App');
        checkScheduleSnapshot(exact);
        const remote = modules(join(state, 'remote'));
        checkSnapshot(remote, local, Number(match[1]), exact);
        return { revision: match[2], remote };
    };
    const { remote } = fetchSnapshot(false);
    const initial = remote.size === 0 || remote.size === 1 && [starterSchema, schema].includes(remote.get('schema.js'));
    const migration = checkMigration(run('migrate', '--local', '--dry-run'), schema, true, true, initial);
    if (migration === 'drop') {
        run('push');
        fetchSnapshot(true);
        const published = checkMigration(run('migrate', '--dry-run'), schema, false, true);
        assert.notEqual(published, 'add', 'Unexpected additions after publishing cleanup schema');
        if (published === 'drop') {
            assert.equal(checkMigration(run('migrate', '--local', '--dry-run'), schema, true), 'drop');
            run('migrate', '--local', '--yes');
        }
        checkMigration(run('migrate', '--dry-run'));
    } else {
        run('push', 'schema');
        assert.notEqual(checkMigration(run('migrate', '--dry-run'), schema, false, true, initial), 'drop', 'Unexpected destructive migration');
        run('migrate', '--local', '--safe');
        checkMigration(run('migrate', '--dry-run'));
        checkScheduleSnapshot(false);
        run('push');
    }
    const { revision } = fetchSnapshot(true);
    checkWebhook(run('webhook'));
    console.log(`tgcloud deployed: checkout ${sha ?? 'unknown'}, cloud revision ${revision}; schema, schedules and webhook in sync`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) deploy();
