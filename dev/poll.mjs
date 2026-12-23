#!/usr/bin/env node
// Manual long polling: TG_TOKEN=... node dev/poll.mjs. The service uses --systemd.
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createPollingGroupApproval } from '../tgcloud/lib/group-approval.cjs';
import { logPollingCallback } from '../tgcloud/lib/callback-log.cjs';
import { startPollingDaily } from '../tgcloud/lib/local-daily.cjs';
import { reportStartup } from '../tgcloud/lib/event-conflicts.cjs';
import { pollingInbox, drainInbox, drainWithBackupControl } from '../tgcloud/lib/local-inbox.cjs';

const root = new URL('../', import.meta.url);
const validOffset = n => Number.isSafeInteger(n) && n >= 0;

export async function poll({ token, signal, fetchApi = fetch, sleep = wait, log = console, loadHandlers, daily = true }) {
    if (!token) throw new Error('Set TG_TOKEN before starting local Telegram');
    const base = `https://api.telegram.org/bot${token}/`;
    async function call(method, params = {}, signal = stopSignal, single = false) {
        const toast = method === 'answerCallbackQuery';
        const send = /^send[A-Z]/.test(method);
        for (let attempt = 1, delay = 1000;; attempt++, delay = Math.min(delay * 2, 30000)) {
            signal.throwIfAborted();
            let response, body;
            try {
                response = await fetchApi(base + method, {
                    method: 'POST', ...(params instanceof FormData ? { body: params } : {
                        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params),
                    }),
                    redirect: 'error', signal: AbortSignal.any([stopSignal, signal, AbortSignal.timeout(toast ? 2500 : 35000)]),
                });
                body = await response.json();
            } catch { signal.throwIfAborted(); }
            if (response?.ok && body?.ok === true && Object.hasOwn(body, 'result')) return body.result;
            const code = Number.isSafeInteger(body?.error_code) ? body.error_code : response?.status;
            const limited = code === 429 || response?.status === 429;
            if (!limited && code >= 400 && code < 500) {
                const hint = code === 409 ? ': another poller or webhook is active' : '';
                throw Object.assign(new Error(`Telegram ${method} failed (${code})${hint}`), { code });
            }
            const seconds = body?.parameters?.retry_after;
            const ms = limited && Number.isSafeInteger(seconds) && seconds > 0 ? Math.min(seconds * 1000, 2147483647) : delay;
            if (single || toast || send && !limited || !['getUpdates', 'getMe', 'getWebhookInfo'].includes(method) && (attempt >= 3 || ms > 15000))
                throw Object.assign(new Error(`Telegram ${method} failed (${limited ? 429 : code ?? 'network error'})`), { code, retryMs: ms });
            log.warn(`Telegram ${method}: retry in ${ms} ms (${limited ? 429 : code ?? 'network error'})`);
            await sleep(ms, undefined, { signal });
        }
    }

    const stopSignal = signal;
    let handlers, stopDaily;
    try {
        const bot = await call('getMe');
        if (!Number.isSafeInteger(bot?.id) || bot.id <= 0) throw new Error('Invalid Telegram getMe response');
        const webhook = await call('getWebhookInfo');
        if (typeof webhook?.url !== 'string') throw new Error('Invalid Telegram getWebhookInfo response');
        if (webhook.url) throw new Error('Telegram webhook is active; use a separate bot for local polling');
        signal.throwIfAborted();
        handlers = await loadHandlers(bot.id);
        const { state } = handlers;
        const dispatchLocal = state && (await import('./polling-handlers.mjs')).createPollingDispatch({ bot, state, call, wait: sleep,
            async download(path) {
                const parts = typeof path === 'string' ? path.split('/') : [];
                if (!parts.length || parts.some(part => !part || part === '.' || part === '..')) throw new Error('Invalid Telegram file path');
                try {
                    const res = await fetchApi(`https://api.telegram.org/file/bot${token}/${parts.map(encodeURIComponent).join('/')}`, {
                        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
                    });
                    if (res.ok) return new Uint8Array(await res.arrayBuffer());
                } catch { signal.throwIfAborted(); }
                throw new Error('Telegram file download failed');
            },
        });
        let offset = state?.offset ?? 0;
        const inbox = state && pollingInbox(state.connection);
        const isGroup = chat => Number.isSafeInteger(chat?.id) && chat.id < 0 && ['group', 'supergroup'].includes(chat.type);
        const groupCall = async (method, params) => {
            try { return await call(method, params); }
            catch (err) {
                if (signal.aborted) throw err;
                log.warn(`Telegram local: group approval ${method} failed`);
            }
        };
        const groupApproval = state && createPollingGroupApproval({ bot, isGroup, call: groupCall,
            ...state, owner: state.ownerId,
            leave: chat_id => groupCall('leaveChat', { chat_id }),
            joinedLog: event => log.log(`Telegram local: group joined ${JSON.stringify(event)}`),
        });
        const ownerAtStartup = state ? `; ownerId: ${state.ownerId() ?? 'не задан. Чтобы назначить себя владельцем, отправьте боту /start в личке'}` : '';
        log.log(`Telegram local: polling started (bot ${bot.id})${ownerAtStartup}`);
        if (state) await reportStartup(state.connection, chat => chat > 0 || state.get(chat)?.status === 'approved',
            (chat_id, text) => call('sendMessage', { chat_id, text }, undefined, true), log);
        async function dispatchUpdate(update) {
                logPollingCallback(log, 'tg', update.callback_query);
                const dispatch = !groupApproval || await groupApproval(update);
                try {
                    if (dispatch && (update.message || update.callback_query)) {
                        if (dispatchLocal) await dispatchLocal(update);
                        else if (update.message) await handlers.message(update.message, { update });
                        else await handlers.callback(update.callback_query, { update });
                    }
                } catch (err) {
                    if (signal.aborted || [401, 409].includes(err?.code)) throw err;
                    const code = Number.isSafeInteger(err?.code) ? ` (${err.code})` : '';
                    log.warn(`Telegram local: handler failed${code} for update ${update.update_id}; skipping`);
                }
        }
        async function read(pollSignal = signal) {
            const updates = await call('getUpdates', { offset, timeout: 25,
                allowed_updates: state ? ['message', 'callback_query', 'my_chat_member'] : ['message', 'callback_query'] }, pollSignal);
            if (!Array.isArray(updates) || updates.some(u => !validOffset(u?.update_id) || !validOffset(u.update_id + 1)))
                throw new Error('Invalid Telegram getUpdates response');
            return updates;
        }
        while (!signal.aborted) {
            if (inbox) {
                await drainWithBackupControl({ state, inbox, signal, logCancel: query => logPollingCallback(log, 'tg', query),
                    async receive(pollSignal) {
                        const updates = await read(pollSignal);
                        await state.quiet();
                        offset = inbox.receive(updates, offset);
                    }, drain: () => drainInbox({ inbox, dispatch: dispatchUpdate, signal, quiet: state.quiet }) });
                if (daily && !stopDaily && !signal.aborted) stopDaily = startPollingDaily({ state, call, signal, log });
                if (!signal.aborted && !inbox.pending().length) offset = inbox.receive(await read(), offset);
            } else for (const update of (await read()).sort((a, b) => a.update_id - b.update_id)) {
                if (signal.aborted) break;
                if (update.update_id < offset) continue;
                await dispatchUpdate(update);
                offset = update.update_id + 1;
            }
        }
    } catch (err) {
        if (!signal.aborted || err !== signal.reason && err?.name !== 'AbortError') throw err;
    } finally {
        await stopDaily?.();
        handlers?.state?.close();
    }
}

