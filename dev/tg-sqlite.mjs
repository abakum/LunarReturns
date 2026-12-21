// Local implementation of the sdk/db subset used by tgcloud.
import { DatabaseSync } from 'node:sqlite';

const quote = name => `"${name.replaceAll('"', '""')}"`;
const bind = value => typeof value === 'boolean' ? Number(value) : value ?? null;
const fragment = (text, params = []) => ({ text, params });
export function sql(strings, ...values) {
    let text = strings[0];
    const params = [];
    values.forEach((value, i) => {
        const part = value && typeof value.text === 'string' && Array.isArray(value.params) ? value : fragment('?', [bind(value)]);
        text += part.text + strings[i + 1];
        params.push(...part.params);
    });
    return fragment(text, params);
}
sql.raw = text => fragment(text);

function column(name, type, boolean = false) {
    return { name, type, boolean, primaryKey({ autoIncrement = false } = {}) {
        this.primary = true; this.autoIncrement = autoIncrement; return this;
    }, notNull() { this.required = true; return this; }, default(value) { this.initial = value; return this; } };
}
export const integer = (name, options) => column(name, 'INTEGER', options?.mode === 'boolean');
export const text = name => column(name, 'TEXT');
// The transport SDK reexports these, but the local schema does not use them.
const unsupported = () => { throw new Error('Unsupported local SDK operation'); };
export const boolean = name => integer(name, { mode: 'boolean' });
export const json = unsupported, index = unsupported, check = unsupported;
export const uniqueIndex = name => ({ on: (...cols) => ({ name, cols }) });
const definitions = new Map();
const columns = Symbol('columns');
const tableName = Symbol('table name');

function columnSql(col) {
    const value = bind(col.initial);
    const literal = typeof value === 'string' ? "'" + value.replaceAll("'", "''") + "'" : value === null ? 'NULL' : String(value);
    return `${quote(col.name)} ${col.type}${col.primary ? ' PRIMARY KEY' : ''}${col.autoIncrement ? ' AUTOINCREMENT' : ''}`
        + `${col.required ? ' NOT NULL' : ''}${Object.hasOwn(col, 'initial') ? ` DEFAULT ${literal}` : ''}`;
}

export function table(name, cols, extras) {
    const t = { ...cols, [columns]: cols, [tableName]: quote(name) };
    definitions.set(name, `CREATE TABLE ${t[tableName]} (${Object.values(cols).map(columnSql).join(', ')})`);
    for (const idx of Object.values(extras?.(t) ?? {})) {
        definitions.set(idx.name, `CREATE UNIQUE INDEX ${quote(idx.name)} ON ${t[tableName]} (${columnNames(idx.cols)})`);
    }
    return t;
}

