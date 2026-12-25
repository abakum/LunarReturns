import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../.tgcloud/build', import.meta.url));
const cli = fileURLToPath(new URL('../node_modules/@tgcloud/cli/bin/tgcloud.js', import.meta.url));
const starterSchema = readFileSync(new URL('../node_modules/@tgcloud/cli/src/templates/schema.js', import.meta.url), 'utf8');
// Exact build from the first successful Deploy tgcloud run (a46c82c).
const previousRelease = new Map([
    ['schema.js', '711175ef5f7f36f661a5c2230897c7817d0b9a2956cba4f8ccb19eb2d6e45276'],
    ['handlers/callback_query.js', '8dff748345cc2233237298f7b8df35e55885497bd993e5a824c6117e8c5bc82c'],
    ['handlers/message.js', 'd9bf7c16db904068f68dc54b9a198a9861b48fe408ccc4022dc2c23442905a24'],
    ['lib/chunk-4DRI3PCL.js', 'f364010aa6a5d1df3b4aebbc5864025665e4f2aa237bc0f315d3c96ebe83f68b'],
]);
// Exact build from the second successful Deploy tgcloud run (b985e18).
const fileImportRelease = new Map([
    ['schema.js', previousRelease.get('schema.js')],
    ['handlers/callback_query.js', 'ea1634940435ebef4f69ae5c8f7a98c90de4403745a68cffd5307b7f2fbdb018'],
    ['handlers/message.js', 'f04615af5e3fe21b518aad0cb98279c07a7a9e20fa79d0aee6574dc93bd0f181'],
    ['lib/chunk-3PNZC4LP.js', 'db29ce61a481a34e9d77cab9fddbff6ad5d3e7a1787694c898ae7fea99ef9233'],
]);
// Exact build from the successful diagnostic log deployment (2815de3).
const diagnosticRelease = new Map([
    ['schema.js', previousRelease.get('schema.js')],
    ['handlers/callback_query.js', '937aa4164bc98de4c49b7dc4d37eafd1258975403dbc4b85c5fb4c52c8f3db56'],
    ['handlers/message.js', 'f2dcf04958fddb9fad7fd71c0f8424db51f5cc7adf6534ffdecb3327e3b7c22a'],
    ['lib/chunk-GYD5QA56.js', 'c034d8277eddb3ac840ae8c701101db0bee0ab10280cb886f2112045a9fb26ec'],
]);
// Exact build of deployed revision 5 (72b46a0).
const writeProbeRelease = new Map([
    ['schema.js', previousRelease.get('schema.js')],
    ['handlers/callback_query.js', 'ffe0efa06bd622fcd3fc21f6efd9fdc02fd50cccc6c4502024048c502d690291'],
    ['handlers/message.js', '7dfa217fb540d11d3a846164b08fd2f5871def313eed33c15b75822e4f6aecbb'],
    ['lib/chunk-E4OYPNTX.js', '4fb9b8772c3c34c720fc8e9e589e961ccef34f2a557872db61abf0f9a054b5a4'],
]);
// Exact build of deployed revision 6 (c5d83e2).
const normalImportRelease = new Map([
    ['schema.js', previousRelease.get('schema.js')],
    ['handlers/callback_query.js', '096ecf85d04aac00dfa3a843290423454926554cd3f6feb49786c897c7915f8a'],
    ['handlers/message.js', '80f2302ab6e6cef5df46a2c1102fa140f74a52d14060ddef641bad661aad2b98'],
    ['lib/chunk-K2C35RND.js', '81273b98267aa3482f2da924cebbeed021918f48a09aa46a645dd19b80c3d816'],
]);
const importPanelSchemaHash = '7b1974ba712b142b7b4ecd5a48fbc391d93f738f6b8a863ba4cd5e3462d683a5';
// Exact build of deployed revision 8 (ee42ba2).
const importPanelRelease = new Map([
    ['schema.js', importPanelSchemaHash],
    ['handlers/callback_query.js', '138eae8353325d4b243813ee1e874a932c9eb6e09257250a777297c727227920'],
    ['handlers/message.js', '49c7db5c6007c3a9cfb4ed18aa17314c6bfa305ad736d730f1d53ff6346b2046'],
    ['lib/chunk-NAC6WKWL.js', '06952647c41b3dda5b4b2eb7eaac0bb8a4baab58cae85b1f0a865450205e3bd7'],
]);
const sha256 = text => createHash('sha256').update(text).digest('hex');
const checkpointRelease = new Map([
    ['schema.js', importPanelSchemaHash],
    ['handlers/callback_query.js', 'ac9fdc860b884765352adeed230adb06e6c6e459cebd957b897d0c2759f4ac1e'],
    ['handlers/message.js', '1eb0de910c28a8433951af5fd9300fb68c9005dc9e657412d30d9878b32affc4'],
    ['lib/chunk-55EGECPB.js', 'f0484f77adc48c8d578a22121160977c51e3b3ebdffc0be142ba014d6e04b20d'],
]);
// Exact build of deployed revision 10 (1eb4d54).
const batchedWriteRelease = new Map([
    ['schema.js', importPanelSchemaHash],
    ['handlers/callback_query.js', '5e0a01f06213abc7c99b60f7fc22c36d22fdd96fb0ecf056461ae8b195eba636'],
    ['handlers/message.js', 'f9e1b109e3a8544e262f94ef9cb1a9b06dd6eae1fdee0e5535c58461fc60f6d0'],
    ['lib/chunk-NXDK6BC4.js', '70b5e7b6db2b25c95088623b2b11f3d9fe0bcc9e7ae0ea98480bfd44555201ea'],
]);
// Exact build of deployed revision 11 (c4673a1).
const secondBatchPaceRelease = new Map([
    ['schema.js', importPanelSchemaHash],
    ['handlers/callback_query.js', 'c0279a9c95b43bf3ea4e5430982637c7aeb62f11fa425533e7926ad8077e1250'],
    ['handlers/message.js', '7ccf9d44be2bf0485b95765121efa141a73a2900e338a5bd044056044b5951bb'],
    ['lib/chunk-YQX4PPHA.js', 'ea13a9dcf8b596d4e17c2b73b45540f52a8289e5943ab020d369d9a6dc66188a'],
]);
// Exact build of deployed revision 12 (e3f13ce).
const everyBatchPaceRelease = new Map([
    ['schema.js', importPanelSchemaHash],
    ['handlers/callback_query.js', '797ac1e546e0f7011fa8d966a0b623f12afad5aadfbf819175299ffd58942857'],
    ['handlers/message.js', '72abe87197d2b7460740d6918de0356573c406843267811dd74721b99dbbe390'],
    ['lib/chunk-3FF33ZKE.js', '3c263393d1969420adc6fb7d2c83ac7272637570cc2dac04c0f35562f85b6018'],
]);
// Exact build of deployed revision 13 (3035f7c).
const batchDiagnosticsRelease = new Map([
    ['schema.js', importPanelSchemaHash],
    ['handlers/callback_query.js', '2391a77e766152bd7192b29f3d0d47ef63037aa86f385807fecbeb577e252f8b'],
    ['handlers/message.js', '0d3f312127a6ccf0589a48bb2d9549b73c81015c097492e7fd0dd6b7a32f06fb'],
    ['lib/chunk-KHE4MSC2.js', '3eb373e5d38700cc9c1022e6c96b33056bd21ae5b88b5b93741c687f2991bdf0'],
]);
// Exact build of deployed revision 14 (e182744).
const dbLogRelease = new Map([
    ['schema.js', importPanelSchemaHash],
    ['handlers/callback_query.js', '3c1eb78a3f0dfd7bf6a1b0b4940e5c1a9f5727bdc54acd583293ab534bd9ed34'],
    ['handlers/message.js', '90b93b00490241c091708069ff6bba36daa7b994d58fc34d06c10e1f149b1f0a'],
    ['lib/chunk-QSEKFJNK.js', '48cafdd2b6ed5ddc7e9ac073437cfe0865a0310b70241f373c287214819a500c'],
]);
// Exact build of deployed revision 15 (9ea311a).
const importTaskRelease = new Map([
    ['schema.js', importPanelSchemaHash],
    ['handlers/callback_query.js', '38f37773470e4f67a857ecd10ec94a117262147db973250d31ef0d58258f32af'],
    ['handlers/message.js', 'eee96298f56b31bfc69ab92b23f770bd6ccb6819372c80a71b5a78056e22f37a'],
    ['lib/chunk-EWHEJVNV.js', 'd280179a87bda8c3535f755623c4f07d5eebf38d9ebf97f1d2d481aa21f1b84a'],
    ['tasks/importTree.js', '60b0e97f1e1d4968202379ce016cb03b90ba9aa6a165c3a95fc3d29b247455e9'],
]);
const runtimeJournalSchemaHash = '83747ac491986e2625a79bd4cae7c4aee4d1f37a88c26b0e93d56cfdb305ac32';
// Exact build of deployed revision 17 (8e2c4e9).
const wbAlignedImportRelease = new Map([
    ['schema.js', runtimeJournalSchemaHash],
    ['handlers/callback_query.js', '1d39e9ddf7c53732359f7fd1778d0e7bca920fd887c463498849199354fc9296'],
    ['handlers/message.js', 'ed1d9388cbacea00e10926e3de7ae9cc64f44a3f8a5422fb6d8ef41af2dcf961'],
    ['tasks/importTree.js', '89674b9d2ea10a546713ecb8cc931b982ea8938ee626adb57e7bdfe2c0f5b37b'],
    ['lib/chunk-GHBLZWVX.js', 'd134d155b2e28ce0906d02a7d77ecdf0a29fbd64148ecce69bb601eefae247a2'],
]);
// Exact build of deployed revision 18 (e16a6be).
const importCheckpointRelease = new Map([
    ['schema.js', runtimeJournalSchemaHash],
    ['handlers/callback_query.js', 'ff427d9c2aea8268f60838bf638f9714c44ebb8bc16f8e64c244c4d2d81a6bc1'],
    ['handlers/message.js', '72ae45357731773e77dd6d4071fb963e8c66da787c4e9aa292c80631d77f506b'],
    ['tasks/importTree.js', '3d61dc3a086a7cc7f13219243484672e5ab233194d690ccd514e090df292167e'],
    ['lib/chunk-RZQXOHVV.js', '940ff4b3965eca2133360a6959c68d7c54e0c6369703ff6857c781de5ce975ab'],
]);

