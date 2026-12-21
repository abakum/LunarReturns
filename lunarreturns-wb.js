'use strict';

const { readFile, writeFile, rename } = require('node:fs/promises');
const { setTimeout: sleep } = require('node:timers/promises');
const { parseTrigger } = require('./tgcloud/lib/parse.cjs');
const { jubileeText } = require('./tgcloud/lib/text.cjs');
const { createPollingGroupApproval } = require('./tgcloud/lib/group-approval.cjs');

const pollTimeout = 30;
const validId = id => Number.isSafeInteger(id) && id !== 0;
const validOffset = value => Number.isSafeInteger(value) && value >= 0;
const isGroup = chat => ['group', 'supergroup'].includes(chat?.type) && validId(chat.id);

async function runBot({ token, signal, cursorFile = 'updates.json', fetchApi = fetch, wait = sleep, log = console }) {
    token = token?.trim();
    if (!token) throw new Error('WBCHAT_BOT_TOKEN is not set');
    const encodedToken = encodeURIComponent(token);
    const base = 'https://chat.wb.ru/v3/api/bot' + encodedToken + '/';
    const preview = value => typeof value === 'string'
        ? value.replaceAll(token, '[redacted]').replaceAll(encodedToken, '[redacted]').slice(0, 512) : undefined;

    async function call(method, params) {
        const polling = method === 'getUpdates';
        for (let delay = 1000;; delay = Math.min(delay * 2, 30000)) {
            signal.throwIfAborted();
            let res, body, failure;
            try {
                res = await fetchApi(base + method, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(params), redirect: 'error',
                    signal: AbortSignal.any([signal, AbortSignal.timeout(polling ? (pollTimeout + 10) * 1000 : 15000)]),
                });
                body = await res.json();
            } catch (err) {
                signal.throwIfAborted();
                const code = err?.cause?.code;
                failure = err?.name === 'TimeoutError' ? 'timeout'
                    : res ? 'unreadable JSON response'
                        : typeof code === 'string' && /^(?:E[A-Z0-9_]+|UND_ERR_[A-Z0-9_]+)$/.test(code)
                            ? `network error (${code})` : 'network error';
            }
            if (res?.ok && body?.ok === true && Object.hasOwn(body, 'result')) return body.result;
            const code = Number.isSafeInteger(body?.error_code) ? body.error_code : res?.status;
            const rateLimited = code === 429 || res?.status === 429;
            if (!rateLimited && code >= 400 && code < 500) {
                if (['sendMessage', 'answerCallbackQuery', 'editMessageReplyMarkup', 'editMessageText', 'getChat', 'getChatMember'].includes(method)
                    && (code === 400 || code === 403)) {
                    log.warn(`WB Chat: ${method} rejected (${code}); skipping update`);
                    return;
                }
                const hint = polling && code === 409 ? ': check for another poller or an active webhook' : '';
                throw new Error(`WB Chat: ${method} failed (${code})${hint}`);
            }
            const retryAfter = body?.parameters?.retry_after;
            const retryMs = rateLimited && Number.isSafeInteger(retryAfter) && retryAfter > 0
                ? Math.min(retryAfter * 1000, 2147483647) : delay;
            const reason = [res && !res.ok ? `HTTP ${res.status}` : null,
                body?.error_code === code && code !== res?.status ? `API ${code}` : null, failure].filter(Boolean).join(', ')
                || 'unexpected API response';
            log.warn(`WB Chat: ${method} ${rateLimited ? 'rate limited (429)' : 'temporarily unavailable'} (${reason}); retry in ${retryMs} ms`);
            await wait(retryMs, undefined, { signal });
        }
    }

    try {
        const bot = await call('getMe', {});
        if (!validId(bot?.id)) throw new Error('WB Chat: invalid getMe result');
        log.log(`WB Chat: getMe ${JSON.stringify({ id: bot.id, username: preview(bot.username),
            first_name: preview(bot.first_name), is_bot: bot.is_bot, can_join_groups: bot.can_join_groups,
            can_read_all_group_messages: bot.can_read_all_group_messages })}`);
        let offset = 0;
        let ownerId;
        let groups = {};
        try {
            const saved = JSON.parse(await readFile(cursorFile, 'utf8'));
            if (!validId(saved?.botId) || !validOffset(saved.offset)) throw new Error('Invalid cursor');
            if (saved.botId === bot.id) {
                offset = saved.offset;
                if (Number.isSafeInteger(saved.ownerId) && saved.ownerId > 0) ownerId = saved.ownerId;
                if (saved.groups && typeof saved.groups === 'object' && !Array.isArray(saved.groups)) groups = saved.groups;
            }
        } catch (err) {
            if (err.code !== 'ENOENT') throw new Error('WB Chat: cannot read update cursor');
        }
        const getGroup = id => groups[id] && { ...groups[id], id };
        const groupApproval = createPollingGroupApproval({ bot: { id: bot.id, username: preview(bot.username) }, isGroup, call,
            owner: () => ownerId, claimOwner: id => { ownerId ??= id; }, get: getGroup,
            pending: group => { groups[group.id] = { status: 'pending', title: preview(group.title), inviterId: group.inviterId }; },
            pendingGroups: () => Object.keys(groups).map(id => getGroup(Number(id))),
            savePrompt: (id, messageId) => { groups[id].messageId = messageId; },
            decide(id, status, messageId) {
                const group = groups[id];
                if (group?.status !== 'pending' || group.messageId !== messageId) return false;
                group.status = status;
                return true;
            },
            joinedLog: event => log.log(`WB Chat: group joined ${JSON.stringify({ ...event, title: preview(event.title) })}`),
        });
        log.log(`WB Chat: polling started; ownerId: ${ownerId ?? 'не задан. Чтобы назначить себя владельцем, отправьте боту /start в личке'}`);
        while (!signal.aborted) {
            const updates = await call('getUpdates', { allowed_updates: ['message', 'my_chat_member', 'callback_query'], timeout: pollTimeout, offset });
            if (!Array.isArray(updates) || updates.some(update => !validOffset(update?.update_id + 1)
                || !validOffset(update?.update_id))) throw new Error('WB Chat: invalid getUpdates result');
            for (const update of updates.sort((a, b) => a.update_id - b.update_id)) {
                const { update_id, message, callback_query: callback } = update;
                if (signal.aborted) return;
                if (update_id < offset) continue;
                const dispatch = await groupApproval(update);
                if (dispatch && typeof callback?.id === 'string') await call('answerCallbackQuery', {
                    callback_query_id: callback.id, text: 'Кнопка недоступна',
                });
                if (dispatch && message && (message.chat?.type === 'private' || isGroup(message.chat))) {
                    const details = {
                        update_id,
                        user_id: message.from?.id,
                        chat_id: message.chat?.id,
                        chat_type: message.chat?.type,
                        message_id: message.message_id,
                        bot_id: bot.id,
                        date: Number.isSafeInteger(message.date) ? new Date(message.date * 1000).toJSON() : undefined,
                        message_thread_id: message.message_thread_id,
                        reply_to_message_id: message.reply_to_message?.message_id,
                    };
                    const textPreview = preview(message.text);
                    log.log(`WB Chat: ${textPreview?.startsWith('/') ? 'command' : 'post'} ${JSON.stringify({
                        ...details, is_bot: message.from?.is_bot, fields: Object.keys(message).sort(),
                        text: textPreview, caption: preview(message.caption),
                    })}`);
                    let reply;
                    if (message.from?.is_bot === false && validId(details.user_id) && details.user_id !== bot.id && validId(details.chat_id)) {
                        if (message.text === '/' || message.text === '/start') reply = 'help';
                        else if (typeof message.text === 'string' && /^\/jubilee(?:\s|$)/.test(message.text)) {
                            const input = message.text.slice('/jubilee'.length).trim();
                            const parsed = /[\r\n]/.test(input) ? null : parseTrigger(input);
                            reply = parsed?.error ? `Не удалось разобрать событие: ${parsed.error}`
                                : parsed?.rec?.d ? jubileeText(parsed.rec, parsed.note)
                                    : 'Укажите имя и дату события: /jubilee Имя 1963-09-27 12:30 (Пермь)';
                        }
                    }
                    if (reply) {
                        const sent = await call('sendMessage', { chat_id: details.chat_id, text: reply,
                            ...(validId(details.message_thread_id) ? { message_thread_id: details.message_thread_id } : {}) });
                        if (sent !== undefined && !validId(sent?.message_id)) throw new Error('WB Chat: invalid sendMessage result');
                    }
                }
                offset = update_id + 1;
                try {
                    const tmp = cursorFile + '.tmp';
                    await writeFile(tmp, JSON.stringify({ botId: bot.id, offset, ownerId,
                        groups: Object.keys(groups).length ? groups : undefined }), { mode: 0o600 });
                    await rename(tmp, cursorFile);
                } catch { throw new Error('WB Chat: cannot save update cursor'); }
            }
        }
    } catch (err) {
        if (!signal.aborted) throw err;
    }
}

if (require.main === module) {
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    process.once('SIGTERM', () => stop.abort());
    runBot({ token: process.env.WBCHAT_BOT_TOKEN, signal: stop.signal }).catch(err => {
        console.error(err.message);
        process.exitCode = 1;
    });
}

module.exports = { runBot };
