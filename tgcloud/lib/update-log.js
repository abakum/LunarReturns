import { api } from 'sdk';
import { appendRuntimeLog } from './runtime-journal.js';
import { callbackToast } from './menu-layout.cjs';

function errorCode(error) {
    const code = error?.code;
    if (Number.isInteger(code) && code >= 0 && code <= 999) return `code=${code}`;
    const codeText = typeof code === 'string' ? code : '';
    if (/^VIEWER_[A-Z_]+$/.test(codeText)) return codeText;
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
        const chatId = kind === 'task' ? payload.chatId : (kind === 'callback_query' ? payload.message : payload)?.chat?.id;
        const started = Date.now();
        let answered = false, stage = kind;
        const updateId = kind === 'task' ? payload.panelId : ctx?.update?.update_id;
        const callId = `${kind}:${Number.isSafeInteger(updateId) ? updateId : 0}:${started}`;
        let buffer = '', failed = false, discarded = false;
        const record = text => {
            const line = `+${Date.now() - started}ms ${text}`;
            buffer = (buffer + line + '\n').slice(-64000);
            return line;
        };
        const journal = {
            answered() {
                if (answered) return false;
                answered = true;
                return true;
            },
            discard() { buffer = ''; discarded = true; },
            event(name) { console.log(`tgcloud ${kind} ${record(name)}`); },
            step(name, size) {
                stage = name;
                console.log(`tgcloud ${kind} ${record(name + (Number.isSafeInteger(size) && size >= 0 ? ` bytes=${size}` : ''))}`);
            },
            error(name, error) {
                const detail = `${name ?? stage}: ${errorCode(error)}`;
                failed = true;
                record(`ERROR ${detail}`);
                console.error(`tgcloud ${kind}: ${detail}`);
            },
            checkpoints(durable = false) {
                journal.checkpoint = durable ? async name => {
                    journal.step(name);
                    await journal.flush();
                } : journal.step;
            },
            async flush(reset = false) {
                if (!buffer) return;
                try {
                    await appendRuntimeLog(chatId, `[${callId}]\n` + buffer, reset);
                    buffer = '';
                } catch (error) { console.error('tgcloud runtime log storage:', errorCode(error)); }
            },
        };
        record(`${new Date(started).toISOString()} ${kind}.start`);
        try {
            return await handle(payload, ctx, journal);
        } catch (error) {
            journal.error(null, error);
            throw error;
        } finally {
            if (kind === 'callback_query' && journal.answered()) {
                const text = callbackToast(payload, failed ? 'Не удалось выполнить действие.' : 'Кнопка недоступна');
                try { await api.answerCallbackQuery({ callback_query_id: payload.id, text }); }
                catch (error) { journal.error('callback.answer', error); }
            }
            if (!discarded || buffer) {
                record(`${kind}.end ${failed ? 'with-errors' : 'ok'}`);
                await journal.flush();
            }
        }
    };
}