// Exact build of deployed revision 19 (1d3690d).
const deleteGedcomDiagnosticsRelease = new Map([
    ['schema.js', runtimeJournalSchemaHash],
    ['handlers/callback_query.js', '0ae4d193bb70b5f7b2ca1f545e1ebd3a27bb929a39e54ef054438050a0363bf0'],
    ['handlers/message.js', 'f85c7425fe376e155a680123e822a632ca7bb43293a55fc347d91ac67ed83693'],
    ['tasks/importTree.js', '574a4c82da9a76beed940dd382310efac8a9cb5072a208cf2bde75d1e4783675'],
    ['lib/chunk-VIKWBRXX.js', '2668231c8d3e02db899615bf46ce62e10ef4359cdef9413074122dc341302ed1'],
]);

// Exact build of deployed revision 21 (6bb2219).
const importStopRelease = new Map([
    ['schema.js', 'b0763eada0f50648dc18fb9c96755320e7d1ca8785bba75240a97811e18b5a4b'],
    ['handlers/callback_query.js', '9d5d406df5337edd189d10f3e729656ba01cba81f64dc9eb54df799b10ae872d'],
    ['handlers/message.js', 'f72b318269cec5dc23c6156571f57525f8aa89a08d0466e368815fd4e543cfc9'],
    ['tasks/importTree.js', '049040eb9ec025ea96542c550276d22a71c6aad8505f9afcb6a6b0c5d4755ca6'],
    ['lib/chunk-43NSO6OC.js', '3bfbe6857bb3af34a40469620601ebcaac427691586a46db797f093be035aa85'],
    ['lib/chunk-LZGLJ4TJ.js', 'c91d634787d2d3cc1bebe4521d80cdfc369ce16f25426070c592e12d6a2dcae4'],
]);