export async function loadLocalHandlers(botId, database) {
    const { default: message } = await import(new URL('tgcloud/handlers/message.js', root));
    const { default: callback } = await import(new URL('tgcloud/handlers/callback_query.js', root));
    const state = database ? (await import('sdk/db')).openState(database, botId) : undefined;
    return { message, callback, state };
}

async function main() {
    const system = process.argv.includes('--systemd');
    let token = process.env.TG_TOKEN?.trim();
    if (!system && !token) {
        try { token = readFileSync(new URL('.env', root), 'utf8').match(/^\s*TG_TOKEN\s*=\s*(\S+)/m)?.[1]; }
        catch (err) { if (err.code !== 'ENOENT') throw new Error('Cannot read local Telegram .env'); }
    }
    if (!token) throw new Error('Set TG_TOKEN before starting local Telegram');
    process.env.TG_TOKEN = token;
    if (!system) cpSync(new URL('sdk-mock', import.meta.url), new URL('node_modules/sdk', root), { recursive: true });
    const stop = new AbortController();
    process.once('SIGTERM', () => stop.abort());
    process.once('SIGINT', () => stop.abort());
    await poll({ token, signal: stop.signal,
        loadHandlers: botId => loadLocalHandlers(botId, system ? resolve(existsSync('tg.db') && !existsSync('lunarreturns.db')
            ? 'tg.db' : 'lunarreturns.db') : undefined) });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    main().catch(err => {
        const token = process.env.TG_TOKEN;
        const message = err.message || 'Local Telegram failed';
        console.error(token ? message.replaceAll(token, '[redacted]') : message);
        process.exitCode = 1;
    });
}
