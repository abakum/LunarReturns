import { withBotApi, BotApiError, InputFile } from 'sdk';
import message from '../tgcloud/handlers/message.js';
import callback from '../tgcloud/handlers/callback_query.js';

export async function openWbHandlers({ bot, file, loadSnapshot, call, download }) {
    const { openState } = await import('sdk/db');
    const state = openState(file, bot.id, loadSnapshot);
    return { dispatch: createWbDispatch({ bot, call, download }), state };
}

export function createWbDispatch({ bot, call, download }) {
    return function dispatch(update) {
        const incoming = update.message ?? update.callback_query?.message;
        const thread = incoming?.message_thread_id;
        return withBotApi(async (method, params) => {
            if (method === 'getMe') return bot;
            if (method === 'getFileContent') {
                const fileId = typeof params === 'string' ? params : params?.file_id;
                const result = await call('getFile', { file_id: fileId });
                if (!result?.file_path) throw new BotApiError('File unavailable', 400);
                return download(result.file_path);
            }
            const args = { ...params };
            if (['sendMessage', 'sendDocument'].includes(method) && args.chat_id === incoming?.chat?.id
                && Number.isSafeInteger(thread) && thread > 0) args.message_thread_id ??= thread;
            let body = args;
            const file = method === 'sendDocument' ? args.document : method === 'editMessageMedia' ? args.media?.media : null;
            if (file instanceof InputFile) {
                body = new FormData();
                const blob = new Blob([file.bytes], { type: file.type || 'application/octet-stream' });
                for (const [key, value] of Object.entries(args)) {
                    if (key === 'document') body.append(key, blob, file.filename);
                    else if (key === 'media') {
                        body.append(key, JSON.stringify({ ...value, media: 'attach://file' }));
                        body.append('file', blob, file.filename);
                    }
                    else if (value != null) body.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
                }
            }
            try { return await call(method, body); }
            catch (err) { throw new BotApiError(err.message, err.code); }
        }, () => update.message ? message(update.message, { update }) : callback(update.callback_query, { update }));
    };
}
