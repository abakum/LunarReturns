import { api } from 'sdk';
import { clearImportLog, saveImportLog } from './import-journal.js';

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
        const chatId = kind === 'task' ? payload.chatId : (kind === 'callback_query' ? payload.message : payload)?.chat?.id;
        const started = Date.now();
        let answered = false, stage = kind;
        const updateId = kind === 'task' ? payload.panelId : ctx?.update?.update_id ?? 0;
        let buffer = '', active = false, startedLog = false;
        const record = text => {
            const line = `+${Date.now() - started}ms ${text}`;
            buffer = (buffer + line + '\n').slice(-64000);
            return line;
        };
        const journal = {
            answered() { answered = true; },
            step(name, size) {
                stage = name;
                console.log(`tgcloud ${kind} ${record(name + (Number.isSafeInteger(size) && size >= 0 ? ` bytes=${size}` : ''))}`);
            },
            error(name, error) {
                const detail = `${name ?? stage}: ${errorCode(error)}`;
                record(`ERROR ${detail}`);
                console.error(`tgcloud ${kind}: ${detail}`);
            },
            checkpoints() {
                active = true;
                journal.checkpoint = journal.step;
            },
            async flush() {
                if (!active || !buffer) return;
                try {
                    const text = (startedLog ? '' : `${new Date(started).toISOString()}\n`) + buffer;
                    if (await saveImportLog(chatId, updateId, started, text, !startedLog)) startedLog = true;
                    else active = false;
                    buffer = '';
                } catch (error) { console.error('tgcloud import log storage:', errorCode(error)); }
            },
            async clear() {
                try { await clearImportLog(chatId); startedLog = false; }
                catch (error) { journal.error('import.log.clear', error); }
            },
        };
        try {
            return await handle(payload, ctx, journal);
        } catch (error) {
            journal.error(null, error);
            if (kind === 'callback_query' && !answered) {
                try { await api.answerCallbackQuery({ callback_query_id: payload.id, text: 'Не удалось выполнить действие.' }); }
                catch { /* The button may already have been answered. */ }
            }
            throw error;
        } finally {
            if (active) await journal.flush();
        }
    };
}
