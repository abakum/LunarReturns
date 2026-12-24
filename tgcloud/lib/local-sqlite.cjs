"use strict";

const { DatabaseSync } = require('node:sqlite');
const { groupsSql, stateSql } = require('./local-state.cjs');

const treeSql = `
    CREATE TABLE IF NOT EXISTS indi(
        chat INTEGER NOT NULL, xref TEXT NOT NULL, name TEXT NOT NULL,
        birt_d TEXT, birt_h INTEGER, birt_m INTEGER, src_h INTEGER, src_m INTEGER,
        deat_d TEXT, deat_h INTEGER, deat_m INTEGER, dsrc_h INTEGER, dsrc_m INTEGER,
        sex TEXT, plac TEXT, deat_plac TEXT, note TEXT, PRIMARY KEY(chat, xref));
    CREATE TABLE IF NOT EXISTS fam(
        chat INTEGER NOT NULL, xref TEXT NOT NULL, adhoc INTEGER NOT NULL DEFAULT 0,
        husb TEXT, wife TEXT,
        marr_d TEXT, marr_plac TEXT, div_d TEXT, div_plac TEXT, note TEXT, PRIMARY KEY(chat, xref));
    CREATE TABLE IF NOT EXISTS chil(
        chat INTEGER NOT NULL, fam TEXT NOT NULL, indi TEXT NOT NULL,
        adopted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(chat, fam, indi));
    CREATE TABLE IF NOT EXISTS links(
        id INTEGER PRIMARY KEY AUTOINCREMENT, chat INTEGER NOT NULL,
        p TEXT NOT NULL, c TEXT NOT NULL, who TEXT, fam TEXT,
        cmid INTEGER NOT NULL DEFAULT 0, pairCand TEXT, UNIQUE(chat, p, c));
    CREATE TABLE IF NOT EXISTS sent(
        chat INTEGER NOT NULL, key TEXT NOT NULL, last_year INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(chat, key));
    CREATE TABLE IF NOT EXISTS settings(
        chat INTEGER PRIMARY KEY, config TEXT NOT NULL DEFAULT '{}');
    CREATE INDEX IF NOT EXISTS lr_indi_event_key ON indi(chat,name,birt_d);`;

