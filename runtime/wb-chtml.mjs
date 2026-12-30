import { advanceViewer } from '../tgcloud/lib/viewer-relay.js';
import { guardGedcom } from '../tgcloud/lib/gedcom-job.js';

const wbArtifactLimit = 32 * 1024 * 1024;

// Written by the polling process before each task. The same owner is checked in
// the worker's INSERT, so a late step cannot write after cancellation.
export const wbViewerSchema = `CREATE TABLE IF NOT EXISTS lr_chtml_job (
    job_key TEXT PRIMARY KEY, step INTEGER NOT NULL, progress TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS lr_chtml_block (job_key TEXT NOT NULL, kind TEXT NOT NULL, seq INTEGER NOT NULL,
    content TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(job_key,kind,seq));`;

export function readWbViewerOutput(db, key, size) {
    const data = Buffer.alloc(size);
    let pos = 0, seq = 0;
    for (const row of db.prepare("SELECT seq,content FROM lr_chtml_block WHERE job_key=? AND kind='bytes' ORDER BY seq").iterate(key)) {
        const block = Buffer.from(row.content, 'hex');
        if (row.seq !== seq++ || pos + block.length > size) throw new Error('Incomplete HTML output');
        block.copy(data, pos);
        pos += block.length;
    }
    if (pos !== size) throw new Error('Incomplete HTML output');
    return data;
}

export async function runWbViewerStep(db, { chatId, key, step, budgetMs, gate }, trace) {
    const deadline = Date.now() + budgetMs;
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
    const storage = {
        all: (sql, args) => db.prepare(sql.replaceAll('ged_export_part', 'lr_chtml_block')).all(args),
        run: (sql, args) => ({ rowsAffected: db.prepare(sql.replaceAll('ged_export_part', 'lr_chtml_block')).run(args).changes }),
    };
    const readPages = async function* (chat, until, table, fields, options) {
        await options.journal.checkpoint(`${options.stage}.read.${table}`);
        await options.beforePage?.();
        guardGedcom(until);
        const columns = fields.split(' ').map(name => {
            const physical = name === 'id' ? 'rowid' : name === 'parent' ? 'p' : name === 'child' ? 'c' : name.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
            return `${physical} AS ${name}`;
        });
        const page = db.prepare(`SELECT ${columns.join(',')} FROM ${table === 'edges' ? 'links' : table}
            WHERE chat=? AND rowid>? ORDER BY rowid LIMIT ?`).all(chat, options.cursor ?? 0, options.pageRows);
        options.onPage({ after: page.at(-1)?.id ?? options.cursor ?? 0, size: options.pageRows, done: page.length < options.pageRows });
        yield page;
    };
    return advanceViewer(chatId, JSON.parse(progress), { deadline, journal, key, outputKey: key, check, progress: check,
        storage, readPages, localArtifactLimit: wbArtifactLimit, batchAnnotations: true, resumeGedcomRecords: true,
        owner: () => ({ sql: owns, args: owner() }) });
}
