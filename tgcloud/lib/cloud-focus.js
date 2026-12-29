import { db } from 'sdk';
import { recOfIndi, VIEW_AGE } from './bot.js';
import { gedcomBudget, guardGedcom, readTreePages } from './gedcom-job.js';
import { explicit, matches } from './event-conflicts.cjs';
import { weddingEvent } from './event-query.cjs';
import { familyEvent } from './event-time.cjs';
import { createFlatAnnotationScope, datelessSearchLine } from './flat.cjs';
import { newStyleDate, oldStyleDate } from './religion.cjs';
import { COMMAND_MAX_RADIUS, famsByGenerations, focusDepth, focusEventPrefix, focusListKeys, isExactEvent, normalizeFocusRadius } from './tree.cjs';
import { replyHeader, resolveReplyRecord } from './text.cjs';

const personFields = 'id xref name birtD birtAbt birtH birtM deatD deatAbt';
const personDetails = personFields + ' srcH srcM deatH deatM dsrcH dsrcM sex plac deatPlac note';
const familyFields = 'id xref marrD marrAbt divD divAbt';
const familyDetails = familyFields + ' marrPlac divPlac note';
const joins = ' LEFT JOIN indi h ON h.chat_id=fam.chat_id AND h.xref=fam.husb'
    + ' LEFT JOIN indi w ON w.chat_id=fam.chat_id AND w.xref=fam.wife';
const familyNames = ',h.name AS hn,w.name AS wn';
const marriageName = "COALESCE(NULLIF(h.name,''),'\u041c\u0443\u0436')||'+'||COALESCE(NULLIF(w.name,''),'\u0416\u0435\u043d\u0430')";
const personKey = "name||' '||birt_d";
const inJson = (column, param) => `${column} IN (SELECT value FROM json_each(:${param}))`;
const fromFamily = row => weddingEvent(row, row.hn, row.wn);

function selectFields(fields, qualifier = '') {
    return fields.split(' ').map(name => `${qualifier}${name.replace(/[A-Z]/g, c => '_' + c.toLowerCase())} AS ${name}`).join(',');
}

export async function eventAt(chatId, xref, kind) {
    const params = { ':chat': chatId, ':xref': xref };
    if (kind === 'family') {
        const row = await db.get(`SELECT ${selectFields(familyDetails, 'fam.')}${familyNames} FROM fam${joins}
            WHERE fam.chat_id=:chat AND fam.xref=:xref AND fam.marr_d IS NOT NULL`, params);
        return row ? fromFamily(row) : null;
    }
    const dateless = kind === 'dateless';
    const row = await db.get(`SELECT ${selectFields(dateless ? 'xref name' : personDetails)} FROM indi
        WHERE chat_id=:chat AND xref=:xref AND birt_d IS ${dateless ? '' : 'NOT '}NULL`, params);
    return !row ? null : dateless ? { n: row.name, xref, d: null } : recOfIndi(row);
}

// undefined means the panel has no explicit focus identity (legacy markup).
export async function eventForFocusCard(chatId, message, row, useStoredKey = false) {
    const buttons = (message.reply_markup?.inline_keyboard ?? []).flat();
    const refs = new Set(buttons.map(button =>
        /^foc:(?:det|mon):(.+)$/.exec(button.callback_data ?? '')?.[1]).filter(Boolean));
    const text = message.text ?? message.caption;
    if (!refs.size && row && (useStoredKey || buttons.some(b => b.callback_data?.startsWith('foc:export:')))) {
        const hits = (await addressedEvents(chatId, row.pkey)).filter(rec => `${rec.n} ${rec.d}` === row.pkey);
        if (message.document && !text && row.ts >= Date.now() - VIEW_AGE) return hits.length === 1 ? hits[0] : null;
        return resolveReplyRecord(hits, text, true, row);
    }
    if (!refs.size) return undefined;
    if (refs.size !== 1 || !row) return null;
    const [xref] = refs;
    const records = (await Promise.all(['person', 'family'].map(kind => eventAt(chatId, xref, kind)))).filter(Boolean);
    if (replyHeader(text, true)) return resolveReplyRecord(records, text, true, row);
    // A long jubilee can be a text file without a caption. The stored panel and
    // button still have to identify exactly one current record in this chat.
    if (message.document && !text && row.ts >= Date.now() - VIEW_AGE) {
        const hits = records.filter(rec => `${rec.n} ${rec.d}` === row.pkey);
        if (hits.length === 1) return hits[0];
    }
    return null;
}

