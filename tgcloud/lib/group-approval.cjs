'use strict';

const { callbackToast } = require('./menu-layout.cjs');

const positiveId = id => Number.isSafeInteger(id) && id > 0;
const groupButtons = [{ label: 'Да', approved: true }, { label: 'Нет', approved: false }];
const identityLine = (id, name) => `${id}${typeof name === 'string' && /^@?[\w.]+$/.test(name)
    ? ' @' + name.replace(/^@/, '') : ''}`;

function createGroupApproval({ owner, bot, get, pending, savePrompt, decide, send, answer, clear, welcome, leave, describe, joinedLog }) {
    const asking = new Set();
    async function ask(group) {
        if (asking.has(group.id)) return;
        asking.add(group.id);
        try {
        const ownerId = await owner();
        const current = await get(group.id);
        if (!positiveId(ownerId) || current?.status !== 'pending' || current.messageId != null) return;
        const identity = bot();
        const info = await describe?.(group) ?? {};
        const hasInviter = positiveId(group.inviterId) && group.inviterId !== identity.id;
        const text = [
            ...(hasInviter ? ['Пользователь', identityLine(group.inviterId, group.inviterUsername || info.inviterUsername), 'пригласил бота']
                : ['Бот']),
            identityLine(identity.id, identity.username), hasInviter ? 'в группу' : 'в группе',
            [group.id, group.title || info.title].filter(Boolean).join(' '), '', 'Принять приглашение?',
        ].join('\n');
        const messageId = await send(ownerId, group.id, text, groupButtons);
        if (positiveId(messageId)) await savePrompt(group.id, messageId, text);
        } finally { asking.delete(group.id); }
    }

    return {
        allowed: id => {
            const saved = get(id);
            return saved?.then ? saved.then(row => row?.status === 'approved') : saved?.status === 'approved';
        },
        ask,
        async observe(group, joined, metadata) {
            if (joined || !await get(group.id)) await pending(group, joined);
            if (joined) joinedLog?.({ ...metadata, chat_id: group.id, title: group.title, inviter_id: group.inviterId });
            const current = await get(group.id);
            await ask({ ...current,
                inviterUsername: current.inviterId === group.inviterId ? group.inviterUsername : undefined });
            return !joined && current.status === 'approved';
        },
        async tap(event, choice, blocked = false) {
            if (!choice && !blocked) return false;
            const ownerId = await owner();
            const changed = event.id && choice && Number.isSafeInteger(choice.groupId) && typeof choice.approved === 'boolean'
                && positiveId(ownerId) && event.chatId === ownerId && event.userId === ownerId && positiveId(event.messageId)
                && await decide(choice.groupId, choice.approved ? 'approved' : 'denied', event.messageId);
            const toast = changed ? (choice.approved ? 'Бот включён в группе' : 'Бот не допущен в группу')
                : choice ? 'Запрос недоступен или уже обработан' : 'Группа не одобрена';
            if (event.id) await answer(event, toast);
            if (changed) {
                if (choice.approved) await welcome(choice.groupId, event);
                await clear({ ...event, text: (await get(choice.groupId))?.promptText ?? event.text }, choice.approved ? 'Да' : 'Нет', choice.groupId);
                if (!choice.approved) await leave?.(choice.groupId);
            }
            return true;
        },
    };
}

// Telegram and WB expose the same shape for these updates and UI calls.
function createPollingGroupApproval({ bot, call, lookup = call, isGroup, owner, claimOwner, pendingGroups,
    welcome = chat_id => call('sendMessage', { chat_id, text: 'help' }), ...storage }) {
    const approval = createGroupApproval({ owner, bot: () => bot, ...storage,
        send: async (chat_id, groupId, text, buttons) => (await call('sendMessage', { chat_id, text,
            reply_markup: { inline_keyboard: [buttons.map(({ label, approved }) => ({
                text: label, callback_data: `group:${approved ? 'yes' : 'no'}:${groupId}`,
            }))] } }))?.message_id,
        answer: ({ callback }, text) => call('answerCallbackQuery', { callback_query_id: callback.id, text: callbackToast(callback, text) }),
        welcome,
        async describe(group) {
            const chat = !group.title ? await lookup('getChat', { chat_id: group.id }) : undefined;
            const member = positiveId(group.inviterId) && group.inviterId !== bot.id && !group.inviterUsername
                ? await lookup('getChatMember', { chat_id: group.id, user_id: group.inviterId }) : undefined;
            return { title: chat?.title, inviterUsername: member?.user?.username };
        },
        clear: (event, decision) => call(event.text ? 'editMessageText' : 'editMessageReplyMarkup', {
            chat_id: event.chatId, message_id: event.messageId,
            ...(event.text ? { text: `${event.text}\n\n${decision}` } : {}), reply_markup: { inline_keyboard: [] },
        }),
    });
    const member = m => ['creator', 'administrator', 'member'].includes(m?.status)
        || m?.status === 'restricted' && m.is_member === true;
    return async ({ update_id, message, my_chat_member: change, callback_query: callback }) => {
        const user = message?.from;
        if (message?.text === '/start' && message.chat?.type === 'private' && user?.is_bot === false
            && positiveId(user.id) && user.id !== bot.id && message.chat.id === user.id) {
            await claimOwner(user.id);
            if (await owner() === user.id) for (const group of await pendingGroups()) await approval.ask(group);
        }
        const joined = isGroup(change?.chat) && change.new_chat_member?.user?.id === bot.id
            && member(change.new_chat_member) && !member(change.old_chat_member);
        if (isGroup(change?.chat) && change.new_chat_member?.user?.id === bot.id
            && ['left', 'kicked'].includes(change.new_chat_member.status)) {
            await storage.departed?.(change.chat.id);
            return false;
        }
        const chat = joined ? change.chat : message?.chat ?? callback?.message?.chat;
        const dispatch = !isGroup(chat) || (joined || message?.from?.is_bot === false
            ? await approval.observe({ id: chat.id, title: chat.title,
                inviterId: joined ? change.from?.id : undefined, inviterUsername: joined ? change.from?.username : undefined }, joined,
                joined ? { update_id, old_status: change.old_chat_member?.status, new_status: change.new_chat_member.status } : undefined)
            : await approval.allowed(chat.id));
        if (!callback) return dispatch;
        const data = callback.data;
        const match = typeof data === 'string' && /^group:(yes|no):(-?[1-9]\d*)$/.exec(data);
        const choice = typeof data === 'string' && data.startsWith('group:')
            ? { groupId: match ? Number(match[2]) : NaN, approved: match?.[1] === 'yes' } : null;
        const handled = await approval.tap({ id: typeof callback.id === 'string' ? callback.id : undefined,
            userId: callback.from?.is_bot === false ? callback.from.id : undefined,
            chatId: callback.message?.chat?.type === 'private' ? callback.message.chat.id : undefined,
            messageId: callback.message?.message_id, text: callback.message?.text, callback }, choice, !dispatch);
        return dispatch && !handled;
    };
}

module.exports = { createGroupApproval, createPollingGroupApproval };
