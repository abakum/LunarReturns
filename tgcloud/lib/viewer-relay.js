import { db } from 'sdk';
import { focusedViewerAnnotationSource, focusedViewerGedcomRecords, focusHead, packFocusedEpub, prepareFocusedViewer, renderFocusedViewer } from './bot.js';
import { appendExportRecords, guardGedcom, readTreePages, treeExportSources } from './gedcom-job.js';
import { viewerWithChart } from './epub.cjs';
import { CHART_MAX, checkChartLimit } from './chart.cjs';
import { COMMAND_MAX_RADIUS, focusDepth, focusListKeys, focusKeys, normalizeFocusRadius } from './tree.cjs';
import { escapeViewerJson } from './viewer.cjs';
import { readViewerPage, viewerPageRows, viewerPartSize, viewerParts, viewerReadBytes, writeViewerBlocks } from './viewer-io.js';

const tables = Object.entries(treeExportSources);
const maxSnapshotRows = 30000;
const maxSnapshotUnits = 4 * 1024 * 1024;
const cloudArtifactLimit = 4 * 1024 * 1024;
const cloudHtmlLimit = 16 * 1024 * 1024;
const blockSize = 16384;
const blockBatch = 4;
const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
function hexPart(bytes) {
    let text = '';
    for (const byte of bytes) text += hex[byte];
    return text;
}
const limits = { snapshot: 'размера снимка', annotation_units: 'размера аннотаций',
    output_bytes: 'размера готового файла', selection_time: 'времени отбора', gedcom_units: 'размера GEDCOM' };
