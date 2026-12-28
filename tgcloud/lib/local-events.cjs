const { personFromRow } = require('./export-data.cjs');
const { anniversaryFilter, anniversaryParams, weddingEvent } = require('./event-query.cjs');
const { keysOf } = require('./event-conflicts.cjs');
const { newStyleDate, oldStyleDate } = require('./religion.cjs');
const { eventListPrefix, isAnniversary } = require('./tree.cjs');

function* localEvents(db, { chat, mmdd, mode = 'manual', keys } = {}) {
    const dateFilter = col => !mmdd ? '' : keys ? ` AND ${col} IN (SELECT value FROM json_each(:dates))` : anniversaryFilter(col);
    const args = { ...(chat == null ? {} : { ':chat': chat }), ...(keys ? { ':dates': JSON.stringify(keys) } : mmdd ? anniversaryParams(mmdd) : {}) };
    const chatFilter = col => chat == null ? '' : ` AND ${col}=:chat`;
    const daily = mode === 'daily', bell = mode === 'bell';
    const people = daily ? 'chat,xref,name AS n,birt_d AS d,birt_h AS h,birt_m AS m,deat_d AS dd,birt_abt AS abt,deat_abt AS dabt'
        : 'xref,name,birt_d,birt_abt,birt_h,birt_m,deat_d,deat_abt'
            + (bell ? '' : ',src_h,src_m,deat_h,deat_m,dsrc_h,dsrc_m,sex,plac,deat_plac,note');
    for (const row of db.prepare(`SELECT ${people} FROM indi WHERE birt_d IS NOT NULL${chatFilter('chat')}${dateFilter('birt_d')} ORDER BY rowid`).iterate(args))
        yield daily ? row : bell ? { n: row.name, d: row.birt_d, abt: row.birt_abt, dd: row.deat_d || undefined, dabt: row.deat_abt,
            ...(row.birt_h == null ? {} : { h: row.birt_h, m: row.birt_m ?? 0 }) } : personFromRow(row);
    const join = daily ? 'JOIN' : 'LEFT JOIN';
    const fields = daily ? "f.chat,f.xref AS fx,h.name||'+'||w.name AS n,f.marr_d AS d,f.marr_abt AS mabt,f.div_d AS dd,f.div_abt AS dabt"
        : 'f.xref,f.marr_d AS marrD,f.marr_abt AS marrAbt,f.div_d AS divD,f.div_abt AS divAbt,h.name AS hn,w.name AS wn'
            + (bell ? '' : ',f.marr_plac AS marrPlac,f.div_plac AS divPlac,f.note');
    const seen = new Set();
    for (const row of db.prepare(`SELECT ${fields} FROM fam f ${join} indi h ON h.chat=f.chat AND h.xref=f.husb
        ${join} indi w ON w.chat=f.chat AND w.xref=f.wife WHERE f.marr_d IS NOT NULL${chatFilter('f.chat')}${dateFilter('f.marr_d')}
        ${daily ? "AND h.name<>'' AND w.name<>''" : ''} ORDER BY f.rowid`).iterate(args)) {
        if (daily) { yield row; continue; }
        const event = weddingEvent(row, row.hn, row.wn);
        if (!event) continue;
        if (mode === 'vk') event.partialWedding = !row.hn || !row.wn;
        else {
            const key = `${event.n} ${event.d}`;
            if (seen.has(key)) continue;
            seen.add(key);
        }
        yield event;
    }
}

function localAnniversaries(db, mmdd, { chat, mode, findConflicts = false } = {}) {
    const events = [];
    const dates = new Set();
    for (const event of localEvents(db, { chat, mmdd, mode })) if (isAnniversary(event, mmdd)) {
        events.push(event);
        if (findConflicts) dates.add(event.d);
    }
    const byChat = new Map();
    for (const event of events) if (findConflicts) {
        if (!byChat.has(event.chat)) byChat.set(event.chat, new Map());
        const counts = byChat.get(event.chat);
        for (const key of keysOf(event)) counts.set(key, 0);
    }
    // Exact event keys can only collide with the same stored date (raw key) or the
    // same converted date (display key). Include its calendar alias for qualifiers.
    if (dates.size) {
        for (const date of [...dates]) {
            dates.add(newStyleDate(date));
            dates.add(oldStyleDate(date));
        }
        for (const row of localEvents(db, { chat, mmdd, mode, keys: [...dates] })) {
            const counts = byChat.get(row.chat);
            if (!counts) continue;
            for (const key of new Set(keysOf(row))) if (counts.has(key)) counts.set(key, counts.get(key) + 1);
        }
    }
    return events.map(event => ({ event, shared: keysOf(event).some(key => byChat.get(event.chat)?.get(key) > 1) }));
}

function localBellText(db, chat, mmdd) {
    const prefix = eventListPrefix(mmdd);
    for (const row of localEvents(db, { chat, mode: 'bell' })) prefix.add(row);
    return prefix.text();
}

module.exports = { localAnniversaries, localBellText };
