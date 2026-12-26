import { api, db, InputFile } from 'sdk';
import { eq } from 'sdk/db';
import { gedExportPart } from '../schema.js';
import { snapshotGedcom } from './bot.js';
import { fileBaseOf } from './chart.cjs';

export const gedcomBudget = 9000;
export const gedcomExpires = () => Date.now() + 60 * 60 * 1000;
export const emptyButtons = { inline_keyboard: [] };
export const exportKey = (chat, panel) => `export:${chat}:${panel}`;
export const reserveKey = (chat, panel, attempt) => `reserve:${chat}:${panel}:${attempt}`;
export const forgetGedcom = key => db.delete(gedExportPart).where(eq(gedExportPart.key, key)).run();
export async function reapGedcom() {
    const params = { ':now': Date.now() };
    await db.run('DELETE FROM ged_export_part WHERE expires<=:now', params);
    await db.run('DELETE FROM ged_export_job WHERE expires<=:now', params);
}

const fields = {
    people: 'id xref name birtD birtH birtM srcH srcM birtAbt deatAbt deatD deatH deatM dsrcH dsrcM sex plac deatPlac note',
    children: 'id fam indi adopted',
    families: 'id xref husb wife marrD marrPlac divD divPlac marrAbt divAbt note',
};
const tables = { people: 'indi', children: 'chil', families: 'fam' };
const rowJson = kind => 'json_object(' + fields[kind].split(' ').map(name =>
    `'${name}',${name.replace(/[A-Z]/g, c => '_' + c.toLowerCase())}`).join(',') + ')';
const pageBytes = 128 * 1024;

export async function captureGedcom({ key, chatId, reserve, owner, journal }) {
    await journal.checkpoint?.('gedcom.snapshot');
    // The ownership check, summary and all three source tables share one SQLite statement.
    const guard = reserve ? `SELECT 1 FROM import_task_state WHERE chat_id=:chat AND panel_id=:panel
        AND status='preparing' AND progress=:progress` : `SELECT 1 FROM ged_export_job WHERE job_key=:key AND progress=:progress
        AND NOT EXISTS (SELECT 1 FROM import_task_state WHERE chat_id=:chat AND status NOT IN ('done','closed') AND (
          (status NOT IN ('failed','cancelled') AND :now - coalesce(json_extract(progress,'$.started'),0) < 60000
            AND json_extract(progress,'$.v') IN (1,2,3))
          OR (status<>'cancelled' AND json_extract(progress,'$.phase')='backup' AND
            :now - coalesce(json_extract(progress,'$.started'),0) < 3600000 AND
            coalesce(json_extract(progress,'$.reservePhase'),json_extract(progress,'$.backup')) IS NOT NULL)
          OR (json_extract(progress,'$.phase') IN ('clear','write','report') AND
            (status IN ('failed','cancelled') OR json_extract(progress,'$.v') IN (2,3)))))`;
    const sources = Object.entries(tables).map(([kind, table]) =>
        `SELECT '${kind}' AS kind,id,${rowJson(kind)} AS content FROM ${table} WHERE chat_id=:chat`).join(' UNION ALL ');
    const result = await db.run(`WITH owner AS (${guard}), allowed AS MATERIALIZED (
        SELECT 1 FROM owner WHERE NOT EXISTS (SELECT 1 FROM ged_export_part WHERE job_key=:key AND kind='summary' AND seq=0)),
        raw AS (${sources}),
        sized AS (SELECT kind,id,content,length(CAST(content AS BLOB))+1 AS bytes FROM raw),
        pages AS (SELECT kind,id,content,(sum(bytes) OVER (PARTITION BY kind ORDER BY id)-bytes)/${pageBytes} AS seq FROM sized),
        summary AS (SELECT json_object('people', sum(kind='people'), 'children', sum(kind='children'), 'families', sum(kind='families'),
            'empty', NOT EXISTS (SELECT 1 FROM raw WHERE kind='people'),
            'linked', EXISTS (SELECT 1 FROM chil WHERE chat_id=:chat) OR EXISTS (
                SELECT 1 FROM fam WHERE chat_id=:chat AND (husb IS NOT NULL OR wife IS NOT NULL)),
            'oversize', EXISTS (SELECT 1 FROM sized WHERE bytes>${pageBytes})) AS content FROM raw)
        INSERT INTO ged_export_part (job_key,kind,seq,content,expires)
        SELECT :key,'summary',0,content,:expires FROM summary WHERE EXISTS (SELECT 1 FROM allowed)
        UNION ALL
        SELECT :key,kind,seq,json_group_array(json(content) ORDER BY id),:expires FROM pages
        WHERE EXISTS (SELECT 1 FROM allowed) AND NOT (SELECT json_extract(content,'$.oversize') FROM summary)
        GROUP BY kind,seq ON CONFLICT (job_key,kind,seq) DO NOTHING`, {
        ':key': key, ':chat': chatId, ':progress': owner.progress, ':expires': gedcomExpires(),
        ...(reserve ? { ':panel': owner.panelId } : { ':now': Date.now() }),
    });
    const summary = (await readPart(key, 'summary', -1))[0];
    if (!summary) return null;
    journal.step(`gedcom.snapshot.done pages=${result.rowsAffected}`);
    return JSON.parse(summary.content);
}

