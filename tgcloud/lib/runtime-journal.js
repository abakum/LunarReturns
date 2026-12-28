import { db } from 'sdk';
import { eq } from 'sdk/db';
import { gedExportJob, runtimeJournal } from '../schema.js';
import { statsQuery } from './tree-stats.cjs';

const limit = 64000;

const validChatId = chatId => Number.isSafeInteger(chatId) && chatId !== 0 && Math.abs(chatId) < 2 ** 52;

export async function appendRuntimeLog(chatId, text, reset = false) {
    if (!validChatId(chatId)) return;
    await db.run(`INSERT INTO runtime_journal (chat_id, content) VALUES (:chat, :text)
        ON CONFLICT(chat_id) DO UPDATE SET content=CASE WHEN :reset=1 THEN excluded.content
            ELSE substr(runtime_journal.content || excluded.content, -64000) END`,
    { ':chat': chatId, ':text': text.slice(-limit), ':reset': reset ? 1 : 0 });
}

export async function readRuntimeLog(chatId) {
    if (!validChatId(chatId)) return '';
    const current = await db.select({ content: runtimeJournal.content }).from(runtimeJournal)
        .where(eq(runtimeJournal.chatId, chatId)).get();
    return current?.content ?? '';
}

export async function consumeRuntimeLog(chatId, snapshot) {
    if (!validChatId(chatId) || !snapshot) return;
    // A concurrent append may have added a suffix, or truncated the snapshot entirely.
    await db.run(`UPDATE runtime_journal SET content=substr(content,length(:snapshot)+1)
        WHERE chat_id=:chat AND substr(content,1,length(:snapshot))=:snapshot`, { ':chat': chatId, ':snapshot': snapshot });
}

// Static identifiers from schema.js. Measure only text values, not SQLite pages or indexes.
const tables = [
    ['indi', 20, ['xref', 'name', 'birt_d', 'deat_d', 'sex', 'plac', 'deat_plac', 'note']],
    ['fam', 13, ['xref', 'husb', 'wife', 'marr_d', 'marr_plac', 'div_d', 'div_plac', 'note']],
    ['chil', 5, ['fam', 'indi']],
    ['edges', 7, ['parent', 'child', 'who', 'fam_xref', 'pair_cand']],
];
const dbStatsQuery = statsQuery(tables, ':chat');

export const importDbStats = chatId => db.all(dbStatsQuery, { ':chat': chatId });

// Store one expiring confirmation per chat in the existing operation table, outside the gate keys.
const deleteKey = chatId => `delete:${chatId}`;
export async function bindTreeDelete(chatId, id, messageId, userId, ttl) {
    const values = { progress: JSON.stringify({ id, messageId, userId }), expires: Date.now() + ttl };
    await db.insert(gedExportJob).values({ key: deleteKey(chatId), ...values })
        .onConflictDoUpdate({ target: gedExportJob.key, set: values }).run();
}

export async function matchTreeDelete(chatId, id, messageId, userId) {
    const row = await db.select().from(gedExportJob).where(eq(gedExportJob.key, deleteKey(chatId))).get();
    if (row?.expires > Date.now() && row.progress === JSON.stringify({ id, messageId, userId })) return row;
}

export async function consumeTreeDelete(row) {
    return (await db.delete(gedExportJob).where(eq(gedExportJob.key, row.key), eq(gedExportJob.progress, row.progress),
        eq(gedExportJob.expires, row.expires)).run()).rowsAffected === 1;
}
