// Мок sdk/db для локальной отладки (dev/repl.mjs / dev/sync-check.mjs копируют
// в node_modules/sdk). In-memory таблицы, персистентность — JSON-дамп всех
// таблиц (LR_DEV_DB): schema.js и query-билдер работают с ними как есть.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DB_FILE = process.env.LR_DEV_DB || 'dev/tg-db.json';
const state = { tables: {} };
const definitions = new Map();

function save() {
    fs.mkdirSync(path.dirname(DB_FILE) || '.', { recursive: true });
    const out = {};
    for (const [name, rows] of Object.entries(state.tables)) out[name] = rows;
    fs.writeFileSync(DB_FILE, JSON.stringify(out, null, 1) + '\n');
}

function load() {
    try {
        const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        if (parsed && typeof parsed === 'object')
            for (const [name, rows] of Object.entries(parsed))
                if (Array.isArray(rows)) state.tables[name] = rows;
    } catch { /* нет файла или повреждён — пусто */ }
}
load();

const tables = () => state.tables;
const rows = t => (tables()[t.__name] = tables()[t.__name] || []);
const cond = c => {
    if (!c) return () => true;
    if (c.__and) return r => c.__and.every(x => cond(x)(r));
    if (c.__or) return r => c.__or.some(x => cond(x)(r));
    if (c.__in) return r => c.in.includes(r[c.prop]);
    if (c.__cond) return r => r[c.prop] === c.val;
    return () => true;
};
const match = cs => r => cs.every(c => cond(c)(r));

// ---- schema DSL ----
class Col {
    constructor(name, opts) { this.__col = name; this.__opts = opts || {}; }
    primaryKey() { return this; }
    notNull() { return this; }
    unique() { return this; }
    default() { return this; }
    deprecated() { return this; }
    generatedAlwaysAs() { return this; }
}
class Idx {
    on() { return this; }
    where() { return this; }
}
const integer = (n, o) => new Col(n, o);
const text = (n, o) => new Col(n, o);
const boolean = (n, o) => new Col(n, o);
const json = (n, o) => new Col(n, o);
const index = () => new Idx();
const uniqueIndex = () => new Idx();
const check = () => new Idx();
const sql = (strings, ...vals) => {
    let text = strings[0];
    const params = [];
    for (let i = 0; i < vals.length; i++) {
        const val = vals[i];
        text += (val?.__sql ?? '?') + strings[i + 1];
        params.push(...(val?.__vals ?? [val]));
    }
    return { __sql: text, __vals: params };
};
sql.raw = text => ({ __sql: text, __vals: [] });

function table(name, cols, extras) {
    const t = { __name: name, deprecated() { return this; } };
    for (const k of Object.keys(cols)) {
        const c = cols[k];
        c.__prop = k;
        t[k] = c;
    }
    if (extras) { try { extras(t); } catch { /* индексы моку не нужны */ } }
    definitions.set(name, cols);
    return t;
}

// ---- query builder ----
const project = (r, fields) => fields
    ? Object.fromEntries(Object.entries(fields).map(([key, col]) => [key, r[col.__prop]]))
    : { ...r };
const finish = (t, conds, fields) => ({
    async all() { return rows(t).filter(match(conds)).map(r => project(r, fields)); },
    async get() { const a = await this.all(); return a.length ? a[0] : null; },
    async values() { const a = await this.all(); return a.map(Object.values); },
});

const select = fields => ({
    from: t => ({
        where: (...cs) => finish(t, cs, fields),
        all: () => finish(t, [], fields).all(),
        get: () => finish(t, [], fields).get(),
        values: () => finish(t, [], fields).values(),
    }),
});

let patchDb;
function applyInsert(t, rec, persist = true) {
    const list = rows(t);
    const conflict = rec.__conflict;
    if (conflict) {
        const props = Array.isArray(conflict.target) ? conflict.target.map(x => x.__prop) : [conflict.target.__prop];
        const found = list.find(r => props.every(p => r[p] === rec[p]));
        if (found) {
            const updates = Object.entries(conflict.set).map(([key, value]) => {
                if (value?.__sql === undefined) return [key, value];
                // Evaluate the settings patch against the stored config, using SQLite JSON semantics.
                patchDb ??= new DatabaseSync(':memory:');
                const row = patchDb.prepare(`SELECT ${value.__sql} AS value FROM (SELECT ? AS config)`)
                    .get(...value.__vals, found.config ?? null);
                return [key, row.value];
            });
            Object.assign(found, Object.fromEntries(updates));
            if (persist) save();
            return { ...found };
        }
    }
    if (rec.__ignore) {
        const props = Array.isArray(rec.__ignoreTarget) ? rec.__ignoreTarget.map(x => x.__prop) : [rec.__ignoreTarget.__prop];
        const found = list.find(r => props.every(p => r[p] === rec[p]));
        if (found) return null;
    }
    const maxId = list.reduce((m, r) => Math.max(m, r.id || 0), 0);
    const row = { ...rec };
    delete row.__conflict;
    delete row.__ignore;
    delete row.__ignoreTarget;
    row.id = maxId + 1;
    list.push(row);
    if (persist) save();
    return { ...row };
}