const meta = 'lr_poll_state';
const groups = 'lr_group_access';
let sqlite;
export function openState(file, botId) {
    if (sqlite) throw new Error('Local Telegram database already open');
    const connection = new DatabaseSync(file);
    try {
        connection.exec('BEGIN IMMEDIATE');
        const existing = new Map(connection.prepare("SELECT name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all()
            .map(row => [row.name, row.sql]));
        const legacyMetaSql = `CREATE TABLE ${meta} (id INTEGER PRIMARY KEY CHECK (id=1), bot_id INTEGER NOT NULL, offset INTEGER NOT NULL)`;
        const creatorMetaSql = legacyMetaSql.slice(0, -1) + ', creator_id INTEGER)';
        const metaSql = legacyMetaSql.slice(0, -1) + ', ownerId INTEGER)';
        const groupsSql = `CREATE TABLE ${groups} (chat_id INTEGER PRIMARY KEY, status TEXT NOT NULL, title TEXT, inviter_id INTEGER, message_id INTEGER)`;
        const expected = new Map([[meta, metaSql], ...definitions]);
        const hasGroups = existing.has(groups);
        if (hasGroups) expected.set(groups, groupsSql);
        let offset = 0;
        if (!existing.size) {
            for (const ddl of expected.values()) connection.exec(ddl);
            connection.prepare(`INSERT INTO ${meta}(id, bot_id, offset) VALUES (1, ?, 0)`).run(botId);
        } else {
            const previousMeta = existing.get(meta);
            if (existing.size !== expected.size || [...expected].some(([name, ddl]) => existing.get(name) !== ddl
                && !(name === meta && [legacyMetaSql, creatorMetaSql].includes(previousMeta))))
                throw new Error('Local Telegram database schema is incompatible');
            const state = connection.prepare(`SELECT bot_id, offset FROM ${meta} WHERE id=1`).get();
            if (!state || !Number.isSafeInteger(state.offset) || state.offset < 0) throw new Error('Invalid local Telegram cursor');
            if (state.bot_id !== botId) throw new Error('Local Telegram database belongs to another bot; use separate state');
            if (previousMeta === legacyMetaSql) connection.exec(`ALTER TABLE ${meta} ADD COLUMN ownerId INTEGER`);
            else if (previousMeta === creatorMetaSql) {
                connection.exec(`ALTER TABLE ${meta} RENAME TO ${meta}_old; ${metaSql};
                    INSERT INTO ${meta} SELECT id, bot_id, offset, creator_id FROM ${meta}_old;
                    DROP TABLE ${meta}_old;`);
            }
            offset = state.offset;
        }
        if (!hasGroups) {
            connection.exec(groupsSql);
            connection.exec(`INSERT INTO ${groups}(chat_id,status)
                SELECT chat_id,'approved' FROM (SELECT chat_id FROM indi UNION SELECT chat_id FROM fam
                    UNION SELECT chat_id FROM chil UNION SELECT chat_id FROM edges UNION SELECT chat_id FROM settings
                    UNION SELECT chat_id FROM focus_view UNION SELECT chat_id FROM ged_drops) WHERE chat_id<0`);
        }
        connection.exec('COMMIT');
        sqlite = connection;
        const claim = connection.prepare(`UPDATE ${meta} SET ownerId=? WHERE id=1 AND ownerId IS NULL`);
        return { offset, claimOwner(userId) { claim.run(userId); },
            ownerId() { return connection.prepare(`SELECT ownerId FROM ${meta} WHERE id=1`).get().ownerId; },
            group(chatId) { return connection.prepare(`SELECT * FROM ${groups} WHERE chat_id=?`).get(chatId); },
            addGroup(chatId, title, inviter, rejoined) {
                connection.prepare(`INSERT INTO ${groups}(chat_id,status,title,inviter_id) VALUES (?,'pending',?,?)
                    ON CONFLICT(chat_id) ${rejoined ? "DO UPDATE SET status='pending', title=excluded.title, inviter_id=excluded.inviter_id, message_id=NULL" : 'DO NOTHING'}`)
                    .run(chatId, title ?? null, inviter ?? null);
            },
            pendingGroups() { return connection.prepare(`SELECT * FROM ${groups} WHERE status='pending' AND message_id IS NULL`).all(); },
            savePrompt(chatId, messageId) { connection.prepare(`UPDATE ${groups} SET message_id=? WHERE chat_id=?`).run(messageId, chatId); },
            decide(chatId, status, messageId) {
                return connection.prepare(`UPDATE ${groups} SET status=? WHERE chat_id=? AND status='pending' AND message_id=?`)
                    .run(status, chatId, messageId).changes === 1;
            },
            save(next) { connection.prepare(`UPDATE ${meta} SET offset=? WHERE id=1`).run(next); },
            close() { sqlite = undefined; connection.close(); } };
    } catch (err) {
        connection.close();
        throw err;
    }
}

function columnNames(cols) { return cols.map(col => quote(col.name)).join(', '); }
const compare = (col, op, value) => fragment(`${quote(col.name)} ${op} ?`, [bind(value)]);
export const eq = (col, value) => value == null ? fragment(`${quote(col.name)} IS NULL`) : compare(col, '=', value);
export const ne = (col, value) => value == null ? fragment(`${quote(col.name)} IS NOT NULL`) : compare(col, '<>', value);
export const gt = (col, value) => compare(col, '>', value);
export const gte = (col, value) => compare(col, '>=', value);
export const lt = (col, value) => compare(col, '<', value);
export const lte = (col, value) => compare(col, '<=', value);
export const asc = unsupported, desc = unsupported;
export const inArray = (col, values) => values.length ? fragment(`${quote(col.name)} IN (${values.map(() => '?').join(', ')})`, values.map(bind)) : fragment('0');
const combine = (op, terms, empty) => terms.length
    ? fragment(`(${terms.map(term => term.text).join(op)})`, terms.flatMap(term => term.params)) : fragment(empty);
export const and = (...terms) => combine(' AND ', terms, '1');
export const or = (...terms) => combine(' OR ', terms, '0');
export const not = term => fragment(`NOT (${term.text})`, term.params);

const project = fields => Object.entries(fields).map(([key, col]) => `${quote(col.name)} AS ${quote(key)}`).join(', ');
const decode = (row, fields) => row ? Object.fromEntries(Object.entries(row).map(([key, value]) =>
    [key, fields[key].boolean && value !== null ? Boolean(value) : value])) : null;
const fieldsOf = (t, values) => Object.entries(values).map(([key, value]) => {
    if (!Object.hasOwn(t[columns], key)) throw new Error(`Unknown local SQLite column: ${key}`);
    return [quote(t[columns][key].name), value?.params && typeof value.text === 'string' ? value : fragment('?', [bind(value)])];
});
const changes = (query, params) => ({ rowsAffected: sqlite.prepare(query).run(...params).changes });
const assignments = fields => fields.map(([name, value]) => `${name}=${value.text}`).join(', ');
const parameters = fields => fields.flatMap(([, value]) => value.params);

export const db = {
    select(fields) {
        return { from(t) {
            const selected = fields ?? t[columns];
            const query = (...terms) => {
                const where = and(...terms);
                const statement = sqlite.prepare(`SELECT ${project(selected)} FROM ${t[tableName]} WHERE ${where.text}`);
                return { async all() { return statement.all(...where.params).map(row => decode(row, selected)); },
                    async get() { return decode(statement.get(...where.params), selected); },
                    async values() { return (await this.all()).map(Object.values); } };
            };
            return { where: query, all: () => query().all(), get: () => query().get(), values: () => query().values() };
        } };
    },
    insert(t) {
        return { values(values) {
            const fields = fieldsOf(t, values);
            let query = `INSERT INTO ${t[tableName]} (${fields.map(([name]) => name).join(', ')}) VALUES (${fields.map(([, value]) => value.text).join(', ')})`;
            const params = parameters(fields);
            const conflict = target => target ? ` (${columnNames(Array.isArray(target) ? target : [target])})` : '';
            return {
                onConflictDoUpdate({ target, set }) {
                    const updates = fieldsOf(t, set);
                    query += ` ON CONFLICT${conflict(target)} DO UPDATE SET ${assignments(updates)}`;
                    params.push(...parameters(updates));
                    return this;
                },
                onConflictDoNothing({ target } = {}) { query += ` ON CONFLICT${conflict(target)} DO NOTHING`; return this; },
                returning(selected = t[columns]) {
                    const promise = Promise.resolve().then(() => sqlite.prepare(`${query} RETURNING ${project(selected)}`)
                        .all(...params).map(row => decode(row, selected)));
                    promise.run = () => promise;
                    return promise;
                },
                async run() { return changes(query, params); },
            };
        } };
    },
    update(t) {
        return { set(values) { return { where(...terms) { return { async run() {
            const fields = fieldsOf(t, values), where = and(...terms);
            return changes(`UPDATE ${t[tableName]} SET ${assignments(fields)} WHERE ${where.text}`, [...parameters(fields), ...where.params]);
        } }; } }; } };
    },
    delete(t) {
        return { where(...terms) { return { async run() {
            const where = and(...terms);
            return changes(`DELETE FROM ${t[tableName]} WHERE ${where.text}`, where.params);
        } }; } };
    },
    async $count(t, ...terms) {
        const where = and(...terms);
        return sqlite.prepare(`SELECT count(*) AS count FROM ${t[tableName]} WHERE ${where.text}`).get(...where.params).count;
    },
};