const readPart = (key, kind, after) => db.all(`SELECT seq,content FROM ged_export_part
    WHERE job_key=:key AND kind=:kind AND seq>:after ORDER BY seq LIMIT 1`,
{ ':key': key, ':kind': kind, ':after': after });

export async function buildGedcom({ key, chatId, hide, guard, journal }) {
    const rows = {};
    guard();
    const [meta] = await readPart(key, 'summary', -1);
    if (!meta) throw new Error('Missing GEDCOM snapshot manifest');
    const counts = JSON.parse(meta.content);
    for (const [kind, table] of Object.entries(tables)) {
        await journal.checkpoint?.('gedcom.read.' + table);
        rows[kind] = [];
        for (let after = -1;;) {
            guard();
            const [page] = await readPart(key, kind, after);
            if (!page) break;
            for (const row of JSON.parse(page.content)) rows[kind].push(row);
            after = page.seq;
        }
        if (rows[kind].length !== (counts[kind] ?? 0)) throw new Error('Incomplete GEDCOM snapshot');
    }
    guard();
    await journal.checkpoint?.('gedcom.build');
    const content = await snapshotGedcom(chatId, rows, hide);
    const size = 60 * 1024;
    let seq = 0;
    for (let offset = 0; offset < content.length; seq++) {
        guard();
        let end = Math.min(offset + size, content.length);
        const last = content.charCodeAt(end - 1);
        if (end < content.length && last >= 0xd800 && last <= 0xdbff) end--;
        const result = await db.run(`INSERT INTO ged_export_part (job_key,kind,seq,content,expires)
            SELECT :key,'file',:seq,:content,expires FROM ged_export_part
            WHERE job_key=:key AND kind='summary' AND seq=0
            ON CONFLICT (job_key,kind,seq) DO UPDATE SET content=excluded.content`,
        { ':key': key, ':seq': seq, ':content': content.slice(offset, end) });
        if (result.rowsAffected !== 1) throw new Error('GEDCOM snapshot missing');
        offset = end;
    }
    journal.step(`gedcom.built bytes=${new TextEncoder().encode(content).length}`);
    return seq;
}

export async function publishGedcom({ key, chatId, panelId, reserve, blocks, guard, beforeSend, journal }) {
    await journal.checkpoint?.('gedcom.read.file');
    const parts = [];
    if (!Number.isSafeInteger(blocks) || blocks < 1) throw new Error('Missing GEDCOM document manifest');
    for (let after = -1; after < blocks - 1;) {
        guard();
        const [page] = await readPart(key, 'file', after);
        if (page?.seq !== after + 1) throw new Error('Missing GEDCOM document block');
        parts.push(page.content);
        after = page.seq;
    }
    if (!parts.length || !parts.at(-1).endsWith('0 TRLR')) throw new Error('Incomplete GEDCOM document');
    const caption = reserve ? '🧬 Резерв прежнего древа' : 'Древо чата';
    const bytes = new TextEncoder().encode(parts.join(''));
    const name = fileBaseOf(reserve ? 'Гедком-древо чата' : caption) + (reserve ? '-old.ged' : '.ged');
    await journal.checkpoint?.(`gedcom.upload bytes=${bytes.length}`);
    guard();
    await beforeSend();
    const sent = await api.editMessageMedia({ chat_id: chatId, message_id: panelId, reply_markup: emptyButtons,
        media: { type: 'document', media: new InputFile(bytes, name, { type: 'text/plain' }), caption } });
    if (sent?.message_id !== panelId) throw new Error('GEDCOM publication not confirmed');
    journal.step('gedcom.sent');
    return sent.message_id;
}

export function guardGedcom(deadline) {
    if (Date.now() >= deadline) throw new Error('GEDCOM step deadline');
}

export function gedcomRetryAt(error) {
    const code = error?.code;
    if ([408, 429].includes(code) || code >= 500 || !code) {
        return Date.now() + Math.max(10, Number(error?.parameters?.retry_after) || 0) * 1000;
    }
    return 0;
}
