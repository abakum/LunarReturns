import { db } from 'sdk';
import { eq } from 'sdk/db';
import { runtimeJournal } from '../schema.js';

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

// Static identifiers from schema.js. Measure only text values, not SQLite pages or indexes.
const tables = [
    ['indi', 20, ['xref', 'name', 'birt_d', 'deat_d', 'sex', 'plac', 'deat_plac', 'note']],
    ['fam', 13, ['xref', 'husb', 'wife', 'marr_d', 'marr_plac', 'div_d', 'div_plac', 'note']],
    ['chil', 5, ['fam', 'indi']],
    ['edges', 7, ['parent', 'child', 'who', 'fam_xref', 'pair_cand']],
    ['settings', 2, ['config']],
    ['ged_import_panel', 6, ['file_id', 'file_name']],
    ['runtime_journal', 2, ['content']],
    ['focus_view', 6, ['pkey']],
];
const statsQuery = tables.map(([table, columns, fields]) => `SELECT '${table}' AS name, ${columns} AS fields,
    count(*) AS row_count, coalesce(sum(${fields.map(field => `coalesce(length(CAST(${field} AS BLOB)),0)`).join('+')}),0) AS text_bytes
    FROM ${table} WHERE chat_id=:chat`).join('\nUNION ALL\n');

export const importDbStats = chatId => db.all(statsQuery, { ':chat': chatId });
