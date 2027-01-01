import { advanceViewer } from '../tgcloud/lib/viewer-relay.js';
import { gedcomBudget, guardGedcom } from '../tgcloud/lib/gedcom-job.js';
import { treeReadPageRows } from '../tgcloud/lib/tree-read-page.js';
import { viewerOutput, viewerReadBytes, viewerReadLimit, viewerSize, viewerWriteBytes } from '../tgcloud/lib/viewer-io.js';

// Written by the polling process before each task. The same owner is checked in
// the worker's INSERT, so a late step cannot write after cancellation.
export const wbViewerSchema = `CREATE TABLE IF NOT EXISTS lr_chtml_job (
    job_key TEXT PRIMARY KEY, step INTEGER NOT NULL, progress TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS lr_chtml_block (job_key TEXT NOT NULL, kind TEXT NOT NULL, seq INTEGER NOT NULL,
    content TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(job_key,kind,seq));`;

function boundedRows(rows) {
    if (rows.length > treeReadPageRows || viewerSize(rows) > viewerReadBytes)
        throw new Error('SQLite response size limit');
    return rows;
}

function storageFor(db) {
    return {
        all: (sql, args) => boundedRows(db.prepare(sql.replaceAll('ged_export_part', 'lr_chtml_block')).all(args)),
        run: (sql, args) => {
            if (viewerSize(args) > viewerWriteBytes) throw new Error('SQLite write size limit');
            return { rowsAffected: db.prepare(sql.replaceAll('ged_export_part', 'lr_chtml_block')).run(args).changes };
        },
    };
}

export function readWbViewerOutput(db, key, size, check) {
    return viewerOutput(storageFor(db), key, size, check);
}

export async function runWbViewerStep(db, { chatId, key, step, gate, deadline = Date.now() + gedcomBudget, inputBytes }, trace) {
    const owns = 'EXISTS(SELECT 1 FROM lr_chtml_job WHERE job_key=:stand AND step=:step AND expires>:now)'
        + ' AND EXISTS(SELECT 1 FROM ged_export_job WHERE job_key=:gate AND progress=:owner AND expires>:now)';
    const owner = () => ({ ':stand': key, ':step': step, ':now': Date.now(), ':gate': gate.key, ':owner': gate.progress });
    const owned = db.prepare(`SELECT 1 WHERE ${owns}`);
    const check = () => {
        guardGedcom(deadline);
        if (!owned.get(owner())) throw new Error('HTML stand ownership lost');
    };
    check();
    const { progress } = db.prepare('SELECT progress FROM lr_chtml_job WHERE job_key=? AND step=?').get(key, step);
    const journal = { step: trace, checkpoint: trace };
    const readPages = async function* (chat, until, table, fields, options) {
        await options.journal.checkpoint(`${options.stage}.read.${table}`);
        await options.beforePage?.();
        guardGedcom(until);
        const columns = fields.split(' ').map(name => {
            const physical = name === 'id' ? 'rowid' : name === 'parent' ? 'p' : name === 'child' ? 'c' : name.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
            return `${physical} AS ${name}`;
        });
        const query = db.prepare(`SELECT ${columns.join(',')} FROM ${table === 'edges' ? 'links' : table}
            WHERE chat=? AND rowid>? ORDER BY rowid LIMIT ?`);
        const cursor = options.cursor ?? 0;
        for (let size = options.pageRows;; size >>= 1) {
            check();
            const page = query.all(chat, cursor, size);
            if (viewerSize(page) > viewerReadBytes) {
                if (size === 1) throw viewerReadLimit('Строка древа превышает предел чтения базы.');
                continue;
            }
            options.onPage({ after: page.at(-1)?.id ?? cursor, size, done: page.length < size });
            yield page;
            return;
        }
    };
    return advanceViewer(chatId, JSON.parse(progress), { deadline, journal, key, outputKey: key, check, progress: check,
        storage: storageFor(db), readPages, inputBytes,
        owner: () => ({ sql: owns, args: owner() }) });
}
