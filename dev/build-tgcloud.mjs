import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = join(root, 'tgcloud');
const project = join(root, '.tgcloud/build');
const output = join(project, 'tgcloud');
const schema = join(source, 'schema.js');
const externalSchema = '__tgcloud_schema__';
const sdk = ['sdk', 'sdk/db'];
const posix = name => name.split(sep).join('/');
const modulePath = /^(?:schema\.js|(?:handlers|tasks|lib)\/(?:[\w-]+\/)*[\w-]+\.js)$/;
const entries = ['handlers/message.js', 'handlers/callback_query.js', 'tasks/importTree.js', 'tasks/exportGedcom.js',
    'tasks/exportFiles.js', 'tasks/treeWatchdog.js', 'tasks/dailyToday.js', 'tasks/manualToday.js'];
const configName = 'tgcloud.jsonc';
const configPath = join(project, configName);
const config = await readFile(join(root, configName), 'utf8');

const result = await build({
    absWorkingDir: root, outbase: source, outdir: output, format: 'esm', platform: 'neutral', target: 'es2025',
    bundle: true, splitting: true, chunkNames: 'lib/[name]-[hash]', minify: true, write: false, metafile: true,
    entryPoints: entries.map(name => join(source, name)),
    external: sdk,
    plugins: [{ name: 'standalone-schema', setup(b) {
        b.onResolve({ filter: /(?:^|\/)schema\.js$/ }, args => {
            if (resolve(args.resolveDir, args.path) === schema) return { path: externalSchema, external: true };
        });
    } }],
});

const files = new Map(result.outputFiles.map(file => {
    let toSchema = posix(relative(dirname(file.path), join(output, 'schema.js')));
    if (!toSchema.startsWith('.')) toSchema = './' + toSchema;
    return [posix(relative(output, file.path)), file.text.replaceAll(JSON.stringify(externalSchema), JSON.stringify(toSchema))];
}));
files.set('schema.js', await readFile(schema, 'utf8'));
for (const name of files.keys()) assert.match(name, modulePath);
for (const name of entries) assert.ok(files.has(name), `Missing ${name}`);

// Resolve the final JS, including the unbundled schema, using only the platform's import rules.
const verified = await build({
    absWorkingDir: root, stdin: {
        contents: [...files.keys()].map(name => `import './${name}';`).join('\n'), resolveDir: output,
    }, format: 'esm', platform: 'neutral', target: 'es2025', bundle: true, write: false,
    plugins: [{ name: 'cloud-imports', setup(b) {
        b.onResolve({ filter: /.*/ }, args => {
            if (args.kind === 'import-statement' && sdk.includes(args.path)) return { path: args.path, external: true };
            if (args.kind === 'import-statement' && /^\.\.?\/.+\.js$/.test(args.path)) {
                const name = posix(relative(output, resolve(args.resolveDir, args.path)));
                if (files.has(name)) return { path: name, namespace: 'tgcloud' };
            }
            return { errors: [{ text: `Unsupported tgcloud import: ${args.path} (${args.kind})` }] };
        });
        b.onLoad({ filter: /.*/, namespace: 'tgcloud' }, args => ({ contents: files.get(args.path), resolveDir: join(output, dirname(args.path)) }));
    } }],
});
assert.ok(verified.outputFiles.length);
for (const [name, info] of Object.entries(result.metafile.inputs)) {
    assert.ok(!info.imports.some(dep => dep.kind === 'dynamic-import'), `Dynamic import in ${name}`);
}

// Keep CLI state and refuse to overwrite anything not written by this build.
const manifest = join(project, 'build-manifest.json');
const previous = await readFile(manifest, 'utf8').then(JSON.parse, err => {
    if (err.code === 'ENOENT') return [];
    throw err;
});
assert.ok(Array.isArray(previous) && previous.every(name => name === configName || typeof name === 'string' && modulePath.test(name)));
const existing = await readdir(output, { recursive: true, withFileTypes: true }).catch(err => {
    if (err.code === 'ENOENT') return [];
    throw err;
});
const previousNames = new Set(previous);
const existingConfig = await lstat(configPath).catch(err => {
    if (err.code !== 'ENOENT') throw err;
});
assert.ok(!existingConfig || existingConfig.isFile() && previousNames.has(configName), `Refusing to overwrite foreign file: ${configName}`);
for (const entry of existing) {
    if (entry.isDirectory()) continue;
    const name = posix(relative(output, join(entry.parentPath, entry.name)));
    assert.ok(entry.isFile() && previousNames.has(name), `Refusing to overwrite foreign file: ${name}`);
}
await mkdir(join(project, '.tgcloud'), { recursive: true });
const packageJson = join(project, 'package.json');
await writeFile(packageJson, '{"type":"module"}\n', { flag: 'wx' }).catch(err => {
    if (err.code !== 'EEXIST') throw err;
});
for (const [name, text] of files) {
    const file = join(output, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
}
for (const name of previous) if (name !== configName && !files.has(name)) await rm(join(output, name), { force: true });
await writeFile(configPath, config);
await writeFile(manifest, JSON.stringify([...files.keys(), configName].sort(), null, 2) + '\n');
console.log(`Built ${files.size} tgcloud modules in ${relative(root, output)}`);
