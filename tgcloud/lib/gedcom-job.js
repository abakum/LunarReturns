import { api, db, InputFile } from 'sdk';
import { eq } from 'sdk/db';
import { gedExportPart } from '../schema.js';
import { snapshotGedcomRecords } from './bot.js';
import { fileBaseOf } from './chart.cjs';
import { GEDCOM_BACKUP_NAME } from './text.cjs';

export const gedcomBudget = 9000;
export const emptyButtons = { inline_keyboard: [] };
export const exportBufferKey = (chatId, panelId) => `output:${chatId}:${panelId}`;
export const reserveBufferKey = (chatId, panelId, attempt) => `output:${chatId}:${panelId}:${attempt}`;
export const deleteGedcomBuffer = key => db.delete(gedExportPart).where(eq(gedExportPart.key, key)).run();

const sources = {
    people: ['indi', 'id xref name birtD birtH birtM srcH srcM birtAbt deatAbt deatD deatH deatM dsrcH dsrcM sex plac deatPlac note'],
    children: ['chil', 'id fam indi adopted'],
    families: ['fam', 'id xref husb wife marrD marrPlac divD divPlac marrAbt divAbt note'],
};

export async function readGedcom(chatId, deadline, journal) {
    const rows = {};
    for (const [kind, [table, fields]] of Object.entries(sources)) {
        await journal.checkpoint(`gedcom.read.${table}`);
        const columns = fields.split(' ').map(name => `${name.replace(/[A-Z]/g, c => '_' + c.toLowerCase())} AS ${name}`).join(',');
        const list = rows[kind] = [];
        // Use bounded reads; the chat gate excludes writes until this operation ends.
        let size = 256;
        for (let after = 0;;) {
            guardGedcom(deadline);
            let page;
            try {
                page = await db.all(`SELECT ${columns} FROM ${table} WHERE chat_id=:chat AND id>:after ORDER BY id LIMIT :size`,
                    { ':chat': chatId, ':after': after, ':size': size });
            } catch (error) {
                if (size === 1 || !/SQLITE_TOOBIG|too (?:big|large)|(?:size|length) limit/i.test(`${error?.code} ${error?.message}`)) throw error;
                size = Math.max(1, size >> 1);
                continue;
            }
            list.push(...page);
            if (page.length < size) break;
            after = page.at(-1).id;
        }
    }
    journal.step(`gedcom.snapshot persons=${rows.people.length} families=${rows.families.length} children=${rows.children.length}`);
    return rows;
}

export async function appendGedcom({ key, cursor = 0, rows, chatId, hide, deadline, beforeWrite, journal }) {
    guardGedcom(deadline);
    await journal.checkpoint('gedcom.build');
    const encoder = new TextEncoder();
    const cutoff = deadline - 500;
    let seen = 0, end = cursor, block = [], bytes = 0, done = true;
    const flush = async () => {
        if (!block.length) return;
        await beforeWrite();
        guardGedcom(deadline);
        const content = block.join('\n');
        await db.insert(gedExportPart).values({ key, kind: 'output', seq: end, content, expires: Date.now() + 3600000 })
            .onConflictDoUpdate({ target: [gedExportPart.key, gedExportPart.kind, gedExportPart.seq], set: { content } }).run();
        end += block.length;
        block = [];
        bytes = 0;
    };
    let first = true;
    outer: for await (const text of snapshotGedcomRecords(chatId, rows, hide)) {
        if (first) { first = false; await journal.checkpoint('gedcom.serialize'); }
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
    journal.step(`gedcom.replay cursor=${cursor} skipped=${seen}`);
    if (seen !== cursor || !done && end === cursor) throw new GedcomDeadline();
    journal.step(`gedcom.${done ? 'built' : 'yield'} from=${cursor} cursor=${end}`);
    return { done, cursor: end };
}

export async function sendGedcomBuffer({ key, cursor, chatId, panelId, reserve, deadline, beforeSend, journal }) {
    await journal.checkpoint('gedcom.read.buffer');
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
    if (line !== cursor || !parts[0]?.startsWith('0 HEAD\n') || !/(?:^|\n)0 TRLR$/.test(parts.at(-1) ?? '')) throw new Error('Incomplete GEDCOM file');
    const bytes = new TextEncoder().encode(parts.join('\n'));
    const caption = reserve ? '🧬 Резерв прежнего древа' : 'Древо чата';
    const name = reserve ? GEDCOM_BACKUP_NAME : fileBaseOf(caption) + '.ged';
    await journal.checkpoint(`gedcom.upload bytes=${bytes.length}`);
    guardGedcom(deadline);
    await beforeSend();
    guardGedcom(deadline);
    const sent = await api.editMessageMedia({ chat_id: chatId, message_id: panelId, reply_markup: emptyButtons,
        media: { type: 'document', media: new InputFile(bytes, name, { type: 'text/plain' }), caption } });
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