export async function addressedEvents(chatId, target, { deadline = Date.now() + gedcomBudget, journal } = {}) {
    const match = /^(.+?)\s+(\d{4}(?:[-._]\d{2}){0,2})([?=<>~]?)$/.exec(target);
    if (!match) return [];
    const [, name, date, mark] = match;
    const iso = date.replace(/[._]/g, '-');
    const chosen = /^(.*) ~(p|f):([^\s]+)$/.exec(name);
    if (chosen && date === iso && iso.length === 10 && !mark) {
        let xref;
        try { xref = decodeURIComponent(chosen[3]); } catch { return []; }
        guardGedcom(deadline);
        const record = await eventAt(chatId, xref, chosen[2] === 'f' ? 'family' : 'person');
        const hit = record && explicit([record], target);
        return hit ? [hit] : [];
    }
    const precise = iso.length === 10;
    // A month or year can straddle a calendar boundary: let the canon check it.
    const dates = precise ? [...new Set([iso, oldStyleDate(iso)])] : null;
    const dateFilter = col => dates ? ` AND ${inJson(col, 'dates')}` : '';
    const params = { ':name': name, ...(dates && { ':dates': JSON.stringify(dates) }) };
    const options = { journal, stage: 'focus.address', params };
    const records = [];
    for await (const page of readTreePages(chatId, deadline, 'indi', personDetails, { ...options,
        filter: ' AND name=:name AND birt_d IS NOT NULL' + dateFilter('birt_d') })) {
        for (const row of page) records.push(recOfIndi(row));
    }
    if (name.includes('+')) for await (const page of readTreePages(chatId, deadline, 'fam', familyDetails, { ...options,
        joins, extra: familyNames, filter: ` AND ${marriageName}=:name AND fam.marr_d IS NOT NULL` + dateFilter('fam.marr_d') })) {
        for (const row of page) {
            const event = fromFamily(row);
            if (event) records.push(event);
        }
    }
    guardGedcom(deadline);
    if (precise || mark) return matches(records, `${name} ${date}${mark}`);
    return records.filter(r => r.d.startsWith(iso + '-') || newStyleDate(r.d).startsWith(iso + '-'));
}

async function readEdges(chatId, deadline, options) {
    const pairs = [];
    for await (const page of readTreePages(chatId, deadline, 'edges', 'id parent child', options))
        for (const { parent, child } of page) pairs.push([parent, child]);
    return pairs;
}

async function datedGraph(chatId, deadline, options, firstSex = false, includeSex = true) {
    const pairs = await readEdges(chatId, deadline, options);
    const sex = new Map(), spouses = [];
    if (includeSex) for await (const page of readTreePages(chatId, deadline, 'indi', 'id sex', { ...options,
        extra: `,${personKey} AS pkey`, filter: ' AND birt_d IS NOT NULL' })) {
        for (const { pkey, sex: value } of page) if (!firstSex || !sex.has(pkey)) sex.set(pkey, value || null);
    }
    for await (const page of readTreePages(chatId, deadline, 'fam', 'id', { ...options, joins,
        extra: ",h.name||' '||h.birt_d AS hk,w.name||' '||w.birt_d AS wk",
        filter: ' AND fam.husb<>fam.wife AND h.birt_d IS NOT NULL AND w.birt_d IS NOT NULL' })) {
        for (const { hk, wk } of page) spouses.push([hk, wk]);
    }
    return { pairs, spouses, sexOf: k => sex.get(k) ?? null };
}

export async function focusCardDepth(chatId, key, journal) {
    const deadline = Date.now() + 2300;
    const { pairs, spouses } = await datedGraph(chatId, deadline, { stage: 'focus.card', journal: journal && { checkpoint: journal.step } }, false, false);
    guardGedcom(deadline);
    const depth = focusDepth(pairs, spouses, key);
    guardGedcom(deadline);
    return depth;
}

export async function focusSelection(chatId, key, want, { deadline = Date.now() + gedcomBudget, journal, maxRadius = COMMAND_MAX_RADIUS } = {}) {
    const { pairs, spouses, sexOf } = await datedGraph(chatId, deadline, { journal, stage: 'focus.selection' });
    guardGedcom(deadline);
    const radius = normalizeFocusRadius(want, focusDepth(pairs, spouses, key, maxRadius), maxRadius);
    guardGedcom(deadline);
    const keys = focusListKeys(pairs, spouses, key, radius, sexOf);
    guardGedcom(deadline);
    return { radius, keys };
}

