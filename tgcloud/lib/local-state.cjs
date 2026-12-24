'use strict';

const { randomBytes } = require('node:crypto');
const { inboxTransaction } = require('../../runtime/sqlite-inbox.cjs');

function importStore(db, deletion = false) {
    const table = deletion ? 'lr_delete' : 'lr_import';
    return {
        offer(chat, fromId, name, text) {
            const id = randomBytes(12).toString('hex');
            db.prepare(`INSERT OR REPLACE INTO ${table}(chat,id,from_id,name,content,ts) VALUES (?,?,?,?,?,?)`)
                .run(chat, id, fromId ?? 0, name, text, Date.now());
            return id;
        },
        bind(chat, id, messageId) {
            if (Number.isSafeInteger(messageId) && messageId > 0)
                db.prepare(`UPDATE ${table} SET message_id=? WHERE chat=? AND id=?`).run(messageId, chat, id);
        },
        match(chat, id, messageId, userId, ttl) {
            return db.prepare(`SELECT name, content AS text, from_id AS fromId FROM ${table}
                WHERE chat=? AND id=? AND message_id=? AND from_id=? AND ts>=?`)
                .get(chat, id, messageId ?? null, userId ?? null, Date.now() - ttl);
        },
        consume(chat, id) {
            return db.prepare(`DELETE FROM ${table} WHERE chat=? AND id=?`).run(chat, id).changes === 1;
        },
    };
}

function importPanelStore(db) {
    return {
        save(chat, panel, source, from, fileId, fileName) {
            return inboxTransaction(db, () => {
                const replaced = db.prepare('DELETE FROM lr_import_panel WHERE chat=? RETURNING panel').all(chat);
                const previous = db.prepare('DELETE FROM lr_import WHERE chat=? RETURNING message_id AS panel').get(chat);
                if (previous?.panel > 0 && !replaced.some(old => old.panel === previous.panel)) replaced.push(previous);
                db.prepare('INSERT INTO lr_import_panel (chat,panel,source,from_id,file_id,file_name) VALUES (?,?,?,?,?,?)')
                    .run(chat, panel, source, from, fileId, fileName);
                return replaced.filter(old => old.panel !== panel);
            });
        },
        match(chat, panel, source) {
            return db.prepare(`SELECT from_id AS fromId, file_id AS fileId, file_name AS fileName
                FROM lr_import_panel WHERE chat=? AND panel=? AND source=?`).get(chat, panel, source);
        },
        remove(chat, panel) {
            return db.prepare('DELETE FROM lr_import_panel WHERE chat=? AND panel=?').run(chat, panel).changes === 1;
        },
    };
}

const meta = 'lr_poll_state';
const groups = 'lr_group_access';
const legacy = `CREATE TABLE ${meta} (id INTEGER PRIMARY KEY CHECK (id=1), bot_id INTEGER NOT NULL, offset INTEGER NOT NULL)`;
const withCreator = legacy.slice(0, -1) + ', creator_id INTEGER)';
const stateSql = legacy.slice(0, -1) + ', ownerId INTEGER)';
const legacyGroupsSql = `CREATE TABLE ${groups} (chat_id INTEGER PRIMARY KEY, status TEXT NOT NULL, title TEXT, inviter_id INTEGER, message_id INTEGER)`;
const groupsSql = legacyGroupsSql.slice(0, -1) + ', prompt_text TEXT)';

function groupStore(db) {
    const get = db.prepare(`SELECT * FROM ${groups} WHERE chat_id=?`);
    const normalize = row => row && { id: row.chat_id, status: row.status, title: row.title,
        inviterId: row.inviter_id, messageId: row.message_id, promptText: row.prompt_text };
    return {
        get: id => normalize(get.get(id)),
        pending(group, rejoined) {
            db.prepare(`INSERT INTO ${groups}(chat_id,status,title,inviter_id) VALUES (?,'pending',?,?)
                ON CONFLICT(chat_id) ${rejoined ? "DO UPDATE SET status='pending', title=excluded.title, inviter_id=excluded.inviter_id, message_id=NULL" : 'DO NOTHING'}`)
                .run(group.id, group.title ?? null, Number.isSafeInteger(group.inviterId) && group.inviterId > 0 ? group.inviterId : null);
        },
        pendingGroups() { return db.prepare(`SELECT * FROM ${groups} WHERE status='pending' AND message_id IS NULL`).all().map(normalize); },
        savePrompt(id, messageId, text) { db.prepare(`UPDATE ${groups} SET message_id=?,prompt_text=? WHERE chat_id=?`).run(messageId, text ?? null, id); },
        departed(id) {
            db.prepare(`INSERT INTO ${groups}(chat_id,status) VALUES (?,'left')
                ON CONFLICT(chat_id) DO UPDATE SET status='left', message_id=NULL`).run(id);
        },
        decide(id, status, messageId) {
            return db.prepare(`UPDATE ${groups} SET status=? WHERE chat_id=? AND status='pending' AND message_id=?`)
                .run(status, id, messageId).changes === 1;
        },
    };
}

function initState(db, botId) {
    const old = db.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(meta)?.sql;
    if (!old) db.exec(stateSql);
    else if (old === legacy) db.exec(`ALTER TABLE ${meta} ADD COLUMN ownerId INTEGER`);
    else if (old === withCreator) db.exec(`ALTER TABLE ${meta} RENAME TO ${meta}_old; ${stateSql};
        INSERT INTO ${meta} SELECT id, bot_id, offset, creator_id FROM ${meta}_old; DROP TABLE ${meta}_old;`);
    else if (old !== stateSql) throw new Error('Incompatible local bot state schema');
    const read = db.prepare(`SELECT bot_id, offset, ownerId FROM ${meta} WHERE id=1`);
    const current = read.get();
    if (current && current.bot_id !== botId) throw new Error('Local database belongs to another bot; use separate state');
    if (current && (!Number.isSafeInteger(current.offset) || current.offset < 0)) throw new Error('Invalid local bot cursor');
    if (!current) db.prepare(`INSERT INTO ${meta}(id, bot_id, offset) VALUES (1, ?, 0)`).run(botId);
    return {
        offset: current?.offset ?? 0,
        ownerId: () => read.get().ownerId,
        claimOwner: id => db.prepare(`UPDATE ${meta} SET ownerId=? WHERE id=1 AND ownerId IS NULL`).run(id),
        setOwner: id => db.prepare(`UPDATE ${meta} SET ownerId=? WHERE id=1`).run(id),
        save: offset => db.prepare(`UPDATE ${meta} SET offset=? WHERE id=1`).run(offset),
    };
}

module.exports = { groupStore, importStore, importPanelStore, initState, groupsSql, legacyGroupsSql, stateSql, legacy, withCreator };
