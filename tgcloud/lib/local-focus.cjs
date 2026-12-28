const { explicit, matches } = require('./event-conflicts.cjs');
const { newStyleDate, oldStyleDate } = require('./religion.cjs');
const { personFromRow } = require('./export-data.cjs');
const { weddingEvent } = require('./event-query.cjs');
const { familyEvent } = require('./event-time.cjs');
const { createFlatAnnotationScope, datelessSearchLine } = require('./flat.cjs');
const { famsByGenerations, focusEventPrefix, focusDepth, focusListKeys, isExactEvent, normalizeFocusRadius } = require('./tree.cjs');

const familyJoin = 'FROM fam f LEFT JOIN indi h ON h.chat=f.chat AND h.xref=f.husb LEFT JOIN indi w ON w.chat=f.chat AND w.xref=f.wife';
const marriageName = "COALESCE(NULLIF(h.name,''),'Муж')||'+'||COALESCE(NULLIF(w.name,''),'Жена')";
const familyFields = 'f.xref,f.marr_d AS marrD,f.marr_abt AS marrAbt,f.div_d AS divD,f.div_abt AS divAbt,h.name AS hn,w.name AS wn';

function addressedEvents(db, chat, target) {
    const match = /^(.+?)\s+(\d{4}(?:[-._]\d{2}){0,2})([?=<>~]?)$/.exec(target);
    if (!match) return [];
    const [, name, date, mark] = match;
    const iso = date.replace(/[._]/g, '-');
    // Month/year precision can straddle a calendar boundary. Let the canon check it.
    const dates = iso.length === 10 ? [...new Set([iso, oldStyleDate(iso)])] : null;
    const filter = col => dates ? ` AND ${col} IN (SELECT value FROM json_each(:dates))` : '';
    const chosen = /^(.*) ~(p|f):([^\s]+)$/.exec(name);
    if (chosen && date === iso && iso.length === 10 && !mark) {
        let xref;
        try { xref = decodeURIComponent(chosen[3]); } catch { return []; }
        const record = eventAt(db, chat, xref, chosen[2] === 'f' ? 'family' : 'person');
        const hit = record && explicit([record], target);
        return hit ? [hit] : [];
    }
    const params = { ':chat': chat, ':name': name, ...(dates && { ':dates': JSON.stringify(dates) }) };
    const records = [...db.prepare(`SELECT * FROM indi WHERE chat=:chat AND name=:name AND birt_d IS NOT NULL${filter('birt_d')} ORDER BY rowid`).iterate(params)]
        .map(personFromRow);
    if (name.includes('+')) for (const row of db.prepare(`SELECT ${familyFields},f.marr_plac AS marrPlac,f.div_plac AS divPlac,f.note
        ${familyJoin} WHERE f.chat=:chat AND f.marr_d IS NOT NULL AND ${marriageName}=:name${filter('f.marr_d')} ORDER BY f.rowid`).iterate(params)) {
        const event = weddingEvent(row, row.hn, row.wn);
        if (event) records.push(event);
    }
    const exact = matches(records, `${name} ${date}${mark}`);
    if (iso.length === 10 || mark) return exact;
    return records.filter(r => r.d.startsWith(iso + '-') || newStyleDate(r.d).startsWith(iso + '-'));
}

function eventAt(db, chat, xref, kind) {
    const args = [chat, xref];
    if (kind !== 'family') {
        const row = db.prepare('SELECT * FROM indi WHERE chat=? AND xref=?').get(...args);
        if (!row) return null;
        if (kind === 'dateless') return row.birt_d == null ? { n: row.name, xref, d: null } : null;
        return row.birt_d != null ? personFromRow(row) : null;
    }
    const row = db.prepare(`SELECT ${familyFields},f.marr_plac AS marrPlac,f.div_plac AS divPlac,f.note
        ${familyJoin} WHERE f.chat=? AND f.xref=?`).get(...args);
    return row && weddingEvent(row, row.hn, row.wn);
}