export async function familyFocusSelection(chatId, fx, want, { deadline = Date.now() + gedcomBudget, journal, maxRadius = 5 } = {}) {
    guardGedcom(deadline);
    const family = await db.get(`SELECT h.xref AS hx,w.xref AS wx,h.name||' '||h.birt_d AS hk,w.name||' '||w.birt_d AS wk
        FROM fam${joins} WHERE fam.chat_id=:chat AND fam.xref=:fx`, { ':chat': chatId, ':fx': fx });
    if (!family || family.hx == null && family.wx == null) return null;
    const { hx, wx, hk, wk } = family;
    const roots = [hx, wx].filter(x => x != null);
    const keys = [...new Set([hk, wk].filter(k => k != null))];
    if (!keys.length) return { radius: 1, heroXref: roots[0], xrefs: [...new Set(roots)] };

    const options = { journal, stage: 'focus.family' };
    const { pairs, spouses, sexOf } = await datedGraph(chatId, deadline, options);
    let depth = 1;
    for (const key of keys) {
        guardGedcom(deadline);
        depth = Math.max(depth, focusDepth(pairs, spouses, key, maxRadius));
    }
    const radius = normalizeFocusRadius(want, depth, maxRadius);
    const selected = new Set();
    for (const key of keys) {
        guardGedcom(deadline);
        for (const k of focusListKeys(pairs, spouses, key, radius, sexOf)) selected.add(k);
    }
    const xrefs = new Set(roots);
    for await (const page of readTreePages(chatId, deadline, 'indi', 'id xref', { ...options,
        filter: ` AND ${inJson(personKey, 'keys')}`, params: { ':keys': JSON.stringify([...selected]) } })) {
        for (const { xref } of page) xrefs.add(xref);
    }
    guardGedcom(deadline);
    return { radius, heroXref: hk != null ? hx : wk != null ? wx : roots[0], xrefs: [...xrefs] };
}

async function datelessGraph(chatId, deadline, options, key, expected) {
    guardGedcom(deadline);
    const details = await db.get(`SELECT ${selectFields(personDetails)} FROM indi
        WHERE chat_id=:chat AND xref=:key AND birt_d IS NULL`, { ':chat': chatId, ':key': key });
    if (!details || expected && JSON.stringify([key, details.id, details.name]) !== expected) return null;
    const { dd, dabt, plac, note } = recOfIndi(details);
    const person = { key, id: details.id, name: details.name, d: null, sex: details.sex,
        nameOnly: true, dd, dabt, plac, dp: details.deatPlac, note, dh: details.deatH ?? undefined, dm: details.deatM ?? undefined,
        dsrcH: details.dsrcH, dsrcM: details.dsrcM, srcH: details.srcH, srcM: details.srcM };
    const pairs = await readEdges(chatId, deadline, options);
    const people = [], byXref = new Map();
    for await (const page of readTreePages(chatId, deadline, 'indi', 'id xref name birtD sex', options)) {
        for (const { xref, name, birtD, sex } of page) {
            const p = xref === key ? person : { key: xref, name, d: birtD, sex };
            people.push(p);
            byXref.set(xref, p);
        }
    }
    const children = new Map();
    for await (const page of readTreePages(chatId, deadline, 'chil', 'id fam indi', options)) {
        for (const { fam, indi } of page) if (byXref.has(indi)) {
            if (!children.has(fam)) children.set(fam, []);
            children.get(fam).push(indi);
        }
    }
    const families = [];
    for await (const page of readTreePages(chatId, deadline, 'fam', 'id xref husb wife marrD', { ...options,
        extra: ",marr_plac IS NOT NULL AND marr_plac<>'' AS hasPlace" })) {
        for (const { id, xref, husb, wife, marrD, hasPlace } of page) families.push({ id, xref,
            hKey: byXref.has(husb) ? husb : null, wKey: byXref.has(wife) ? wife : null,
            children: children.get(xref) ?? [], marr: familyEvent(marrD, 0, hasPlace ? '_' : undefined) });
    }
    guardGedcom(deadline);
    const ordered = famsByGenerations(families, f => [f.hKey, f.wKey].filter(Boolean), f => f.children);
    guardGedcom(deadline);
    const label = datelessSearchLine([people, ordered], key);
    if (!label) return null;
    guardGedcom(deadline);
    return { person, label, families: ordered, byXref, ...createFlatAnnotationScope([people, ordered], pairs, []) };
}

