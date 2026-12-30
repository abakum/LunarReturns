import { db } from 'sdk';
import { focusHead, packFocusedEpub, prepareFocusedViewer, renderFocusedViewer } from './bot.js';
import { guardGedcom, readTreePages, treeExportSources } from './gedcom-job.js';
import { COMMAND_MAX_RADIUS, focusDepth, focusListKeys, focusKeys, normalizeFocusRadius } from './tree.cjs';

const tables = Object.entries(treeExportSources);
const maxSnapshotRows = 30000;
const maxSnapshotUnits = 4 * 1024 * 1024;
const maxArtifactUnits = 4 * 1024 * 1024;
const blockSize = 16384;
const blockBatch = 4;
const limitError = format => new RangeError(`${format.toUpperCase()}: лимит облачной подготовки превышен. Выберите меньший радиус или выгрузите файл локальным ботом.`);

// Use the same graph and ordering as cloud-focus, without issuing another tree query.
function selection(source, input, format, deadline) {
    const { heroKey, heroXref, family, dd, dabt } = input;
    const byXref = new Map(source.people.map(r => [r.xref, r]));
    const keyOf = r => r?.birtD == null ? null : `${r.name} ${r.birtD}`;
    const sex = new Map(source.people.filter(r => r.birtD != null).map(r => [keyOf(r), r.sex || null]));
    const pairs = source.edges.map(e => [e.parent, e.child]);
    const spouses = source.families.flatMap(f => {
        const a = keyOf(byXref.get(f.husb)), b = keyOf(byXref.get(f.wife));
        return f.husb !== f.wife && a && b ? [[a, b]] : [];
    });
    const maxRadius = family ? 5 : COMMAND_MAX_RADIUS;
    const found = family && source.families.find(f => f.xref === heroXref);
    const roots = family ? [byXref.get(found?.husb), byXref.get(found?.wife)].filter(Boolean) : [byXref.get(heroXref)];
    if (!roots.length || !roots[0] || !family && keyOf(roots[0]) !== heroKey) throw new Error('Viewer target no longer exists');
    const seeds = [...new Set(roots.map(keyOf).filter(Boolean))];
    // The shared kinship code materializes full-sibling edges and resolves labels synchronously.
    // Bound both dense sibling groups and the number of candidate labels before calling it.
    const parents = new Map(), groups = new Map();
    for (const [p, c] of pairs) {
        if (!parents.has(c)) parents.set(c, []);
        parents.get(c).push(p);
    }
    let siblingWork = 0;
    for (const ps of parents.values()) if (ps.length === 2) {
        const group = ps.sort().join('|');
        const size = (groups.get(group) ?? 0) + 1;
        groups.set(group, size);
        siblingWork += size - 1;
        if (siblingWork > 250000) throw limitError(format);
    }
    const radius = normalizeFocusRadius(input.radius, Math.max(1, ...seeds.map(k => focusDepth(pairs, spouses, k, maxRadius))), maxRadius);
    const guard = () => guardGedcom(deadline);
    const candidates = new Set(seeds.flatMap(k => focusKeys(pairs, k, radius, spouses, guard)));
    if (candidates.size > 1000 || candidates.size * Math.max(1, pairs.length + spouses.length) > 3000000) throw limitError(format);
    const selected = family || format !== 'pdf' ? seeds.flatMap(k => focusListKeys(pairs, spouses, k, radius, key => sex.get(key) ?? null, false, guard)) : [];
    const hits = new Set(selected);
    const keys = family ? { radius, heroXref: roots.find(r => r.birtD != null)?.xref ?? roots[0].xref,
        xrefs: [...new Set([...roots.map(r => r.xref), ...source.people.filter(r => hits.has(keyOf(r))).map(r => r.xref)])] }
        : format === 'pdf' ? undefined : selected;
    return { heroKey, heroXref, radius, head: focusHead(heroKey, radius, dd, dabt), keys };
}

