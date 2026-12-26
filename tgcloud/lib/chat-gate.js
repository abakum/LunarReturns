import { db } from 'sdk';
import { eq } from 'sdk/db';
import { gedExportJob } from '../schema.js';

const keyOf = chatId => `chat:${chatId}`;
// A lease outlives an invocation and the queued handoff. Compare the owner on every transition.
const expires = () => Date.now() + 60000;
export const readGate = chatId => db.select().from(gedExportJob).where(eq(gedExportJob.key, keyOf(chatId))).get();
const match = row => [eq(gedExportJob.key, row.key), eq(gedExportJob.progress, row.progress)];
export const releaseGate = row => db.delete(gedExportJob).where(...match(row)).run();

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

export async function withChatGate(chatId, identity, busy, run) {
    const row = await acquireGate(chatId, { status: 'update', identity, started: Date.now() });
    if (!row) return busy();
    try { return await run(); }
    finally { await releaseGate(row); }
}