function ensureSchema(sdb, platform = 'vk') {
    sdb.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; BEGIN IMMEDIATE');
    try {
        const hadGroups = sdb.prepare("SELECT 1 FROM sqlite_schema WHERE name='lr_group_access'").get();
        const columns = table => sdb.prepare(`PRAGMA table_info(${table})`).all().map(col => col.name);
        const migrated = columns('indi').includes('chat_id');
        if (migrated) {
            for (const name of ['indi', 'fam', 'chil', 'edges', 'settings']) sdb.exec(`ALTER TABLE ${name} RENAME TO lr_old_${name}`);
        }
        sdb.exec(treeSql);
        if (migrated) {
            for (const [name, fields] of Object.entries({
                indi: 'xref,name,birt_d,birt_h,birt_m,src_h,src_m,deat_d,deat_h,deat_m,dsrc_h,dsrc_m,sex,plac,deat_plac,note,birt_abt,deat_abt',
                fam: 'xref,adhoc,husb,wife,marr_d,marr_plac,div_d,div_plac,note,marr_abt,div_abt',
                chil: 'fam,indi,adopted',
            })) {
                for (const col of fields.split(',')) {
                    if (!columns(name).includes(col)) sdb.exec(`ALTER TABLE ${name} ADD COLUMN ${col} INTEGER`);
                }
                const values = fields.split(',').map(col => ['adhoc', 'adopted'].includes(col) ? `COALESCE(${col},0)` : col);
                sdb.exec(`INSERT INTO ${name}(rowid,chat,${fields}) SELECT id,chat_id,${values.join(',')} FROM lr_old_${name}`);
            }
            sdb.exec(`INSERT INTO links(id,chat,p,c,who,fam,pairCand)
                SELECT id,chat_id,parent,child,who,fam_xref,pair_cand FROM lr_old_edges;
                INSERT INTO settings(chat,config) SELECT chat_id,config FROM lr_old_settings;
                DROP TABLE lr_old_indi; DROP TABLE lr_old_fam; DROP TABLE lr_old_chil; DROP TABLE lr_old_edges; DROP TABLE lr_old_settings;`);
        }
        sdb.exec(`
    CREATE TABLE IF NOT EXISTS lr_import(chat INTEGER PRIMARY KEY, id TEXT NOT NULL, from_id INTEGER NOT NULL,
        name TEXT NOT NULL, content TEXT NOT NULL, ts INTEGER NOT NULL, message_id INTEGER);
    CREATE TABLE IF NOT EXISTS lr_import_panel(chat INTEGER NOT NULL, panel INTEGER NOT NULL, source INTEGER NOT NULL,
        from_id INTEGER NOT NULL, file_id TEXT NOT NULL, file_name TEXT NOT NULL, PRIMARY KEY(chat,panel));
    CREATE TABLE IF NOT EXISTS lr_delete(chat INTEGER PRIMARY KEY, id TEXT NOT NULL, from_id INTEGER NOT NULL,
        name TEXT NOT NULL, content TEXT NOT NULL, ts INTEGER NOT NULL, message_id INTEGER);
    CREATE TABLE IF NOT EXISTS ged_drops(chat_id INTEGER PRIMARY KEY, from_id INTEGER NOT NULL,
        file_name TEXT NOT NULL, content TEXT NOT NULL, ts INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS focus_view(id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL, pkey TEXT NOT NULL, radius INTEGER NOT NULL, ts INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_focus_msg ON focus_view(chat_id,message_id);
    CREATE TABLE IF NOT EXISTS voice_greetings(
        source_key TEXT PRIMARY KEY, source_peer INTEGER NOT NULL, source_cmid INTEGER NOT NULL,
        stereo_cmid INTEGER, media_kind TEXT NOT NULL DEFAULT '',
        person_key TEXT NOT NULL DEFAULT '', sent_count INTEGER NOT NULL DEFAULT 0, anchor_cmid INTEGER);
    CREATE TABLE IF NOT EXISTS voice_gift_copies(
        peer INTEGER NOT NULL, cmid INTEGER NOT NULL, source_key TEXT NOT NULL, PRIMARY KEY(peer, cmid));
    CREATE INDEX IF NOT EXISTS voice_gift_copy_source ON voice_gift_copies(source_key);
    CREATE TABLE IF NOT EXISTS voice_gift_days(
        day TEXT NOT NULL, scope INTEGER NOT NULL, person_key TEXT NOT NULL, PRIMARY KEY(day, scope, person_key));
    CREATE TABLE IF NOT EXISTS voice_gift_choices(
        id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, scope INTEGER NOT NULL, person_key TEXT NOT NULL,
        source_key TEXT NOT NULL, source_peer INTEGER NOT NULL, source_cmid INTEGER NOT NULL, counted INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS voice_gift_choice_day ON voice_gift_choices(day, scope, person_key);
    CREATE INDEX IF NOT EXISTS voice_gift_choice_source ON voice_gift_choices(source_key);
    CREATE TABLE IF NOT EXISTS lr_inbox(update_id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);`);
        sdb.exec(stateSql.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS '));
        sdb.exec(groupsSql.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS '));
        if (!columns('lr_group_access').includes('prompt_text')) sdb.exec('ALTER TABLE lr_group_access ADD COLUMN prompt_text TEXT');
        if (!columns('voice_gift_copies').includes('original_pick')) sdb.exec('ALTER TABLE voice_gift_copies ADD COLUMN original_pick TEXT');
        sdb.exec(`CREATE TABLE IF NOT EXISTS lr_voice_list (peer INTEGER NOT NULL, cmid INTEGER NOT NULL, parts TEXT NOT NULL,
            PRIMARY KEY(peer,cmid))`);
        if (sdb.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='group_access'").get()) {
            sdb.exec(`INSERT OR IGNORE INTO lr_group_access(chat_id,status,inviter_id,message_id)
                SELECT peer,status,inviter_id,prompt_cmid FROM group_access;
                DROP TABLE group_access;`);
        }
        if (platform === 'vk' || !hadGroups) sdb.exec(`INSERT OR IGNORE INTO lr_group_access(chat_id,status)
            SELECT chat,'approved' FROM (SELECT chat FROM indi UNION SELECT chat FROM fam UNION SELECT chat FROM chil
                UNION SELECT chat FROM links UNION SELECT chat FROM settings UNION SELECT chat FROM sent
                UNION SELECT chat_id FROM focus_view UNION SELECT chat_id FROM ged_drops)
            WHERE chat${platform === 'vk' ? '>2000000000 AND NOT EXISTS (SELECT 1 FROM meta WHERE k=\'groupAccessMigrated\')' : '<0'};`);
        if (platform === 'vk') sdb.exec("INSERT OR IGNORE INTO meta(k,v) VALUES ('groupAccessMigrated','1')");
        sdb.exec('DROP TABLE IF EXISTS voice_list_panels');
        if (columns('voice_greetings').includes('stereo_url'))
            sdb.exec('ALTER TABLE voice_greetings DROP COLUMN stereo_url');
        for (const [t, c, ty] of [["indi", "note", "TEXT"], ["fam", "note", "TEXT"],
            ["indi", "deat_plac", "TEXT"],
            // признаки примерных дат (юбилеи по ним не оповещаются)
            ["indi", "birt_abt", "INTEGER"], ["indi", "deat_abt", "INTEGER"],
            ["fam", "marr_abt", "INTEGER"], ["fam", "div_abt", "INTEGER"],
            ["voice_greetings", "stereo_cmid", "INTEGER"],
            ["voice_greetings", "media_kind", "TEXT NOT NULL DEFAULT ''"],
            ["voice_greetings", "person_key", "TEXT NOT NULL DEFAULT ''"],
            ["voice_greetings", "sent_count", "INTEGER NOT NULL DEFAULT 0"], ["voice_greetings", "anchor_cmid", "INTEGER"]]) {
            if (!columns(t).includes(c)) sdb.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${ty}`);
        }
        sdb.exec(`CREATE TRIGGER IF NOT EXISTS voice_gift_source_deleted AFTER DELETE ON voice_greetings BEGIN
            DELETE FROM voice_gift_copies WHERE source_key=OLD.source_key;
            DELETE FROM voice_gift_choices WHERE source_key=OLD.source_key;
        END;
        CREATE TRIGGER IF NOT EXISTS voice_gift_source_changed AFTER UPDATE OF person_key, source_cmid ON voice_greetings
        WHEN OLD.person_key<>NEW.person_key OR OLD.source_cmid<>NEW.source_cmid BEGIN
            DELETE FROM voice_gift_choices WHERE source_key=OLD.source_key;
            DELETE FROM voice_gift_copies WHERE source_key=OLD.source_key AND OLD.source_cmid<>NEW.source_cmid;
        END;
        CREATE TRIGGER IF NOT EXISTS voice_gift_choice_counted AFTER UPDATE OF counted ON voice_gift_choices
        WHEN OLD.counted=0 AND NEW.counted=1 BEGIN
            UPDATE voice_greetings SET sent_count=sent_count+1 WHERE source_key=NEW.source_key;
        END;`);
        const legacy = ["orth", "islam", "bud", "cath", "jud", "fynny", "trim", "bell"];
        const cols = new Set(columns('settings'));
        if (!cols.has("config") || legacy.some(key => cols.has(key))) {
            if (!cols.has("config")) sdb.exec("ALTER TABLE settings ADD COLUMN config TEXT NOT NULL DEFAULT '{}'");
            for (const key of legacy) if (cols.has(key)) sdb.exec("ALTER TABLE settings DROP COLUMN " + key);
        }
        sdb.exec('COMMIT');
    } catch (err) {
        sdb.exec('ROLLBACK');
        throw err;
    }
}

function createStore(file) {
    let sdb;
    function sq() {
        if (sdb) return sdb;
        const connection = new DatabaseSync(file);
        try { ensureSchema(connection); }
        catch (err) { connection.close(); throw err; }
        return sdb = connection;
    }
    const qa = (sql, ...a) => sq().prepare(sql).all(...a);
    const q1 = (sql, ...a) => sq().prepare(sql).get(...a);
    const qr = (sql, ...a) => sq().prepare(sql).run(...a);
    return { sq, qa, q1, qr, close() { if (sdb) { sdb.close(); sdb = null; } } };
}
module.exports = { createStore, ensureSchema };