export async function advanceViewer(chatId, viewer, { deadline, journal, key, outputKey, check, progress, owner }) {
    const format = viewer.format;
    const checkpoint = async (stage, run) => {
        await journal.checkpoint(`export.viewer.${stage}`);
        await check();
        const started = Date.now();
        const result = await run();
        journal.step(`export.viewer.${stage}.done ms=${Date.now() - started}`);
        guardGedcom(deadline);
        return result;
    };
    const write = async (partKey, kind, seq, content) => {
        await check();
        const gate = owner();
        const result = await db.run(`INSERT INTO ged_export_part (job_key,kind,seq,content,expires)
            SELECT :partKey,:partKind,:partSeq+CAST(b.key AS INTEGER),b.value,:expires
            FROM json_each(:blocks) b WHERE (${gate.sql})
            ON CONFLICT(job_key,kind,seq) DO UPDATE SET content=excluded.content,expires=excluded.expires`,
        { ...gate.args, ':partKey': partKey, ':partKind': kind, ':partSeq': seq, ':expires': Date.now() + 3600000, ':blocks': JSON.stringify(content) });
        if (result.rowsAffected !== content.length) throw new Error('Viewer export superseded');
    };
    const store = async (kind, text) => {
        if (text.length > maxArtifactUnits) throw limitError(format);
        const blocks = [];
        for (let offset = 0; offset < text.length;) {
            let end = Math.min(text.length, offset + blockSize);
            if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
            blocks.push(text.slice(offset, end));
            offset = end;
        }
        for (let seq = 0; seq < blocks.length; seq += blockBatch) await write(key, kind, seq, blocks.slice(seq, seq + blockBatch));
        return blocks.length;
    };
    const load = async (kind, count) => {
        await check();
        // The page boundary is on sequence numbers, not the size of an SDK response.
        // Store one part per row and fetch small batches during reconstruction.
        const blocks = [];
        for (let seq = 0; seq < count; seq += blockBatch) {
            await check();
            const parts = await db.all(`SELECT seq,content FROM ged_export_part WHERE job_key=:key AND kind=:kind AND seq>=:from AND seq<:to ORDER BY seq`,
                { ':key': key, ':kind': kind, ':from': seq, ':to': Math.min(count, seq + blockBatch) });
            if (parts.length !== Math.min(count - seq, blockBatch) || parts.some((part, i) => part.seq !== seq + i)) throw new Error('Incomplete viewer buffer');
            blocks.push(...parts.map(part => part.content));
        }
        return blocks;
    };

    if (viewer.stage === 'read') {
        const [kind, [table, fields]] = tables[viewer.table ?? 0];
        let cursor;
        for await (const page of readTreePages(chatId, deadline, table, fields, { journal, stage: 'export.viewer',
            cursor: viewer.cursor, pageRows: viewer.pageRows ?? 512, beforePage: progress, onPage: info => { cursor = info; } })) {
            let rows = viewer.rows ?? 0, units = viewer.units ?? 0, seq = viewer.blocks?.[kind] ?? 0;
            let block = [], length = 2, after = viewer.cursor ?? 0;
            const pending = [];
            const flush = async (force = false) => {
                if (block.length) { pending.push(`[${block.join(',')}]`); block = []; length = 2; }
                if (pending.length && (force || pending.length >= blockBatch)) {
                    await write(key, `viewer-input-${kind}`, seq, pending);
                    seq += pending.length;
                    pending.length = 0;
                }
            };
            for (const row of page) {
                const json = JSON.stringify(row);
                if (++rows > maxSnapshotRows || (units += json.length + 1) > maxSnapshotUnits || json.length >= blockSize - 2) throw limitError(format);
                if (length + json.length + 1 > blockSize) await flush();
                block.push(json);
                length += json.length + 1;
                after = row.id;
                if (Date.now() >= deadline - 1200) break;
            }
            await flush(true);
            const done = after === cursor.after && cursor.done;
            const tableIndex = (viewer.table ?? 0) + Number(done);
            journal.step(`export.viewer.read.saved table=${table} cursor=${after} rows=${rows} blocks=${seq}`);
            return { viewer: { ...viewer, stage: tableIndex === tables.length ? 'model' : 'read', table: tableIndex,
                cursor: done ? 0 : after, pageRows: done ? undefined : cursor.size, rows, units,
                blocks: { ...viewer.blocks, [kind]: seq } } };
        }
        throw new Error('Viewer read returned no page');
    }
    if (viewer.stage === 'model') {
        const source = await checkpoint('snapshot', async () => {
            const data = {};
            for (const [kind] of tables) data[kind] = (await load(`viewer-input-${kind}`, viewer.blocks[kind])).flatMap(json => JSON.parse(json));
            return data;
        });
        const model = await checkpoint('model', async () => {
            const input = selection(source, viewer.input, format, deadline - 1200);
            guardGedcom(deadline);
            const result = await prepareFocusedViewer(chatId, format, input, viewer.settings, source, deadline - 1200);
            return JSON.stringify(result);
        });
        return { viewer: { format, stage: 'render', model: await store('viewer-model', model) } };
    }
    if (viewer.stage === 'render') {
        const artifact = JSON.parse((await load('viewer-model', viewer.model)).join(''));
        const result = await checkpoint('render', () => renderFocusedViewer(format, artifact, deadline - 1200));
        if (format === 'epub') return { viewer: { ...viewer, stage: 'pack', html: await store('viewer-html', result) } };
        return saveOutput(artifact, format === 'html' ? new TextEncoder().encode(result) : result);
    }
    if (viewer.stage === 'pack') {
        const artifact = JSON.parse((await load('viewer-model', viewer.model)).join(''));
        const html = (await load('viewer-html', viewer.html)).join('');
        const bytes = await checkpoint('pack', () => packFocusedEpub(artifact, html, deadline - 1200));
        return saveOutput(artifact, bytes);
    }
    throw new Error('Unknown viewer export stage');

    async function saveOutput(artifact, bytes) {
        if (!bytes.length || bytes.length > maxArtifactUnits) throw limitError(format);
        let seq = 0;
        const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
        for (let offset = 0; offset < bytes.length;) {
            const blocks = [];
            // The upload path uses fixed 32 KiB binary parts.
            while (offset < bytes.length && blocks.length < 2) {
                let text = '';
                for (const byte of bytes.subarray(offset, offset + 32768)) text += hex[byte];
                blocks.push(text);
                offset += 32768;
            }
            await write(outputKey, 'bytes', seq, blocks);
            seq += blocks.length;
        }
        return { document: { name: artifact.name, type: artifact.type, caption: artifact.title, size: bytes.length } };
    }
}
