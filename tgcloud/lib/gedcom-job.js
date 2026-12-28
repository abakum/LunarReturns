import { api, db, InputFile } from 'sdk';
import { eq } from 'sdk/db';
import { gedExportPart } from '../schema.js';
import { snapshotGedcomRecords } from './bot.js';
import { fileBaseOf } from './chart.cjs';
import { GEDCOM_BACKUP_NAME } from './text.cjs';

export const gedcomBudget = 9000;
export const treeReadPageBytes = 512 * 1024;
export const emptyButtons = { inline_keyboard: [] };
export const exportBufferKey = (chatId, panelId) => `output:${chatId}:${panelId}`;
export const reserveBufferKey = (chatId, panelId, attempt) => `output:${chatId}:${panelId}:${attempt}`;
export const deleteGedcomBuffer = key => db.delete(gedExportPart).where(eq(gedExportPart.key, key)).run();

export function writeExportPart({ key, kind, seq, content, owner }) {
    return db.run(`INSERT INTO ged_export_part (job_key,kind,seq,content,expires)
        SELECT :partKey,:partKind,:partSeq,:partContent,:partExpires WHERE (${owner.sql})
        ON CONFLICT(job_key,kind,seq) DO UPDATE SET content=excluded.content,expires=excluded.expires`,
    { ...owner.args, ':partKey': key, ':partKind': kind, ':partSeq': seq, ':partContent': content, ':partExpires': Date.now() + 3600000 });
}

const sources = {
    people: ['indi', 'id xref name birtD birtH birtM srcH srcM birtAbt deatAbt deatD deatH deatM dsrcH dsrcM sex plac deatPlac note'],
    children: ['chil', 'id fam indi adopted'],
    families: ['fam', 'id xref husb wife marrD marrPlac divD divPlac marrAbt divAbt note'],
};

export async function readGedcom(chatId, deadline, journal, stage = 'gedcom', includeEdges = false, eventOnly = false, tracePage) {
    const rows = {};
    for (const [kind, [table, fields]] of Object.entries(includeEdges ? { ...sources, edges: ['edges', 'id parent child'] } : sources)) {
        if (eventOnly && kind === 'children') continue;
        const stageTable = `${stage}.read.${table}`;
        await journal.checkpoint(stageTable);
        const names = fields.split(' ');
        const columns = names.map(name => name.replace(/[A-Z]/g, c => '_' + c.toLowerCase()));
        const resultColumns = columns.slice(1).map((column, i) => `CASE WHEN page_total<=:bytes THEN ${column} END AS ${names[i + 1]}`);
        // Include object keys and reserve space for the pageBytes/nextId metadata and separators.
        const overhead = 64 + names.reduce((sum, name) => sum + JSON.stringify(name).length + 1, 0);
        const query = `WITH candidates AS (
            SELECT ${columns.join(',')}, length(CAST(json_array(${columns.join(',')}) AS BLOB))+:overhead AS row_bytes
            FROM ${table} WHERE chat_id=:chat AND id>:after ORDER BY id LIMIT :candidates
        ), sized AS (
            SELECT *, sum(row_bytes) OVER (ORDER BY id ROWS UNBOUNDED PRECEDING) AS page_total,
                lead(id) OVER (ORDER BY id) AS next_id FROM candidates
        ) SELECT id,${resultColumns.join(',')},page_total AS pageBytes,next_id AS nextId FROM sized
            WHERE page_total<=:bytes OR page_total=row_bytes ORDER BY id`;
        const list = rows[kind] = [];
        // Use bounded reads; the chat gate excludes writes until this operation ends.
        const tableStarted = tracePage && Date.now();
        let bytes = treeReadPageBytes;
        for (let after = 0, number = 1;;) {
            guardGedcom(deadline);
            const label = tracePage && `${stageTable}.page number=${number} after=${after} limit_bytes=${bytes}`;
            if (tracePage) {
                await tracePage(`${label} start`, number % 4 === 1);
                guardGedcom(deadline);
            }
            const started = tracePage && Date.now();
            let page;
            try {
                page = await db.all(query, { ':chat': chatId, ':after': after, ':bytes': bytes, ':overhead': overhead,
                    ':candidates': Math.floor(bytes / overhead) + 1 });
            } catch (error) {
                if (bytes <= 1 || !/SQLITE_TOOBIG|too (?:big|large)|(?:size|length) limit/i.test(`${error?.code} ${error?.message}`)) throw error;
                bytes >>= 1;
                if (tracePage) await tracePage(`${label} resize next_limit_bytes=${bytes} sql_ms=${Date.now() - started}`, true);
                continue;
            }
            const last = page.at(-1);
            if (last?.pageBytes > bytes) throw new Error('SQLITE_TOOBIG: tree row exceeds page budget');
            if (tracePage) await tracePage(`${label} ok rows=${page.length} bytes=${last?.pageBytes ?? 0} next_after=${last?.id ?? after} sql_ms=${Date.now() - started}`, false);
            for (const { pageBytes, nextId, ...row } of page) list.push(row);
            if (last?.nextId == null) {
                if (tracePage) await tracePage(`${stageTable}.done pages=${number} rows=${list.length} ms=${Date.now() - tableStarted}`, false);
                break;
            }
            after = last.id;
            number++;
        }
    }
    journal.step(`${stage}.snapshot persons=${rows.people.length} families=${rows.families.length} children=${rows.children?.length ?? 0}`);
    return rows;
}

