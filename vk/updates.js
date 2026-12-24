"use strict";

const messageNew = require('./handlers/message_new.js');
const messageEvent = require('./handlers/message_event.js');
const messageReactionEvent = require('./handlers/message_reaction_event.js');
const { logCallback } = require('../tgcloud/lib/callback-log.cjs');
const { decodeCard, isCardClose } = require('../tgcloud/lib/card-buttons.cjs');
const { createEventRouter } = require('../runtime/event-router.cjs');

const router = createEventRouter({ message_new: messageNew, message_event: messageEvent, message_reaction_event: messageReactionEvent });

function createUpdateRouter(deps, byPeer) {
    async function invoke(event, groupId = deps.groupId) {
        const { type, payload, chatId: peerId, source, update } = event;
        if (type === 'message_event') logCallback(console, 'vk', { chat: peerId, messageId: payload.conversation_message_id,
            callback: payload.event_id || payload.id, payload: deps.unpay(payload.payload) });
        if (source === 'long_poll' && await deps.routeGroupAccess?.(update.type, payload, peerId)) return;
        if (deps.groupAllowed?.(peerId) === false) return;
        const run = () => router.invoke(event, { deps, peerId, source, update, groupId, ownerId: deps.ownerId });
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
            const type = reaction ? 'message_reaction_event' : update.type;
            if (!router.accepts(type)) return;
            const payload = type === 'message_new' ? update.object.message || update.object : update.object;
            const peerId = payload?.peer_id;
            if (peerId == null) return;
            const run = () => invoke({ type, payload, chatId: peerId, source: 'long_poll', update }, groupId);
            if (deps.groupAllowed?.(peerId) === false) {
                if (type === 'message_new' || type === 'message_event') return byPeer(peerId, run);
                return;
            }
            if (type === 'message_event' && (deps.hasDnaExport || deps.cancelWorkerIndicator || deps.voiceLibrary)) {
                const p = deps.unpay(payload.payload);
                const card = decodeCard(p?.card);
                const close = p === 'close' || p?.c === 'close' || (p?.c === 'dateless' && p.a === 'close')
                    || isCardClose(card, peerId);
                if (p?.c === 'voice:cancel' || p?.c === 'work:cancel' || (close && deps.hasDnaExport?.(peerId, payload.conversation_message_id))) {
                    return byPeer(peerId, run,
                        trace && trace(update, payload), true);
                }
            }
            if (reaction) console.log('reaction upd:', JSON.stringify(payload).slice(0, 400));
            return byPeer(peerId, run,
                trace && trace(update, payload));
        },
        catchUp(message, peerId) {
            // Replay runs before Long Poll and keeps its existing sequential error/timing boundary.
            return invoke({ type: 'message_new', payload: message, chatId: peerId, source: 'catch_up', update: null });
        },
        async direct(type, payload) {
            if (router.accepts(type) && payload?.peer_id != null)
                return invoke({ type, payload, chatId: payload.peer_id, source: 'direct', update: null });
        },
    };
}

module.exports = { createUpdateRouter };
