'use strict';

const { inboxTransaction } = require('../../runtime/sqlite-inbox.cjs');

const positiveId = n => Number.isSafeInteger(n) && n > 0;
const postId = msg => !msg.out && !msg.action && msg.from_id > 0 && positiveId(msg.conversation_message_id)
    ? msg.conversation_message_id : null;

function vkInbox(db, community, initialDate) {
    db.exec(`CREATE TABLE IF NOT EXISTS lr_vk_cursor (
        id INTEGER PRIMARY KEY CHECK(id=1), community INTEGER NOT NULL, ts TEXT NOT NULL, initial_date INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS lr_vk_history (peer INTEGER PRIMARY KEY, cmid INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS lr_vk_inbox (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, peer INTEGER NOT NULL,
            cmid INTEGER, replay INTEGER NOT NULL, urgent TEXT, payload TEXT, applied INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS lr_vk_inbox_ready ON lr_vk_inbox(peer,replay,seq) WHERE payload IS NOT NULL;
        CREATE INDEX IF NOT EXISTS lr_vk_inbox_post ON lr_vk_inbox(peer,cmid) WHERE cmid IS NOT NULL;
        CREATE INDEX IF NOT EXISTS lr_vk_inbox_urgent ON lr_vk_inbox(seq) WHERE urgent IS NOT NULL AND payload IS NOT NULL;`);
    const current = db.prepare('SELECT community,ts,initial_date FROM lr_vk_cursor WHERE id=1');
    const saved = current.get();
    if (saved && saved.community !== community) throw new Error('VK inbox belongs to another community');
    const cursor = db.prepare(`INSERT INTO lr_vk_cursor(id,community,ts,initial_date) VALUES (1,?,?,?)
        ON CONFLICT(id) DO UPDATE SET ts=excluded.ts`);
    const boundary = db.prepare('SELECT cmid FROM lr_vk_history WHERE peer=?');
    const insert = db.prepare(`INSERT INTO lr_vk_inbox(key,peer,cmid,replay,urgent,payload) VALUES (?,?,?,?,?,?)
        ON CONFLICT(key) DO UPDATE SET seq=excluded.seq, replay=0, payload=excluded.payload
        WHERE lr_vk_inbox.replay=1 AND lr_vk_inbox.payload IS NOT NULL AND lr_vk_inbox.applied=0 AND excluded.replay=0`);
    const next = db.prepare(`SELECT seq,peer,cmid,replay,applied FROM lr_vk_inbox i
        WHERE payload IS NOT NULL AND ((replay=0 AND seq=(SELECT seq FROM lr_vk_inbox l
        WHERE l.peer=i.peer AND l.replay=0 AND l.payload IS NOT NULL ORDER BY seq LIMIT 1)) OR
        (replay=1 AND seq=(SELECT seq FROM lr_vk_inbox r WHERE r.peer=i.peer AND r.replay=1
        AND r.payload IS NOT NULL ORDER BY cmid LIMIT 1))) ORDER BY seq`);
    const urgent = db.prepare(`SELECT seq,peer,cmid,replay,applied,urgent FROM lr_vk_inbox
        WHERE urgent IS NOT NULL AND payload IS NOT NULL ORDER BY seq`);
    const event = db.prepare('SELECT payload FROM lr_vk_inbox WHERE seq=?');
    const replayOf = db.prepare('SELECT seq FROM lr_vk_inbox WHERE key=? AND replay=1');
    const markApplied = db.prepare('UPDATE lr_vk_inbox SET applied=1 WHERE seq=?');
    const done = db.prepare('UPDATE lr_vk_inbox SET payload=NULL WHERE seq=?');
    const remove = db.prepare('DELETE FROM lr_vk_inbox WHERE seq=?');
    const pending = db.prepare('SELECT 1 FROM lr_vk_inbox WHERE peer=? AND cmid<=? AND payload IS NOT NULL LIMIT 1');
    const advance = db.prepare(`INSERT INTO lr_vk_history(peer,cmid) VALUES (?,?)
        ON CONFLICT(peer) DO UPDATE SET cmid=max(cmid,excluded.cmid)`);
    const prune = db.prepare('DELETE FROM lr_vk_inbox WHERE peer=? AND cmid<=? AND payload IS NULL');
    const peers = db.prepare(`SELECT chat AS peer FROM indi UNION SELECT chat FROM links
        UNION SELECT peer FROM lr_vk_history UNION SELECT peer FROM lr_vk_inbox`);
    const dirty = db.prepare('SELECT DISTINCT peer FROM lr_vk_inbox WHERE cmid IS NOT NULL AND payload IS NULL');
    const since = saved?.initial_date ?? initialDate;

    function add(key, peer, cmid, replay, kind, payload) {
        if (cmid !== null && cmid <= (boundary.get(peer)?.cmid ?? 0)) return;
        insert.run(key, peer, cmid, replay, kind ?? null, JSON.stringify(payload));
    }
    return {
        since, cursor: () => current.get()?.ts,
        setCursor: ts => cursor.run(community, ts, since),
        receive(from, ts, updates, normalize, urgency, trace, active) {
            if (!updates.length && from === ts) return current.get()?.ts === from;
            return inboxTransaction(db, () => {
                if (current.get()?.ts !== from) return false;
                for (const [index, update] of updates.entries()) {
                    const normalized = normalize(update, community);
                    if (!normalized) continue;
                    const { type, payload, chatId: peer } = normalized;
                    const cmid = type === 'message_new' ? postId(payload) : null;
                    const id = payload.event_id ?? update.event_id ?? (type === 'message_event' ? payload.id : undefined);
                    const key = cmid !== null ? `post:${peer}:${cmid}` : id ? `event:${type}:${peer}:${id}`
                        : JSON.stringify([from, index]);
                    if (cmid !== null && active?.(replayOf.get(key)?.seq)) continue;
                    add(key, peer, cmid, 0, urgency(normalized), { update, trace: trace?.(update, payload) });
                }
                cursor.run(community, ts, since);
                return true;
            });
        },
        boundary: peer => boundary.get(peer)?.cmid ?? 0,
        peers: () => peers.all().map(row => row.peer),
        dirty: () => dirty.all().map(row => row.peer),
        stage(peer, posts, history) {
            inboxTransaction(db, () => {
                for (const message of posts) {
                    const cmid = postId(message);
                    if (cmid !== null) add(`post:${peer}:${cmid}`, peer, cmid, 1, null, { message: history(message) });
                }
            });
        },
        confirm(peer, upper) {
            return inboxTransaction(db, () => {
                if (pending.get(peer, upper)) return false;
                advance.run(peer, upper);
                prune.run(peer, upper);
                return true;
            });
        },
        heads: () => next.all(),
        urgent: () => urgent.all(),
        load: row => JSON.parse(event.get(row.seq).payload),
        complete: row => (row.cmid === null ? remove : done).run(row.seq),
        apply(row, action, applied = () => true) {
            return inboxTransaction(db, () => {
                const result = action();
                // A committed mutation may outlive the handler's final network response.
                if (applied(result)) markApplied.run(row.seq);
                return result;
            });
        },
    };
}

module.exports = { vkInbox, positiveId, postId };
