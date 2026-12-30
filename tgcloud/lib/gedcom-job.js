import { api, db, InputFile } from 'sdk';
import { eq } from 'sdk/db';
import { gedExportPart } from '../schema.js';
import { snapshotGedcomRecords } from './bot.js';
import { fileBaseOf } from './chart.cjs';
import { GEDCOM_BACKUP_NAME } from './text.cjs';
import { treeReadPageRows } from './tree-read-page.js';
import { viewerReadLimit, viewerSize, viewerSizeError } from './viewer-io.js';

export const gedcomBudget = 9000;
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

export const treeExportSources = {
    people: ['indi', 'id xref name birtD birtH birtM srcH srcM birtAbt deatAbt deatD deatH deatM dsrcH dsrcM sex plac deatPlac note'],
    children: ['chil', 'id fam indi adopted'],
    families: ['fam', 'id xref husb wife marrD marrPlac divD divPlac marrAbt divAbt note'],
    edges: ['edges', 'id parent child'],
};

export async function readGedcom(chatId, deadline, journal, stage = 'gedcom', includeEdges = false, beforePage) {
    const rows = {};
    for (const [kind, [table, fields]] of Object.entries(treeExportSources)) {
        if (kind === 'edges' && !includeEdges) continue;
        const list = rows[kind] = [];
        for await (const page of readTreePages(chatId, deadline, table, fields, { journal, stage, beforePage })) list.push(...page);
    }
    journal.step(`${stage}.snapshot persons=${rows.people.length} families=${rows.families.length} children=${rows.children?.length ?? 0}`);
    return rows;
}

export async function* readTreePages(chatId, deadline, table, fields, { journal, stage, tracePage, joins = '', extra = '', filter = '', params = {},
    cursor = 0, pageRows = treeReadPageRows, pageNumber = 1, onPage, beforePage, maxResponseBytes } = {}) {
    const stageTable = `${stage}.read.${table}`;
    if (journal) await journal.checkpoint(stageTable);
    const qualifier = joins ? `${table}.` : '';
    const columns = fields.split(' ').map(name => `${qualifier}${name.replace(/[A-Z]/g, c => '_' + c.toLowerCase())} AS ${name}`).join(',');
    const query = `SELECT ${columns}${extra} FROM ${table}${joins} WHERE ${qualifier}chat_id=:chat AND ${qualifier}id>:after${filter} ORDER BY ${qualifier}id LIMIT :size`;
    const tableStarted = tracePage && Date.now();
    let size = pageRows, count = 0;
    for (let after = cursor, number = pageNumber;;) {
        if (beforePage) await beforePage();
        guardGedcom(deadline);
        const label = tracePage && `${stageTable}.page number=${number} after=${after} limit=${size}`;
        if (tracePage) {
            await tracePage(`${label} start`, number % 4 === 1);
            guardGedcom(deadline);
        }
        const started = tracePage && Date.now();
        let page;
        try {
            page = await db.all(query, { ...params, ':chat': chatId, ':after': after, ':size': size });
            if (maxResponseBytes && viewerSize(page) > maxResponseBytes) throw new Error('SQLite response size limit');
        }
        catch (error) {
            if (!viewerSizeError(error)) throw error;
            if (size === 1) {
                if (maxResponseBytes) throw viewerReadLimit('Строка древа превышает предел чтения базы.', error);
                throw error;
            }
            size >>= 1;
            if (tracePage) await tracePage(`${label} resize next_limit=${size} sql_ms=${Date.now() - started}`, true);
            continue;
        }
        after = page.at(-1)?.id ?? after;
        count += page.length;
        if (tracePage) await tracePage(`${label} ok rows=${page.length} next_after=${after} sql_ms=${Date.now() - started}`, false);
        onPage?.({ after, size, done: page.length < size });
        if (page.length < size) {
            if (tracePage) await tracePage(`${stageTable}.done pages=${number} rows=${count} ms=${Date.now() - tableStarted}`, false);
            yield page;
            return;
        }
        yield page;
        number++;
    }
}

export function appendGedcom({ rows, chatId, hide, ...options }) {
    return appendExportRecords({ ...options, records: snapshotGedcomRecords(chatId, rows, hide) });
}

export async function appendExportRecords({ key, cursor = 0, records, deadline, beforeWrite, owner, journal, stage = 'gedcom',
    writePart = writeExportPart, maxLines = Infinity, position }) {
    guardGedcom(deadline);
    await journal.checkpoint(`${stage}.build`);
    const encoder = new TextEncoder();
    const cutoff = deadline - 500;
    let seen = position ? cursor : 0, end = cursor, block = [], bytes = 0, done = true;
    let record = position?.record ?? 0, lineOffset = position?.line ?? 0;
    const flush = async () => {
        if (!block.length) return;
        await beforeWrite();
        guardGedcom(deadline);
        const content = block.join('\n');
        if (owner) {
            const result = await writePart({ key, kind: 'output', seq: end, content, owner: typeof owner === 'function' ? owner() : owner });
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
        const lines = text.split('\n');
        if (lineOffset >= lines.length) throw new Error('Invalid GEDCOM record cursor');
        for (; lineOffset < lines.length; lineOffset++) {
            if (seen < cursor) {
                if (Date.now() >= cutoff) { done = false; break outer; }
                seen++;
                continue;
            }
            if (Date.now() >= cutoff || end - cursor + block.length >= maxLines) { done = false; break outer; }
            const line = lines[lineOffset];
            const size = encoder.encode(line).length + 1;
            if (size > 65536) throw new Error('GEDCOM line exceeds block capacity');
            if (bytes + size > 65536) {
                await flush();
                if (Date.now() >= cutoff) { done = false; break outer; }
            }
            block.push(line);
            bytes += size;
        }
        record++;
        lineOffset = 0;
    }
    await flush();
    if (position) journal.step(`${stage}.position fromRecord=${position.record} fromLine=${position.line} record=${record} line=${lineOffset}`);
    else journal.step(`${stage}.replay cursor=${cursor} skipped=${seen}`);
    if (seen !== cursor || !done && end === cursor) throw new GedcomDeadline();
    journal.step(`${stage}.${done ? 'built' : 'yield'} from=${cursor} cursor=${end}`);
    return { done, cursor: end, ...(position && { position: { record, line: lineOffset } }) };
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
