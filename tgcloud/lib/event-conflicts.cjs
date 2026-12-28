'use strict';

const { eventDate, replyHeader } = require('./text.cjs');
const kindOf = row => row.fx ? 'f' : 'p';
const xrefOf = row => row.fx ?? row.xref;
const shown = row => eventDate(row.d, row.abt || row.mabt || 0);
const keysOf = row => [row.n + ' ' + row.d, row.n + ' ' + shown(row)];
const normalize = key => key.replace(/ \d{4}(?:[-._]\d{2}){0,2}[?=<>~]?$/, date => date.replace(/[._]/g, '-'));
const annualKey = row => `event:${kindOf(row)}:${encodeURIComponent(xrefOf(row))}:${row.d}`;

// The explicit selector separates a repair command from a literal name ending in ~xref.
function selector(row) {
    return `~${kindOf(row)}:${encodeURIComponent(xrefOf(row)).replace(/[!'()*~]/g, c => '%' + c.charCodeAt(0).toString(16))}`;
}
const label = row => `${row.n} ${selector(row)} ${row.d}`;
function explicit(rows, text) {
    const match = /^(.+) ~(p|f):([^\s]+) (\d{4}-\d{2}-\d{2})$/.exec(text);
    if (!match) return undefined;
    let xref;
    try { xref = decodeURIComponent(match[3]); } catch { return null; }
    const hits = rows.filter(row => row.n === match[1] && kindOf(row) === match[2] && xrefOf(row) === xref && row.d === match[4]);
    return hits.length === 1 ? hits[0] : null;
}

function matches(rows, key) {
    const dated = rows.filter(row => row.d);
    const exactKey = key.replace(/( \d{4})\.(\d{2})(?:\.(\d{2}))?(?=[?=<>~]?$)/, (_, y, m, d) => y + '_' + m + (d ? '_' + d : ''));
    const exact = dated.filter(row => keysOf(row).includes(exactKey));
    return [...new Map((exact.length ? exact : dated.filter(row => keysOf(row).some(value => normalize(value) === normalize(key))))
        .map(row => [kindOf(row) + ':' + xrefOf(row), row])).values()];
}

function replyCandidates(rows, text, bot) {
    const header = replyHeader(text, bot);
    if (!header) return [];
    const exact = explicit(rows, header);
    return exact === undefined ? matches(rows, header) : exact ? [exact] : [];
}

function report(rows) {
    const unique = new Map(rows.map(row => [kindOf(row) + ':' + xrefOf(row), row]));
    return 'Найдено несколько записей. Откройте нужную командой из списка и ответьте на её карточку исправленной строкой.\n'
        + [...unique.values()].sort((a, b) => String(xrefOf(a)).localeCompare(String(xrefOf(b))) || kindOf(a).localeCompare(kindOf(b)))
            .map(row => '/' + label(row)).join('\n');
}

function reportParts(text) {
    const parts = [];
    while (text.length > 3900) {
        const cut = text.lastIndexOf('\n', 3900) > 0 ? text.lastIndexOf('\n', 3900) : 3900;
        parts.push(text.slice(0, cut));
        text = text.slice(cut).trimStart();
    }
    if (text) parts.push(text);
    return parts;
}

function conflicts(rows) {
    const buckets = new Map(), results = new Set();
    for (const row of rows) for (const key of new Set(keysOf(row))) {
        const list = buckets.get(key) ?? [];
        list.push(row);
        buckets.set(key, list);
    }
    for (const list of buckets.values()) if (list.length > 1) for (const row of list) results.add(row);
    return [...results];
}

function keyTaken(rows, target, next) {
    const nextKeys = new Set(keysOf(next));
    return rows.some(row => row.d && (kindOf(row) !== kindOf(target) || xrefOf(row) !== xrefOf(target))
        && keysOf(row).some(key => nextKeys.has(key)));
}

async function reportStartup(db, allowed, send, log = console) {
    try {
        const rows = db.prepare(`SELECT chat,name AS n,birt_d AS d,birt_abt AS abt,xref,NULL AS fx FROM indi WHERE birt_d IS NOT NULL
            UNION ALL SELECT f.chat, coalesce(h.name,'Муж')||'+'||coalesce(w.name,'Жена'), f.marr_d,f.marr_abt,NULL,f.xref
            FROM fam f LEFT JOIN indi h ON h.chat=f.chat AND h.xref=f.husb
            LEFT JOIN indi w ON w.chat=f.chat AND w.xref=f.wife
            WHERE f.marr_d IS NOT NULL AND (h.name IS NOT NULL OR w.name IS NOT NULL)`).all();
        for (const [chat, records] of Map.groupBy(rows, row => row.chat)) {
            if (!await allowed(chat)) continue;
            const duplicates = conflicts(records);
            if (!duplicates.length) continue;
            try { for (const part of reportParts(report(duplicates))) await send(chat, part); }
            catch { log.warn('event conflicts: startup report not delivered', chat); }
        }
    } catch { log.warn('event conflicts: startup scan failed'); }
}

module.exports = { explicit, label, matches, replyCandidates, conflicts, report, reportParts, reportStartup, annualKey, keyTaken, keysOf };
