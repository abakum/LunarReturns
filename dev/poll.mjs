#!/usr/bin/env node
// Manual long polling: TG_TOKEN=... node dev/poll.mjs. The service uses --systemd.
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createPollingGroupApproval } from '../tgcloud/lib/group-approval.cjs';
import { logPollingCallback } from '../tgcloud/lib/callback-log.cjs';
import { startPollingDaily } from '../tgcloud/lib/local-daily.cjs';
import { jubileeText } from '../tgcloud/lib/text.js';
import { reportStartup } from '../tgcloud/lib/event-conflicts.cjs';
import { runLocalPolling } from '../runtime/polling-inbox.cjs';
import { runRuntime, validateUpdates, startProcess } from '../runtime/local-bot.cjs';
import { downloadDocument } from '../runtime/download-document.cjs';

const root = new URL('../', import.meta.url);
const editError = /^(?:Bad Request: |Forbidden: |Not Found: )?(?:message (?:to (?:edit|delete|be replied) )?not found|message is not modified|message (?:can't|can not|cannot) be edited|there is no (?:text|media|caption) in the message to edit|(?:can't|cannot|not allowed to) (?:add|change|replace) (?:media|document|attachment)|(?:unknown|unsupported) method|method not found)\b/i;

export async function poll({ token, signal, fetchApi = fetch, sleep = wait, log = console, loadHandlers, daily = true }) {
    if (!token) throw new Error('Set TG_TOKEN before starting local Telegram');
    const base = `https://api.telegram.org/bot${token}/`;
    async function call(method, params = {}, signal = stopSignal, single = false) {
        if (handlers?.state?.pollSignal) signal = AbortSignal.any([signal, handlers.state.pollSignal]);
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
            if (response?.ok && body?.ok === true && Object.hasOwn(body, 'result')) {
                const { result } = body;
                if (params instanceof FormData && (method === 'editMessageMedia' || method === 'sendDocument')) {
                    const sent = params.get(method === 'editMessageMedia' ? 'file' : 'document')?.name;
                    const returned = result?.document?.file_name;
                    if (typeof sent === 'string' && typeof returned === 'string' && sent !== returned) {
                        log.warn(`Telegram local: ${method} returned a different document filename (message_id=${Number.isSafeInteger(result.message_id) ? result.message_id : '?'})`);
                    }
                }
                return result;
            }
            const code = Number.isSafeInteger(body?.error_code) ? body.error_code : response?.status;
            const limited = code === 429 || response?.status === 429;
            if (!limited && code >= 400 && code < 500) {
                const hint = code === 409 ? ': another poller or webhook is active' : '';
                // Keep only known provider reasons; arbitrary response text may contain credentials or user data.
                const description = typeof body?.description === 'string' && editError.exec(body.description)?.[0];
                throw Object.assign(new Error(`Telegram ${method} failed (${code})${hint}`), { code, description: description || undefined });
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
    let handlers;
    async function run() {
        const bot = await call('getMe');
        if (!Number.isSafeInteger(bot?.id) || bot.id <= 0) throw new Error('Invalid Telegram getMe response');
        const webhook = await call('getWebhookInfo');
        if (typeof webhook?.url !== 'string') throw new Error('Invalid Telegram getWebhookInfo response');
        if (webhook.url) throw new Error('Telegram webhook is active; use a separate bot for local polling');
        signal.throwIfAborted();
        handlers = await loadHandlers(bot.id);
        const { state } = handlers;
        const dispatchLocal = state && (await import('./polling-handlers.mjs')).createPollingDispatch({ bot, state, call, log, wait: sleep,
            file: state.connection.location(), async download(path, downloadSignal = signal) {
                const parts = typeof path === 'string' ? path.split('/') : [];
                if (!parts.length || parts.some(part => !part || part === '.' || part === '..')) throw new Error('Invalid Telegram file path');
                return downloadDocument(`https://api.telegram.org/file/bot${token}/${parts.map(encodeURIComponent).join('/')}`,
                    { fetchApi, signal: downloadSignal, wait: sleep });
            },
        });
        let offset = state?.offset ?? 0;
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
        const ownerAtStartup = state ? `; ownerId: ${await state.ownerId() ?? 'не задан. Чтобы назначить себя владельцем, отправьте боту /start в личке'}` : '';
        log.log(`Telegram local: polling started (bot ${bot.id})${ownerAtStartup}`);
        if (state) await reportStartup(state.connection, async chat => chat > 0 || (await state.get(chat))?.status === 'approved',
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
                    if (signal.aborted || state?.pollSignal?.aborted || [401, 409].includes(err?.code)) throw err;
                    const code = Number.isSafeInteger(err?.code) ? ` (${err.code})` : '';
                    log.warn(`Telegram local: handler failed${code} for update ${update.update_id}; skipping`);
                }
        }
        const invalidResponse = 'Invalid Telegram getUpdates response';
        if (state) return await runLocalPolling({ state, call, timeout: 25, invalidResponse, signal, logCancel: query => logPollingCallback(log, 'tg', query),
            dispatch: dispatchUpdate, startDaily: daily ? (serial, signal) => startPollingDaily({ state, call, signal, log, serial, htmlJubileeText: jubileeText }) : null,
        });
        while (!signal.aborted) {
            const updates = validateUpdates(await call('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }), invalidResponse);
            for (const update of updates.sort((a, b) => a.update_id - b.update_id)) {
                if (signal.aborted) break;
                if (update.update_id < offset) continue;
                await dispatchUpdate(update);
                offset = update.update_id + 1;
            }
        }
    }
    try {
        return await runRuntime({ run, stop: () => handlers?.state?.close() });
    } catch (err) {
        if (!signal.aborted || err !== signal.reason && err?.name !== 'AbortError') throw err;
    }
}

export async function loadLocalHandlers(botId, database) {
    const { default: message } = await import(new URL('tgcloud/handlers/message.js', root));
    const { default: callback } = await import(new URL('tgcloud/handlers/callback_query.js', root));
    const state = database ? (await import('sdk/db')).openState(database, botId) : undefined;
    return { message, callback, state };
}

async function main(signal) {
    const system = process.argv.includes('--systemd');
    let token = process.env.TG_TOKEN?.trim();
    if (!system && !token) {
        try { token = readFileSync(new URL('.env', root), 'utf8').match(/^\s*TG_TOKEN\s*=\s*(\S+)/m)?.[1]; }
        catch (err) { if (err.code !== 'ENOENT') throw new Error('Cannot read local Telegram .env'); }
    }
    if (!token) throw new Error('Set TG_TOKEN before starting local Telegram');
    process.env.TG_TOKEN = token;
    if (!system) cpSync(new URL('sdk-mock', import.meta.url), new URL('node_modules/sdk', root), { recursive: true });
    await poll({ token, signal,
        loadHandlers: botId => loadLocalHandlers(botId, system ? resolve(existsSync('tg.db') && !existsSync('lunarreturns.db')
            ? 'tg.db' : 'lunarreturns.db') : undefined) });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    void startProcess(main, { onError: err => {
        const token = process.env.TG_TOKEN;
        const message = err.message || 'Local Telegram failed';
        console.error(token ? message.replaceAll(token, '[redacted]') : message);
        process.exitCode = 1;
    } });
}
