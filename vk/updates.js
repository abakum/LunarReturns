"use strict";

const messageNew = require('./handlers/message_new.js');
const messageEvent = require('./handlers/message_event.js');
const messageReactionEvent = require('./handlers/message_reaction_event.js');
const { logCallback } = require('../tgcloud/lib/callback-log.cjs');
const { decodeCard, isCardClose } = require('../tgcloud/lib/card-buttons.cjs');

const handlers = new Map([
    ['message_new', messageNew],
    ['message_event', messageEvent],
    ['message_reaction_event', messageReactionEvent],
]);

function createUpdateRouter(deps, byPeer) {
    async function invoke(handler, payload, peerId, source, update = null, groupId = deps.groupId) {
        if (handler === messageEvent) logCallback(console, 'vk', { chat: peerId, messageId: payload.conversation_message_id,
            callback: payload.event_id || payload.id, payload: deps.unpay(payload.payload) });
        if (source === 'long_poll' && await deps.routeGroupAccess?.(update.type, payload, peerId)) return;
        if (deps.groupAllowed?.(peerId) === false) return;
        const run = () => handler(payload, { deps, peerId, source, update, groupId, ownerId: deps.ownerId });
        try {
            return await (source === 'long_poll' && deps.withWorkerUpdate ? deps.withWorkerUpdate(peerId, run) : run());
        } catch (e) {
            if (!deps.isWorkerCancelled?.(e)) throw e;
        }
    }

    return {
        longPoll(update, groupId, trace) {
            if (!update?.object || (groupId && Number(update.group_id) !== groupId)) return;
            const reaction = typeof update.type === 'string' && update.type.includes('reaction');
            const handler = handlers.get(reaction ? 'message_reaction_event' : update.type);
            if (!handler) return;
            const payload = handler === messageNew ? update.object.message || update.object : update.object;
            const peerId = payload?.peer_id;
            if (peerId == null) return;
            if (deps.groupAllowed?.(peerId) === false) {
                if (handler === messageNew || handler === messageEvent)
                    return byPeer(peerId, () => invoke(handler, payload, peerId, 'long_poll', update, groupId));
                return;
            }
            if (handler === messageEvent && (deps.hasDnaExport || deps.cancelWorkerIndicator || deps.voiceLibrary)) {
                const p = deps.unpay(payload.payload);
                const card = decodeCard(p?.card);
                const close = p === 'close' || p?.c === 'close' || (p?.c === 'dateless' && p.a === 'close')
                    || isCardClose(card, peerId);
                if (p?.c === 'voice:cancel' || p?.c === 'work:cancel' || (close && deps.hasDnaExport?.(peerId, payload.conversation_message_id))) {
                    return byPeer(peerId, () => invoke(handler, payload, peerId, 'long_poll', update, groupId),
                        trace && trace(update, payload), true);
                }
            }
            if (reaction) console.log('reaction upd:', JSON.stringify(payload).slice(0, 400));
            return byPeer(peerId, () => invoke(handler, payload, peerId, 'long_poll', update, groupId),
                trace && trace(update, payload));
        },
        catchUp(message, peerId) {
            // Replay runs before Long Poll and keeps its existing sequential error/timing boundary.
            return invoke(messageNew, message, peerId, 'catch_up');
        },
        async direct(type, payload) {
            const handler = handlers.get(type);
            if (handler && payload?.peer_id != null)
                return invoke(handler, payload, payload.peer_id, 'direct');
        },
    };
}

module.exports = { createUpdateRouter };