// Exact build of deployed revision 23 (5bb2d1e).
const continuationRelease = new Map([
    ['schema.js', '5e9c0221d78ff353ccf186c6e6aa8342b3c7bbd7e0d94fb2e0bf6b5485ed8036'],
    ['handlers/callback_query.js', 'b315e06698d01d582ceb395dae9cf05f1aba5c252095e7140f442c595e687e24'],
    ['handlers/message.js', '79f0b003b9d5f519849c468099a098ce51ebb766590f2d34d13d4acb7d1594a8'],
    ['tasks/importTree.js', '4d33428d427eb96a611f48a98e07c91bb6e8884b5b2e63ff3f4555c8645e98ab'],
    ['lib/chunk-XC7QONEG.js', 'f0551830d4b132884af728d42ff404eb435751c608e1459bc770867ccc8e78d6'],
    ['lib/chunk-YC767HWY.js', '93759d4726bf55f6fd4f43e2562b1133ce111e15e408ff191dc11d1fd9d2524c'],
]);

// Exact build of deployed revision 24 (4cfbea3).
const wbRowImportRelease = new Map([
    ['schema.js', continuationRelease.get('schema.js')],
    ['handlers/callback_query.js', 'a6e49bbc871f367cfd5896a140d5e53bb590c966c1f7cf4f25daf6a6c8d3c741'],
    ['handlers/message.js', 'aa326ba545ac86041e36409b5c078dfa4dac01a12b50c5b9e6818f2939a001a2'],
    ['tasks/importTree.js', 'e93c684a7cc106f31375cca993b2f7165222b286f3eee950d26c1d478439e246'],
    ['lib/chunk-VGTQLFOW.js', 'a08812299b6923ddd3dba6df637264bfe338739c27857969d58c0baaf029a8b8'],
]);

