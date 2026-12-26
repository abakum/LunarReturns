// Мок sdk для локальной отладки.
// TG_TOKEN не задан (REPL): api пишет в hook globalThis.__tgdev.onApi.
// TG_TOKEN задан (dev/poll.mjs): реальные вызовы Bot API через fetch,
// результат развёрнут, ошибка — BotApiError (как на платформе).
import { db, table, integer, text, boolean, json, index, uniqueIndex, check, sql, eq, and, or, not, ne, gt, gte, lt, lte, asc, desc, inArray } from './db.js';
import { AsyncLocalStorage } from 'node:async_hooks';

const transport = new AsyncLocalStorage();
const taskQueue = new AsyncLocalStorage();
export const withBotApi = (call, run) => transport.run(call, run);
export const withTaskQueue = (enqueue, run) => taskQueue.run(enqueue, run);
export const tasks = {
    async enqueue(name, input, options) {
        const enqueue = taskQueue.getStore() ?? globalThis.__tgdev?.enqueueTask;
        if (!enqueue) throw new Error('Task queue unavailable in SDK mock');
        await enqueue(name, JSON.parse(JSON.stringify(input)), options);
    },
};

export { db, table, integer, text, boolean, json, index, uniqueIndex, check, sql, eq, and, or, not, ne, gt, gte, lt, lte, asc, desc, inArray };

export class BotApiError extends Error {
    constructor(description, code, parameters) {
        super(description);
        this.name = 'BotApiError';
        this.description = description;
        this.code = code;
        this.parameters = parameters;
    }
}
export class EndpointError extends Error {}
// байты/имя — как на платформе: новые InputFile(bytes, name, { type })
export class InputFile {
    constructor(bytes, filename, opts = {}) {
        this.bytes = bytes;
        this.filename = filename;
        this.type = opts.type || null;
    }
}

export const fetch = async () => ({ ok: true, status: 200, statusText: 'mock', url: '', json: async () => ({}), text: async () => '' });

async function realCall(method, params) {
    const token = process.env.TG_TOKEN;
    if (method === 'getFileContent') {
        // реальное облако резолвит file_id само; здесь — getFile + download
        const fid = typeof params === 'string' ? params : params && params.file_id;
        const f = await realCall('getFile', { file_id: fid });
        const res = await globalThis.fetch('https://api.telegram.org/file/bot' + token + '/' + f.file_path, {
            signal: AbortSignal.timeout(30000),
        });
        if (!res.ok) throw new BotApiError('HTTP ' + res.status, res.status);
        return new Uint8Array(await res.arrayBuffer());
    }
    const res = await globalThis.fetch('https://api.telegram.org/bot' + token + '/' + method, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params || {}),
        signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new BotApiError('HTTP ' + res.status, res.status);
    const body = await res.json();
    if (!body.ok) throw new BotApiError(body.description, body.error_code);
    return body.result;
}

const hook = (method, params) => {
    const h = globalThis.__tgdev && globalThis.__tgdev.onApi;
    if (h) {
        const r = h(method, params || {});
        return r === undefined ? Promise.resolve({}) : Promise.resolve(r);
    }
    return Promise.resolve({});
};

export const api = new Proxy({}, {
    get: (_t, method) => (params) => {
        const call = transport.getStore();
        if (call) return call(method, params);
        if (process.env.TG_TOKEN) return realCall(method, params);
        if (method === 'getMe') return Promise.resolve({ id: 999, is_bot: true });
        if (method === 'getChatMember') {
            const role = globalThis.__tgdev && globalThis.__tgdev.role;
            return Promise.resolve({ status: role === 'administrator' ? 'administrator' : 'member', user: { id: params && params.user_id } });
        }
        if (method === 'getFileContent') {
            // файлы, зарегистрированные repl-командой !ged
            const fid = typeof params === 'string' ? params : params && params.file_id;
            const bytes = globalThis.__tgdev && globalThis.__tgdev.files && globalThis.__tgdev.files[fid];
            return bytes ? Promise.resolve(bytes) : Promise.reject(new BotApiError('file not found', 400));
        }
        return hook(method, params);
    },
});
