import { db } from 'sdk';
import { eq } from 'sdk/db';
import { gedDrops } from '../schema.js';

const marker = 'tgcloud:import-log';
const limit = 64000;

// Reserve a separate key outside the Bot API's 52-bit chat ID range.
function logKey(chatId) {
    return Number.isSafeInteger(chatId) && chatId !== 0 && Math.abs(chatId) < 2 ** 52
        ? Math.sign(chatId) * (2 ** 52 + Math.abs(chatId)) : null;
}

export async function saveImportLog(chatId, updateId, ts, text, start) {
    const key = logKey(chatId);
    if (key === null) return false;
    const result = await db.run(`INSERT INTO ged_drops (chat_id, from_id, file_name, content, ts)
        VALUES (:key, :update, :marker, :text, :ts)
        ON CONFLICT(chat_id) DO UPDATE SET from_id=excluded.from_id, ts=excluded.ts,
            content=CASE WHEN ged_drops.ts=excluded.ts AND ged_drops.from_id=excluded.from_id
                THEN substr(ged_drops.content || excluded.content, -64000) ELSE excluded.content END
        WHERE ged_drops.file_name=excluded.file_name AND
            ((ged_drops.ts=excluded.ts AND ged_drops.from_id=excluded.from_id) OR
             (:start=1 AND (ged_drops.ts<excluded.ts OR (ged_drops.ts=excluded.ts AND ged_drops.from_id<excluded.from_id))))`,
    { ':key': key, ':update': updateId, ':marker': marker, ':text': text.slice(-limit), ':ts': ts, ':start': start ? 1 : 0 });
    return result.rowsAffected === 1;
}

export async function readImportLog(chatId) {
    const key = logKey(chatId);
    if (key === null) return '';
    const row = await db.select({ content: gedDrops.content }).from(gedDrops)
        .where(eq(gedDrops.chatId, key), eq(gedDrops.fileName, marker)).get();
    return row?.content ?? '';
}

export async function clearImportLog(chatId) {
    const key = logKey(chatId);
    if (key !== null) await db.delete(gedDrops).where(eq(gedDrops.chatId, key), eq(gedDrops.fileName, marker)).run();
    await db.delete(gedDrops).where(eq(gedDrops.chatId, chatId)).run();
}

// Static identifiers from schema.js. Measure only text values, not SQLite pages or indexes.
const tables = [
    ['indi', 20, ['xref', 'name', 'birt_d', 'deat_d', 'sex', 'plac', 'deat_plac', 'note']],
    ['fam', 13, ['xref', 'husb', 'wife', 'marr_d', 'marr_plac', 'div_d', 'div_plac', 'note']],
    ['chil', 5, ['fam', 'indi']],
    ['edges', 7, ['parent', 'child', 'who', 'fam_xref', 'pair_cand']],
    ['settings', 9, ['config']],
    ['ged_drops', 5, ['file_name', 'content']],
    ['ged_import_panel', 6, ['file_id', 'file_name']],
    ['focus_view', 6, ['pkey']],
];
const statsQuery = tables.map(([table, columns, fields]) => `SELECT '${table}' AS name, ${columns} AS fields,
    count(*) AS row_count, coalesce(sum(${fields.map(field => `coalesce(length(CAST(${field} AS BLOB)),0)`).join('+')}),0) AS text_bytes
    FROM ${table} WHERE chat_id=:chat${table === 'ged_drops' ? ' OR (chat_id=:key AND file_name=:marker)' : ''}`).join('\nUNION ALL\n');

export const importDbStats = chatId => db.all(statsQuery, { ':chat': chatId, ':key': logKey(chatId), ':marker': marker });