export async function focusBell(chatId, key, want, { mmdd, chain, maxRadius = 5, firstSex = false, heading = { key },
    dateless, deadline = Date.now() + gedcomBudget, journal } = {}) {
    const started = Date.now(), options = { journal, stage: 'focus.bell' };
    const scope = dateless ? await datelessGraph(chatId, deadline, options, key, dateless.expected)
        : await datedGraph(chatId, deadline, options, firstSex);
    if (!scope) return null;
    const { pairs, spouses, sexOf, person, label } = scope;
    guardGedcom(deadline);
    const depth = dateless ? scope.depthOf(key) : Math.max(1, focusDepth(pairs, spouses, key, maxRadius));
    const radius = normalizeFocusRadius(want, depth, maxRadius);
    guardGedcom(deadline);
    const keys = new Set(focusListKeys(pairs, spouses, key, radius, sexOf, true));
    guardGedcom(deadline);
    const head = dateless && heading.prefix != null
        ? heading.prefix + '\n' + (label.length > 3000 ? label.slice(0, 2999) + '\u2026' : label)
            + (heading.rangeLabels ? heading.rangeLabels[radius] ?? '' : '\n\n' + radius + ' ' + person.name)
        : radius + ' ' + heading.key + (heading.tail ?? '');
    const prefix = focusEventPrefix(keys, key, pairs, spouses, sexOf, mmdd, radius, chain, 4000 - head.length - 1,
        dateless && (r => r.xref));
    const graphMs = Date.now() - started, scanStarted = Date.now();
    let read = 0, hasEvents = false;
    const add = event => {
        if (!isExactEvent(event) || !prefix.contains(event)) return;
        hasEvents = true;
        prefix.add(event);
    };
    const params = { ':keys': JSON.stringify([...keys]) };
    if (!dateless) params[':names'] = JSON.stringify([...new Set([...keys].map(k => k.slice(0, -11)))]);
    const candidate = (name, date) => `(${inJson(`${name}||' '||${date}`, 'keys')}
        OR ${inJson(`substr(${name},1,instr(${name},'+')-1)`, 'names')})`;
    for await (const page of readTreePages(chatId, deadline, 'indi', personFields, { ...options, params,
        filter: ' AND birt_d IS NOT NULL AND ' + (dateless ? inJson('xref', 'keys') : candidate('name', 'birt_d')) })) {
        for (const row of page) {
            read++;
            const event = recOfIndi(row);
            if (dateless) event.m = row.birtM ?? undefined;
            add(event);
        }
    }
    if (dateless) {
        const { families, byXref } = scope;
        const focused = f => keys.has(f.hKey) && keys.has(f.wKey);
        const signature = f => `${byXref.get(f.hKey).name}+${byXref.get(f.wKey).name} ${f.marr.d}`;
        const wanted = new Set();
        for (const f of families) if (f.marr?.d && focused(f)) wanted.add(signature(f));
        const ids = [];
        // Even an out-of-focus or approximate first wedding reserves its signature.
        for (const f of families) if (wanted.size && f.marr?.d && f.hKey != null && f.wKey != null
            && wanted.delete(signature(f)) && focused(f)) ids.push(f.id);
        for (let start = 0; start < ids.length; start += 256) {
            const batch = ids.slice(start, start + 256), byId = new Map();
            for await (const page of readTreePages(chatId, deadline, 'fam', familyFields + ' husb wife', { ...options,
                filter: ` AND ${inJson('id', 'ids')}`, params: { ':ids': JSON.stringify(batch) }, pageRows: 256 })) {
                for (const row of page) byId.set(row.id, row);
            }
            for (const id of batch) {
                const row = byId.get(id);
                if (!row) continue;
                read++;
                add({ n: `${byXref.get(row.husb).name}+${byXref.get(row.wife).name}`, d: row.marrD, mabt: row.marrAbt,
                    dd: row.divD, dabt: row.divAbt, members: [row.husb, row.wife] });
            }
        }
    } else {
        const seen = new Set();
        for await (const page of readTreePages(chatId, deadline, 'fam', familyFields, { ...options, joins, extra: familyNames, params,
            filter: ' AND fam.marr_d IS NOT NULL AND ' + candidate(marriageName, 'fam.marr_d') })) {
            for (const row of page) {
                read++;
                const event = fromFamily(row);
                if (!event || !prefix.contains(event)) continue;
                const signature = `${event.n} ${event.d}`;
                if (seen.has(signature)) continue;
                seen.add(signature);
                add(event);
            }
        }
    }
    guardGedcom(deadline);
    const timing = { graphMs, scanMs: Date.now() - scanStarted, read, retained: prefix.size };
    journal?.step(`focus.bell graphMs=${graphMs} scanMs=${timing.scanMs} read=${read} retained=${timing.retained}`);
    return { radius, depth, head, body: prefix.text(), person, label, hasEvents, timing };
}
