'use strict';

function logCallback(log, platform, { chat, messageId, callback, payload }) {
    log.log('кнопка: ' + JSON.stringify({ platform, chat: chat ?? null, message_id: messageId ?? null,
        callback: callback ?? null, payload: payload ?? null }));
}

function logPollingCallback(log, platform, query) {
    if (!query) return;
    logCallback(log, platform, { chat: query.message?.chat?.id, messageId: query.message?.message_id,
        callback: query.id, payload: query.data });
}

module.exports = { logCallback, logPollingCallback };
