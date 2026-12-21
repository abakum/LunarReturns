"use strict";

const { DatabaseSync } = require('node:sqlite');

function createStore(DB_FILE) {
    let sdb = null;

    function sq() {
        if (sdb) return sdb;
        sdb = new DatabaseSync(DB_FILE);
        sdb.exec(`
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
    CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);`);
        sdb.exec(`BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS group_access(peer INTEGER PRIMARY KEY, status TEXT NOT NULL, inviter_id INTEGER, prompt_cmid INTEGER);
            INSERT OR IGNORE INTO group_access(peer,status)
                SELECT chat,'approved' FROM (SELECT chat FROM indi UNION SELECT chat FROM fam UNION SELECT chat FROM chil
                    UNION SELECT chat FROM links UNION SELECT chat FROM settings UNION SELECT chat FROM sent)
                WHERE chat>2000000000 AND NOT EXISTS (SELECT 1 FROM meta WHERE k='groupAccessMigrated');
            INSERT OR IGNORE INTO meta(k,v) VALUES ('groupAccessMigrated','1');
            COMMIT;`);
        // WAL: запись в разы быстрее и чтения не блокируются записью; цена —
        // при обрыве питания может откатиться последний коммит (для бота ок).
        // busy_timeout — дождаться чужой записи вместо мгновенного «locked».
        // synchronous=NORMAL — на соединение; journal_mode=WAL персистентный
        sdb.exec("PRAGMA journal_mode=WAL");
        sdb.exec("PRAGMA synchronous=NORMAL");
        sdb.exec("PRAGMA busy_timeout=3000");
        sdb.exec('DROP TABLE IF EXISTS voice_list_panels');
        if (qa('PRAGMA table_info(voice_greetings)').some(col => col.name === 'stereo_url'))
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
            const cols = qa("PRAGMA table_info(" + t + ")");
            if (!cols.some(x => x.name === c)) { try { qr("ALTER TABLE " + t + " ADD COLUMN " + c + " " + ty); } catch (e) { /* уже есть */ } }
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
        const settingsColumns = () => new Set(sdb.prepare("PRAGMA table_info(settings)").all().map(col => col.name));
        let cols = settingsColumns();
        if (!cols.has("config") || legacy.some(key => cols.has(key))) {
            sdb.exec("BEGIN IMMEDIATE");
            try {
                cols = settingsColumns();
                if (!cols.has("config")) sdb.exec("ALTER TABLE settings ADD COLUMN config TEXT NOT NULL DEFAULT '{}'");
                for (const key of legacy) if (cols.has(key)) sdb.exec("ALTER TABLE settings DROP COLUMN " + key);
                sdb.exec("COMMIT");
            } catch (e) {
                sdb.exec("ROLLBACK");
                throw e;
            }
        }
        return sdb;
    }
    const qa = (sql, ...a) => sq().prepare(sql).all(...a);
    const q1 = (sql, ...a) => sq().prepare(sql).get(...a);
    const qr = (sql, ...a) => sq().prepare(sql).run(...a);
    return { sq, qa, q1, qr, close() { if (sdb) { sdb.close(); sdb = null; } } };
}
module.exports = { createStore };
