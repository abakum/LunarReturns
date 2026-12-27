'use strict';

const treeTables = ['indi', 'fam', 'chil', 'edges', 'links'];

// Quote only schema identifiers; the chat filter is always a bound parameter.
const quote = id => `"${id.replaceAll('"', '""')}"`;
function statsQuery(tables, chat) {
    return tables.map(([table, columns, fields, scope = 'chat_id']) => `SELECT '${table}' AS name, ${columns} AS fields,
        count(*) AS row_count, coalesce(sum(${fields.map(field => `coalesce(length(CAST(${quote(field)} AS BLOB)),0)`).join('+')}),0) AS text_bytes
        FROM ${table} WHERE ${scope}=${chat}`).join('\nUNION ALL\n');
}

function localDbStats(db, chatId) {
    const tables = ['indi', 'fam', 'chil', 'links'].map(table => {
        const columns = db.prepare(`PRAGMA table_info(${table})`).all();
        return [table, columns.length, columns.filter(column => column.type === 'TEXT').map(column => column.name), 'chat'];
    });
    return db.prepare(statsQuery(tables, ':chat')).all({ chat: chatId });
}

const treeRowCount = rows => rows.reduce((count, row) => count + (treeTables.includes(row.name) ? row.row_count : 0), 0);
const localTreeRowCount = (db, chatId) => db.prepare(`SELECT ${['indi', 'fam', 'chil', 'links']
    .map(table => `(SELECT count(*) FROM ${table} WHERE chat=:chat)`).join('+')} AS total`).get({ chat: chatId }).total;
const presentDbStats = rows => ['Древо чата: таблица | полей | строк | байт',
    ...rows.map(row => `${row.name} | ${row.fields} | ${row.row_count} | ${row.text_bytes}`)].join('\n');
const deleteQuestion = 'Удалить всё древо чата?';
const emptyTree = 'Древо чата пусто.';
const staleDelete = /^del(?::(?:yes|no)(?::[a-f0-9]{24})?)?$/;

module.exports = { statsQuery, localDbStats, localTreeRowCount, treeRowCount, presentDbStats, deleteQuestion, emptyTree, staleDelete };
