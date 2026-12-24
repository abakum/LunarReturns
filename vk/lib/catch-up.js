'use strict';

const { positiveId, postId } = require('./inbox');

const transient = err => err.name === 'TimeoutError' || err instanceof TypeError
    || [408, 429].includes(err.httpStatus) || err.httpStatus >= 500 || [1, 6, 9, 10, 29].includes(err.vkCode);

async function readHistory(api, peer, boundary, since, pause, count = 200) {
    if (count < 2) throw new RangeError('History page must leave room for an anchor');
    const posts = [];
    let upper = boundary, offset = 0, anchor;
    for (;;) {
        let response;
        for (let attempt = 0; ; attempt++) {
            try { response = await api('messages.getHistory', { peer_id: peer, count, offset }); break; }
            catch (err) {
                if (attempt >= 2 || !transient(err)) throw err;
                await pause(1000 * (attempt + 1));
            }
        }
        const items = response?.items;
        if (!Array.isArray(items) || items.length > count || items.some((msg, i) =>
            !positiveId(msg?.conversation_message_id) || (msg.peer_id != null && msg.peer_id !== peer)
            || (!boundary && !positiveId(msg.date)) || (i && items[i - 1].conversation_message_id <= msg.conversation_message_id)))
            throw new Error('Invalid history page');
        if (anchor !== undefined && items[0]?.conversation_message_id !== anchor)
            throw new Error('History changed during pagination');
        if (!offset && items.length) upper = Math.max(upper, items[0].conversation_message_id);
        for (const message of items.slice(anchor === undefined ? 0 : 1)) {
            const cmid = postId(message);
            if (cmid > boundary && (boundary || message.date > since)) posts.push(message);
        }
        const last = items.at(-1);
        if (last && (last.conversation_message_id <= boundary || !boundary && last.date <= since))
            return { upper, posts: posts.reverse() };
        if (items.length < count) {
            if (Number.isSafeInteger(response.count) && response.count > offset + items.length)
                throw new Error('Incomplete history page');
            return { upper, posts: posts.reverse() };
        }
        // Adjacent pages must share their anchor; a shifted offset cannot silently skip a post.
        anchor = last.conversation_message_id;
        offset += items.length - 1;
    }
}

module.exports = { readHistory, transient };
