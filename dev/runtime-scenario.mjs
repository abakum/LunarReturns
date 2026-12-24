import assert from 'node:assert/strict';

// All adapters feed provider updates via polling; only their wire shapes differ.
export function checkRuntimeScenario({ toast, order, people }) {
    assert.match(toast, /отмен/i);
    assert.deepEqual(order, ['other chat', 'cancelled', 'same chat']);
    assert.deepEqual(people, ['Анна', 'После']);
}

// The local polling tests have the same Bot API wire format.
export function pollingRuntimeScenario({ chat, otherChat, user, message, firstId, contents, messageId, people, importPanel }) {
    const prompt = Promise.withResolvers(), uploading = Promise.withResolvers(), other = Promise.withResolvers();
    const abortUpload = Promise.withResolvers();
    const order = [];
    let backup, toast;
    const tap = (update_id, panel, id) => ({ update_id, callback_query: {
        id, data: panel.data, from: { id: user, is_bot: false },
        message: panel.message ?? { chat: { id: chat, type: 'private' }, message_id: panel.messageId },
    } });
    const updates = [{ update_id: firstId, message: { ...message(firstId, chat, undefined).message,
        document: { file_id: 'file', file_name: 'tree.ged' } } }];
    const onReply = async (method, args, signal) => {
        if (method === 'sendMessage' && args.text.startsWith('🧬 Файл')) prompt.resolve({ messageId: messageId(),
            message: importPanel?.(messageId(), args, updates[0].message), data: args.reply_markup.inline_keyboard[0][1].callback_data });
        if (method === 'sendMessage' && args.text === '🧬 Резерв прежнего древа ⏳') backup = {
            messageId: messageId(), data: args.reply_markup.inline_keyboard[0][0].callback_data,
        };
        if (method === 'editMessageMedia') {
            uploading.resolve();
            if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            abortUpload.resolve();
            signal.throwIfAborted();
        }
        if (method === 'sendMessage' && args.chat_id === otherChat) { order.push('other chat'); other.resolve(); }
        if (method === 'answerCallbackQuery' && args.callback_query_id === 'cancel-backup') { toast = args.text; order.push('cancelled'); }
        if (method === 'sendMessage' && args.text.startsWith('После')) order.push('same chat');
    };
    return { updates, document: contents, onReply, async next(offset) {
        if (offset === firstId + 1) return [tap(firstId + 1, await prompt.promise, 'replace')];
        if (offset === firstId + 2) { await uploading.promise; return [message(firstId + 2, chat, 'После 2000-01-07'), message(firstId + 3, otherChat, '/')]; }
        if (offset === firstId + 4) {
            await other.promise;
            assert.deepEqual(await people(), ['Анна']);
            return [tap(firstId + 4, backup, 'cancel-backup')];
        }
    }, async verify() {
        await abortUpload.promise;
        checkRuntimeScenario({ toast, order, people: await people() });
    } };
}
