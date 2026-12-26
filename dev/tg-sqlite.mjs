// Local implementation of the sdk/db subset used by tgcloud.
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { groupStore, importStore, importPanelStore, initState, groupsSql, legacyGroupsSql, stateSql, legacy, withCreator } from '../../tgcloud/lib/local-state.cjs';
import { ensureSchema } from '../../tgcloud/lib/local-sqlite.cjs';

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
    }, notNull() { this.required = true; return this; }, default(value) { this.initial = value; return this; },
    deprecated() { return this; } };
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
    const t = { ...cols, [columns]: cols, [tableName]: quote(name), deprecated() { return this; } };
    definitions.set(name, `CREATE TABLE ${t[tableName]} (${Object.values(cols).map(columnSql).join(', ')})`);
    for (const idx of Object.values(extras?.(t) ?? {})) {
        definitions.set(idx.name, `CREATE UNIQUE INDEX ${quote(idx.name)} ON ${t[tableName]} (${columnNames(idx.cols)})`);
    }
    const tree = ['indi', 'fam', 'chil', 'edges', 'settings'].includes(name);
    if (!tree) return t;
    const physical = Object.fromEntries(Object.entries(cols).filter(([key]) => name !== 'settings' || ['chatId', 'config'].includes(key))
        .map(([key, col]) => [key, { ...col,
        name: col.name === 'chat_id' ? 'chat' : name === 'edges' ?
            ({ parent: 'p', child: 'c', fam_xref: 'fam', pair_cand: 'pairCand' }[col.name] ?? col.name)
            : col.name === 'id' && name !== 'settings' ? 'rowid' : col.name,
    }]));
    return { ...physical, [columns]: physical, [tableName]: quote(name === 'edges' ? 'links' : name) };
}

const meta = 'lr_poll_state';
const groups = 'lr_group_access';
let sqlite;
const transaction = new AsyncLocalStorage();
let writing, interruptible;
async function quiet() {
    while (writing && transaction.getStore()?.gate !== writing) await writing;
}
async function isolated(run) {
    while (writing && transaction.getStore()?.gate !== writing) await writing;
    return run();
}
export function openState(file, botId, loadSnapshot) {
    if (sqlite) throw new Error('Local Telegram database already open');
    const connection = new DatabaseSync(file);
    try {
        const existing = new Map(connection.prepare("SELECT name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all()
            .map(row => [row.name, row.sql]));
        const expected = new Map([[meta, stateSql], ...definitions]);
        const hasGroups = existing.has(groups);
        if (hasGroups) expected.set(groups, existing.get(groups) === legacyGroupsSql ? legacyGroupsSql : groupsSql);
        if (existing.size) {
            const previousMeta = existing.get(meta);
            const legacyTree = connection.prepare('PRAGMA table_info(indi)').all().some(col => col.name === 'chat_id');
            if (![stateSql, legacy, withCreator].includes(previousMeta) || legacyTree && (existing.size !== expected.size
                || [...expected].some(([name, ddl]) => name !== meta && existing.get(name) !== ddl)))
                throw new Error('Local Telegram database schema is incompatible');
            if (connection.prepare(`SELECT bot_id FROM ${meta} WHERE id=1`).get()?.bot_id !== botId)
                throw new Error('Local database belongs to another bot; use separate state');
        }
        ensureSchema(connection, 'polling');
        connection.exec('BEGIN IMMEDIATE');
        const state = initState(connection, botId);
        if (loadSnapshot && connection.prepare('PRAGMA user_version').get().user_version === 0) {
            const snapshot = loadSnapshot();
            if (snapshot && state.offset === 0 && state.ownerId() == null) {
                const insert = connection.prepare(`INSERT OR IGNORE INTO ${groups}(chat_id,status,title,inviter_id) VALUES (?,?,?,?)`);
                for (const [key, row] of Object.entries(snapshot.groups ?? {})) {
                    const id = Number(key);
                    if (!Number.isSafeInteger(id) || !id || !['approved', 'denied'].includes(row?.status)) continue;
                    insert.run(id, row.status, typeof row.title === 'string' ? row.title : null,
                        Number.isSafeInteger(row.inviterId) ? row.inviterId : null);
                }
                if (Number.isSafeInteger(snapshot.ownerId) && snapshot.ownerId > 0) state.claimOwner(snapshot.ownerId);
                state.save(snapshot.offset);
                state.offset = snapshot.offset;
            }
            connection.exec('PRAGMA user_version=1');
        }
        connection.exec('COMMIT');
        sqlite = connection;
        const guard = methods => Object.fromEntries(Object.entries(methods).map(([key, fn]) => [key, (...args) => isolated(() => fn(...args))]));
        return { ...state, ...guard(groupStore(connection)), ownerId: () => isolated(state.ownerId),
            claimOwner: id => isolated(() => state.claimOwner(id)), connection, imports: guard(importStore(connection)), deletions: guard(importStore(connection, true)),
            importPanels: guard(importPanelStore(connection)),
            isolated,
            quiet,
            importWriting: () => Boolean(interruptible),
            async replaceTree(run, work) {
                while (writing) await writing;
                this?.pollSignal?.throwIfAborted();
                work?.signal.throwIfAborted();
                connection.exec('BEGIN IMMEDIATE');
                let release;
                writing = new Promise(resolve => { release = resolve; });
                interruptible = work;
                if (work) work.writing = true;
                try {
                    return await transaction.run({ gate: writing, work }, async () => {
                        const result = await run();
                        await work?.checkpoint(false, true);
                        connection.exec('COMMIT');
                        if (work) work.committed = true;
                        return result;
                    });
                }
                catch (err) { connection.exec('ROLLBACK'); throw err; }
                finally { if (work) work.writing = false; interruptible = undefined; writing = undefined; release(); }
            }, close() { sqlite = undefined; connection.close(); } };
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
async function changes(query, params) {
    return isolated(async () => {
        const work = transaction.getStore()?.work;
        work?.signal.throwIfAborted();
        const rowsAffected = sqlite.prepare(query).run(...params).changes;
        if (work) await work.checkpoint(rowsAffected > 0);
        return { rowsAffected };
    });
}
const assignments = fields => fields.map(([name, value]) => `${name}=${value.text}`).join(', ');
const parameters = fields => fields.flatMap(([, value]) => value.params);

export const db = {
    select(fields) {
        return { from(t) {
            const selected = fields ?? t[columns];
            const query = (...terms) => {
                const where = and(...terms);
                const statement = sqlite.prepare(`SELECT ${project(selected)} FROM ${t[tableName]} WHERE ${where.text}`);
                return { all: () => isolated(() => statement.all(...where.params).map(row => decode(row, selected))),
                    get: () => isolated(() => decode(statement.get(...where.params), selected)),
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
                    const promise = isolated(() => sqlite.prepare(`${query} RETURNING ${project(selected)}`)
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
        return isolated(() => sqlite.prepare(`SELECT count(*) AS count FROM ${t[tableName]} WHERE ${where.text}`).get(...where.params).count);
    },
};
