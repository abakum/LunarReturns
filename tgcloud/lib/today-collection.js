import { db } from 'sdk';
import { readAnniversaryPage } from './event-stream.js';
import { guardGedcom } from './gedcom-job.js';
import { jubileeText } from './text.js';

// Store only matching events (and empty entries for earlier approximate weddings).
// Order and delivery policies are chosen independently by each caller.
export async function collectTodayPage(chatId, now, table, cursor, { key, owner, expires, deadline, journal, tracePage }) {
    const { after, size, done, events } = await readAnniversaryPage(chatId, deadline, table, now.toISOString().slice(5, 10), {
        stage: 'today', journal, tracePage, cursor: cursor.after, pageRows: cursor.size, pageNumber: cursor.number,
    });
    if (journal) await journal.checkpoint(`today.stage table=${table} candidates=${events.length}`);
    let batch = [], bytes = 0, processed;
    const flush = async () => {
        if (!batch.length) return;
        guardGedcom(deadline);
        await db.run(`INSERT INTO ged_export_part (job_key,kind,seq,content,expires)
            SELECT :key,:kind,json_extract(e.value,'$.seq'),e.value,:expires FROM json_each(:batch) e WHERE (${owner.sql})
            ${table === 'fam' ? `AND NOT EXISTS (SELECT 1 FROM ged_export_part p WHERE p.job_key=:key AND p.kind=:kind
                AND json_extract(p.content,'$.dedup')=json_extract(e.value,'$.dedup'))` : ''}
            ON CONFLICT(job_key,kind,seq) DO NOTHING`, { ...owner.args, ':key': key, ':kind': table,
            ':expires': expires, ':batch': '[' + batch.join(',') + ']' });
        batch = [];
        bytes = 0;
    };
    const seen = new Set(), encoder = new TextEncoder();
    for (const { id, event, exact } of events) {
        if (processed !== undefined && Date.now() >= deadline - 1500) {
            await flush();
            return { after: processed, size, number: (cursor.number ?? 1) + 1, done: false };
        }
        processed = id;
        const dedup = table === 'fam' ? `${event.n} ${event.d}` : undefined;
        if (dedup && seen.has(dedup)) continue;
        if (dedup) seen.add(dedup);
        const part = JSON.stringify({ seq: id, dedup, part: event.fx ? 'w:' + event.fx : 'p:' + event.xref,
            text: exact ? jubileeText(event, '', false, now.getUTCFullYear()) : '' });
        const length = encoder.encode(part).length + 1;
        if (batch.length && bytes + length > 200000) await flush();
        batch.push(part);
        bytes += length;
    }
    await flush();
    return { after, size, number: (cursor.number ?? 1) + 1, done };
}