// Exact build of deployed revision 25 (ce09e2d).
const directImportBatchesRelease = new Map([
    ['schema.js', wbRowImportRelease.get('schema.js')],
    ['handlers/callback_query.js', '99c36bbafbd03ffdca9aa299cc77cfd761e7dacf4aaeeda9c449a9117c0bb280'],
    ['handlers/message.js', 'f2bd0c53b1e0c841a9ba49bc9012fa5dad83ce1e3cf2fe949fe90c11b4a75d96'],
    ['tasks/importTree.js', '99d176af4c416649ce739e25bbd7afcef0964fa8cbc721e0466b7cb0befe25d4'],
    ['lib/chunk-LE5KJ6LW.js', '8dd123f702a4a92b83a37b6130e94ac106e57dc6a496278d4a961a40b30908ea'],
]);

export function checkTarget(token, app) {
    assert.ok(/^app\d+$/.test(app ?? '') && /^app\d+:[A-Za-z0-9_-]+$/.test(token ?? '') && token.split(':')[0] === app,
        'Set TGCLOUD_TOKEN and matching TGCLOUD_APP_ID for the test app');
}

export function checkSnapshot(remote, local, count, exact = false) {
    if (!exact && count === 1 && remote.size === 1 && remote.get('schema.js') === starterSchema) return;
    const localSchemaHash = sha256(local.get('schema.js') ?? '');
    if (!exact && remote.size === count && remote.has('schema.js')) {
        for (const [release, schemaHash, upgrade] of [[normalImportRelease, importPanelSchemaHash, 'import-panel-upgrade'],
            [importTaskRelease, runtimeJournalSchemaHash, 'runtime-journal-upgrade'],
            [deleteGedcomDiagnosticsRelease, importStopRelease.get('schema.js'), 'import-stop-upgrade'],
            [importStopRelease, '5e9c0221d78ff353ccf186c6e6aa8342b3c7bbd7e0d94fb2e0bf6b5485ed8036', 'import-continuation-upgrade']]) {
            if (count === release.size && localSchemaHash === schemaHash && [...remote].every(([name, text]) =>
                (name === 'schema.js' && text === local.get(name)) || release.get(name) === sha256(text))) return upgrade;
        }
    }
    if (!exact && remote.size === count && remote.has('schema.js') && remote.get('schema.js') === local.get('schema.js')
        && [previousRelease, fileImportRelease, diagnosticRelease, writeProbeRelease, normalImportRelease, importPanelRelease, checkpointRelease, batchedWriteRelease, secondBatchPaceRelease, everyBatchPaceRelease, batchDiagnosticsRelease, dbLogRelease, wbAlignedImportRelease, importCheckpointRelease, deleteGedcomDiagnosticsRelease, continuationRelease, wbRowImportRelease, directImportBatchesRelease].some(release => count === release.size && [...remote].every(([name, text]) =>
            release.get(name) === sha256(text)))) return;
    assert.ok(remote.size === count && [...remote].every(([name, text]) => local.get(name) === text),
        'Unresolved or unexpected cloud modules; refusing to deploy');
    assert.ok(remote.size === local.size || !exact && (remote.size === 0 || remote.size === 1 && remote.has('schema.js')),
        'Cloud has a different module set; refusing to deploy');
}

