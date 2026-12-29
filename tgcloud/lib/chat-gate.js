import { db } from 'sdk';
import { eq } from 'sdk/db';
import { gedExportJob } from '../schema.js';

const keyOf = chatId => `chat:${chatId}`;
// A lease outlives an invocation and the queued handoff. Compare the owner on every transition.
const expires = () => Date.now() + 60000;
export const readGate = chatId => db.select().from(gedExportJob).where(eq(gedExportJob.key, keyOf(chatId))).get();
const readerPrefix = chatId => `read:${chatId}:`;
export async function hasOtherReaders(chatId, row) {
    const [result] = await db.all(`SELECT job_key AS key, progress, expires FROM ged_export_job
        WHERE substr(job_key,1,length(:prefix))=:prefix AND expires>:now AND job_key<>:key LIMIT 1`,
    { ':prefix': readerPrefix(chatId), ':now': Date.now(), ':key': row.key });
    return Boolean(result);
}
export const readExportGate = (chatId, id) => db.select().from(gedExportJob)
    .where(eq(gedExportJob.key, readerPrefix(chatId) + id)).get();

export const sourceExportGates = (chatId, panel) => db.all(`SELECT job_key AS key, progress, expires FROM ged_export_job
    WHERE substr(job_key,1,length(:prefix))=:prefix AND expires>:now
    AND json_extract(progress,'$.kind')='callback' AND (json_extract(progress,'$.source')=:panel OR json_extract(progress,'$.replacement')=:panel)`,
{ ':prefix': readerPrefix(chatId), ':now': Date.now(), ':panel': panel });
const panelKey = (chatId, panel) => `panel:${chatId}:${panel}`;
const activeOrigin = `substr(job_key,1,length(:prefix))=:prefix AND expires>:now
    AND json_extract(progress,'$.origin')=1 AND (json_extract(progress,'$.source')=:panel OR json_extract(progress,'$.replacement')=:panel)`;
const retiredOrigin = `substr(job_key,1,length(:prefix))=:prefix AND json_extract(progress,'$.retiredSource')=:panel`;
export async function acquireSourcePanel(chatId, panel, identity, closing = false, cancellingSource = null) {
    const now = Date.now();
    const row = { key: panelKey(chatId, panel), progress: JSON.stringify({ identity, started: now }), expires: now + 18000 };
    const result = await db.run(`INSERT INTO ged_export_job (job_key,progress,expires)
        SELECT :key,:progress,:expires WHERE NOT EXISTS (
            SELECT 1 FROM ged_export_job WHERE (${retiredOrigin}) OR ((${activeOrigin}) AND (
                :closing=0 OR json_extract(progress,'$.source') IS NOT COALESCE(:source,:panel)
            ))
        )
        ON CONFLICT(job_key) DO UPDATE SET progress=excluded.progress, expires=excluded.expires WHERE ged_export_job.expires<=:now`,
    { ':key': row.key, ':progress': row.progress, ':expires': row.expires, ':now': now, ':closing': +closing,
        ':prefix': readerPrefix(chatId), ':panel': panel, ':source': cancellingSource });
    return result.rowsAffected === 1 ? row : null;
}

const match = row => [eq(gedExportJob.key, row.key), eq(gedExportJob.progress, row.progress)];
export const releaseGate = row => db.delete(gedExportJob).where(...match(row)).run();

export function retireSourcePanel(row) {
    return db.run(`UPDATE ged_export_job SET expires=:retain,progress='{}' WHERE job_key=:key AND progress=:progress AND expires=:expires`,
        { ':retain': Date.now() + 86400000, ':key': row.key, ':progress': row.progress, ':expires': row.expires });
}

export async function updateGate(row, state, notBefore = 0) {
    const next = { ...row, progress: JSON.stringify(state), expires: Math.max(expires(), notBefore + 60000) };
    return (await db.update(gedExportJob).set({ progress: next.progress, expires: next.expires }).where(...match(row)).run()).rowsAffected === 1 ? next : null;
}

export async function acquireGate(chatId, state) {
    const prior = await readGate(chatId);
    if (prior) return prior.expires <= Date.now() ? updateGate(prior, state) : null;
    const row = { key: keyOf(chatId), progress: JSON.stringify(state), expires: expires() };
    return (await db.insert(gedExportJob).values(row).onConflictDoNothing({ target: gedExportJob.key }).run()).rowsAffected === 1 ? row : null;
}

export async function withChatGate(chatId, identity, busy, run, journal, operation = 'mutation') {
    const row = await admit(chatId, { status: 'update', identity, started: Date.now() });
    if (!row) return busy();
    journal?.step(`tree.WO.set operation=${operation}`);
    try { return await run(); }
    finally {
        if ((await releaseGate(row)).rowsAffected === 1) journal?.event(`tree.WO.clear operation=${operation}`);
    }
}

export async function withChatReader(chatId, identity, busy, run, journal) {
    const row = await acquireExportGate(chatId, `view:${identity}`, { status: 'view', started: Date.now() });
    if (!row) return busy();
    journal?.step('tree.RO.set operation=view');
    try { return await run(); }
    finally {
        if ((await releaseGate(row)).rowsAffected === 1) journal?.event('tree.RO.clear operation=view');
    }
}

export const acquireExportGate = (chatId, id, state, expiresAt) => admit(chatId, state, id, expiresAt);

async function admit(chatId, state, id, expiresAt) {
    const writer = keyOf(chatId);
    const row = { key: id == null ? writer : readerPrefix(chatId) + id, progress: JSON.stringify(state), expires: expiresAt ?? expires() };
    const source = state.origin ? { ':panel': state.source, ':panelKey': panelKey(chatId, state.source) } : {};
    // Checking and claiming in separate SDK calls permits a reader and writer to race.
    const result = await db.run(`INSERT INTO ged_export_job (job_key,progress,expires)
        SELECT :key,:progress,:expires WHERE NOT EXISTS (
            SELECT 1 FROM ged_export_job WHERE expires>:now AND (
                job_key=:writer OR (:write=1 AND substr(job_key,1,length(:prefix))=:prefix)
            )${state.origin ? ` OR (job_key=:panelKey AND expires>:now) OR (${activeOrigin}) OR (${retiredOrigin})` : ''}
        ) ON CONFLICT(job_key) DO UPDATE SET progress=excluded.progress, expires=excluded.expires
        WHERE ged_export_job.expires<=:now AND COALESCE(json_extract(ged_export_job.progress,'$.exportWatchdog'),0)<>1`,
    { ':key': row.key, ':progress': row.progress, ':expires': row.expires, ':now': Date.now(), ':writer': writer,
        ':write': id == null ? 1 : 0, ':prefix': readerPrefix(chatId), ...source });
    return result.rowsAffected === 1 ? row : null;
}
