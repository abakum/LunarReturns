import { db } from 'sdk';
import { eq } from 'sdk/db';
import { importTaskState } from '../schema.js';

const key = (chatId, panelId) => [eq(importTaskState.chatId, chatId), eq(importTaskState.panelId, panelId)];

export const importTaskStatus = (chatId, panelId) => db.select({ status: importTaskState.status, fromId: importTaskState.fromId }).from(importTaskState)
    .where(...key(chatId, panelId)).get();

export async function startImportTask(chatId, panelId, fromId) {
    const current = await db.select().from(importTaskState).where(eq(importTaskState.chatId, chatId)).get();
    // A newer panel must not evict a job that is already modifying the tree.
    if (current && (current.panelId >= panelId || current.status === 'applying')) return false;
    const result = current
        ? await db.update(importTaskState).set({ panelId, fromId, status: 'queued' }).where(...key(chatId, current.panelId), eq(importTaskState.status, current.status)).run()
        : await db.insert(importTaskState).values({ chatId, panelId, fromId, status: 'queued' })
            .onConflictDoNothing({ target: importTaskState.chatId }).run();
    return result.rowsAffected === 1;
}

export async function setImportTaskStatus(chatId, panelId, from, status) {
    const result = await db.update(importTaskState).set({ status }).where(...key(chatId, panelId), eq(importTaskState.status, from)).run();
    return result.rowsAffected === 1;
}

export async function releaseImportTask(chatId, panelId, status) {
    await db.delete(importTaskState).where(...key(chatId, panelId), eq(importTaskState.status, status)).run();
}

export const importStopMarkup = panelId => ({ inline_keyboard: [[{ text: '⏹ Стоп', callback_data: `import:stop:${panelId}` }]] });