export function appendGedcom({ rows, chatId, hide, ...options }) {
    return appendExportRecords({ ...options, records: snapshotGedcomRecords(chatId, rows, hide) });
}

export async function appendExportRecords({ key, cursor = 0, records, deadline, beforeWrite, owner, journal, stage = 'gedcom' }) {
    guardGedcom(deadline);
    await journal.checkpoint(`${stage}.build`);
    const encoder = new TextEncoder();
    const cutoff = deadline - 500;
    let seen = 0, end = cursor, block = [], bytes = 0, done = true;
    const flush = async () => {
        if (!block.length) return;
        await beforeWrite();
        guardGedcom(deadline);
        const content = block.join('\n');
        if (owner) {
            const result = await writeExportPart({ key, kind: 'output', seq: end, content, owner: typeof owner === 'function' ? owner() : owner });
            if (result.rowsAffected !== 1) throw new Error('Export superseded');
        } else {
            await db.insert(gedExportPart).values({ key, kind: 'output', seq: end, content, expires: Date.now() + 3600000 })
                .onConflictDoUpdate({ target: [gedExportPart.key, gedExportPart.kind, gedExportPart.seq], set: { content } }).run();
        }
        end += block.length;
        block = [];
        bytes = 0;
    };
    let first = true;
    outer: for await (const text of records) {
        if (first) { first = false; await journal.checkpoint(`${stage}.serialize`); }
        for (const line of text.split('\n')) {
            if (seen < cursor) {
                if (Date.now() >= cutoff) { done = false; break outer; }
                seen++;
                continue;
            }
            if (Date.now() >= cutoff) { done = false; break outer; }
            const size = encoder.encode(line).length + 1;
            if (size > 65536) throw new Error('GEDCOM line exceeds block capacity');
            if (bytes + size > 65536) {
                await flush();
                if (Date.now() >= cutoff) { done = false; break outer; }
            }
            block.push(line);
            bytes += size;
        }
    }
    await flush();
    journal.step(`${stage}.replay cursor=${cursor} skipped=${seen}`);
    if (seen !== cursor || !done && end === cursor) throw new GedcomDeadline();
    journal.step(`${stage}.${done ? 'built' : 'yield'} from=${cursor} cursor=${end}`);
    return { done, cursor: end };
}

export async function readExportRecords(key, cursor, deadline, validate) {
    let line = 0;
    const parts = [];
    while (line < cursor) {
        guardGedcom(deadline);
        const part = await db.select({ content: gedExportPart.content }).from(gedExportPart)
            .where(eq(gedExportPart.key, key), eq(gedExportPart.kind, 'output'), eq(gedExportPart.seq, line)).get();
        if (!part) throw new Error('Incomplete GEDCOM buffer');
        parts.push(part.content);
        line += part.content.split('\n').length;
    }
    if (line !== cursor || validate && !validate(parts)) throw new Error('Incomplete export file');
    return new TextEncoder().encode(parts.join('\n'));
}

export async function sendGedcomBuffer({ key, cursor, chatId, panelId, reserve, deadline, beforeSend, journal }) {
    await journal.checkpoint('gedcom.read.buffer');
    const bytes = await readExportRecords(key, cursor, deadline,
        parts => parts[0]?.startsWith('0 HEAD\n') && /(?:^|\n)0 TRLR$/.test(parts.at(-1) ?? ''));
    const name = reserve ? GEDCOM_BACKUP_NAME : fileBaseOf('Древо чата') + '.ged';
    await journal.checkpoint(`gedcom.upload bytes=${bytes.length}`);
    guardGedcom(deadline);
    await beforeSend();
    guardGedcom(deadline);
    const sent = await api.editMessageMedia({ chat_id: chatId, message_id: panelId, reply_markup: emptyButtons,
        media: { type: 'document', media: new InputFile(bytes, name, { type: 'text/plain' }),
            ...(reserve ? { caption: '🧬 Резерв прежнего древа' } : {}) } });
    if (sent?.message_id !== panelId) throw new Error('GEDCOM publication not confirmed');
    journal.step('gedcom.sent');
    return sent.message_id;
}

export function guardGedcom(deadline) {
    if (Date.now() >= deadline) throw new GedcomDeadline();
}

export class GedcomDeadline extends Error {
    constructor() { super('GEDCOM step deadline'); }
}

export function gedcomRetryAt(error) {
    const code = error?.code;
    if ([408, 429].includes(code) || code >= 500 || !code) {
        return Date.now() + Math.min(86400, Math.max(10, Number(error?.parameters?.retry_after) || 0)) * 1000;
    }
    return 0;
}

export function exportPublicationRetryAt(error) {
    return error?.code === 429 ? gedcomRetryAt(error) : 0;
}

export function ambiguousExportPublication(error) {
    return !error?.code || error.code === 408 || error.code >= 500 || /message is not modified/i.test(error?.description ?? '');
}
