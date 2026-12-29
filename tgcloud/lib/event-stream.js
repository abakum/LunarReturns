import { recOfIndi } from './bot.js';
import { readTreePages } from './gedcom-job.js';
import { eventListPrefix, isAnniversary } from './tree.cjs';
import { anniversaryFilter, anniversaryParams, weddingEvent } from './event-query.cjs';

function eventPages(chatId, deadline, table, options, mmdd) {
    const bell = options.stage === 'export.bell';
    const dateFilter = column => mmdd ? anniversaryFilter(column) : '';
    const params = mmdd ? anniversaryParams(mmdd) : {};
    const people = 'id xref name birtD birtAbt birtH birtM deatD deatAbt'
        + (bell ? '' : ' srcH srcM deatH deatM dsrcH dsrcM sex plac deatPlac note');
    if (table === 'indi') return readTreePages(chatId, deadline, table, people, { ...options,
        filter: ' AND birt_d IS NOT NULL' + dateFilter('birt_d'), params });
    const families = 'id xref marrD marrAbt divD divAbt' + (bell ? '' : ' marrPlac divPlac note');
    return readTreePages(chatId, deadline, table, families, { ...options,
        joins: ' LEFT JOIN indi h ON h.chat_id=fam.chat_id AND h.xref=fam.husb LEFT JOIN indi w ON w.chat_id=fam.chat_id AND w.xref=fam.wife',
        extra: ',h.name AS husbandName,w.name AS wifeName', filter: ' AND fam.marr_d IS NOT NULL' + dateFilter('fam.marr_d'), params });
}

async function scanEvents(chatId, deadline, options, visit) {
    let count = 0;
    for await (const page of eventPages(chatId, deadline, 'indi', options)) {
        for (const row of page) { count++; visit(recOfIndi(row)); }
    }
    const keys = new Set();
    for await (const page of eventPages(chatId, deadline, 'fam', options)) {
        for (const row of page) {
            const event = weddingEvent(row, row.husbandName, row.wifeName);
            if (!event) continue;
            // Deduplicate before filtering: an approximate first wedding masks an identical later row.
            const key = event.n + ' ' + event.d;
            if (keys.has(key)) continue;
            keys.add(key);
            count++;
            visit(event);
        }
    }
    return count;
}

export async function readAnniversaryPage(chatId, deadline, table, mmdd, options) {
    let info;
    for await (const page of eventPages(chatId, deadline, table, { stage: 'today', ...options, onPage: data => { info = data; } }, mmdd)) {
        const events = [];
        for (const row of page) {
            const event = table === 'indi' ? recOfIndi(row) : weddingEvent(row, row.husbandName, row.wifeName);
            if (!event) continue;
            const exact = isAnniversary(event, mmdd);
            // Earlier approximate marriages reserve the same key as a later exact duplicate.
            if (exact || table === 'fam' && isAnniversary({ ...event, mabt: 0 }, mmdd)) events.push({ id: row.id, event, exact });
        }
        return { ...info, events };
    }
}

export async function streamBell(chatId, deadline, mmdd, journal, budget = 4000, beforePage) {
    const prefix = eventListPrefix(mmdd, budget);
    const started = Date.now();
    const candidates = await scanEvents(chatId, deadline, { stage: 'export.bell', journal, beforePage }, prefix.add);
    journal.step(`export.bell.scan candidates=${candidates} retained=${prefix.size} ms=${Date.now() - started}`);
    return prefix.text();
}