function familyFocusSelection(db, chat, fx, radius) {
    const graph = db.prepare('SELECT p,c FROM links WHERE chat=? ORDER BY id').all(chat).map(r => [r.p, r.c]);
    const people = db.prepare('SELECT xref,name,birt_d,sex FROM indi WHERE chat=? ORDER BY rowid').all(chat);
    const byXref = new Map(people.map(r => [r.xref, r]));
    const keyOf = r => `${r.name} ${r.birt_d}`;
    const sex = new Map(people.filter(r => r.birt_d != null).map(r => [keyOf(r), r.sex]));
    const families = db.prepare('SELECT xref,husb,wife FROM fam WHERE chat=? ORDER BY rowid').iterate(chat);
    const spouses = [];
    let roots = [];
    for (const f of families) {
        const pair = [...new Set([f.husb, f.wife])].map(x => byXref.get(x)).filter(Boolean);
        if (f.xref === fx) roots = pair;
        if (pair.length === 2 && pair.every(r => r.birt_d != null)) spouses.push(pair.map(keyOf));
    }
    if (!roots.length) return null;
    const max = Math.max(1, ...roots.filter(r => r.birt_d != null).map(r => focusDepth(graph, spouses, keyOf(r), radius)));
    const range = normalizeFocusRadius(radius, max);
    const selected = new Set(roots.filter(r => r.birt_d != null).flatMap(r =>
        focusListKeys(graph, spouses, keyOf(r), range, k => sex.get(k) ?? null)));
    const [hero] = roots.filter(r => r.birt_d != null).concat(roots);
    return { radius: range, heroXref: hero.xref,
        xrefs: [...new Set([...roots.map(r => r.xref), ...people.filter(r => selected.has(keyOf(r))).map(r => r.xref)])] };
}

