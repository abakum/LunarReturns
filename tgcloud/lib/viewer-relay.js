import { db } from 'sdk';
import { flatRowsFrom, focusedViewerAnnotationSource, focusedViewerGedcomRecords, focusHead, prepareFocusedViewer, renderFocusedViewer } from './bot.js';
import { appendExportRecords, guardGedcom, readTreePages, treeExportSources } from './gedcom-job.js';
import { epubBase, epubFiles, epubViewerSections, viewerWithChart, zipCrc, zipEntry, zipLayout } from './epub.cjs';
import deflate from './epub-deflate.cjs';
import { CHART_MAX, checkChartLimit, fileBaseOf } from './chart.cjs';
import { exportPrivacy } from './export-privacy.cjs';
import { COMMAND_MAX_RADIUS, focusDepth, focusListKeys, normalizeFocusRadius, unlimitedGedcomSelection } from './tree.cjs';
import { escapeViewerJson } from './viewer.cjs';
import { readViewerPage, viewerPageRows, viewerPartSize, viewerParts, viewerReadBytes, writeViewerBlocks } from './viewer-io.js';

const tables = Object.entries(treeExportSources);
const maxSnapshotRows = 30000;
const maxSnapshotUnits = 4 * 1024 * 1024;
const cloudArtifactLimit = 4 * 1024 * 1024;
const cloudHtmlLimit = 16 * 1024 * 1024;
const blockSize = 16384;
const blockBatch = 4;
const epubSlice = 32768;
const deflateEnd = Uint8Array.of(1, 0, 0, 255, 255);
export function viewerRelayInput(viewer) {
    if (viewer.stage !== 'render' || viewer.renderCursor?.stage === 'finish') return;
    return viewer.htmlFile ?? (!['middle', 'annotations', 'after'].includes(viewer.renderCursor?.stage) ? viewer.gedFile : undefined);
}
function sliceEnd(text, from, length) {
    const end = Math.min(from + length, text.length);
    return end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) ? end - 1 : end;
}
const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
function hexPart(bytes) {
    let text = '';
    for (const byte of bytes) text += hex[byte];
    return text;
}
const limits = { snapshot: 'размера снимка', annotation_units: 'размера аннотаций',
    output_bytes: 'размера готового файла', selection_time: 'времени отбора', gedcom_units: 'размера GEDCOM',
    step_time: 'времени этапа', xhtml_bytes: 'размера XHTML' };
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
    if (input.radius === 0) {
        const keys = unlimitedGedcomSelection(source.people, source.families, source.children, heroXref, family);
        if (!keys) throw new Error('Viewer target no longer exists');
        if (Date.now() >= deadline) throw limitError(format, 'selection_time');
        return { heroKey, heroXref, radius: 0, head: focusHead(heroKey, 0, dd, dabt).slice(2), keys };
    }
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
    if (requestedRadius > 1) {
        const depth = Math.max(1, ...seeds.map(k => focusDepth(pairs, spouses, k, requestedRadius, guard)));
        radius = normalizeFocusRadius(requestedRadius, depth, maxRadius);
    }
    const selected = family || format !== 'pdf' ? seeds.flatMap(k => focusListKeys(pairs, spouses, k, radius, key => sex.get(key) ?? null, false, guard)) : [];
    const hits = new Set(selected);
    const keys = family ? { radius, heroXref: roots.find(r => r.birtD != null)?.xref ?? roots[0].xref,
        xrefs: [...new Set([...roots.map(r => r.xref), ...source.people.filter(r => hits.has(keyOf(r))).map(r => r.xref)])] }
        : format === 'pdf' ? undefined : selected;
    return { heroKey, heroXref, radius, head: focusHead(heroKey, radius, dd, dabt), keys };
}

