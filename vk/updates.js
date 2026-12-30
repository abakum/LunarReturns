"use strict";

const messageNew = require('./handlers/message_new.js');
const messageEvent = require('./handlers/message_event.js');
const messageReactionEvent = require('./handlers/message_reaction_event.js');
const { logCallback } = require('../tgcloud/lib/callback-log.cjs');
const { decodeCard, isCardClose } = require('../tgcloud/lib/card-buttons.cjs');
const { createEventRouter } = require('../runtime/event-router.cjs');

const router = createEventRouter({ message_new: messageNew, message_event: messageEvent, message_reaction_event: messageReactionEvent });

function createUpdateRouter(deps, byPeer) {
    async function invoke(event, groupId = deps.groupId, apply) {
        const { type, payload, chatId: peerId, source, update } = event;
        if (type === 'message_event') logCallback(console, 'vk', { chat: peerId, messageId: payload.conversation_message_id,
            callback: payload.event_id || payload.id, payload: deps.unpay(payload.payload) });
        const run = async () => {
            if (source === 'long_poll' && await deps.routeGroupAccess?.(update.type, payload, peerId)) return;
            if (deps.groupAllowed?.(peerId) === false) return;
            return router.invoke(event, { deps, peerId, source, update, groupId, ownerId: deps.ownerId, apply });
        };
        try {
            return await ((source === 'long_poll' || type === 'message_event') && deps.withWorkerUpdate
                ? deps.withWorkerUpdate(source === 'long_poll' ? peerId : undefined, run, type === 'message_event' ? payload : undefined) : run());
        } catch (e) {
            if (!deps.isWorkerCancelled?.(e)) throw e;
        }
    }

    function normalize(update, groupId) {
        if (!update?.object || (groupId && Number(update.group_id) !== groupId)) return;
        const reaction = typeof update.type === 'string' && update.type.includes('reaction');
        const type = reaction ? 'message_reaction_event' : update.type;
        if (!router.accepts(type)) return;
        const payload = type === 'message_new' ? update.object.message || update.object : update.object;
        const peerId = payload?.peer_id;
        if (!Number.isSafeInteger(peerId) || !peerId) return;
        return { type, payload, chatId: peerId, source: 'long_poll', update };
    }

    function urgency({ type, payload, chatId }) {
        if (type !== 'message_event') return;
        const p = deps.unpay(payload.payload);
        if (p?.c === 'voice:cancel' || p?.c === 'work:cancel') return 'cancel';
        if (p === 'close' || p?.c === 'close' || p?.c === 'dateless' && p.a === 'close'
            || isCardClose(decodeCard(p?.card), chatId)) return 'close';
    }

    const urgent = (event, kind) => deps.groupAllowed?.(event.chatId) !== false
        && (kind === 'cancel' || kind === 'close' && deps.hasDnaExport?.(event.chatId, event.payload.conversation_message_id));

    return {
        normalize, urgency, urgent,
        invoke(event, apply) { return invoke(event, deps.groupId, apply); },
        history(message) {
            const { id, date, conversation_message_id, text } = message;
            return { id, date, conversation_message_id,
                text: message.reply_message || deps.voiceLibrary?.isRichText(message) ? '' : text };
        },
        longPoll(update, groupId, trace) {
            const event = normalize(update, groupId);
            if (!event) return;
            const { type, payload, chatId: peerId } = event;
            const run = () => invoke(event, groupId);
            if (deps.groupAllowed?.(peerId) === false) {
                if (type === 'message_new' || type === 'message_event') return byPeer(peerId, run);
                return;
            }
            return byPeer(peerId, run, trace && trace(update, payload), urgent(event, urgency(event)) === true);
        },
        catchUp(message, peerId, apply) {
            return invoke({ type: 'message_new', payload: message, chatId: peerId, source: 'catch_up', update: null }, deps.groupId, apply);
        },
        async direct(type, payload) {
            if (router.accepts(type) && payload?.peer_id != null)
                return invoke({ type, payload, chatId: payload.peer_id, source: 'direct', update: null });
        },
    };
}

module.exports = { createUpdateRouter };
