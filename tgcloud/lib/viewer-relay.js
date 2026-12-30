import { db } from 'sdk';
import { focusedViewerAnnotationSource, focusedViewerGedcomRecords, focusHead, packFocusedEpub, prepareFocusedViewer, renderFocusedViewer } from './bot.js';
import { appendExportRecords, guardGedcom, readTreePages, treeExportSources } from './gedcom-job.js';
import { viewerWithChart } from './epub.cjs';
import { COMMAND_MAX_RADIUS, focusDepth, focusListKeys, focusKeys, normalizeFocusRadius } from './tree.cjs';
import { escapeViewerJson } from './viewer.cjs';

const tables = Object.entries(treeExportSources);
const maxSnapshotRows = 30000;
const maxSnapshotUnits = 4 * 1024 * 1024;
const cloudArtifactLimit = 4 * 1024 * 1024;
const blockSize = 16384;
const blockBatch = 4;
const outputPartSize = 32768;
const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
function hexPart(bytes) {
    let text = '';
    for (const byte of bytes) text += hex[byte];
    return text;
}
const limitError = format => new RangeError(`${format.toUpperCase()}: лимит облачной подготовки превышен. Выберите меньший радиус или выгрузите файл локальным ботом.`);

// Use the same graph and ordering as cloud-focus, without issuing another tree query.
function selection(source, input, format, deadline) {
    if (!input.heroKey) return input;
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
    const requestedRadius = normalizeFocusRadius(input.radius, maxRadius, maxRadius);
    let radius = requestedRadius;
    if (format !== 'pdf' || requestedRadius > 1) {
        // Depth calculation materializes full-sibling edges. A PDF at radius 1 doesn't need it.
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
        radius = normalizeFocusRadius(requestedRadius, Math.max(1, ...seeds.map(k => focusDepth(pairs, spouses, k, maxRadius))), maxRadius);
    }
    const guard = () => guardGedcom(deadline);
    // PDF checks the final diagram rows after applying kinship labels and adding dateless spouses.
    if (format !== 'pdf') {
        const candidates = new Set(seeds.flatMap(k => focusKeys(pairs, k, radius, spouses, guard)));
        if (candidates.size > 1000 || candidates.size * Math.max(1, pairs.length + spouses.length) > 3000000)
            throw limitError(format);
    }
    const selected = family || format !== 'pdf' ? seeds.flatMap(k => focusListKeys(pairs, spouses, k, radius, key => sex.get(key) ?? null, false, guard)) : [];
    const hits = new Set(selected);
    const keys = family ? { radius, heroXref: roots.find(r => r.birtD != null)?.xref ?? roots[0].xref,
        xrefs: [...new Set([...roots.map(r => r.xref), ...source.people.filter(r => hits.has(keyOf(r))).map(r => r.xref)])] }
        : format === 'pdf' ? undefined : selected;
    return { heroKey, heroXref, radius, head: focusHead(heroKey, radius, dd, dabt), keys };
}

