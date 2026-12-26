import { db } from 'sdk';
import { eq } from 'sdk/db';
import { gedImportPanel } from '../schema.js';

const panelChat = chatId => eq(gedImportPanel.chatId, chatId);

export const cloudImportPanels = {
    current: chatId => db.select({ panelId: gedImportPanel.panelId }).from(gedImportPanel).where(panelChat(chatId)).get(),
    async save(chatId, panelId, sourceId, fromId, fileId, fileName, previous) {
        const vals = { panelId, sourceId, fromId, fileId, fileName };
        const result = previous
            ? await db.update(gedImportPanel).set(vals).where(panelChat(chatId), eq(gedImportPanel.panelId, previous.panelId)).run()
            : await db.insert(gedImportPanel).values({ chatId, ...vals }).onConflictDoNothing({ target: gedImportPanel.chatId }).run();
        return result.rowsAffected === 1;
    },
    match: (chatId, panelId, sourceId) => db.select().from(gedImportPanel)
        .where(panelChat(chatId), eq(gedImportPanel.panelId, panelId), eq(gedImportPanel.sourceId, sourceId)).get(),
    async remove(chatId, panelId, sourceId) {
        const result = await db.delete(gedImportPanel)
            .where(panelChat(chatId), eq(gedImportPanel.panelId, panelId), eq(gedImportPanel.sourceId, sourceId)).run();
        return result.rowsAffected === 1;
    },
};