export function checkMigration(output, schema, local = false, upgrade, preview = local) {
    const target = local ? 'your local tgcloud/schema.js' : 'the deployed tgcloud/schema.js';
    const allowed = new Set(upgrade === 'import-continuation-upgrade'
        ? ['import_task_part:new table', 'import_task_state.progress:new column']
        : [(({ 'runtime-journal-upgrade': 'runtime_journal', 'import-stop-upgrade': 'import_task_state' })[upgrade] ?? 'ged_import_panel') + ':new table']);
    if (output.split('\n').includes(`No schema changes. Database is in sync with ${target}.`)) return;
    assert.ok(preview, 'Cloud database is not in sync after migration');
    const tables = new Set([...schema.matchAll(/\btable\('([\w]+)'/g)].map(match => match[1]));
    const indexes = new Set([...schema.matchAll(/\b(?:uniqueIndex|index)\('([\w]+)'/g)].map(match => match[1]));
    const lines = output.split('\n');
    const brief = lines.findIndex(line => /^Schema out of sync .+ \d+ changes?:$/.test(line));
    const count = Number(lines[brief]?.match(/(\d+) changes?:$/)?.[1]);
    const rows = lines.slice(brief + 1, brief + 1 + count);
    const cards = lines.filter(line => line.startsWith('@@ '));
    assert.ok(count > 0 && cards.length === count && rows.length === count && rows.every((row, i) => {
        const match = /^  \+  (\w+(?:\.\w+)?)\s+new (table|index|column)$/.exec(row);
        if (!match || cards[i] !== `@@ ${match[1]}: new ${match[2]} @@`) return false;
        const [table, index] = match[1].split('.');
        if (upgrade) return allowed.delete(`${match[1]}:new ${match[2]}`);
        return tables.has(table) && (match[2] === 'table' ? !index : match[2] === 'index' && indexes.has(index));
    }) && !lines.some(line => /^\s*(?:warning:|action:)/i.test(line)), 'Unexpected initial migration changes; refusing to deploy');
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
    const state = join(root, '.tgcloud');
    const fetchSnapshot = exact => {
        const fetched = run('fetch');
        const match = fetched.match(/^Snapshot updated .+ (\d+) modules? \(revision (\d+)\)$/m);
        assert.ok(match && !fetched.includes('the server sent no source for'), 'Could not verify the cloud snapshot and revision');
        assert.ok(!existsSync(join(state, 'static.json')), 'Unexpected cloud Mini App');
        if (existsSync(join(state, 'schedules.json')))
            assert.equal(Object.keys(JSON.parse(readFileSync(join(state, 'schedules.json'), 'utf8'))).length, 0, 'Unexpected cloud schedules');
        const upgrade = checkSnapshot(modules(join(state, 'remote')), local, Number(match[1]), exact);
        return { revision: match[2], upgrade };
    };
    const { upgrade } = fetchSnapshot(false);
    checkMigration(run('migrate', '--local', '--dry-run'), local.get('schema.js'), true, upgrade);
    run('push', 'schema');
    if (upgrade) checkMigration(run('migrate', '--dry-run'), local.get('schema.js'), false, upgrade, true);
    run('migrate', '--safe');
    checkMigration(run('migrate', '--dry-run'));
    run('push');
    const { revision } = fetchSnapshot(true);
    checkWebhook(run('webhook'));
    console.log(`tgcloud deployed: checkout ${sha ?? 'unknown'}, cloud revision ${revision}; schema and webhook in sync`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) deploy();
