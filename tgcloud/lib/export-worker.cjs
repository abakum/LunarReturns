'use strict';
const { parentPort } = require('node:worker_threads');
const { createExportData } = require('./export-data.cjs');
const { focusListKeys, focusListText, focusListMessage, focusSearch, prepareReplySearch } = require('./tree.cjs');
const { checkEpubLimit } = require('./epub.cjs');
const { createFlatAnnotationScope, datelessFocusList, datelessSearchLine, flatSearch, personSearchLines } = require('./flat.cjs');
const { findPersonSearch } = require('./text.cjs');
const { packToCsv, packTableRows } = require('./parse.cjs');

let job;
parentPort.on('message', async ({ op, input }) => {
    if (op === 'clear') { job = undefined; return; }
    if (op === 'open') {
        const { snapshot, head, heroKey, radius, heroXref, fullPack, manualCancel, filenameKey = heroKey } = input;
        job = { data: snapshot && createExportData(snapshot, input.publicExport), settings: snapshot?.settings, head, heroKey, radius, heroXref, filenameKey,
            keys: input.keys, fullPack, rawHtml: input.rawHtml,
            progress: manualCancel ? (phase, done, total) => parentPort.postMessage({ progress: { phase, done, total } }) : undefined };
        return parentPort.postMessage({ result: null });
    }
    const started = performance.now();
    parentPort.postMessage({ start: true });
    try {
        const { data, head, heroKey, radius, heroXref, settings, progress } = job;
        const getGed = () => job.ged ??= data.gedcomText(job.keys);
        const getChart = () => job.chart ??= data.exportChart(job.keys, head, heroKey, radius, settings.fynny, heroXref);
        let result;
        switch (op) {
        case 'wb_viewer_step': {
            const { DatabaseSync } = require('node:sqlite');
            const { runWbViewerStep } = await import('../../runtime/wb-chtml.mjs');
            const db = new DatabaseSync(input.file, { timeout: 1000 });
            try { result = await runWbViewerStep(db, input, stage => parentPort.postMessage({ stage })); }
            finally { db.close(); }
            break;
        }
        case 'local_focus_bell': {
            const { DatabaseSync } = require('node:sqlite');
            const { focusBell } = require('./local-focus.cjs');
            const db = new DatabaseSync(input.file, { readOnly: true });
            try {
                db.exec('PRAGMA busy_timeout=3000; BEGIN');
                result = focusBell(db, input.chat, input.key, input.radius, input.options);
            } finally { db.close(); }
            break;
        }
        case 'focus': {
            const sex = new Map(data.personsOf().map(r => [r.n + ' ' + r.d, r.sex ?? null]));
            job.keys = focusListKeys(data.pairsOf(), data.spousesOf(), heroKey, radius, k => sex.get(k) ?? null);
            progress?.('selection', job.keys.length, job.keys.length);
            result = data.chatFlatText(job.keys);
            break;
        }
        case 'flat': result = data.chatFlatText(job.fullPack ? null : job.keys); break;
        case 'export_flat': result = data.exportFlatText(job.fullPack ? null : job.keys); break;
        case 'branch': result = data.branchFlatText(input); break;
        case 'csv': result = packToCsv(input ? data.exportBranchText(input) : data.exportFlatText()); break;
        case 'xlsx': {
            const { tableXlsx } = require('./xlsx.cjs');
            const pack = input ? data.exportBranchText(input) : data.exportFlatText();
            progress?.('xlsx_table', 1, 1);
            const lines = pack.replace(/^\uFEFF/, '').split(/\r?\n/);
            result = tableXlsx(packTableRows(() => lines, undefined, { header: true }), progress);
            break;
        }
        case 'focus_keys': {
            const sex = new Map(data.personsOf().map(r => [r.n + ' ' + r.d, r.sex ?? null]));
            result = job.keys = focusListKeys(data.pairsOf(), data.spousesOf(), heroKey, radius, k => sex.get(k) ?? null);
            break;
        }
        case 'gedcom': {
            if (radius === 0) {
                job.keys = data.unlimitedGedcomSelection(heroXref, job.keys?.familyXref);
                if (!job.keys) { result = null; break; }
            }
            result = getGed();
            break;
        }
        case 'gedcom_slice': {
            const { cursor, deadline, maxLines = Infinity } = input;
            let seen = 0, count = 0, bytes = 0, done = true, block = [];
            const blocks = [];
            const flush = () => {
                if (!block.length) return;
                blocks.push({ end: cursor + count, text: block.join('\n') });
                block = [];
                bytes = 0;
            };
            outer: for (const record of data.gedcomRecords(job.keys)) {
                for (const line of record.split('\n')) {
                    if (Date.now() >= deadline || count >= maxLines) { done = false; break outer; }
                    if (seen++ < cursor) continue;
                    const size = Buffer.byteLength(line) + 1;
                    if (bytes + size > 65536) flush();
                    block.push(line);
                    bytes += size;
                    count++;
                }
            }
            flush();
            result = { blocks, skipped: Math.min(seen, cursor), done };
            break;
        }
        case 'public_head': result = data.publicHead(head, heroKey, heroXref); break;
        case 'filename_base': result = data.filenameBase(head, job.filenameKey, heroXref, radius ?? 1); break;
        case 'pdf': {
            const chart = await getChart();
            if (chart.error) throw chart.error;
            const pdf = chart.renderPdf();
            result = Uint8Array.from(pdf, c => c.charCodeAt(0));
            break;
        }
        case 'html': case 'epub': {
            const ged = getGed();
            progress?.('gedcom', ged.length, ged.length);
            checkEpubLimit(ged, op.toUpperCase());
            job.viewer ??= data.exportViewer(ged, heroKey, heroXref, radius, settings, await getChart(), progress, job.rawHtml, job.keys?.heroXref);
            result = job.viewer(op);
            break;
        }
        case 'parse_gedcom': result = require('./parse.cjs').parseGedcom(input); break;
        case 'parse_flat': result = require('./parse.cjs').parseTree(input); break;
        case 'flat_search': {
            if (!input.exact) { result = flatSearch(data.chatFlatText(), input); break; }
            const snapshot = data.flatRows();
            const ambiguous = [];
            const hit = findPersonSearch(snapshot[0], input.query, ambiguous);
            if (hit) {
                const line = hit.d == null ? datelessSearchLine(snapshot, hit.key) : '';
                result = { hit, hits: line ? [line] : [], line };
            } else result = { hit, hits: hit === false ? personSearchLines(snapshot, ambiguous.map(p => p.key))
                : flatSearch(data.chatFlatText(), input.query) };
            break;
        }
        case 'dateless_bell': {
            const snapshot = data.flatRows();
            const scope = createFlatAnnotationScope(snapshot, data.pairsOf(), data.spousesOf());
            const body = datelessFocusList(snapshot, scope, heroXref, radius, input.mmdd, settings.fynny);
            result = focusListMessage(head, body || '(в радиусе нет событий)');
            break;
        }
        case 'bell': {
            const persons = data.personsOf(), pairs = data.pairsOf(), spouses = data.spousesOf();
            const sex = new Map(persons.map(r => [r.n + ' ' + r.d, r.sex ?? null]));
            const sexOf = key => sex.get(key) ?? null;
            const keys = focusListKeys(pairs, spouses, heroKey, radius, sexOf, true);
            const list = focusListText([...persons, ...input.weddings], keys, heroKey, pairs, spouses, sexOf,
                input.byFull, input.mmdd, radius, settings.fynny);
            result = focusListMessage(head, list || '(в радиусе нет событий)');
            break;
        }
        case 'focus_search': {
            const plan = prepareReplySearch(input.query, settings.fynny);
            result = focusSearch(data.personsOf(), input.weddings, data.pairsOf(), data.spousesOf(),
                heroKey, plan.query, plan.chain, radius);
            break;
        }
        default: throw new Error('Unknown VK computation');
        }
        progress?.('complete', 1, 1);
        const binary = Array.isArray(result) ? result[1] : result;
        parentPort.postMessage({ result, ms: Math.round(performance.now() - started) }, binary instanceof Uint8Array ? [binary.buffer] : []);
    } catch (e) {
        parentPort.postMessage({ error: e.message, ...(op === 'wb_viewer_step' && { code: e.code, detail: e.detail }),
            ms: Math.round(performance.now() - started) });
    }
});
