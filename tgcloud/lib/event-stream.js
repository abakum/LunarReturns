import { recOfIndi, weddingEvent } from './bot.js';
import { readTreePages } from './gedcom-job.js';
import { eventListLine, eventSortKey, isAnniversary, isExactEvent } from './tree.cjs';
import { OLD_STYLE_END } from './religion.cjs';

async function scanEvents(chatId, deadline, options, visit, mmdd) {
    const bell = options.stage === 'export.bell';
    // SQL can reject modern non-matches, but the calendar canon handles stored Julian dates.
    const dateFilter = column => mmdd ? ` AND (${column}<=:oldStyleEnd OR substr(${column},6,5)=:mmdd)` : '';
    const params = mmdd ? { ':oldStyleEnd': OLD_STYLE_END, ':mmdd': mmdd } : {};
    const people = 'id xref name birtD birtAbt birtH birtM deatD deatAbt'
        + (bell ? '' : ' srcH srcM deatH deatM dsrcH dsrcM sex plac deatPlac note');
    let count = 0;
    for await (const page of readTreePages(chatId, deadline, 'indi', people, { ...options,
        filter: ' AND birt_d IS NOT NULL' + dateFilter('birt_d'), params })) {
        for (const row of page) { count++; visit(recOfIndi(row)); }
    }
    const keys = new Set();
    const families = 'id xref marrD marrAbt divD divAbt' + (bell ? '' : ' marrPlac divPlac note');
    for await (const page of readTreePages(chatId, deadline, 'fam', families, { ...options,
        joins: ' LEFT JOIN indi h ON h.chat_id=fam.chat_id AND h.xref=fam.husb LEFT JOIN indi w ON w.chat_id=fam.chat_id AND w.xref=fam.wife',
        extra: ',h.name AS husbandName,w.name AS wifeName', filter: ' AND fam.marr_d IS NOT NULL' + dateFilter('fam.marr_d'), params })) {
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

export const scanAnniversaries = (chatId, deadline, mmdd, visit, options) => scanEvents(chatId, deadline,
    { stage: 'today', ...options }, event => { if (isAnniversary(event, mmdd)) visit(event); }, mmdd);

export async function streamBell(chatId, deadline, mmdd, journal, budget = 4000) {
    const keyOf = eventSortKey(false, mmdd);
    const prefix = [];
    let length = 0;
    const started = Date.now();
    const candidates = await scanEvents(chatId, deadline, { stage: 'export.bell', journal }, event => {
        if (!isExactEvent(event)) return;
        const key = keyOf(event);
        if (length > budget && key >= prefix.at(-1).key) return;
        const text = eventListLine(event).slice(0, budget + 1);
        let low = 0, high = prefix.length;
        // Insert after ties, matching the stable sort of the accumulated list.
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (prefix[mid].key <= key) low = mid + 1;
            else high = mid;
        }
        prefix.splice(low, 0, { key, text });
        length += text.length + 1;
        // Keep the first overflow event so the caller's whole-line truncation still applies.
        while (length - prefix.at(-1).text.length - 1 > budget) length -= prefix.pop().text.length + 1;
    });
    journal.step(`export.bell.scan candidates=${candidates} retained=${prefix.length} ms=${Date.now() - started}`);
    return prefix.map(row => row.text).join('\n');
}