const insert = t => ({
    values(v) {
        const recs = (Array.isArray(v) ? v : [v]).map(row => ({ ...row }));
        const wrap = (row, fields) => {
            // .returning().run() — как в реальном sdk: промис с методом run()
            const p = Promise.resolve(row.map(r => project(r, fields)));
            p.run = () => p;
            return p;
        };
        return {
            onConflictDoUpdate({ target, set }) { for (const rec of recs) rec.__conflict = { target, set }; return this; },
            onConflictDoNothing({ target }) { for (const rec of recs) { rec.__ignore = true; rec.__ignoreTarget = target; } return this; },
            returning(fields) { return wrap(recs.map(rec => applyInsert(t, rec)).filter(Boolean), fields); },
            async run() {
                const rowsAffected = recs.map(rec => applyInsert(t, rec, false)).filter(Boolean).length;
                if (rowsAffected) save();
                return { rowsAffected };
            },
        };
    },
});

const update = t => ({
    set(fields) {
        return {
            where: (...cs) => ({
                async run() {
                    const hit = rows(t).filter(match(cs));
                    hit.forEach(r => Object.assign(r, fields));
                    save();
                    return { rowsAffected: hit.length };
                },
            }),
        };
    },
});

const del = t => ({
    where: (...cs) => ({
        async run() {
            const before = rows(t).length;
            tables()[t.__name] = rows(t).filter(r => !match(cs)(r));
            save();
            return { rowsAffected: before - tables()[t.__name].length };
        },
    }),
});

const eq = (col, val) => ({ __cond: true, prop: col.__prop, val });
function withSqlMirror(run, only) {
    const mirror = new DatabaseSync(':memory:');
    try {
        for (const [table, cols] of definitions) {
            if (only && !only.includes(table)) continue;
            const properties = Object.keys(cols), names = Object.values(cols).map(col => col.__col);
            mirror.exec(`CREATE TABLE ${table} (${names.join(',')})`);
            if (table === 'ged_export_job') mirror.exec('CREATE UNIQUE INDEX gate_key ON ged_export_job(job_key)');
            const insert = mirror.prepare(`INSERT INTO ${table} VALUES (${names.map(() => '?').join(',')})`);
            for (const row of state.tables[table] ?? []) insert.run(...properties.map(key => typeof row[key] === 'boolean' ? Number(row[key]) : row[key] ?? null));
        }
        return run(mirror);
    } finally { mirror.close(); }
}
const db = {
    select, insert, update,
    delete: del,
    $count: async (t, ...cs) => rows(t).filter(match(cs)).length,
    async all(query, params) {
        if (query.startsWith('SELECT job_key AS key, progress, expires FROM ged_export_job'))
            return withSqlMirror(mirror => mirror.prepare(query).all(params), ['ged_export_job']);
        const tree = / FROM (indi|chil|fam|edges) WHERE chat_id=:chat AND id>:after ORDER BY id LIMIT :size$/.exec(query)?.[1];
        if (!query.includes(' AS text_bytes') && !tree) throw new Error('Unsupported SQL in SDK mock');
        if (tree) return withSqlMirror(mirror => mirror.prepare(query).all(params), [tree]);
        return withSqlMirror(mirror => mirror.prepare(query).all(params));
    },
    async run(query, params) {
        if (query.startsWith('INSERT INTO ged_export_job (job_key,progress,expires)')) return withSqlMirror(mirror => {
            const result = mirror.prepare(query).run(params);
            state.tables.ged_export_job = mirror.prepare('SELECT job_key AS key, progress, expires FROM ged_export_job').all();
            if (result.changes) save();
            return { rowsAffected: result.changes };
        }, ['ged_export_job']);
        if (query.startsWith('INSERT INTO runtime_journal (chat_id, content)')) {
            patchDb ??= new DatabaseSync(':memory:');
            patchDb.exec(`CREATE TABLE IF NOT EXISTS runtime_journal (chat_id INTEGER PRIMARY KEY, content TEXT); DELETE FROM runtime_journal`);
            const list = state.tables.runtime_journal ??= [];
            const index = list.findIndex(row => row.chatId === params[':chat']);
            if (index >= 0) {
                const { chatId, content } = list[index];
                patchDb.prepare('INSERT INTO runtime_journal VALUES (?,?)').run(chatId, content);
            }
            const result = patchDb.prepare(query).run(params);
            if (result.changes) {
                const row = { ...patchDb.prepare('SELECT chat_id AS chatId, content FROM runtime_journal').get() };
                if (index < 0) list.push(row);
                else list[index] = row;
                save();
            }
            return { rowsAffected: result.changes };
        }
        if (!/^DELETE FROM ged_drops WHERE chat_id=:chat AND ts=:ts AND file_name=:name\s+AND NOT EXISTS \(SELECT 1 FROM ged_import_panel WHERE chat_id=:chat\)$/.test(query))
            throw new Error('Unsupported SQL in SDK mock');
        const chatId = params[':chat'];
        if (state.tables.ged_import_panel?.some(row => row.chatId === chatId)) return { rowsAffected: 0 };
        const before = state.tables.ged_drops ?? [];
        state.tables.ged_drops = before.filter(row => row.chatId !== chatId || row.ts !== params[':ts'] || row.fileName !== params[':name']);
        save();
        return { rowsAffected: before.length - state.tables.ged_drops.length };
    },
};

const ne = () => ({}), gt = () => ({}), gte = () => ({}), lt = () => ({}), lte = () => ({});
const asc = () => ({}), desc = () => ({});
const inArray = (col, vals) => ({ __in: true, prop: col.__prop, in: vals ?? [] });
const not = () => ({});
const and = (...cs) => ({ __cond: true, __and: cs });
const or = (...cs) => ({ __cond: true, __or: cs });
export {
    table, integer, text, boolean, json, index, uniqueIndex, check, sql,
    eq, db, ne, gt, gte, lt, lte, asc, desc, inArray, not, and, or,
};
