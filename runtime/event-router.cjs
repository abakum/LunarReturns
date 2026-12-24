'use strict';

function createEventRouter(handlers) {
    const registry = new Map(Object.entries(handlers));
    return {
        accepts: type => registry.has(type),
        invoke({ type, payload }, context) { return registry.get(type)?.(payload, context); },
    };
}

function pollingEvent(update, source = 'live') {
    const type = update.message ? 'message' : update.callback_query ? 'callback_query' : 'my_chat_member';
    const payload = update[type];
    return { type, payload, update, chatId: payload?.message?.chat?.id ?? payload?.chat?.id, source };
}

module.exports = { createEventRouter, pollingEvent };
