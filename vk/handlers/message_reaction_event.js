"use strict";
const { focusDepth } = require('../../tgcloud/lib/tree.cjs');

const REACTION_EYES_ID = 32; // 👀 (детально); 👍 = 4, 👎 = 9

// реакции на ответы/уведомления бота; формат события (по факту):
// { reacted_id, peer_id, cmid, reaction_id } — 👎 = 9, 👀 = REACTION_EYES_ID

module.exports = async (o, { deps, peerId, apply }) => {
    const {
        deleteEventCascade, findRecordByCmid, focusKeyboard, focusSpousePairs, jubileeText,
        linkPairs, messagesSend, pkey, vkApi,
    } = deps;
    const cmid = o.cmid ?? o.conversation_message_id ?? o.message_id;
    if (!cmid) return;
    const from = o.reacted_id ?? o.from_id ?? o.user_id;
    if (from <= 0) return; // реакции бота игнорируем

    if (o.reaction_id === undefined || o.reaction_id === REACTION_EYES_ID) {
        const detail = o.reaction_id === REACTION_EYES_ID;
        const rec = await findRecordByCmid(peerId, cmid);
        if (!rec) {
            console.log(`reaction ${detail ? '👀' : 'снята'}: запись не найдена (cmid`, cmid, 'peer', peerId, ')');
            return;
        }
        try {
            const key = pkey(rec);
            const depth = focusDepth(linkPairs(peerId), focusSpousePairs(peerId), key);
            await vkApi("messages.edit", {
                peer_id: peerId, conversation_message_id: cmid,
                message: jubileeText(rec, '', detail),
                keyboard: await focusKeyboard(peerId, from, key, 1, depth, rec, detail)
            });
            console.log(detail ? 'reaction 👀: детально' : 'reaction снята: сжато', rec.n, rec.d, 'peer', peerId);
        } catch (e) {
            console.error(detail ? 'reaction detail:' : 'reaction collapse:', e.message);
        }
        return;
    }
    if (o.reaction_id === 9) { // 👎 — удалить событие
        const rec = await findRecordByCmid(peerId, cmid);
        if (!rec) return;
        // связи персоны, свадьба пары «Имя+Имя», висячие кандидаты, семьи
        const remove = () => deleteEventCascade(peerId, pkey(rec));
        if (apply) apply(remove); else remove();
        console.log("reaction 👎: удалено событие", rec.n, rec.d, "peer", peerId);
        // правим сообщение события в пометку об удалении (реакции сохраняются),
        // при неудаче — reply
        try {
            await vkApi("messages.edit", {
                peer_id: peerId, conversation_message_id: cmid,
                message: "🗑 Событие удалено: " + rec.n + " " + rec.d
            });
        } catch (e) {
            console.error("reaction edit:", e.message, "— reply");
            try {
                await messagesSend(peerId, "🗑 Событие удалено: " + rec.n + " " + rec.d, 0, cmid);
            } catch (e2) {
                console.error("reaction reply:", e2.message);
            }
        }
        return;
    }
    // неизвестная реакция: id в лог
    console.log("reaction:", o.reaction_id);
};
