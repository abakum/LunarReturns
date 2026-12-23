'use strict';

const { existsSync, readFileSync } = require('node:fs');
const { setTimeout: sleep } = require('node:timers/promises');
const { dirname, join } = require('node:path');
const { createPollingGroupApproval } = require('./tgcloud/lib/group-approval.cjs');
const { logPollingCallback } = require('./tgcloud/lib/callback-log.cjs');
const { startPollingDaily } = require('./tgcloud/lib/local-daily.cjs');
const { reportStartup } = require('./tgcloud/lib/event-conflicts.cjs');
const { pollingInbox, drainInbox, drainWithBackupControl } = require('./tgcloud/lib/local-inbox.cjs');

const pollTimeout = 30;
const validId = id => Number.isSafeInteger(id) && id !== 0;
const validOffset = value => Number.isSafeInteger(value) && value >= 0;
const isGroup = chat => ['group', 'supergroup'].includes(chat?.type) && validId(chat.id);

async function runBot({ token, signal, cursorFile = 'updates.json', fetchApi = fetch, wait = sleep, log = console, daily = true, pool }) {
    token = token?.trim();
    if (!token) throw new Error('WBCHAT_BOT_TOKEN is not set');
    const encodedToken = encodeURIComponent(token);
    const base = 'https://chat.wb.ru/v3/api/bot' + encodedToken + '/';
    const preview = value => typeof value === 'string'
        ? value.replaceAll(token, '[redacted]').replaceAll(encodedToken, '[redacted]').slice(0, 512) : undefined;

    const stopSignal = signal;
    async function call(method, params, signal = stopSignal, single = false) {
        const polling = method === 'getUpdates';
        const toast = method === 'answerCallbackQuery';
        const send = /^send[A-Z]/.test(method);
        for (let attempt = 1, delay = 1000;; attempt++, delay = Math.min(delay * 2, 30000)) {
            signal.throwIfAborted();
            let res, body, failure;
            try {
                stopSignal.throwIfAborted();
                res = await fetchApi(base + method, {
                    method: 'POST', ...(params instanceof FormData ? { body: params } : {
                        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params),
                    }), redirect: 'error',
                    signal: AbortSignal.any([stopSignal, signal, AbortSignal.timeout(polling ? (pollTimeout + 10) * 1000 : toast ? 2500 : 15000)]),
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
                const hint = polling && code === 409 ? ': check for another poller or an active webhook' : '';
                throw Object.assign(new Error(`WB Chat: ${method} failed (${code})${hint}`), { code });
            }
            const retryAfter = body?.parameters?.retry_after;
            const retryMs = rateLimited && Number.isSafeInteger(retryAfter) && retryAfter > 0
                ? Math.min(retryAfter * 1000, 2147483647) : delay;
            const reason = [res && !res.ok ? `HTTP ${res.status}` : null,
                body?.error_code === code && code !== res?.status ? `API ${code}` : null, failure].filter(Boolean).join(', ')
                || 'unexpected API response';
            if (single || toast || send && !rateLimited || !polling && !['getMe'].includes(method) && (attempt >= 3 || retryMs > 15000))
                throw Object.assign(new Error(`WB Chat: ${method} failed (${reason})`), { code, retryMs });
            log.warn(`WB Chat: ${method} ${rateLimited ? 'rate limited (429)' : 'temporarily unavailable'} (${reason}); retry in ${retryMs} ms`);
            await wait(retryMs, undefined, { signal });
        }
    }

    let handlers, stopDaily;
    try {
        const bot = await call('getMe', {});
        if (!validId(bot?.id)) throw new Error('WB Chat: invalid getMe result');
        log.log(`WB Chat: getMe ${JSON.stringify({ id: bot.id, username: preview(bot.username),
            first_name: preview(bot.first_name), is_bot: bot.is_bot, can_join_groups: bot.can_join_groups,
            can_read_all_group_messages: bot.can_read_all_group_messages })}`);
        const { openPollingHandlers } = await import('./dev/polling-handlers.mjs');
        const database = join(dirname(cursorFile), 'lunarreturns.db');
        const oldDatabase = join(dirname(cursorFile), 'wb.db');
        handlers = await openPollingHandlers({ bot, file: !existsSync(database) && existsSync(oldDatabase) ? oldDatabase : database,
            loadSnapshot() {
                try {
                    const saved = JSON.parse(readFileSync(cursorFile, 'utf8'));
                    if (!validId(saved?.botId) || !validOffset(saved.offset)) throw new Error('Invalid cursor');
                    if (saved.botId === bot.id) return saved;
                } catch (err) {
                    if (err.code !== 'ENOENT') throw new Error('WB Chat: cannot read legacy update cursor');
                }
            }, call, wait, pool, async download(path) {
            const parts = typeof path === 'string' ? path.split('/') : [];
            if (!parts.length || parts.some(part => !part || part === '.' || part === '..')) throw new Error('Invalid WB file path');
            try {
                const res = await fetchApi(`https://chat.wb.ru/v3/api/file/bot${encodedToken}/${parts.map(encodeURIComponent).join('/')}`, {
                    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
                });
                if (res.ok) return new Uint8Array(await res.arrayBuffer());
            } catch { signal.throwIfAborted(); }
            throw new Error('WB file download failed');
        } });
        const groupCall = async (method, params) => {
            try { return await call(method, params); }
            catch (err) {
                if (![400, 403, 404].includes(err.code)) throw err;
                log.warn(err.message);
            }
        };
        const { state } = handlers;
        const inbox = pollingInbox(state.connection);
        let offset = state.offset;
        const groupApproval = createPollingGroupApproval({ bot: { id: bot.id, username: preview(bot.username) }, isGroup, call: groupCall,
            ...state, owner: state.ownerId,
            leave: chat_id => groupCall('leaveChat', { chat_id }),
            async welcome(chat_id) {
                try { await handlers.dispatch({ message: { chat: { id: chat_id, type: 'supergroup' }, from: { id: state.ownerId() }, text: '/' } }); }
                catch (err) {
                    if (![400, 403, 404].includes(err.code)) throw err;
                    log.warn(`WB Chat: group welcome rejected (${err.code})`);
                }
            },
            joinedLog: event => log.log(`WB Chat: group joined ${JSON.stringify({ ...event, title: preview(event.title) })}`),
        });
        log.log(`WB Chat: polling started; ownerId: ${state.ownerId() ?? 'не задан. Чтобы назначить себя владельцем, отправьте боту /start в личке'}`);
        await reportStartup(state.connection, chat => state.get(chat)?.status === 'approved'
            || chat > 0 && !state.get(chat) && chat === state.ownerId(),
        (chat_id, text) => call('sendMessage', { chat_id, text }, undefined, true), log);
        async function dispatchUpdate(update) {
                const { update_id, message, callback_query: callback } = update;
                logPollingCallback(log, 'wb', callback);
                const dispatch = await groupApproval(update);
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
                }
                const human = message?.from?.is_bot === false && validId(message.from.id) && message.from.id !== bot.id;
                try {
                    if (dispatch && (callback || human && (message.chat?.type === 'private' || isGroup(message.chat))
                        && validId(message.chat.id) && !/^\/jubilee(?:\s|$)/i.test(message.text?.trimStart() ?? ''))) {
                        await handlers.dispatch(update);
                    }
                } catch (err) {
                    if (signal.aborted || [401, 409].includes(err.code)) throw err;
                    log.warn(`WB Chat: handler failed for update ${update_id}${Number.isInteger(err.code) ? ` (${err.code})` : ''}`);
                }
        }
        async function receive(pollSignal = signal) {
            const updates = await call('getUpdates', { allowed_updates: ['message', 'my_chat_member', 'callback_query'], timeout: pollTimeout, offset }, pollSignal);
            if (!Array.isArray(updates) || updates.some(update => !validOffset(update?.update_id + 1)
                || !validOffset(update?.update_id))) throw new Error('WB Chat: invalid getUpdates result');
            await state.quiet();
            offset = inbox.receive(updates, offset);
        }
        while (!signal.aborted) {
            await drainWithBackupControl({ state, inbox, receive, signal, logCancel: query => logPollingCallback(log, 'wb', query),
                drain: () => drainInbox({ inbox, dispatch: dispatchUpdate, signal, quiet: state.quiet }) });
            if (daily && !stopDaily && !signal.aborted) stopDaily = startPollingDaily({ state, call, signal, log });
            if (!signal.aborted && !inbox.pending().length) await receive();
        }
    } catch (err) {
        if (!signal.aborted) throw err;
    } finally {
        await stopDaily?.();
        handlers?.state.close();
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