export async function advanceViewer(chatId, viewer, { deadline, journal, key, outputKey, check, progress, owner,
    storage = db, readPages = readTreePages, inputBytes, now = Date.now }) {
    const format = viewer.format;
    const epub = format === 'epub';
    const cutoff = deadline - 1800;
    const noProgress = stage => limitError(format, 'step_time', `stage=${stage}`);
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
    const readBlocks = (kind, count, start, more) => viewerParts(storage, key, kind, count, check, start, more);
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
    const readGedcom = async function* (start = 0, more = () => true) {
        let seq = start;
        let size = 4;
        while (seq < viewer.lines && more()) {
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
        if (!seq && more()) throw new Error('Incomplete viewer GEDCOM');
    };
    const restoreGedcom = () => checkpoint('gedcom.restore', async () => {
        const parts = [];
        for await (const { content } of readGedcom()) parts.push(content);
        return parts.join('\n');
    });
    const loadModel = async () => JSON.parse((await load('viewer-model', viewer.model)).join(''));
    const inputText = limit => {
        if (!inputBytes?.length || inputBytes.length > limit) throw limitError(format, 'output_bytes');
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(inputBytes);
    };
    if (viewer.stage === 'publish-gedcom') {
        const bytes = new TextEncoder().encode(await restoreGedcom());
        if (bytes.length > cloudHtmlLimit) throw limitError(format, 'gedcom_units');
        return { viewer: { ...viewer, stage: viewer.model ? 'annotations' : 'model' }, intermediate: { bytes, name: (viewer.publicBase ?? fileBaseOf(viewer.publicHead)) + '.ged',
            type: 'text/plain', caption: viewer.publicHead } };
    }
    if (viewer.stage === 'select' || viewer.stage === 'model' && !viewer.selection) {
        const source = await snapshot();
        const input = await checkpoint('model.selection', () => selection(source, viewer.input, format, deadline - 1200));
        const privacy = viewer.postRelay && viewer.settings.hide ? exportPrivacy(flatRowsFrom(source, () => guardGedcom(deadline))) : null;
        const publicHead = privacy?.head(input.head, input.heroKey, input.heroXref) ?? input.head;
        const publicBase = epubBase(privacy?.key(input.heroKey, input.heroXref) ?? input.heroKey, input.radius);
        return { viewer: { ...viewer, stage: format === 'pdf' ? 'model' : 'gedcom', selection: await store('viewer-selection', JSON.stringify(input)),
            lines: 0, gedcomUnits: 0, ...(viewer.postRelay && { publicHead, publicBase }) } };
    }
    if (viewer.stage === 'gedcom') {
        const source = await snapshot();
        const input = JSON.parse((await load('viewer-selection', viewer.selection)).join(''));
        let units = viewer.gedcomUnits;
        const position = viewer.gedcomPosition ?? (viewer.lines === 0 ? { record: 0, line: 0 } : undefined);
        const result = await checkpoint('gedcom', () => appendExportRecords({ key, cursor: viewer.lines,
            records: focusedViewerGedcomRecords(chatId, input, viewer.settings, source, deadline - 500, format, undefined, position?.record),
            deadline, stage: 'export.viewer.gedcom', beforeWrite: check, owner, journal, maxLines: viewer.postRelay ? 8192 : 2048, position,
            writePart: async ({ seq, content }) => {
                units += content.length + 1;
                if (units > artifactLimit) throw limitError(format, 'gedcom_units');
                await write(key, 'viewer-gedcom', seq, [content]);
                return { rowsAffected: 1 };
            } }));
        const stage = result.done ? (viewer.postRelay ? 'publish-gedcom' : 'model') : 'gedcom';
        return { viewer: { ...viewer, stage, lines: result.cursor, gedcomUnits: units,
            gedcomPosition: result.done ? undefined : result.position } };
    }
    if (viewer.stage === 'model') {
        const source = await snapshot();
        const input = JSON.parse((await load('viewer-selection', viewer.selection)).join(''));
        const gedcom = format === 'pdf' ? undefined : await restoreGedcom();
        const batches = format !== 'pdf';
        const model = await checkpoint('model', async () => {
            const result = await prepareFocusedViewer(chatId, format, viewer.postRelay === 'epub' ? { ...input, epubMeta: true } : input,
                viewer.settings, source, deadline - 1200,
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
            const { base, fileBase, title, publicKey, radius, creators } = result;
            return { model, epubMeta: epub || viewer.postRelay === 'epub' ? JSON.stringify({ base, title,
                name: fileBase + '.epub', type: 'application/epub+zip', publicKey, radius, creators }) : undefined };
        });
        const next = { format, stage: 'render', lines: viewer.lines, model: await store('viewer-model', model.model),
            ...(model.epubMeta && { epubMeta: await store('viewer-epub-meta', model.epubMeta), epubTime: Date.now(), epubId: Math.random().toString(36).slice(2) }) };
        return { viewer: batches ? { ...viewer, ...next, stage: viewer.postRelay && !viewer.gedFile ? 'publish-gedcom' : 'annotations',
            annotationCursor: 0, annotationBlocks: 0, annotationUnits: 0 } : next };
    }
    if (viewer.stage === 'annotations') {
        const artifact = await loadModel(), source = await snapshot();
        const from = viewer.annotationCursor;
        const batch = await checkpoint('annotations', async () => {
            // Yield before the model's synchronous guard, leaving time to store the batch.
            const annotationCutoff = Math.min(deadline - (epub ? 1800 : 1500), Date.now() + 4800);
            const { people, entry } = await focusedViewerAnnotationSource(chatId, artifact, viewer.settings, source, deadline - 1500, undefined, format);
            // JSON.stringify places integer-like xrefs before other keys.
            const xrefs = Object.keys(Object.fromEntries(people.map(({ key }) => [key, null])));
            let cursor = from;
            const rows = [];
            let units = 0;
            while (cursor < xrefs.length && cursor - from < 256 && Date.now() < annotationCutoff && (!epub || units < 65536)) {
                const [xref, annotation] = entry(xrefs[cursor++]);
                const text = (cursor === 1 ? '' : ',') + JSON.stringify(xref) + ':' + JSON.stringify(annotation);
                rows.push(text);
                units += text.length;
            }
            if (cursor === from && cursor < xrefs.length) throw noProgress('annotations');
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
            : { format, stage: 'render', lines: viewer.lines, model: viewer.model, annotationBlocks,
                ...(viewer.epubMeta && { epubTime: viewer.epubTime, epubId: viewer.epubId, epubMeta: viewer.epubMeta }),
                ...(viewer.gedFile && { gedFile: viewer.gedFile, postRelay: viewer.postRelay }) } };
    }
    if (viewer.stage === 'render') {
        if (epub && viewer.annotationBlocks == null && !viewer.htmlFile) throw noProgress('outdated-render');
        if (epub) {
            const result = await checkpoint('render', streamEpub);
            if (result.renderCursor) return { viewer: { ...viewer, ...result } };
            return { viewer: { format, stage: 'pack', epubMeta: viewer.epubMeta, epubTime: viewer.epubTime, epubId: viewer.epubId, ...result } };
        }
        if (format === 'html' && viewer.annotationBlocks != null) {
            const artifact = await loadModel();
            const { size, cursor } = await checkpoint('render', () => streamHtml(artifact));
            if (cursor) return { viewer: { ...viewer, renderCursor: cursor } };
            await journal.checkpoint(`export.viewer.output.size bytes=${size} limitBytes=${cloudHtmlLimit}`);
            const result = document(artifact, size);
            if (viewer.postRelay === 'epub') result.continuation = { format: 'epub', stage: 'render', epubMeta: viewer.epubMeta,
                epubTime: viewer.epubTime, epubId: viewer.epubId };
            return result;
        }
        const artifact = await loadModel();
        if (format === 'html' && artifact.gedcom == null) artifact.gedcom = await restoreGedcom();
        const result = await checkpoint('render', () => renderFocusedViewer(format, artifact, deadline - 1200));
        return saveOutput(artifact, format === 'html' ? new TextEncoder().encode(result) : result);
    }
    if (epub && viewer.stage === 'pack') {
        if (!viewer.epub) throw noProgress('outdated-pack');
        const artifact = JSON.parse((await load('viewer-epub-meta', viewer.epubMeta)).join(''));
        const result = await checkpoint('pack', () => assembleEpub(artifact));
        if (result.packCursor) return { viewer: { ...viewer, ...result } };
        journal.step(`export.viewer.output.size bytes=${result.size} limitBytes=${artifactLimit}`);
        return document(artifact, result.size);
    }
    throw new Error('Unknown viewer export stage');

    function document(artifact, size) {
        return { document: { name: artifact.name, type: artifact.type, caption: artifact.title, size } };
    }

    async function blockWriter(partKey, kind, tailKind, start, limit, scope) {
        const buffer = new Uint8Array(viewerPartSize);
        const pending = [];
        let size = start, seq = Math.floor(size / viewerPartSize), used = size % viewerPartSize;
        if (used) {
            buffer.set(await readTail(partKey, tailKind, size, used));
        }
        const flush = async () => {
            await write(partKey, kind, seq, pending);
            if (!seq) journal.step(`export.viewer.${kind === 'viewer-deflate' || format === 'html' ? 'render' : 'pack'}.first-block`);
            seq += pending.length;
            pending.length = 0;
        };
        return { get size() { return size; }, get seq() { return seq; }, async emit(bytes) {
            size += bytes.length;
            if (size > limit) throw limitError(format, scope, `bytes=${size} limit=${limit}`);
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
        }, async save(done = false) {
            const tail = used && hexPart(buffer.subarray(0, used));
            if (done && tail) pending.push(tail);
            if (pending.length) await flush();
            if (!done && tail) await write(partKey, tailKind, size, [tail]);
        } };
    }

    function decodeHex(text, length) {
        if (text?.length !== 2 * length || /[^a-f0-9]/.test(text)) throw new Error('Incomplete viewer buffer');
        const bytes = new Uint8Array(length);
        for (let i = 0; i < length; i++) bytes[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
        return bytes;
    }

    async function readTail(key, kind, seq, length) {
        await check();
        const [part] = await storage.all(`SELECT content FROM ged_export_part WHERE job_key=:key AND kind=:kind AND seq=:seq`,
            { ':key': key, ':kind': kind, ':seq': seq });
        return decodeHex(part?.content, length);
    }

    function templates(artifact) {
        return viewerWithChart(undefined, artifact.base, artifact.heroXref, undefined,
            { chart: artifact.chart, inputs: artifact.inputs, split: true });
    }

    async function streamEpub() {
        if (now() >= cutoff) throw noProgress('render');
        const cursor = { stage: 'before', offset: 0, at: 0, size: 0, raw: 0, crc: 0xffffffff, used: 0, brackets: '', ...viewer.renderCursor };
        const sink = await blockWriter(key, 'viewer-deflate', 'viewer-deflate-tail', cursor.size, artifactLimit, 'output_bytes');
        const encoder = new TextEncoder(), buffer = new Uint8Array(epubSlice);
        if (cursor.used) buffer.set(await readTail(key, 'viewer-xhtml-tail', cursor.raw, cursor.used));
        const zip = async () => {
            if (!cursor.used) return;
            await sink.emit(deflate.deflatePart(buffer.subarray(0, cursor.used)));
            cursor.used = 0;
        };
        const emit = async bytes => {
            cursor.raw += bytes.length;
            if (cursor.raw > cloudHtmlLimit) throw limitError(format, 'xhtml_bytes', `bytes=${cursor.raw} limit=${cloudHtmlLimit}`);
            cursor.crc = zipCrc(bytes, cursor.crc);
            for (let from = 0; from < bytes.length;) {
                const take = Math.min(bytes.length - from, epubSlice - cursor.used);
                buffer.set(bytes.subarray(from, from + take), cursor.used);
                cursor.used += take;
                from += take;
                if (cursor.used === epubSlice) await zip();
            }
        };
        let rendered, worked = false;
        if (viewer.htmlFile && cursor.stage !== 'finish') {
            const html = inputText(cloudHtmlLimit);
            const tag = '<script id="tree-data" type="application/json">';
            const begin = html.indexOf(tag) + tag.length;
            const end = html.indexOf('</script>', begin);
            if (!html.startsWith('<!doctype html>') || !html.endsWith('</body></html>') || begin < tag.length
                || end <= begin || html[begin] !== '{' || html[end - 1] !== '}') throw new Error('Invalid relay HTML');
            rendered = { ...epubViewerSections(html.slice(0, begin), html.slice(end)), payload: html.slice(begin, end) };
        }
        const sections = async () => {
            if (!rendered) {
                const artifact = await loadModel();
                if (now() >= cutoff) return null;
                const { before, after, heroXref, fields } = templates(artifact);
                const tail = escapeViewerJson(JSON.stringify(fields)).slice(1, -1);
                rendered = { ...epubViewerSections(before, after), middle: '","heroXref":' + escapeViewerJson(JSON.stringify(heroXref)) + ',"annotations":{',
                    tail: tail ? '},' + tail + '}' : '}}' };
            }
            return rendered;
        };
        const section = async (name, suffix = '') => {
            const source = await sections();
            return source ? chunk(source[name] + suffix) : false;
        };
        const chunk = async text => {
            while (cursor.at < text.length) {
                if (now() >= cutoff) return false;
                const end = sliceEnd(text, cursor.at, 4096);
                let part = text.slice(cursor.at, end);
                if (cursor.stage !== 'before' && cursor.stage !== 'after') {
                    // CDATA terminators can straddle a chunk, a stored block, or a handoff.
                    part = cursor.brackets + part;
                    cursor.brackets = /\]{1,2}$/.exec(part)?.[0] ?? '';
                    part = part.slice(0, part.length - cursor.brackets.length).replaceAll(']]>', ']]]]><![CDATA[>');
                } else if (cursor.brackets) {
                    part = cursor.brackets + part;
                    cursor.brackets = '';
                }
                await emit(encoder.encode(part));
                cursor.at = end;
                worked = true;
            }
            cursor.at = 0;
            return true;
        };
        const move = stage => { cursor.stage = stage; cursor.offset = 0; };
        let done = false;
        render: while (now() < cutoff) {
            switch (cursor.stage) {
            case 'before':
                if (!await section('before', viewer.htmlFile ? '' : '{"gedcom":"')) break render;
                move(viewer.htmlFile ? 'payload' : 'gedcom');
                break;
            case 'payload':
                if (!await section('payload')) break render;
                move('after');
                break;
            case 'gedcom':
                for await (const { content, next } of readGedcom(cursor.offset, () => Date.now() < cutoff)) {
                    if (!await chunk((cursor.offset ? '\\n' : '') + escapeViewerJson(JSON.stringify(content).slice(1, -1)))) break render;
                    cursor.offset = next;
                }
                if (cursor.offset !== viewer.lines) break render;
                move('middle');
                break;
            case 'middle':
                if (!await section('middle')) break render;
                move('annotations');
                break;
            case 'annotations':
                for await (const block of readBlocks('viewer-annotation', viewer.annotationBlocks, cursor.offset, () => Date.now() < cutoff)) {
                    if (!await chunk(escapeViewerJson(block))) break render;
                    cursor.offset++;
                }
                if (cursor.offset !== viewer.annotationBlocks) break render;
                move('tail');
                break;
            case 'tail':
                if (!await section('tail')) break render;
                move('after');
                break;
            case 'after':
                if (!await section('after')) break render;
                move('finish');
                break;
            case 'finish':
                await zip();
                await sink.emit(deflateEnd);
                done = true;
                break render;
            default: throw new Error('Invalid EPUB render cursor');
            }
        }
        if (!done && !worked) throw noProgress('render');
        await sink.save(done);
        if (done) {
            journal.step(`export.viewer.render.stream blocks=${sink.seq} xhtmlBytes=${cursor.raw} deflateBytes=${sink.size}`);
            return { epub: { raw: cursor.raw, size: sink.size, crc: cursor.crc ^ 0xffffffff } };
        }
        if (cursor.used) await write(key, 'viewer-xhtml-tail', cursor.raw, [hexPart(buffer.subarray(0, cursor.used))]);
        cursor.size = sink.size;
        journal.step(`export.viewer.render.yield stage=${cursor.stage} cursor=${cursor.offset}:${cursor.at} bytes=${cursor.raw}`);
        return { renderCursor: cursor };
    }

    async function assembleEpub(artifact) {
        if (Date.now() >= cutoff) throw noProgress('pack');
        const { raw, size: packed, crc } = viewer.epub;
        const files = epubFiles(artifact.base, undefined, { heroKey: artifact.publicKey, radius: artifact.radius,
            creators: artifact.creators, now: new Date(viewer.epubTime), id: viewer.epubId });
        const entries = files.map(file => zipEntry(file));
        const name = new TextEncoder().encode('EPUB/' + artifact.base + '.xhtml');
        const { headers, directory, size } = zipLayout([...entries, { name, packed, size: raw, method: 8, crc }]);
        if (size > artifactLimit) throw limitError(format, 'output_bytes', `bytes=${size} limit=${artifactLimit}`);
        const count = Math.ceil(packed / viewerPartSize), from = viewer.packCursor?.offset ?? 0;
        let offset = from;
        const sink = await blockWriter(outputKey, 'bytes', 'viewer-zip-tail', viewer.packCursor?.size ?? 0, artifactLimit, 'output_bytes');
        if (Date.now() >= cutoff) throw noProgress('pack');
        if (!viewer.packCursor) {
            for (const [i, entry] of entries.entries()) { await sink.emit(headers[i]); await sink.emit(entry.data); }
            await sink.emit(headers.at(-1));
        }
        for await (const block of readBlocks('viewer-deflate', count, offset, () => Date.now() < cutoff)) {
            if (Date.now() >= cutoff) break;
            await sink.emit(decodeHex(block, Math.min(viewerPartSize, packed - offset * viewerPartSize)));
            offset++;
        }
        if (offset < count || Date.now() >= cutoff) {
            if (viewer.packCursor && offset === from) throw noProgress('pack');
            await sink.save();
            journal.step(`export.viewer.pack.yield cursor=${offset} bytes=${sink.size}`);
            return { packCursor: { offset, size: sink.size } };
        }
        await sink.emit(directory);
        if (sink.size !== size) throw new Error('Incomplete EPUB archive');
        await sink.save(true);
        return { size };
    }

    async function streamHtml(artifact) {
        const { before, after, heroXref, fields } = templates(artifact);
        const encoder = new TextEncoder();
        const resume = viewer.renderCursor;
        const sink = await blockWriter(outputKey, 'bytes', 'viewer-tail', resume?.size ?? 0, cloudHtmlLimit, 'output_bytes');
        const emit = async text => {
            for (let from = 0; from < text.length;) {
                const to = sliceEnd(text, from, blockSize);
                await sink.emit(encoder.encode(text.slice(from, to)));
                from = to;
            }
        };
        const middle = '","heroXref":' + escapeViewerJson(JSON.stringify(heroXref)) + ',"annotations":{';
        const fieldsJson = () => {
            const tail = escapeViewerJson(JSON.stringify(fields)).slice(1, -1);
            return tail ? '},' + tail + '}' : '}}';
        };
        if (viewer.gedFile) {
            const cursor = { stage: 'before', offset: 0, at: 0, ...resume };
            let worked = false;
            const chunk = async (text, quoted = false) => {
                while (cursor.at < text.length) {
                    if (now() >= cutoff) return false;
                    const end = sliceEnd(text, cursor.at, blockSize);
                    const piece = text.slice(cursor.at, end);
                    await sink.emit(encoder.encode(quoted ? escapeViewerJson(JSON.stringify(piece).slice(1, -1)) : piece));
                    cursor.at = end;
                    worked = true;
                }
                cursor.at = 0;
                return true;
            };
            let done = false;
            render: while (now() < cutoff) {
                switch (cursor.stage) {
                case 'before':
                    if (!await chunk(before + '{"gedcom":"')) break render;
                    cursor.stage = 'gedcom';
                    break;
                case 'gedcom': {
                    const text = inputText(cloudHtmlLimit);
                    if (!text.startsWith('0 HEAD\n') || !text.endsWith('\n0 TRLR')) throw new Error('Invalid relay GEDCOM');
                    if (!await chunk(text, true)) break render;
                    cursor.stage = 'middle';
                    break;
                }
                case 'middle':
                    if (!await chunk(middle)) break render;
                    cursor.stage = 'annotations';
                    break;
                case 'annotations':
                    for await (const block of readBlocks('viewer-annotation', viewer.annotationBlocks, cursor.offset, () => now() < cutoff)) {
                        if (!await chunk(escapeViewerJson(block))) break render;
                        cursor.offset++;
                    }
                    if (cursor.offset !== viewer.annotationBlocks) break render;
                    cursor.stage = 'after';
                    break;
                case 'after':
                    if (!await chunk(fieldsJson() + after)) break render;
                    done = true;
                    break render;
                default: throw new Error('Invalid relay HTML cursor');
                }
            }
            if (!done && !worked) throw noProgress('render');
            await sink.save(done);
            if (done) {
                journal.step(`export.viewer.render.stream blocks=${sink.seq}`);
                return { size: sink.size };
            }
            journal.step(`export.viewer.render.yield stage=${cursor.stage} cursor=${cursor.offset}:${cursor.at} bytes=${sink.size}`);
            return { cursor: { ...cursor, size: sink.size } };
        }
        const yieldAt = async (stage, offset) => {
            await sink.save();
            journal.step(`export.viewer.render.yield stage=${stage} cursor=${offset} bytes=${sink.size} blocks=${sink.seq}`);
            return { cursor: { stage, offset, size: sink.size } };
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
            await emit(middle);
        }
        let annotation = resume?.stage === 'annotations' ? resume.offset : 0;
        for await (const block of readBlocks('viewer-annotation', viewer.annotationBlocks, annotation)) {
            await emit(escapeViewerJson(block));
            annotation++;
            if (Date.now() >= cutoff && annotation < viewer.annotationBlocks) return yieldAt('annotations', annotation);
        }
        await emit(fieldsJson());
        await emit(after);
        await sink.save(true);
        journal.step(`export.viewer.render.stream blocks=${sink.seq}`);
        return { size: sink.size };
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
