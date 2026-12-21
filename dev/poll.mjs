#!/usr/bin/env node
// Manual long polling: TG_TOKEN=... node dev/poll.mjs. The service uses --systemd.
import { cpSync, readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createPollingGroupApproval } from '../tgcloud/lib/group-approval.cjs';

const root = new URL('../', import.meta.url);
const validOffset = n => Number.isSafeInteger(n) && n >= 0;

export async function poll({ token, signal, fetchApi = fetch, sleep = wait, log = console, loadHandlers }) {
    if (!token) throw new Error('Set TG_TOKEN before starting local Telegram');
    const base = `https://api.telegram.org/bot${token}/`;
    async function call(method, params = {}) {
        for (let delay = 1000;; delay = Math.min(delay * 2, 30000)) {
            signal.throwIfAborted();
            let response, body;
            try {
                response = await fetchApi(base + method, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params),
                    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(35000)]),
                });
                body = await response.json();
            } catch { signal.throwIfAborted(); }
            if (response?.ok && body?.ok === true && Object.hasOwn(body, 'result')) return body.result;
            const code = Number.isSafeInteger(body?.error_code) ? body.error_code : response?.status;
            const limited = code === 429 || response?.status === 429;
            if (!limited && code >= 400 && code < 500) {
                const hint = code === 409 ? ': another poller or webhook is active' : '';
                throw new Error(`Telegram ${method} failed (${code})${hint}`);
            }
            const seconds = body?.parameters?.retry_after;
            const ms = limited && Number.isSafeInteger(seconds) && seconds > 0 ? Math.min(seconds * 1000, 2147483647) : delay;
            log.warn(`Telegram ${method}: retry in ${ms} ms (${limited ? 429 : code ?? 'network error'})`);
            await sleep(ms, undefined, { signal });
        }
    }

    let handlers;
    try {
        const bot = await call('getMe');
        if (!Number.isSafeInteger(bot?.id) || bot.id <= 0) throw new Error('Invalid Telegram getMe response');
        const webhook = await call('getWebhookInfo');
        if (typeof webhook?.url !== 'string') throw new Error('Invalid Telegram getWebhookInfo response');
        if (webhook.url) throw new Error('Telegram webhook is active; use a separate bot for local polling');
        signal.throwIfAborted();
        handlers = await loadHandlers(bot.id);
        const { state } = handlers;
        let offset = state?.offset ?? 0;
        const isGroup = chat => Number.isSafeInteger(chat?.id) && chat.id < 0 && ['group', 'supergroup'].includes(chat.type);
        const groupCall = async (method, params) => {
            try { return await call(method, params); }
            catch (err) {
                if (signal.aborted) throw err;
                log.warn(`Telegram local: group approval ${method} failed`);
            }
        };
        const normalize = row => row && { id: row.chat_id, status: row.status, title: row.title,
            inviterId: row.inviter_id, messageId: row.message_id };
        const groupApproval = state && createPollingGroupApproval({ bot, isGroup, call: groupCall,
            owner: state.ownerId, claimOwner: state.claimOwner, get: id => normalize(state.group(id)),
            pending: (group, joined) => state.addGroup(group.id, group.title, group.inviterId, joined),
            pendingGroups: () => state.pendingGroups().map(normalize), savePrompt: state.savePrompt, decide: state.decide,
            leave: chat_id => groupCall('leaveChat', { chat_id }),
            joinedLog: event => log.log(`Telegram local: group joined ${JSON.stringify(event)}`),
        });
        const ownerAtStartup = state ? `; ownerId: ${state.ownerId() ?? 'не задан. Чтобы назначить себя владельцем, отправьте боту /start в личке'}` : '';
        log.log(`Telegram local: polling started (bot ${bot.id})${ownerAtStartup}`);
        while (!signal.aborted) {
            const updates = await call('getUpdates', { offset, timeout: 25,
                allowed_updates: state ? ['message', 'callback_query', 'my_chat_member'] : ['message', 'callback_query'] });
            if (!Array.isArray(updates) || updates.some(u => !validOffset(u?.update_id) || !validOffset(u.update_id + 1)))
                throw new Error('Invalid Telegram getUpdates response');
            for (const update of updates.sort((a, b) => a.update_id - b.update_id)) {
                if (signal.aborted) break;
                if (update.update_id < offset) continue;
                const dispatch = !groupApproval || await groupApproval(update);
                try {
                    if (dispatch && update.message) await handlers.message(update.message, { update });
                    else if (dispatch && update.callback_query) await handlers.callback(update.callback_query, { update });
                } catch (err) {
                    const code = Number.isSafeInteger(err?.code) ? ` (${err.code})` : '';
                    log.warn(`Telegram local: handler failed${code} for update ${update.update_id}; skipping`);
                }
                offset = update.update_id + 1;
                handlers.state?.save(offset);
            }
        }
    } catch (err) {
        if (!signal.aborted || err !== signal.reason && err?.name !== 'AbortError') throw err;
    } finally {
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
        loadHandlers: botId => loadLocalHandlers(botId, system ? resolve('tg.db') : undefined) });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    main().catch(err => {
        const token = process.env.TG_TOKEN;
        const message = err.message || 'Local Telegram failed';
        console.error(token ? message.replaceAll(token, '[redacted]') : message);
        process.exitCode = 1;
    });
}
