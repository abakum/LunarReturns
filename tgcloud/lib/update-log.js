import { api, InputFile } from 'sdk';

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
        const started = Date.now(), lines = [];
        let failures = 0, flushed = 0, answered = false, skipped = 0, stage = kind, progressId;
        const target = {
            chat_id: chatId,
            ...(message?.is_topic_message && message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}),
            ...(message?.message_id > 0 ? { reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } } : {}),
        };
        const append = text => {
            if (lines.length === 48) { lines.splice(1, 1); skipped++; }
            lines.push(`+${Date.now() - started}ms ${text}`);
        };
        append(kind);
        const journal = {
            answered() { answered = true; },
            step(name, size) {
                stage = name;
                append(name + (Number.isSafeInteger(size) && size >= 0 ? ` bytes=${size}` : ''));
            },
            error(name, error) {
                failures++;
                append(`ERROR ${name ?? stage}: ${errorCode(error)}`);
            },
            async progress(text) {
                try {
                    if (progressId) await api.editMessageText({ chat_id: chatId, message_id: progressId, text });
                    else progressId = (await api.sendMessage({ ...target, text })).message_id;
                } catch (error) {
                    if (!/not modified/i.test(error?.description ?? error?.message ?? '')) journal.error('import.progress', error);
                }
            },
            async flush() {
                if (flushed === failures || !Number.isSafeInteger(chatId) || chatId === 0) return;
                flushed = failures;
                const text = `${new Date(started).toISOString()}\n${skipped ? `Skipped steps: ${skipped}\n` : ''}${lines.join('\n')}\n`;
                try {
                    const document = new InputFile(new TextEncoder().encode(text), 'log.txt', { type: 'text/plain' });
                    await api.sendDocument({ ...target, document });
                } catch (error) {
                    console.error('tgcloud log delivery:', errorCode(error));
                    try { await api.sendMessage({ ...target, text: 'log.txt\n' + text }); }
                    catch (fallback) { console.error('tgcloud log fallback:', errorCode(fallback)); }
                }
            },
        };
        try {
            return await handle(payload, ctx, journal);
        } catch (error) {
            journal.error(null, error);
            console.error('tgcloud handler:', stage, errorCode(error));
            if (kind === 'callback_query' && !answered) {
                try { await api.answerCallbackQuery({ callback_query_id: payload.id, text: 'Не удалось выполнить действие.' }); }
                catch { /* The button may already have been answered. */ }
            }
            throw error;
        } finally {
            await journal.flush();
        }
    };
}
