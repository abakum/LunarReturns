import { api } from 'sdk';

function errorCode(error) {
    const code = error?.code;
    if (Number.isInteger(code) && code >= 0 && code <= 999) return `code=${code}`;
    const codeText = typeof code === 'string' ? code : '';
    const detail = error?.description ?? error?.message;
    const message = codeText + (typeof detail === 'string' ? ' ' + detail : '');
    if (message) {
        const sqlite = /\bSQLITE_(?:TOOBIG|FULL|BUSY|LOCKED|IOERR|CONSTRAINT|NOMEM|READONLY|CORRUPT|ERROR)\b/.exec(message);
        if (sqlite) return sqlite[0];
        if (/too (?:big|large)|(?:size|length) limit/i.test(message)) return 'size-limit';
        if (/timeout|timed out|deadline/i.test(message)) return 'timeout';
        if (/database (?:is )?(?:full|locked|busy)/i.test(message)) return 'database-unavailable';
    }
    return error instanceof ReferenceError ? 'ReferenceError' : error instanceof TypeError ? 'TypeError'
        : error instanceof RangeError ? 'RangeError' : 'Error';
}

export function withUpdateLog(kind, handle) {
    return async (payload, ctx) => {
        if (ctx?.local) return handle(payload, ctx);
        const message = kind === 'callback_query' ? payload.message : payload;
        const chatId = message?.chat?.id;
        const started = Date.now();
        let answered = false, stage = kind;
        const target = {
            chat_id: chatId,
            ...(message?.is_topic_message && message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}),
            ...(message?.message_id > 0 ? { reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } } : {}),
        };
        const journal = {
            answered() { answered = true; },
            step(name, size) {
                stage = name;
                console.log(`tgcloud ${kind} +${Date.now() - started}ms: ${name}`
                    + (Number.isSafeInteger(size) && size >= 0 ? ` bytes=${size}` : ''));
            },
            error(name, error) {
                console.error(`tgcloud ${kind}: ${name ?? stage}: ${errorCode(error)}`);
            },
            checkpoints(progressText) {
                let batch = 0, dots = 0, canPace = true;
                journal.checkpoint = async name => {
                    journal.step(name);
                    try { await api.sendMessage({ ...target, text: `Импорт +${Date.now() - started}мс: ${name}` }); }
                    catch (error) { journal.error('import.checkpoint.delivery', error); }
                };
                journal.pace = async () => {
                    if (++batch === 1) return;
                    const edits = batch === 2 ? 2 : 1;
                    for (let i = 0; i < edits && canPace; i++) {
                        dots = dots % 3 + 1;
                        try {
                            await api.editMessageText({ chat_id: chatId, message_id: message.message_id,
                                text: progressText + '\n' + '.'.repeat(dots), reply_markup: { inline_keyboard: [] } });
                        } catch (error) {
                            canPace = false;
                            journal.error('import.pace.delivery', error);
                        }
                    }
                };
            },
        };
        try {
            return await handle(payload, ctx, journal);
        } catch (error) {
            journal.error(null, error);
            await journal.checkpoint?.(`ERROR ${stage}: ${errorCode(error)}`);
            if (kind === 'callback_query' && !answered) {
                try { await api.answerCallbackQuery({ callback_query_id: payload.id, text: 'Не удалось выполнить действие.' }); }
                catch { /* The button may already have been answered. */ }
            }
            throw error;
        }
    };
}