const limitError = (format, scope = 'preparation', detail = '') => {
    const error = new RangeError(`${format.toUpperCase()}: лимит ${limits[scope] ?? 'облачной подготовки'} превышен. Выберите меньший радиус или выгрузите файл локальным ботом.`);
    error.code = `VIEWER_${scope.toUpperCase()}`;
    if (detail) error.detail = detail;
    return error;
};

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
    const guard = () => {
        if (Date.now() >= deadline) throw limitError(format, 'selection_time');
    };
    if (format !== 'epub') {
        if (requestedRadius > 1) {
            const depth = Math.max(1, ...seeds.map(k => focusDepth(pairs, spouses, k, requestedRadius, guard)));
            radius = normalizeFocusRadius(requestedRadius, depth, maxRadius);
        }
    } else {
        // Keep the existing EPUB acceptance limits while changing only HTML and PDF.
        const parents = new Map(), groups = new Map();
        for (const [p, c] of pairs) {
            if (!parents.has(c)) parents.set(c, []);
            parents.get(c).push(p);
        }
        let work = 0;
        for (const ps of parents.values()) if (ps.length === 2) {
            const group = ps.sort().join('|'), size = (groups.get(group) ?? 0) + 1;
            groups.set(group, size);
            work += size - 1;
            if (work > 250000) throw limitError(format, 'selection_siblings', `work=${work} limit=250000`);
        }
        radius = normalizeFocusRadius(requestedRadius, Math.max(1, ...seeds.map(k => focusDepth(pairs, spouses, k, maxRadius, guard))), maxRadius);
    }
    // PDF checks the final diagram rows after applying kinship labels and adding dateless spouses.
    if (format === 'epub') {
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
    storage = db, readPages = readTreePages }) {
    const format = viewer.format;
    const artifactLimit = cloudArtifactLimit;
    const checkpoint = async (stage, run) => {
        await journal.checkpoint(`export.viewer.${stage}`);
        await check();
        const started = Date.now();
        let result;
        try { result = await run(); }
        catch (error) {
            if (error.code?.startsWith?.('VIEWER_')) journal.step(`export.viewer.limit code=${error.code}${error.detail ? ' ' + error.detail : ''}`);
            throw error;
        }
        journal.step(`export.viewer.${stage}.done ms=${Date.now() - started}`);
        guardGedcom(deadline);
        return result;
    };
    const write = (key, kind, seq, blocks) => writeViewerBlocks(storage, { key, kind, seq, blocks, check, owner });
    const store = async (kind, text, start = 0, limit = artifactLimit) => {
        if (text.length > limit) throw limitError(format);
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
    const readBlocks = (kind, count, start) => viewerParts(storage, key, kind, count, check, start);
    const load = async (kind, count) => {
        const blocks = [];
        for await (const block of readBlocks(kind, count)) blocks.push(block);
        return blocks;
    };

    if (viewer.stage === 'read') {
        if (format === 'pdf' && !viewer.input.heroKey && !viewer.table && !viewer.cursor) {
            await journal.checkpoint('export.viewer.pdf.preflight');
            await check();
            const [row] = await storage.all(`SELECT count(*) AS n FROM (
                SELECT 1 FROM indi WHERE chat_id=:chat AND birt_d IS NOT NULL AND birt_d<>'' LIMIT :size)`,
            { ':chat': chatId, ':size': CHART_MAX + 1 });
            checkChartLimit(row.n);
        }
        const [kind, [table, fields]] = tables[viewer.table ?? 0];
        let cursor;
        for await (const page of readPages(chatId, deadline, table, fields, { journal, stage: 'export.viewer',
            cursor: viewer.cursor, pageRows: viewerPageRows(viewer.pageRows), maxResponseBytes: viewerReadBytes,
            beforePage: progress, onPage: info => { cursor = info; } })) {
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
                ++rows;
                units += json.length + 1;
                if (rows > maxSnapshotRows || units > maxSnapshotUnits || json.length >= blockSize - 2) {
                    journal.step(`export.viewer.limit code=VIEWER_SNAPSHOT rows=${rows} units=${units} rowUnits=${json.length}`);
                    throw limitError(format, 'snapshot');
                }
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
    const readGedcom = async function* (start = 0) {
        let seq = start;
        let size = 4;
        while (seq < viewer.lines) {
            const page = await readViewerPage(storage, `SELECT seq,content FROM ged_export_part WHERE job_key=:key AND kind='viewer-gedcom'
                AND seq>=:from AND seq<:to ORDER BY seq LIMIT :size`, { ':key': key, ':from': seq, ':to': viewer.lines }, size, check);
            size = page.size;
            if (!page.rows.length) throw new Error('Incomplete viewer GEDCOM');
            for (const part of page.rows) {
                if (part.seq !== seq || !part.content || !seq && !part.content.startsWith('0 HEAD\n')) throw new Error('Incomplete viewer GEDCOM');
                seq += part.content.split('\n').length;
                if (seq > viewer.lines || seq === viewer.lines && !/(?:^|\n)0 TRLR$/.test(part.content)) throw new Error('Incomplete viewer GEDCOM');
                yield { content: part.content, next: seq };
            }
        }
        if (!seq) throw new Error('Incomplete viewer GEDCOM');
    };
    const restoreGedcom = () => checkpoint('gedcom.restore', async () => {
        const parts = [];
        for await (const { content } of readGedcom()) parts.push(content);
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
        const position = format === 'html' ? viewer.gedcomPosition ?? (viewer.lines === 0 ? { record: 0, line: 0 } : undefined) : undefined;
        const result = await checkpoint('gedcom', () => appendExportRecords({ key, cursor: viewer.lines,
            records: focusedViewerGedcomRecords(chatId, input, viewer.settings, source, deadline - 500, format, undefined, position?.record),
            deadline, stage: 'export.viewer.gedcom', beforeWrite: check, owner, journal, maxLines: 2048, position,
            writePart: async ({ seq, content }) => {
                units += content.length + 1;
                if (units > artifactLimit) throw limitError(format, 'gedcom_units');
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
        const batches = format === 'html';
        const model = await checkpoint('model', async () => {
            const result = await prepareFocusedViewer(chatId, format, input, viewer.settings, source, deadline - 1200,
                stage => journal.checkpoint(`export.viewer.model.${stage}`), gedcom,
                (done, total) => {
                    if (done % 256 === 0 || done === total) journal.step(`export.viewer.model.annotations.progress done=${done} total=${total}`);
                }, undefined, batches);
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
            const { people, entry } = await focusedViewerAnnotationSource(chatId, artifact, viewer.settings, source, deadline - 1500);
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
        if (annotationUnits > cloudHtmlLimit) {
            journal.step(`export.viewer.limit code=VIEWER_ANNOTATION_UNITS units=${annotationUnits} limit=${cloudHtmlLimit}`);
            throw limitError(format, 'annotation_units');
        }
        const annotationBlocks = await store('viewer-annotation', batch.text, viewer.annotationBlocks, cloudHtmlLimit);
        journal.step(`export.viewer.annotations.saved from=${from} cursor=${batch.cursor} total=${batch.total} blocks=${annotationBlocks} units=${annotationUnits}`);
        return { viewer: batch.cursor < batch.total ? { ...viewer, annotationCursor: batch.cursor, annotationBlocks, annotationUnits }
            : { format, stage: 'render', lines: viewer.lines, model: viewer.model, annotationBlocks } };
    }
    if (viewer.stage === 'render') {
        if (format === 'html' && viewer.annotationBlocks != null) {
            const artifact = await loadModel();
            const { size, cursor } = await checkpoint('render', () => streamHtml(artifact));
            if (cursor) return { viewer: { ...viewer, renderCursor: cursor } };
            await journal.checkpoint(`export.viewer.output.size bytes=${size} limitBytes=${cloudHtmlLimit}`);
            return document(artifact, size);
        }
        const artifact = await loadRenderArtifact();
        const result = await checkpoint('render', () => renderFocusedViewer(format, artifact, deadline - 1200));
        if (format === 'epub') return { viewer: { ...viewer, stage: 'pack', html: await store('viewer-html', result) } };
        return saveOutput(artifact, format === 'html' ? new TextEncoder().encode(result) : result);
    }
    if (viewer.stage === 'pack') {
        const artifact = await loadRenderArtifact();
        const html = (await load('viewer-html', viewer.html)).join('');
        const bytes = await checkpoint('pack', () => packFocusedEpub(artifact, html, deadline - 1200));
        return saveOutput(artifact, bytes);
    }
    throw new Error('Unknown viewer export stage');

    function document(artifact, size) {
        return { document: { name: artifact.name, type: artifact.type, caption: artifact.title, size } };
    }

    async function streamHtml(artifact) {
        const { before, after, heroXref, fields } = viewerWithChart(undefined, artifact.base, artifact.heroXref, undefined,
            { chart: artifact.chart, inputs: artifact.inputs, split: true });
        const encoder = new TextEncoder(), buffer = new Uint8Array(viewerPartSize);
        const pending = [];
        const resume = viewer.renderCursor;
        let size = resume?.size ?? 0, seq = Math.floor(size / viewerPartSize), used = size % viewerPartSize;
        if (used) {
            const [part] = await storage.all(`SELECT content FROM ged_export_part WHERE job_key=:key AND kind=:kind AND seq=:seq`,
                { ':key': outputKey, ':kind': 'viewer-tail', ':seq': size });
            if (part?.content.length !== used * 2 || /[^a-f0-9]/.test(part.content)) throw new Error('Incomplete viewer render tail');
            for (let i = 0; i < used; i++) buffer[i] = parseInt(part.content.slice(i * 2, i * 2 + 2), 16);
        }
        const cutoff = deadline - 1800;
        const flush = async () => {
            await write(outputKey, 'bytes', seq, pending);
            if (!seq) journal.step('export.viewer.render.first-block');
            seq += pending.length;
            pending.length = 0;
        };
        const emit = async text => {
            for (let from = 0; from < text.length;) {
                let to = Math.min(from + blockSize, text.length);
                // Keep a UTF-16 pair together before encoding to UTF-8.
                if (to < text.length && /[\uD800-\uDBFF]/.test(text[to - 1])) to--;
                const bytes = encoder.encode(text.slice(from, to));
                size += bytes.length;
                if (size > cloudHtmlLimit) throw limitError(format, 'output_bytes', `bytes=${size} limit=${cloudHtmlLimit}`);
                for (let offset = 0; offset < bytes.length;) {
                    const take = Math.min(viewerPartSize - used, bytes.length - offset);
                    buffer.set(bytes.subarray(offset, offset + take), used);
                    used += take;
                    offset += take;
                    if (used === viewerPartSize) {
                        pending.push(hexPart(buffer));
                        if (pending.length === 2) await flush();
                        used = 0;
                    }
                }
                from = to;
            }
        };
        const yieldAt = async (stage, offset) => {
            if (pending.length) await flush();
            if (used) await write(outputKey, 'viewer-tail', size, [hexPart(buffer.subarray(0, used))]);
            journal.step(`export.viewer.render.yield stage=${stage} cursor=${offset} bytes=${size} blocks=${seq}`);
            return { cursor: { stage, offset, size } };
        };
        if (!resume) {
            await emit(before);
            await emit('{"gedcom":"');
        }
        if (resume?.stage !== 'annotations') {
            let offset = resume?.offset ?? 0;
            for await (const { content, next } of readGedcom(offset)) {
                await emit((offset ? '\\n' : '') + escapeViewerJson(JSON.stringify(content).slice(1, -1)));
                offset = next;
                if (Date.now() >= cutoff) return yieldAt('gedcom', offset);
            }
            await emit('","heroXref":' + escapeViewerJson(JSON.stringify(heroXref)) + ',"annotations":{');
        }
        let annotation = resume?.stage === 'annotations' ? resume.offset : 0;
        for await (const block of readBlocks('viewer-annotation', viewer.annotationBlocks, annotation)) {
            await emit(escapeViewerJson(block));
            annotation++;
            if (Date.now() >= cutoff && annotation < viewer.annotationBlocks) return yieldAt('annotations', annotation);
        }
        const tail = escapeViewerJson(JSON.stringify(fields)).slice(1, -1);
        await emit(tail ? '},' + tail + '}' : '}}');
        await emit(after);
        if (used) pending.push(hexPart(buffer.subarray(0, used)));
        if (pending.length) await flush();
        journal.step(`export.viewer.render.stream blocks=${seq}`);
        return { size };
    }

    async function saveOutput(artifact, bytes) {
        await journal.checkpoint(`export.viewer.output.size bytes=${bytes.length} limitBytes=${artifactLimit}`);
        if (!bytes.length || bytes.length > artifactLimit) throw limitError(format);
        let seq = 0;
        for (let offset = 0; offset < bytes.length;) {
            const blocks = [];
            // The upload path uses fixed 32 KiB binary parts.
            while (offset < bytes.length && blocks.length < 2) {
                blocks.push(hexPart(bytes.subarray(offset, offset + viewerPartSize)));
                offset += viewerPartSize;
            }
            await write(outputKey, 'bytes', seq, blocks);
            seq += blocks.length;
        }
        return document(artifact, bytes.length);
    }
}
