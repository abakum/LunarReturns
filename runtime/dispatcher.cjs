'use strict';

function createDispatcher({ concurrency = Infinity, onSettled = () => {} } = {}) {
    const chats = new Map();
    const tasks = new Set();

    function launch(chat, action, { id = null, urgent = false } = {}) {
        if (!urgent && (chats.has(chat) || chats.size >= concurrency)) return null;
        if (!urgent) chats.set(chat, id);
        const task = Promise.resolve().then(action).finally(() => {
            if (!urgent) chats.delete(chat);
            tasks.delete(task);
            onSettled();
        });
        tasks.add(task);
        return task;
    }

    return {
        launch,
        hasChat: chat => chats.has(chat),
        hasUpdate: id => [...chats.values()].includes(id),
        get size() { return chats.size; },
        async drain() { while (tasks.size) await Promise.allSettled(tasks); },
    };
}

// VK's ready source is memory, not the persisted polling inbox.
function createMemoryQueue(dispatcher = createDispatcher()) {
    const tails = new Map();
    return (chat, action, urgent = false) => {
        const tail = tails.get(chat);
        const next = urgent ? dispatcher.launch(chat, action, { urgent })
            : Promise.resolve(tail).then(() => dispatcher.launch(chat, action));
        const settled = urgent && tail ? Promise.allSettled([tail, next]) : next.catch(() => {});
        tails.set(chat, settled);
        void settled.then(() => { if (tails.get(chat) === settled) tails.delete(chat); });
        return next;
    };
}

module.exports = { createDispatcher, createMemoryQueue };