export async function advanceViewer(chatId, viewer, { deadline, journal, key, outputKey, check, progress, owner,
    storage = db, readPages = readTreePages, localArtifactLimit, batchAnnotations = false, resumeGedcomRecords = false }) {
    const format = viewer.format;
    const artifactLimit = localArtifactLimit ?? cloudArtifactLimit;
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
        const result = await storage.run(`INSERT INTO ged_export_part (job_key,kind,seq,content,expires)
            SELECT :partKey,:partKind,:partSeq+CAST(b.key AS INTEGER),b.value,:expires
            FROM json_each(:blocks) b WHERE (${gate.sql})
            ON CONFLICT(job_key,kind,seq) DO UPDATE SET content=excluded.content,expires=excluded.expires`,
        { ...gate.args, ':partKey': partKey, ':partKind': kind, ':partSeq': seq, ':expires': Date.now() + 3600000, ':blocks': JSON.stringify(content) });
        if (result.rowsAffected !== content.length) throw new Error('Viewer export superseded');
    };
    const store = async (kind, text, start = 0) => {
        if (text.length > artifactLimit) throw limitError(format);
        const blocks = [];
        for (let offset = 0; offset < text.length;) {
            let end = Math.min(text.length, offset + blockSize);
            if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
            blocks.push(text.slice(offset, end));
            offset = end;
        }
        for (let seq = 0; seq < blocks.length; seq += blockBatch) await write(key, kind, start + seq, blocks.slice(seq, seq + blockBatch));
        return start + blocks.length;
    };
    const readBlocks = async function* (kind, count) {
        await check();
        // The page boundary is on sequence numbers, not the size of an SDK response.
        // Store one part per row and fetch small batches during reconstruction.
        for (let seq = 0; seq < count; seq += blockBatch) {
            await check();
            const parts = await storage.all(`SELECT seq,content FROM ged_export_part WHERE job_key=:key AND kind=:kind AND seq>=:from AND seq<:to ORDER BY seq`,
                { ':key': key, ':kind': kind, ':from': seq, ':to': Math.min(count, seq + blockBatch) });
            if (parts.length !== Math.min(count - seq, blockBatch) || parts.some((part, i) => part.seq !== seq + i)) throw new Error('Incomplete viewer buffer');
            for (const part of parts) yield part.content;
        }
    };
    const load = async (kind, count) => {
        const blocks = [];
        for await (const block of readBlocks(kind, count)) blocks.push(block);
        return blocks;
    };

    if (viewer.stage === 'read') {
        const [kind, [table, fields]] = tables[viewer.table ?? 0];
        let cursor;
        for await (const page of readPages(chatId, deadline, table, fields, { journal, stage: 'export.viewer',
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
            return { viewer: { ...viewer, stage: tableIndex === tables.length ? 'select' : 'read', table: tableIndex,
                cursor: done ? 0 : after, pageRows: done ? undefined : cursor.size, rows, units,
                blocks: { ...viewer.blocks, [kind]: seq } } };
        }
        throw new Error('Viewer read returned no page');
    }
    const snapshot = () => checkpoint('snapshot', async () => {
        const data = {};
        for (const [kind] of tables) data[kind] = (await load(`viewer-input-${kind}`, viewer.blocks[kind])).flatMap(json => JSON.parse(json));
        return data;
    });
    const readGedcom = async function* () {
        let seq = 0;
        while (seq < viewer.lines) {
            await check();
            const [part] = await storage.all(`SELECT content FROM ged_export_part WHERE job_key=:key AND kind='viewer-gedcom' AND seq=:seq`,
                { ':key': key, ':seq': seq });
            if (!part?.content || !seq && !part.content.startsWith('0 HEAD\n')) throw new Error('Incomplete viewer GEDCOM');
            seq += part.content.split('\n').length;
            if (seq > viewer.lines || seq === viewer.lines && !/(?:^|\n)0 TRLR$/.test(part.content)) throw new Error('Incomplete viewer GEDCOM');
            yield part.content;
        }
        if (!seq) throw new Error('Incomplete viewer GEDCOM');
    };
    const restoreGedcom = () => checkpoint('gedcom.restore', async () => {
        const parts = [];
        for await (const part of readGedcom()) parts.push(part);
        return parts.join('\n');
    });
    const loadModel = async () => JSON.parse((await load('viewer-model', viewer.model)).join(''));
    const loadRenderArtifact = async () => {
        const artifact = await loadModel();
        if (format !== 'pdf' && artifact.gedcom == null) artifact.gedcom = await restoreGedcom();
        return artifact;
    };
    if (viewer.stage === 'select' || viewer.stage === 'model' && !viewer.selection) {
        const source = await snapshot();
        const input = await checkpoint('model.selection', () => selection(source, viewer.input, format, deadline - 1200));
        return { viewer: { ...viewer, stage: format === 'pdf' ? 'model' : 'gedcom', selection: await store('viewer-selection', JSON.stringify(input)),
            lines: 0, gedcomUnits: 0 } };
    }
    if (viewer.stage === 'gedcom') {
        const source = await snapshot();
        const input = JSON.parse((await load('viewer-selection', viewer.selection)).join(''));
        let units = viewer.gedcomUnits;
        const position = resumeGedcomRecords ? viewer.gedcomPosition ?? (viewer.lines === 0 ? { record: 0, line: 0 } : undefined) : undefined;
        const result = await checkpoint('gedcom', () => appendExportRecords({ key, cursor: viewer.lines,
            records: focusedViewerGedcomRecords(chatId, input, viewer.settings, source, deadline - 500, format, localArtifactLimit, position?.record),
            deadline, stage: 'export.viewer.gedcom', beforeWrite: check, owner, journal, maxLines: 2048, position,
            writePart: async ({ seq, content }) => {
                units += content.length + 1;
                if (units > artifactLimit) throw limitError(format);
                await write(key, 'viewer-gedcom', seq, [content]);
                return { rowsAffected: 1 };
            } }));
        return { viewer: { ...viewer, stage: result.done ? 'model' : 'gedcom', lines: result.cursor, gedcomUnits: units,
            gedcomPosition: result.done ? undefined : result.position } };
    }
    if (viewer.stage === 'model') {
        const source = await snapshot();
        const input = JSON.parse((await load('viewer-selection', viewer.selection)).join(''));
        const gedcom = format === 'pdf' ? undefined : await restoreGedcom();
        const batches = batchAnnotations && format === 'html';
        const model = await checkpoint('model', async () => {
            const result = await prepareFocusedViewer(chatId, format, input, viewer.settings, source, deadline - 1200,
                stage => journal.checkpoint(`export.viewer.model.${stage}`), gedcom,
                (done, total) => {
                    if (done % 256 === 0 || done === total) journal.step(`export.viewer.model.annotations.progress done=${done} total=${total}`);
                }, localArtifactLimit, batches);
            const model = JSON.stringify(result);
            const chart = format === 'pdf' ? result.model : result.chart?.model;
            await journal.checkpoint(`export.viewer.model.size units=utf16 chart=${chart ? 'present' : 'skipped'}`
                + ` chartUnits=${chart ? JSON.stringify(chart).length : 0} gedcomUnits=${gedcom?.length ?? 0}`
                + ` annotationUnits=${result.annotations ? JSON.stringify(result.annotations).length : 0} inputUnits=${result.inputs ? JSON.stringify(result.inputs).length : 0}`
                + ` modelUnits=${model.length} limitUnits=${artifactLimit}`);
            return model;
        });
        const next = { format, stage: 'render', lines: viewer.lines, model: await store('viewer-model', model) };
        return { viewer: batches ? { ...viewer, ...next, stage: 'annotations', annotationCursor: 0, annotationBlocks: 0, annotationUnits: 0 } : next };
    }
    if (viewer.stage === 'annotations') {
        const artifact = await loadModel(), source = await snapshot();
        const from = viewer.annotationCursor;
        const batch = await checkpoint('annotations', async () => {
            // Yield before the model's synchronous guard, leaving time to store the batch.
            const cutoff = Math.min(deadline - 1500, Date.now() + 4800);
            const { people, entry } = await focusedViewerAnnotationSource(chatId, artifact, viewer.settings, source, deadline - 1500, localArtifactLimit);
            // JSON.stringify places integer-like xrefs before other keys.
            const xrefs = Object.keys(Object.fromEntries(people.map(({ key }) => [key, null])));
            let cursor = from;
            const rows = [];
            while (cursor < xrefs.length && cursor - from < 256 && Date.now() < cutoff) {
                const [xref, annotation] = entry(xrefs[cursor++]);
                rows.push((cursor === 1 ? '' : ',') + JSON.stringify(xref) + ':' + JSON.stringify(annotation));
            }
            if (cursor === from && cursor < xrefs.length) throw limitError(format);
            return { cursor, total: xrefs.length, text: rows.join('') };
        });
        const annotationUnits = viewer.annotationUnits + batch.text.length;
        if (annotationUnits > artifactLimit) throw limitError(format);
        const annotationBlocks = await store('viewer-annotation', batch.text, viewer.annotationBlocks);
        journal.step(`export.viewer.annotations.saved from=${from} cursor=${batch.cursor} total=${batch.total} blocks=${annotationBlocks} units=${annotationUnits}`);
        return { viewer: batch.cursor < batch.total ? { ...viewer, annotationCursor: batch.cursor, annotationBlocks, annotationUnits }
            : { format, stage: 'render', lines: viewer.lines, model: viewer.model, annotationBlocks } };
    }
    if (viewer.stage === 'render') {
        if (batchAnnotations && format === 'html' && viewer.annotationBlocks != null) {
            const artifact = await loadModel();
            const size = await checkpoint('render', () => streamHtml(artifact));
            await journal.checkpoint(`export.viewer.output.size bytes=${size} limitBytes=${artifactLimit}`);
            return document(artifact, size);
        }
        const artifact = await loadRenderArtifact();
        const result = await checkpoint('render', () => renderFocusedViewer(format, artifact, deadline - 1200, localArtifactLimit));
        if (format === 'epub') return { viewer: { ...viewer, stage: 'pack', html: await store('viewer-html', result) } };
        return saveOutput(artifact, format === 'html' ? new TextEncoder().encode(result) : result);
    }
    if (viewer.stage === 'pack') {
        const artifact = await loadRenderArtifact();
        const html = (await load('viewer-html', viewer.html)).join('');
        const bytes = await checkpoint('pack', () => packFocusedEpub(artifact, html, deadline - 1200, localArtifactLimit));
        return saveOutput(artifact, bytes);
    }
    throw new Error('Unknown viewer export stage');

    function document(artifact, size) {
        return { document: { name: artifact.name, type: artifact.type, caption: artifact.title, size } };
    }

    async function streamHtml(artifact) {
        const { before, after, heroXref, fields } = viewerWithChart(undefined, artifact.base, artifact.heroXref, undefined,
            { chart: artifact.chart, inputs: artifact.inputs, split: true });
        const encoder = new TextEncoder(), buffer = new Uint8Array(outputPartSize);
        const pending = [];
        let used = 0, seq = 0, units = 0, size = 0;
        const flush = async () => {
            await write(outputKey, 'bytes', seq, pending);
            if (!seq) journal.step('export.viewer.render.first-block');
            seq += pending.length;
            pending.length = 0;
        };
        const emit = async text => {
            units += text.length;
            if (units > artifactLimit) throw limitError(format);
            for (let from = 0; from < text.length;) {
                let to = Math.min(from + blockSize, text.length);
                // Keep a UTF-16 pair together before encoding to UTF-8.
                if (to < text.length && /[\uD800-\uDBFF]/.test(text[to - 1])) to--;
                const bytes = encoder.encode(text.slice(from, to));
                size += bytes.length;
                if (size > artifactLimit) throw limitError(format);
                for (let offset = 0; offset < bytes.length;) {
                    const take = Math.min(outputPartSize - used, bytes.length - offset);
                    buffer.set(bytes.subarray(offset, offset + take), used);
                    used += take;
                    offset += take;
                    if (used === outputPartSize) {
                        pending.push(hexPart(buffer));
                        if (pending.length === 2) await flush();
                        used = 0;
                    }
                }
                from = to;
            }
        };
        await emit(before);
        await emit('{"gedcom":"');
        let separator = '';
        for await (const block of readGedcom()) {
            await emit(separator + escapeViewerJson(JSON.stringify(block).slice(1, -1)));
            separator = '\\n';
        }
        await emit('","heroXref":' + escapeViewerJson(JSON.stringify(heroXref)) + ',"annotations":{');
        for await (const block of readBlocks('viewer-annotation', viewer.annotationBlocks)) await emit(escapeViewerJson(block));
        const tail = escapeViewerJson(JSON.stringify(fields)).slice(1, -1);
        await emit(tail ? '},' + tail + '}' : '}}');
        await emit(after);
        if (used) pending.push(hexPart(buffer.subarray(0, used)));
        if (pending.length) await flush();
        journal.step(`export.viewer.render.stream blocks=${seq}`);
        return size;
    }

    async function saveOutput(artifact, bytes) {
        await journal.checkpoint(`export.viewer.output.size bytes=${bytes.length} limitBytes=${artifactLimit}`);
        if (!bytes.length || bytes.length > artifactLimit) throw limitError(format);
        let seq = 0;
        for (let offset = 0; offset < bytes.length;) {
            const blocks = [];
            // The upload path uses fixed 32 KiB binary parts.
            while (offset < bytes.length && blocks.length < 2) {
                blocks.push(hexPart(bytes.subarray(offset, offset + outputPartSize)));
                offset += outputPartSize;
            }
            await write(outputKey, 'bytes', seq, blocks);
            seq += blocks.length;
        }
        return document(artifact, bytes.length);
    }
}