function focusBell(db, chat, key, want, { mmdd, chain, maxRadius, firstSex = false, heading, dateless } = {}) {
    const started = Date.now(), args = { ':chat': chat };
    const pairs = [...db.prepare('SELECT p,c FROM links WHERE chat=:chat ORDER BY id').iterate(args)].map(r => [r.p, r.c]);
    let spouses, sexOf, depth, keys, scope, person, label, order;
    if (dateless) {
        const people = [...db.prepare('SELECT rowid AS id,xref AS key,name,birt_d AS d,sex FROM indi WHERE chat=:chat ORDER BY rowid').iterate(args)];
        person = people.find(p => p.key === key && p.d == null);
        if (!person || dateless.expected && JSON.stringify([key, person.id, person.name]) !== dateless.expected) return null;
        const details = db.prepare('SELECT * FROM indi WHERE chat=:chat AND xref=:key').get({ ...args, ':key': key });
        const r = personFromRow(details);
        Object.assign(person, { nameOnly: true, dd: details.deat_d ?? undefined, dabt: r.dabt, plac: r.plac, dp: details.deat_plac,
            note: r.note, dh: details.deat_h ?? undefined, dm: details.deat_m ?? undefined,
            dsrcH: details.dsrc_h, dsrcM: details.dsrc_m, srcH: r.srcH, srcM: r.srcM });
        const known = new Set(people.map(p => p.key));
        const children = new Map();
        for (const { fam, indi } of db.prepare('SELECT fam,indi FROM chil WHERE chat=:chat ORDER BY rowid').iterate(args)) {
            if (!known.has(indi)) continue;
            if (!children.has(fam)) children.set(fam, []);
            children.get(fam).push(indi);
        }
        const families = [...db.prepare(`SELECT xref,husb,wife,marr_d,marr_plac IS NOT NULL AND marr_plac<>'' AS has_place
            FROM fam WHERE chat=:chat ORDER BY rowid`).iterate(args)]
            .map(f => ({ xref: f.xref, hKey: known.has(f.husb) ? f.husb : null, wKey: known.has(f.wife) ? f.wife : null,
                children: children.get(f.xref) ?? [], marr: familyEvent(f.marr_d, 0, f.has_place ? '_' : undefined) }));
        const ordered = famsByGenerations(families, f => [f.hKey, f.wKey].filter(Boolean), f => f.children);
        order = ordered.map(f => f.xref);
        scope = createFlatAnnotationScope([people, ordered], pairs, []);
        spouses = scope.spouses;
        sexOf = scope.sexOf;
        depth = scope.depthOf(key);
        label = datelessSearchLine([people, ordered], key);
        if (!label) return null;
    } else {
        const sex = new Map();
        for (const p of db.prepare('SELECT name,birt_d,sex FROM indi WHERE chat=:chat AND birt_d IS NOT NULL ORDER BY rowid').iterate(args)) {
            const k = `${p.name} ${p.birt_d}`;
            if (!firstSex || !sex.has(k)) sex.set(k, p.sex || null);
        }
        sexOf = k => sex.get(k) ?? null;
        spouses = [...db.prepare(`SELECT h.name||' '||h.birt_d AS h,w.name||' '||w.birt_d AS w
            ${familyJoin} WHERE f.chat=:chat AND f.husb<>f.wife AND h.birt_d IS NOT NULL AND w.birt_d IS NOT NULL ORDER BY f.rowid`)
            .iterate(args)].map(({ h, w }) => [h, w]);
        depth = Math.max(1, focusDepth(pairs, spouses, key, maxRadius));
    }
    const radius = normalizeFocusRadius(want, depth, maxRadius);
    keys = scope ? scope.keysOf(key, radius, true) : focusListKeys(pairs, spouses, key, radius, sexOf, true);
    const title = heading.prefix != null
        ? heading.prefix + '\n' + (label.length > 3000 ? label.slice(0, 2999) + '…' : label)
            + (heading.rangeLabels ? heading.rangeLabels[radius] ?? '' : '\n\n' + radius + ' ' + person.name)
        : radius + ' ' + heading.key + (heading.tail ?? '');
    const prefix = focusEventPrefix(keys, key, scope?.pairs ?? pairs, spouses, sexOf, mmdd, radius, chain,
        4000 - title.length - 1, scope && (r => r.xref));
    const data = JSON.stringify([...keys]);
    const names = JSON.stringify([...new Set([...keys].map(k => k.slice(0, -11)))]);
    const graphMs = Date.now() - started, scanStarted = Date.now();
    let read = 0, hasEvents = false;
    const add = event => {
        if (!isExactEvent(event) || !prefix.contains(event)) return;
        hasEvents = true;
        prefix.add(event);
    };
    const keyFilter = scope ? 'xref IN (SELECT value FROM json_each(:keys))'
        : "(name||' '||birt_d IN (SELECT value FROM json_each(:keys)) OR substr(name,1,instr(name,'+')-1) IN (SELECT value FROM json_each(:names)))";
    for (const row of db.prepare(`SELECT xref,name,birt_d,birt_abt,birt_h,birt_m,deat_d,deat_abt
        FROM indi WHERE chat=:chat AND birt_d IS NOT NULL AND ${keyFilter} ORDER BY rowid`)
        .iterate({ ...args, ':keys': data, ...(!scope && { ':names': names }) })) {
        read++;
        const event = personFromRow(row);
        if (scope) { event.m = row.birt_m ?? undefined; event.dd = row.deat_d ?? undefined; }
        add(event);
    }
    // An earlier duplicate outside xref focus can still suppress a matching wedding.
    const wanted = scope ? `WITH wanted AS (SELECT DISTINCT h.name||'+'||w.name AS name,f.marr_d AS d ${familyJoin}
        WHERE f.chat=:chat AND f.marr_d IS NOT NULL AND f.husb IN (SELECT value FROM json_each(:keys))
        AND f.wife IN (SELECT value FROM json_each(:keys)))` : '';
    const familyFilter = scope ? ''
        : `AND (${marriageName}||' '||f.marr_d IN (SELECT value FROM json_each(:keys))
            OR substr(${marriageName},1,instr(${marriageName},'+')-1) IN (SELECT value FROM json_each(:names)))`;
    const familyRows = db.prepare(`${wanted} SELECT ${familyFields},f.husb,f.wife ${familyJoin}
        ${scope ? "JOIN wanted ON wanted.name=h.name||'+'||w.name AND wanted.d=f.marr_d JOIN json_each(:order) AS ord ON ord.value=f.xref" : ''}
        WHERE f.chat=:chat AND f.marr_d IS NOT NULL ${familyFilter} ORDER BY ${scope ? 'ord.key' : 'f.rowid'}`)
        .iterate({ ...args, ':keys': data, ...(scope ? { ':order': JSON.stringify(order) } : { ':names': names }) });
    const seen = new Set();
    for (const row of familyRows) {
        read++;
        if (scope && (row.hn == null || row.wn == null)) continue;
        const event = scope ? { n: `${row.hn}+${row.wn}`, d: row.marrD, mabt: row.marrAbt,
            dd: row.divD, dabt: row.divAbt, members: [row.husb, row.wife] } : weddingEvent(row, row.hn, row.wn);
        if (!event) continue;
        const signature = `${event.n} ${event.d}`;
        if (seen.has(signature)) continue;
        seen.add(signature);
        add(event);
    }
    return { radius, depth, head: title, body: prefix.text(), person, label, hasEvents,
        timing: { graphMs, scanMs: Date.now() - scanStarted, read, retained: prefix.size } };
}

module.exports = { addressedEvents, eventAt, focusBell, familyFocusSelection };
