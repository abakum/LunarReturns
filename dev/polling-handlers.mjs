import { withBotApi, withTaskQueue, tasks, BotApiError, InputFile } from 'sdk';
import message from '../tgcloud/handlers/message.js';
import callback from '../tgcloud/handlers/callback_query.js';
import { getSettings, missingWorkMessage } from '../tgcloud/lib/bot.js';
import { acquireGate, readGate, releaseGate, updateGate } from '../tgcloud/lib/chat-gate.js';
import { fileBaseOf } from '../tgcloud/lib/chart.cjs';
import { createImportTiming, createExportTiming, logFields, workDots } from '../tgcloud/lib/import-timing.cjs';
import { setTimeout as delay, setImmediate as yieldIO } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { createExportPool } from '../tgcloud/lib/export-pool.cjs';
import { createEventRouter, pollingEvent } from '../runtime/event-router.cjs';
import cards from '../tgcloud/lib/card-buttons.cjs';
import eventConflicts from '../tgcloud/lib/event-conflicts.cjs';
import { localAnniversaries, localBellText } from '../tgcloud/lib/local-events.cjs';
import { addressedEvents, eventAt, focusBell, familyFocusSelection } from '../tgcloud/lib/local-focus.cjs';
import { telegramCaption } from '../tgcloud/lib/text.cjs';
import { flatExportFilename } from '../tgcloud/lib/parse.cjs';
import { callbackToast, exportProgress } from '../tgcloud/lib/menu-layout.cjs';
import { gedcomBudget, guardGedcom } from '../tgcloud/lib/gedcom-job.js';
import { viewerRelayInput } from '../tgcloud/lib/viewer-relay.js';

const exportPool = createExportPool();
const router = createEventRouter({ message, callback_query: callback });
const mime = { gedcom: 'text/plain', html: 'text/html', epub: 'application/epub+zip', pdf: 'application/pdf' };
const isFileProgress = /^(?:🧬|🖨️|📖|🌐|🔗|🧾|🔔)⏳\.*$/m;
const tgSourceFormat = data => /^(?:foc:)?export:(gedcom|html|epub|pdf|links|csv|bell)$/.exec(data)?.[1]
    ?? (['bell', 'bell:help'].includes(data) ? 'bell' : undefined);
const tgSourceVersion = msg => JSON.stringify([msg.edit_date, msg.document?.file_id, msg.photo?.at(-1)?.file_id, msg.text, msg.caption, msg.reply_markup]);
const apiDescription = err => err.description || err.message;

export async function openPollingHandlers({ bot, file, loadSnapshot, call, download, platform = 'wb', wait, pool, log }) {
    const { openState } = await import('sdk/db');
    const state = openState(file, bot.id, loadSnapshot);
    return { dispatch: createPollingDispatch({ bot, call, download, state, file, platform, wait, pool, log }), state };
}

export function createPollingDispatch({ bot, call, download, state, file, platform = 'tg', wait = delay, pool = exportPool, log = console }) {
    const answerCallback = (query, text, params) => {
        const card = cards.decodeCard(query.data);
        const action = card ? cards.pollingAction(card) : query.data;
        return call('answerCallbackQuery', { ...params, callback_query_id: query.id, text: callbackToast(query, text, action) });
    };
    const backups = new Map();
    const exports = new Map();
    const standalone = new Map();
    const tgOrigins = new Map(), recentOrigins = new Map();
    const activeGedcom = new Set();
    const panelKey = query => `${query.message?.chat?.id}:${query.message?.message_id}`;
    const tgSourceClose = query => query.data === 'close' || cards.isCardClose(cards.decodeCard(query.data), query.message?.chat?.id);
    const exportToClose = query => {
        const card = cards.decodeCard(query?.data);
        if (!cards.isCardClose(card, query?.message?.chat?.id) && !['close', 'dateless:close'].includes(query?.data)) return;
        const key = panelKey(query), work = standalone.get(key);
        return work?.source ? work : exports.get(key);
    };
    if (state) state.cancelWork = async (query, urgentOnly = false, importOnly = false) => {
        const work = query?.data?.startsWith?.('work:cancel:') && standalone.get(panelKey(query));
        if (work?.importing && (!importOnly || work.writing)) {
            const valid = Number.isSafeInteger(work.user) && work.user > 0 && query.from?.id === work.user
                && query.data === work.button && !work.committed && !work.signal.aborted;
            if (valid) work.controller.abort();
            await answerCallback(query, valid ? 'Замена древа отменена' : 'Запрос устарел или недоступен').catch(() => {});
            return true;
        }
        if (importOnly) return false;
        const origin = platform === 'tg' && query && tgOrigins.get(panelKey(query));
        if (origin && tgSourceClose(query)) return origin.cancel(query);
        if (!work && /^work:cancel:\d+:[a-f0-9]{24}$/.test(query?.data ?? '')) {
            if (urgentOnly) return false;
            await answerCallback(query, 'Запрос устарел или недоступен').catch(() => {});
            const buttons = query.message?.reply_markup?.inline_keyboard;
            if (platform === 'wb' && buttons?.length === 1 && buttons[0]?.length === 1 && buttons[0][0].callback_data === query.data)
                await call('editMessageReplyMarkup', { chat_id: query.message.chat.id, message_id: query.message.message_id,
                    reply_markup: { inline_keyboard: [] } }, undefined, true).catch(() => {});
            return true;
        }
        const exporting = exportToClose(query) || work;
        if (exporting) {
            const valid = Number.isSafeInteger(query.from?.id) && query.from.id > 0 && !exporting.controller.signal.aborted
                && (!work || work.user === query.from.id && query.data === (work.button ?? `work:cancel:${work.user}`));
            if (valid) exporting.controller.abort();
            await answerCallback(query, valid ? 'Экспорт отменён' : 'Запрос устарел или недоступен').catch(() => {});
            if (valid) {
                const chat_id = query.message.chat.id;
                try {
                    const target = { chat_id, message_id: query.message.message_id };
                    if (work?.keepPanel?.()) await call('editMessageReplyMarkup', { ...target, reply_markup: { inline_keyboard: [] } }, undefined, true);
                    else if (await call('deleteMessage', target, undefined, true) !== true)
                        throw new Error('deleteMessage not confirmed');
                } catch (err) {
                    if (!missingWorkMessage(err)) await call('sendMessage', { chat_id, text: 'Не удалось удалить сообщение.' }).catch(() => {});
                }
            }
            return true;
        }
        const id = typeof query?.data === 'string' && /^backup:cancel:([a-f0-9]{24})$/.exec(query.data)?.[1];
        if (!id) return false;
        const job = backups.get(id);
        if (urgentOnly && !job) return false;
        const valid = job && Number.isSafeInteger(job.user) && job.user > 0
            && query.from?.id === job.user && query.message?.chat?.id === job.chat
            && query.message.message_id === job.message && !job.controller.signal.aborted;
        if (valid) job.controller.abort();
        await answerCallback(query, valid ? 'Замена древа отменена' : 'Запрос устарел или недоступен').catch(() => {});
        return true;
    };
    const local = { ...state, platform, cards, eventConflicts,
        readAnniversaries: state && ((chat, mmdd, visit) => state.isolated(() => {
            for (const { event } of localAnniversaries(state.connection, mmdd, { chat })) visit(event);
        })),
        bellText: state && ((chat, mmdd) => state.isolated(() => localBellText(state.connection, chat, mmdd))),
        ...(state && {
            addressedEvents: (chat, target) => state.isolated(() => addressedEvents(state.connection, chat, target)),
            focusEventAt: (chat, xref, kind) => state.isolated(() => eventAt(state.connection, chat, xref, kind)),
            familyFocusSelection: (chat, fx, radius) => state.isolated(() => familyFocusSelection(state.connection, chat, fx, radius)),
            focusBell: async (chat, key, radius, options) => {
                const { signal = state.pollSignal, ...input } = options;
                signal?.throwIfAborted();
                let result;
                if (file && file !== ':memory:') {
                    await state.quiet();
                    const lease = await pool.open({ manualCancel: true }, { platform, chat }, signal);
                    try { result = await lease.step('local_focus_bell', { file, chat, key, radius, options: input }); }
                    finally { lease.release(); }
                } else result = await state.isolated(() => focusBell(state.connection, chat, key, radius, input));
                if (result) log.log((platform === 'wb' ? 'WB Chat' : 'Telegram') + ': focus.bell '
                    + JSON.stringify({ chatId: chat, radius: result.radius, ...result.timing }));
                return result;
            },
        }),
        importLog: (stage, fields) => log.log((platform === 'wb' ? 'WB Chat: import ' : 'Telegram local: import ')
            + JSON.stringify({ stage, ...fields })),
        importTiming: context => createImportTiming({ platform, ...context }),
        exportTiming: context => createExportTiming({ platform, ...context }) };
    async function openExport(chat, settings, input, signal, onProgress, onSnapshot) {
        signal.throwIfAborted();
        const snapshot = await state.isolated(() => {
            signal.throwIfAborted();
            const query = table => state.connection.prepare(`SELECT * FROM ${table} WHERE chat=? ORDER BY rowid`).all(chat);
            return { people: query('indi'), families: query('fam'), children: query('chil'),
                pairs: state.connection.prepare('SELECT p,c FROM links WHERE chat=? ORDER BY id').all(chat).map(({ p, c }) => [p, c]), settings };
        });
        onSnapshot?.(snapshot);
        return pool.open({ snapshot, ...input, rawHtml: true, publicExport: true, manualCancel: true },
            { platform, chat }, signal, Buffer.byteLength(JSON.stringify(snapshot)), onProgress);
    }
    async function cloudExportStand(incoming, budgetMs) {
        const chatId = incoming.chat.id, user = incoming.from?.id;
        const operation = randomBytes(12).toString('hex');
        const record = (stage, fields = {}) => log.log('WB Chat: cgedcom ' + JSON.stringify({
            time: new Date().toISOString(), operation, chatId, budgetMs, stage: `gedcom.${stage}`, ...fields,
        }));
        const button = `work:cancel:${user}:${operation}`;
        const markup = { inline_keyboard: [[{ text: '❌', callback_data: button }]] };
        const empty = { inline_keyboard: [] };
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, ...(state.pollSignal ? [state.pollSignal] : [])]);
        const queue = [];
        const task = 'cgedcom';
        const failCode = err => Number.isInteger(err?.code) ? err.code : 'Error';
        let target, key, dots, stop, expected = 0, lastStep, settings, staging, gate;
        const reply = { chat_id: chatId, ...(incoming.message_thread_id > 0 ? { message_thread_id: incoming.message_thread_id } : {}),
            reply_parameters: { message_id: incoming.message_id, allow_sending_without_reply: true } };
        const finish = text => call('editMessageText', { ...target, text, reply_markup: empty }, signal, true);
        try {
            await state.isolated(() => state.connection.exec(`CREATE TABLE IF NOT EXISTS ged_export_job (
                job_key TEXT PRIMARY KEY, progress TEXT NOT NULL, expires INTEGER NOT NULL)`));
            signal.throwIfAborted();
            gate = await acquireGate(chatId, { status: 'export', operation, user, step: 0, phase: 'prepare' });
            if (!gate) {
                record('gate.busy');
                await call('sendMessage', { ...reply, text: 'Древо чата занято. Повторите после завершения операции.' }, signal, true);
                return;
            }
            record('gate.acquired');
            const panel = await call('sendMessage', { ...reply, text: exportProgress('gedcom'), reply_markup: markup }, signal, true);
            const panelId = panel?.message_id;
            if (!Number.isSafeInteger(panelId) || panelId <= 0) throw new Error('Export panel not confirmed');
            target = { chat_id: chatId, message_id: panelId };
            key = `${chatId}:${panelId}`;
            standalone.set(key, { controller, user, button });
            stop = state.watchWork?.();
            dots = indicator(target, exportProgress('gedcom'), markup, signal, error => record('progress.failed', { panelId, code: failCode(error) }));

            const saveGate = async (step, phase, retryAt) => {
                signal.throwIfAborted();
                if (gate.expires <= Date.now()) throw new Error('GEDCOM stand gate expired');
                const saved = await updateGate(gate, { status: 'export', operation, user, panelId, step, phase },
                    Math.max(retryAt ?? 0, Date.now()) + budgetMs);
                if (!saved) throw new Error('GEDCOM stand gate lost');
                gate = saved;
            };

            const enqueue = (name, input) => {
                signal.throwIfAborted();
                if (name !== task || input.operation !== operation || input.chatId !== chatId || input.panelId !== panelId
                    || input.step !== expected || queue.length) throw new Error('Unexpected GEDCOM stand task');
                queue.push(input);
                record('enqueue', { panelId, step: input.step, phase: input.phase });
            };
            await withTaskQueue(enqueue, async () => {
                const input = { operation, chatId, panelId, step: 0, phase: 'prepare' };
                await saveGate(0, 'prepare');
                await tasks.enqueue(task, input);
                while (queue.length) {
                    await yieldIO(undefined, { signal });
                    const { step, phase, retryAt } = queue.shift();
                    signal.throwIfAborted();
                    if (step !== expected++) throw new Error('Unexpected GEDCOM stand step');
                    if (retryAt) await wait(Math.max(0, retryAt - Date.now()), undefined, { signal });
                    signal.throwIfAborted();
                    const owner = await readGate(chatId);
                    if (owner?.progress !== gate.progress || owner.expires <= Date.now()) throw new Error('GEDCOM stand gate lost');
                    lastStep = step;
                    const started = performance.now();
                    const deadline = Date.now() + budgetMs;
                    const mark = (stage, fields) => record(stage, { panelId, step, phase, ms: Math.round(performance.now() - started), ...fields });
                    const next = async (phase, retryAt) => {
                        await saveGate(step + 1, phase, retryAt);
                        await tasks.enqueue(task, { ...input, step: step + 1, phase, retryAt });
                    };
                    let status = 'error';
                    mark('start');
                    try {
                        if (phase === 'prepare') {
                            settings = await getSettings(chatId);
                            await state.isolated(() => {
                                state.connection.exec(`CREATE TABLE IF NOT EXISTS lr_cgedcom_output (
                                    operation TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
                                    text TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(operation,start_line))`);
                                staging = true;
                                activeGedcom.add(operation);
                                const remove = state.connection.prepare('DELETE FROM lr_cgedcom_output WHERE operation=?');
                                for (const row of state.connection.prepare('SELECT DISTINCT operation FROM lr_cgedcom_output WHERE expires<=?').all(Date.now())) {
                                    if (!activeGedcom.has(row.operation)) remove.run(row.operation);
                                }
                            });
                            await next('build');
                        } else if (phase === 'build') {
                            const cursor = await state.isolated(() => state.connection.prepare(
                                'SELECT coalesce(max(end_line),0) AS cursor FROM lr_cgedcom_output WHERE operation=?').get(operation).cursor);
                            let linked = false;
                            const lease = await openExport(chatId, settings, { head: 'Древо чата' }, signal, () => dots.show(), snapshot => {
                                linked = snapshot.children.length > 0 || snapshot.families.some(f => f.husb != null || f.wife != null);
                                mark('snapshot', { persons: snapshot.people.length, families: snapshot.families.length, children: snapshot.children.length });
                            });
                            try {
                                if (!linked) {
                                    await dots.flush();
                                    await finish('связей пока нет');
                                    status = 'empty';
                                    continue;
                                }
                                const slice = await lease.step('gedcom_slice', { cursor, deadline: deadline - 350 });
                                signal.throwIfAborted();
                                mark('replay', { cursor, skipped: slice.skipped });
                                if (slice.skipped !== cursor || !slice.done && !slice.blocks.length) {
                                    const error = new Error('GEDCOM replay did not advance within the budget');
                                    error.code = 'NO_PROGRESS';
                                    throw error;
                                }
                                let end = cursor;
                                await state.isolated(() => {
                                    signal.throwIfAborted();
                                    const db = state.connection;
                                    const write = db.prepare('INSERT INTO lr_cgedcom_output VALUES (?,?,?,?,?)');
                                    db.exec('BEGIN IMMEDIATE');
                                    try {
                                        for (const block of slice.blocks) {
                                            write.run(operation, end, block.end, block.text, Date.now() + 3600000);
                                            end = block.end;
                                        }
                                        db.exec('COMMIT');
                                    } catch (error) { db.exec('ROLLBACK'); throw error; }
                                });
                                mark(slice.done ? 'built' : 'yield', { from: cursor, cursor: end, lines: end - cursor, blocks: slice.blocks.length });
                                await next(slice.done ? 'publish' : 'build');
                            } finally { lease.release(); }
                        } else if (phase === 'publish') {
                            const stored = await state.isolated(() => state.connection.prepare(
                                'SELECT start_line,end_line,text FROM lr_cgedcom_output WHERE operation=? ORDER BY start_line').all(operation));
                            let cursor = 0;
                            for (const row of stored) {
                                if (row.start_line !== cursor) throw new Error('Missing GEDCOM block');
                                cursor = row.end_line;
                            }
                            if (!stored[0]?.text.startsWith('0 HEAD\n') || !/(?:^|\n)0 TRLR$/.test(stored.at(-1)?.text ?? ''))
                                throw new Error('Incomplete GEDCOM output');
                            const bytes = new TextEncoder().encode(stored.map(row => row.text).join('\n'));
                            const file = new InputFile(bytes, fileBaseOf('Древо чата') + '.ged', { type: mime.gedcom });
                            await dots.flush();
                            signal.throwIfAborted();
                            mark('upload', { bytes: bytes.length, lines: cursor });
                            try {
                                const result = await call('editMessageMedia', multipart({ ...target, reply_markup: empty,
                                    media: { type: 'document', media: file } }, file), signal, true);
                                signal.throwIfAborted();
                                if (result?.message_id !== panelId) throw new Error('Document edit not confirmed');
                            } catch (error) {
                                signal.throwIfAborted();
                                if (error.code >= 400 && error.code < 500 && ![408, 429].includes(error.code)) throw error;
                                const retryMs = Math.max(10000, error.retryMs || 0);
                                mark('retry', { code: failCode(error), retryMs });
                                await next('publish', Date.now() + retryMs);
                                status = 'retry';
                                continue;
                            }
                            standalone.delete(key);
                            mark('sent');
                        } else {
                            throw new Error('Unexpected GEDCOM stand phase');
                        }
                        status = 'ok';
                    } finally {
                        mark('end', { status: signal.aborted ? 'cancelled' : status, overBudget: performance.now() - started >= budgetMs });
                    }
                }
            });
        } catch (err) {
            record(signal.aborted ? 'cancelled' : 'failed', { panelId: target?.message_id, step: lastStep, code: failCode(err) });
            if (target && !signal.aborted) {
                await dots?.flush();
                await finish('Не удалось выгрузить GEDCOM.')
                    .catch(error => record('status.failed', { code: failCode(error) }));
            }
        } finally {
            if (key) standalone.delete(key);
            stop?.();
            if (staging) await state.isolated(() => state.connection.prepare('DELETE FROM lr_cgedcom_output WHERE operation=?').run(operation))
                .catch(error => record('cleanup.failed', { code: failCode(error) }));
            activeGedcom.delete(operation);
            if (gate) {
                try {
                    if ((await releaseGate(gate)).rowsAffected === 1) record('gate.released', { panelId: target?.message_id, step: lastStep });
                } catch (error) { record('gate.release.failed', { code: failCode(error) }); }
            }
        }
    }
    function multipart(args, file) {
        const body = new FormData();
        const blob = new Blob([file.bytes], { type: file.type || 'application/octet-stream' });
        const name = flatExportFilename(file.filename);
        for (const [key, value] of Object.entries(args)) {
            if (key === 'document') body.append(key, blob, name);
            else if (key === 'media') {
                body.append(key, JSON.stringify({ ...value, media: 'attach://file' }));
                body.append('file', blob, name);
            } else if (value != null) body.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
        }
        return body;
    }
    async function progress(target, label, markup, signal, dots, caption, limit, photo) {
        const count = Math.min(dots, limit - label.length);
        if (count <= 0) return;
        await call(caption ? 'editMessageCaption' : 'editMessageText',
            { ...target, [caption ? 'caption' : 'text']: label + '.'.repeat(count), reply_markup: markup,
                ...(photo && { show_caption_above_media: true }) }, signal, true);
    }
    function indicator(target, label, markup, signal, onError = err => console.warn('worker progress: dots disabled for this operation:', err.message),
        caption = false, photo = false) {
        const limit = caption && platform !== 'wb' ? 1024 : 4096;
        const next = workDots(() => limit - label.length);
        let tail = Promise.resolve(), disabled = false;
        return {
            show(retry = false) {
                if (signal.aborted || disabled) return tail;
                const count = next(retry);
                if (count) tail = tail.then(async () => {
                    if (signal.aborted || disabled) return;
                    try { await progress(target, label, markup, signal, count, caption, limit, photo); }
                    catch (err) {
                        disabled = true;
                        if (!signal.aborted) onError(err);
                    }
                });
                return tail;
            },
            flush: () => tail,
        };
    }
    async function publish(args, file, signal, onRetry, onConfirmed, onSource = false) {
        const body = multipart(args, file);
        let uncertain = false;
        for (let attempt = 1;; attempt++) {
            signal.throwIfAborted();
            try {
                const result = await call('editMessageMedia', body, signal, true);
                signal.throwIfAborted();
                if (result?.message_id === args.message_id) { onConfirmed?.(); return result; }
                throw new Error('Document edit not confirmed');
            } catch (err) {
                signal.throwIfAborted();
                if (platform === 'tg' && file.filename.endsWith('.xlsx') && err.code !== 429) throw err;
                if (err.code >= 400 && err.code < 500 && ![408, 429].includes(err.code)
                    && !/message is not modified/i.test(err.description ?? err.message)) {
                    if (onSource && uncertain) throw new Error('Document edit not confirmed', { cause: err });
                    throw err;
                }
                if (err.code !== 429) uncertain = true;
                console.warn('export publish retry:', logFields({ platform, chat: args.chat_id, message_id: args.message_id,
                    attempt, code: err.code ?? null, reason: err.message }));
                await onRetry?.();
                signal.throwIfAborted();
                await wait(Math.max(10000, err.retryMs || 0), undefined, { signal });
            }
        }
    }
    async function runViewerRelay(incoming, command, radius, postRelay, resolved) {
        const budgetMs = gedcomBudget;
        const commandName = radius === 0 ? 'html0' : postRelay === 'epub' ? 'cepub' : 'chtml';
        const chatId = incoming.chat.id, user = incoming.from?.id, key = randomBytes(12).toString('hex');
        const reply = { chat_id: chatId, ...(incoming.message_thread_id > 0 && { message_thread_id: incoming.message_thread_id }),
            reply_parameters: { message_id: incoming.message_id, allow_sending_without_reply: true } };
        const controller = new AbortController(), signal = AbortSignal.any([controller.signal, ...(state.pollSignal ? [state.pollSignal] : [])]);
        const button = `work:cancel:${user}:${key}`, markup = { inline_keyboard: [[{ text: '❌', callback_data: button }]] };
        const empty = { inline_keyboard: [] };
        const record = (stage, fields = {}) => log.log(`${postRelay ? 'Telegram local' : 'WB Chat'}: ${commandName} `
            + JSON.stringify({ operation: key, radius, budgetMs, stage, ...fields }));
        let target, stop, dots, gate, created = false, lastStage, lastStep, lastFile, publishing = false;
        try {
            if (!file || file === ':memory:') return await call('sendMessage', { ...reply, text: `Для /${commandName} нужна SQLite-база на диске.` }, signal, true);
            const { wbViewerSchema, readWbViewerOutput } = await import('../runtime/wb-chtml.mjs');
            const quoted = incoming.reply_to_message;
            const whole = !resolved && !command && !quoted;
            const card = !resolved && !command && quoted?.from?.id === bot.id
                ? quoted.reply_markup?.inline_keyboard?.flat().map(b => cards.decodeCard(b.callback_data)).find(c => c?.chat === chatId) : null;
            const matches = resolved ? [resolved] : await state.isolated(() => {
                if (card) {
                    const rec = eventAt(state.connection, chatId, card.xref, card.kind);
                    return rec && cards.fingerprint(rec) === card.hash ? [rec] : [];
                }
                const text = command || (quoted?.text ?? quoted?.caption ?? '').split('\n', 1)[0].replace(/^[1-9] /, '');
                return addressedEvents(state.connection, chatId, text);
            });
            const rec = matches[0];
            if (!whole && (matches.length !== 1 || rec?.d == null && radius !== 0)) return await call('sendMessage', { ...reply, text: matches.length > 1
                ? eventConflicts.report(matches) : `Для /${commandName} укажите однозначное имя и дату или ответьте на карточку.` }, signal, true);
            await state.isolated(() => state.connection.exec(`CREATE TABLE IF NOT EXISTS ged_export_job (
                job_key TEXT PRIMARY KEY, progress TEXT NOT NULL, expires INTEGER NOT NULL); ${wbViewerSchema}`));
            gate = await acquireGate(chatId, { status: 'export', operation: key, user });
            if (!gate) return await call('sendMessage', { ...reply, text: 'Древо чата занято.' }, signal, true);
            if (whole && !await state.isolated(() => state.connection.prepare(`SELECT 1 FROM fam WHERE chat=? AND (husb IS NOT NULL OR wife IS NOT NULL)
                UNION ALL SELECT 1 FROM chil WHERE chat=? LIMIT 1`).get(chatId, chatId)))
                return await call('sendMessage', { ...reply, text: 'связей пока нет' }, signal, true);
            const settings = await getSettings(chatId);
            let viewer = { format: 'html', stage: 'read', settings, input: whole ? { head: 'Древо чата', radius: 1 } : { heroKey: rec.d == null ? rec.n : `${rec.n} ${rec.d}`,
                heroXref: rec.fx ?? rec.xref, family: !!rec.fx, radius, dd: rec.dd, dabt: rec.dabt }, ...(postRelay && { postRelay }) };
            const label = `${whole ? viewer.input.head : postRelay && settings.hide ? 'Фрагмент древа'
                : (radius === 0 ? '' : `${radius} `) + viewer.input.heroKey}\n${exportProgress(postRelay ?? 'html')}`;
            const panel = await call('sendMessage', { ...reply, text: label, reply_markup: markup }, signal, true);
            if (!(Number.isSafeInteger(panel?.message_id) && panel.message_id > 0)) throw new Error('HTML panel not confirmed');
            target = { chat_id: chatId, message_id: panel.message_id };
            standalone.set(`${chatId}:${panel.message_id}`, { controller, user, button,
                ...(postRelay && { keepPanel: () => Boolean(lastFile || publishing) }) });
            stop = state.watchWork?.();
            dots = indicator(target, label, markup, signal);
            const renew = async (step, phase) => {
                signal.throwIfAborted();
                if (gate.expires <= Date.now()) throw new Error('HTML stand gate expired');
                const next = await updateGate(gate, { status: 'export', operation: key, user, panelId: panel.message_id, step, phase }, Date.now() + budgetMs);
                if (!next) throw new Error('HTML stand gate lost');
                gate = next;
            };
            const queue = [];
            const upload = async ({ bytes, name, type, caption }, stepSignal, next) => {
                await dots.flush();
                stepSignal.throwIfAborted();
                const file = new InputFile(bytes, name, { type });
                publishing = true;
                const result = await call('editMessageMedia', multipart({ ...target, reply_markup: next ? markup : empty,
                    media: { type: 'document', media: file, caption: telegramCaption(caption) } }, file), stepSignal, true);
                stepSignal.throwIfAborted();
                const id = result?.document?.file_id;
                if (result?.message_id !== panel.message_id || postRelay && (typeof id !== 'string' || !id))
                    throw new Error('Viewer publication not confirmed');
                publishing = false;
                lastFile = name.slice(name.lastIndexOf('.'));
                return { id, size: bytes.length };
            };
            await withTaskQueue((name, data) => {
                if (name !== commandName || data.operation !== key || queue.length) throw new Error('Invalid viewer stand handoff');
                queue.push(data.step);
                record('enqueue', { step: data.step });
            }, async () => {
                const persist = async (step, deadline) => {
                    if (deadline) guardGedcom(deadline);
                    await renew(step, viewer.stage);
                    await state.isolated(() => {
                        signal.throwIfAborted();
                        if (deadline) guardGedcom(deadline);
                        if (!created) {
                            state.connection.prepare(`DELETE FROM lr_chtml_block WHERE expires<=? AND NOT EXISTS (
                                SELECT 1 FROM lr_chtml_job WHERE lr_chtml_job.job_key=lr_chtml_block.job_key AND lr_chtml_job.expires>?)`).run(Date.now(), Date.now());
                            state.connection.prepare('DELETE FROM lr_chtml_job WHERE expires<=?').run(Date.now());
                        }
                        state.connection.prepare(`INSERT INTO lr_chtml_job VALUES (?,?,?,?) ON CONFLICT(job_key)
                            DO UPDATE SET step=excluded.step,progress=excluded.progress,expires=excluded.expires`).run(key, step,
                            JSON.stringify(viewer), Date.now() + budgetMs + 60000);
                        created = true;
                    });
                    if (deadline) guardGedcom(deadline);
                    await tasks.enqueue(commandName, { operation: key, step });
                    if (deadline) record('handoff', { step, phase: viewer.stage, remainingMs: deadline - Date.now() });
                };
                await persist(0);
                while (queue.length) {
                    await yieldIO(undefined, { signal });
                    const step = queue.shift(), phase = viewer.stage, start = performance.now(), deadline = Date.now() + budgetMs;
                    lastStep = step;
                    lastStage = phase;
                    await renew(step, phase);
                    record('start', { step, phase, cursor: viewer.cursor ?? 0 });
                    const stepSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, deadline - Date.now()))]);
                    if (phase === 'publish') {
                        const { name, type, size, caption } = viewer.document;
                        const check = () => { signal.throwIfAborted(); guardGedcom(deadline); };
                        const bytes = await state.isolated(() => readWbViewerOutput(state.connection, key, size, check));
                        check();
                        const published = await upload({ bytes, name, type, caption }, stepSignal, viewer.continuation);
                        record('sent', { step, phase, bytes: size, ms: Math.round(performance.now() - start) });
                        if (viewer.continuation) {
                            await state.isolated(() => state.connection.prepare("DELETE FROM lr_chtml_block WHERE job_key=? AND kind<>'viewer-epub-meta'").run(key));
                            viewer = { ...viewer.continuation, htmlFile: published };
                            await persist(step + 1, deadline);
                        }
                        continue;
                    }
                    const source = viewerRelayInput(viewer);
                    let inputBytes;
                    if (source) {
                        const started = performance.now();
                        const info = await call('getFile', { file_id: source.id }, stepSignal, true);
                        if (!info?.file_path || info.file_size != null && info.file_size !== source.size) throw new Error('Viewer input metadata mismatch');
                        inputBytes = await download(info.file_path, stepSignal);
                        stepSignal.throwIfAborted();
                        if (inputBytes?.length !== source.size) throw new Error('Viewer input size mismatch');
                        record('download', { step, phase, bytes: inputBytes.length, ms: Math.round(performance.now() - started) });
                    }
                    const workerSignal = postRelay ? stepSignal : AbortSignal.any([signal, AbortSignal.timeout(budgetMs)]);
                    const lease = await pool.open({ manualCancel: true }, { platform, chat: chatId }, workerSignal, inputBytes?.length ?? 0, ({ stage }) => {
                        if (stage) { lastStage = stage.split(' ', 1)[0]; record(stage, { step, phase }); if (!lastFile) void dots.show(); }
                    });
                    let result;
                    try { result = await lease.step('wb_viewer_step', { file, chatId, step, key, gate, ...(postRelay && { deadline, inputBytes }) }); }
                    finally { lease.release(); }
                    signal.throwIfAborted();
                    workerSignal.throwIfAborted();
                    record('done', { step, phase, ms: Math.round(performance.now() - start), cursor: result.viewer?.cursor });
                    viewer = result.viewer ?? { stage: 'publish', document: result.document, continuation: result.continuation };
                    if (result.intermediate) {
                        viewer.gedFile = await upload(result.intermediate, stepSignal, true);
                        record('sent', { step, phase, bytes: viewer.gedFile.size, ms: Math.round(performance.now() - start) });
                    }
                    if (viewer.gedFile && viewer.stage === 'annotations' && (phase === 'model' || phase === 'publish-gedcom'))
                        await state.isolated(() => state.connection.prepare("DELETE FROM lr_chtml_block WHERE job_key=? AND kind='viewer-gedcom'").run(key));
                    await persist(step + 1, postRelay ? deadline : undefined);
                }
            });
        } catch (error) {
            record(signal.aborted ? 'cancelled' : 'failed', { step: lastStep, at: lastStage,
                 code: error.code ?? (/^HTML: лимит /.test(error.message) ? 'VIEWER_LIMIT' : error.name), detail: error.detail,
                 reason: postRelay && /^(?:Viewer (?:input (?:size|metadata) mismatch|publication not confirmed)|Invalid relay (?:GEDCOM|HTML)|GEDCOM step deadline)$/.test(error.message) ? error.message : undefined });
            if (target && !signal.aborted) {
                await dots.flush();
                const text = publishing && postRelay ? `/${commandName}: не удалось подтвердить публикацию. Проверьте вложение перед повтором.`
                    : /^VIEWER_DB_(?:READ|WRITE)$/.test(error.code) || /^(?:HTML|EPUB): лимит /.test(error.message) ? error.message
                        : `Не удалось завершить шаг ${postRelay?.toUpperCase() ?? 'HTML'} за заданный бюджет или подтвердить отправку.`;
                if (postRelay && (lastFile || publishing)) {
                    await call('sendMessage', { ...reply, text, reply_parameters: { message_id: target.message_id, allow_sending_without_reply: true } }, signal, true).catch(() => {});
                    await call('editMessageReplyMarkup', { ...target, reply_markup: empty }, signal, true).catch(() => {});
                } else await call('editMessageText', { ...target, text, reply_markup: empty }, signal, true).catch(() => {});
            }
        } finally {
            if (target) standalone.delete(`${chatId}:${target.message_id}`);
            stop?.();
            try {
                if (created) await state.isolated(() => {
                    state.connection.prepare('DELETE FROM lr_chtml_job WHERE job_key=?').run(key);
                    state.connection.prepare('DELETE FROM lr_chtml_block WHERE job_key=?').run(key);
                });
            } finally { if (gate) await releaseGate(gate); }
        }
    }
    return function dispatch(update) {
        const event = pollingEvent(update);
        if (!router.accepts(event.type)) return;
        const incoming = update.message ?? update.callback_query?.message;
        const thread = incoming?.message_thread_id;
        const cq = update.callback_query;
        const tgKey = platform === 'tg' && state && cq && panelKey(cq);
        if (tgKey && tgOrigins.has(tgKey)) {
            if (tgSourceClose(cq)) return state.cancelWork(cq);
            return answerCallback(cq, 'Экспорт уже выполняется');
        }
        if (tgKey) {
            const recent = recentOrigins.get(tgKey);
            if (recent && recent.expires > Date.now()) {
                const label = exportProgress(recent.format).slice(0, -1);
                const body = (incoming.caption ?? incoming.text ?? '').split('\n').at(-1);
                const fromProgress = body.startsWith(label) && /^\.*$/.test(body.slice(label.length));
                const card = cards.decodeCard(cq.data);
                const format = tgSourceFormat(card ? cards.pollingAction(card) : cq.data);
                if (recent.closed || recent.format === format && (fromProgress || recent.version === tgSourceVersion(incoming)))
                    return answerCallback(cq, 'Запрос уже обработан');
            }
        }
        if (state && (cq?.data?.startsWith?.('backup:cancel:') || /^work:cancel:\d+:[a-f0-9]{24}$/.test(cq?.data ?? '') || exportToClose(cq)
            || cq?.data?.startsWith?.('work:cancel:') && standalone.has(panelKey(cq)))) return state.cancelWork(cq);
        const htmlStand = state && update.message && !incoming.from?.is_bot
            && /^\/c(html|epub)([1-9])?(?:@(\w+))?(?:[ \t]+(.*))?$/i.exec(incoming.text?.trim() ?? '');
        if (htmlStand && (platform === 'tg' || platform === 'wb' && htmlStand[1].toLowerCase() === 'html')) {
            const format = htmlStand[1].toLowerCase();
            if (htmlStand[3] && htmlStand[3].toLowerCase() !== bot.username?.toLowerCase()) return;
            const arg = htmlStand[4] ?? '';
            if (/(?:^|\s)--(?:budget|profile)(?:=\S*)?(?:\s|$)/.test(arg)) return call('sendMessage', { chat_id: incoming.chat.id,
                text: `Стенд /c${format} использует только облачный профиль и бюджет.`, ...(thread > 0 && { message_thread_id: thread }) });
            return runViewerRelay(incoming, arg, +(htmlStand[2] ?? 1), platform === 'tg' ? format : undefined);
        }
        if (platform === 'wb' && state && update.message && !incoming.reply_to_message && !incoming.from?.is_bot) {
            const today = /^\/ctoday(?:@(\w+))?(?:\s+(.*))?$/i.exec(incoming.text?.trim() ?? '');
            if (today) {
                if (today[1] && today[1].toLowerCase() !== bot.username?.toLowerCase()) return;
                const budget = today[2] ?? '9';
                if (!/^\d+$/.test(budget) || !Number.isSafeInteger(+budget * 2000) || +budget < 1 || +budget * 1000 > 2147483647)
                    return call('sendMessage', { chat_id: incoming.chat.id, text: 'Укажите положительное целое число секунд: /ctoday 3',
                        ...(thread > 0 ? { message_thread_id: thread } : {}),
                        reply_parameters: { message_id: incoming.message_id, allow_sending_without_reply: true } });
                const updateId = update.update_id ?? incoming.message_id;
                if (!Number.isSafeInteger(updateId) || !Number.isSafeInteger(incoming.message_id)) return;
                return import('../runtime/wb-ctoday.mjs').then(({ runCloudTodayStand }) => runCloudTodayStand({ state, call, wait, log,
                    multipart, incoming, updateId, budgetMs: +budget * 1000 }));
            }
            const command = /^\/cgedcom(?:@(\w+))?(?:\s+(.*))?$/i.exec(incoming.text?.trim() ?? '');
            if (command && (!command[1] || command[1].toLowerCase() === bot.username?.toLowerCase())) {
                const budget = command[2] ?? '9';
                if (!/^\d+$/.test(budget) || !Number.isSafeInteger(+budget * 1000) || +budget < 1)
                    return call('sendMessage', { chat_id: incoming.chat.id, text: 'Укажите положительное целое число секунд: /cgedcom 3',
                        ...(thread > 0 ? { message_thread_id: thread } : {}),
                        reply_parameters: { message_id: incoming.message_id, allow_sending_without_reply: true } });
                return cloudExportStand(incoming, +budget * 1000);
            }
        }
        const card = cards.decodeCard(cq?.data);
        const action = card ? cards.pollingAction(card) : cq?.data;
        const tappedFormat = /^(?:foc:)?export:(gedcom|html|epub|pdf|links|csv|bell)$/.exec(action ?? '')?.[1]
            ?? (platform === 'wb' && ['bell', 'bell:help', 'focbell', 'dateless:bell'].includes(action) ? 'bell' : undefined);
        const source = platform === 'wb' && state && tappedFormat && incoming?.message_id > 0
            ? { chat_id: incoming.chat.id, message_id: incoming.message_id } : null;
        const sourceMarkup = incoming?.reply_markup ?? { inline_keyboard: [] };
        let focusHead;
        const sourceLabel = source && exportProgress(tappedFormat);
        // Previously published 1x1 placeholders can also be replaced with plain text.
        const focusPhoto = source && /^(?:foc:export:|focbell$)/.test(action ?? '') && incoming.photo?.length > 0;
        const sourceMedia = source && (incoming.document || focusPhoto);
        const bellReplacesFile = sourceMedia && tappedFormat === 'bell';
        const progressLabel = () => {
            if (!focusHead) return sourceLabel;
            const limit = 4096 - sourceLabel.length - 6;
            const head = focusHead.length <= limit ? focusHead : focusHead.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
            return `${head}\n${sourceLabel}`;
        };
        const quoted = bellReplacesFile ? incoming.reply_to_message : undefined;
        const quotedId = quoted?.message_id;
        const originalReply = Number.isSafeInteger(quotedId) && quotedId > 0 && quotedId !== source.message_id
            && (quoted.chat?.id == null || quoted.chat.id === source.chat_id) ? { message_id: quotedId } : undefined;
        const canFallback = error => [400, 403, 404].includes(error.code)
            && /(?:can(?:\s*not|'t)|not allowed to) edit|message can(?:\s*not|'t) be edited|no (?:text|media|caption) in the message|(?:can't|cannot|not allowed to) (?:add|change|replace) (?:media|document|attachment)|editing .*not supported|(?:unknown|unsupported) method|method not found/i.test(error.description ?? '');
        const editSource = async (method, params, signal) => {
            const result = await call(method, { ...source, ...params }, signal, true);
            if (result !== true && result?.message_id !== source.message_id) throw new Error('Source panel edit not confirmed');
        };
        let tgOrigin;
        async function runSourceExport(format, run, head) {
            const chat_id = incoming.chat.id, message_id = incoming.message_id;
            const origin = { chat_id, message_id };
            const photo = Boolean(incoming.photo?.length), media = Boolean(incoming.document || photo);
            const editMethod = media ? 'editMessageCaption' : 'editMessageText';
            const field = media ? 'caption' : 'text';
            const icon = exportProgress(format);
            const headLimit = (media ? 1024 : 4096) - icon.length - 31;
            const progressHead = head?.length > headLimit ? head.slice(0, headLimit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : head;
            const label = progressHead ? `${progressHead}\n${icon}` : icon;
            const photoCaption = photo ? { show_caption_above_media: true } : {};
            const topic = thread > 0 ? { message_thread_id: thread } : {};
            const controller = new AbortController();
            const signal = state.pollSignal ? AbortSignal.any([controller.signal, state.pollSignal]) : controller.signal;
            const user = cq.from?.id;
            let replacement, dots, separate = false, attempted = false, closed = false;
            let cancelDone;
            const stop = state.watchWork?.();
            const discard = async panel => {
                try {
                    if (await call('deleteMessage', panel, undefined, true) !== true) throw new Error('deleteMessage not confirmed');
                } catch (err) {
                    if (!missingWorkMessage(new BotApiError(apiDescription(err), err.code))) throw err;
                }
            };
            const edit = async (method, panel, params) => {
                signal.throwIfAborted();
                try {
                    const result = await call(method, { ...panel, ...params }, signal, true);
                    signal.throwIfAborted();
                    if (result !== true && result?.message_id !== panel.message_id) throw new Error('Source panel edit not confirmed');
                    return result;
                } catch (err) {
                    if (!(err.code === 400 && /message is not modified/i.test(apiDescription(err)))) throw err;
                }
            };
            const editBody = (text, entities) => edit(editMethod, origin, { [field]: text, reply_markup: sourceMarkup,
                ...(media ? { caption_entities: entities, ...photoCaption } : { entities }) });
            const restore = () => editBody(incoming[field] ?? '', media ? incoming.caption_entities : incoming.entities)
                .catch(err => { if (!canFallback(err)) throw err; });
            const retryUpload = async (send, sendSignal = signal) => {
                for (let attempt = 1; ; attempt++) {
                    signal.throwIfAborted();
                    try { return await send(sendSignal); }
                    catch (err) {
                        if (err.code !== 429 || attempt >= 3 || err.retryMs > 15000) throw err;
                        await wait(err.retryMs || 1000, undefined, { signal });
                    }
                }
            };
            const fallback = async (text, file) => {
                if (separate) {
                    // Check the source before replying when the initial edit was refused.
                    try { await edit('editMessageReplyMarkup', origin, { reply_markup: sourceMarkup }); }
                    catch (err) { if (!canFallback(err)) throw err; }
                } else await restore();
                const args = { chat_id, ...topic, reply_parameters: { message_id } };
                signal.throwIfAborted();
                // Keep reading the send confirmation after a user close to remove any late reply.
                const result = file
                    ? await retryUpload(sendSignal => call('sendDocument', multipart({ ...args, document: file, caption: text }, file), sendSignal, true),
                        state.pollSignal ?? new AbortController().signal)
                    : await call('sendMessage', { ...args, text }, state.pollSignal, true);
                if (!Number.isSafeInteger(result?.message_id) || result.message_id <= 0 || result.message_id === message_id)
                    throw new Error('Export panel not confirmed');
                const panel = { chat_id, message_id: result.message_id };
                if (controller.signal.aborted) await discard(panel).catch(() => {});
                signal.throwIfAborted();
                replacement = panel;
                await edit('editMessageReplyMarkup', panel, { reply_markup: sourceMarkup }).catch(err => {
                    if (!signal.aborted) log.warn('Telegram local: export reply keyboard edit failed');
                });
                signal.throwIfAborted();
                return result;
            };
            async function finish(text) {
                if (attempted || signal.aborted) return;
                attempted = true;
                await dots?.flush();
                signal.throwIfAborted();
                if (!separate) {
                    try { await editBody(media ? telegramCaption(text) : text); }
                    catch (error) {
                        if (!canFallback(error)) throw error;
                        if (media) { await restore(); return; }
                        await fallback(text);
                    }
                } else if (!media) await fallback(text);
                return true;
            }
            const close = async (panel, notify) => {
                try { await discard(panel); }
                catch {
                    if (panel === origin) closed = false;
                    if (notify) await call('sendMessage', { chat_id, text: 'Не удалось удалить сообщение.', ...topic }, undefined, true).catch(() => {});
                }
            };
            tgOrigin = {
                signal, origin,
                cancel(query) {
                    const valid = Number.isSafeInteger(user) && user > 0 && user === query.from?.id && !signal.aborted && !closed;
                    if (valid) { closed = true; controller.abort(); }
                    const cancelling = (async () => {
                        await answerCallback(query, valid ? 'Экспорт отменён' : user !== query.from?.id
                            ? 'Только инициатор операции' : 'Запрос устарел или недоступен').catch(() => {});
                        if (valid) {
                            await close(origin, true);
                            if (replacement) await close(replacement, false);
                        }
                        return true;
                    })();
                    if (valid) cancelDone = cancelling;
                    return cancelling;
                },
                finish, show: () => dots?.show(),
                async attachment(_chat, _reply, fileFormat, make, measure = (_stage, fn) => fn()) {
                    signal.throwIfAborted();
                    const [file, caption, text] = await make(signal, () => dots?.show());
                    signal.throwIfAborted();
                    if (!file) return text ? finish(text) : !separate && restore();
                    await dots?.flush();
                    const shownCaption = caption == null ? undefined : telegramCaption(caption);
                    try {
                        const result = await measure('upload_publish', async () => {
                            if (!separate) {
                                const body = multipart({ ...origin, reply_markup: sourceMarkup,
                                    media: { type: 'document', media: file, caption: shownCaption } }, file);
                                try {
                                    const sent = await retryUpload(editSignal => call('editMessageMedia', body, editSignal, true));
                                    signal.throwIfAborted();
                                    if (sent?.message_id !== message_id) throw new Error('Document edit not confirmed');
                                    return sent;
                                } catch (error) { if (!canFallback(error)) throw error; }
                            }
                            return fallback(shownCaption, file);
                        }, Boolean, { format: fileFormat, bytes: file.bytes.length });
                        attempted = true;
                        return result;
                    } catch (error) {
                        if (!signal.aborted && (!(error.code >= 400 && error.code < 500) || error.code === 408
                            || /message is not modified/i.test(apiDescription(error)))) {
                            // A lost response may already have attached a file. Do not overwrite it or send a duplicate.
                            attempted = true;
                        } else if (!signal.aborted && !missingWorkMessage(new BotApiError(apiDescription(error), error.code))) {
                            await finish('Не удалось выложить файл.').catch(() => {});
                        } else attempted = true;
                        throw error;
                    }
                },
            };
            tgOrigins.set(tgKey, tgOrigin);
            try {
                try {
                    await editBody(label);
                    dots = indicator(origin, label, sourceMarkup, signal, undefined, media, photo);
                } catch (error) {
                    if (!canFallback(error)) throw error;
                    separate = true;
                }
                await dots?.show();
                signal.throwIfAborted();
                return await run();
            } catch (err) {
                if ([401, 409].includes(err.code)) throw err;
                if (!signal.aborted && !missingWorkMessage(new BotApiError(apiDescription(err), err.code)))
                    log.warn('Telegram local: source export failed' + (Number.isSafeInteger(err.code) ? ` (${err.code})` : ''));
            } finally {
                await dots?.flush();
                await cancelDone;
                tgOrigins.delete(tgKey);
                tgOrigin = undefined;
                const recent = { format, closed, version: tgSourceVersion(incoming), expires: Date.now() + (closed ? 60000 : 3000) };
                recentOrigins.delete(tgKey);
                recentOrigins.set(tgKey, recent);
                if (recentOrigins.size > 256) recentOrigins.delete(recentOrigins.keys().next().value);
                stop?.();
            }
        }
        const dna = state && ['tree', 'foctree', 'dateless:tree', 'flat', 'focflat', 'dateless:flat'].includes(action) && cq.message?.message_id > 0
            ? { controller: new AbortController() } : null;
        let dnaProgress;
        const exportSignal = dna && (state.pollSignal ? AbortSignal.any([dna.controller.signal, state.pollSignal]) : dna.controller.signal);
        let exportWork;
        async function focusWithProgress(chat, key, radius, options) {
            const work = exportWork, origin = tgOrigin;
            const timer = (work || origin) && setInterval(() => { void (origin ? origin.show() : work.progress.show(true)); }, 5000);
            try { return await local.focusBell(chat, key, radius, { ...options, signal: origin?.signal ?? work?.signal }); }
            finally {
                if (timer) clearInterval(timer);
                await work?.progress.flush();
            }
        }
        let importWork, importDots, stopImport;
        function startImport(text) {
            const chat = incoming.chat.id, user = cq.from?.id;
            const controller = new AbortController();
            const signal = state.pollSignal ? AbortSignal.any([controller.signal, state.pollSignal]) : controller.signal;
            const button = `work:cancel:${user}:${randomBytes(12).toString('hex')}`;
            const markup = { inline_keyboard: [[{ text: '❌', callback_data: button }]] };
            const target = { chat_id: chat, message_id: incoming.message_id };
            importDots = indicator(target, text, markup, signal);
            let lastYield = performance.now();
            const key = panelKey(cq);
            importWork = { importing: true, key, user, button, controller, signal,
                open: () => call('editMessageText', { ...target, text, reply_markup: markup }),
                show: () => importDots.show(),
                async checkpoint(changed, force = false) {
                    signal.throwIfAborted();
                    if (changed) void importDots.show();
                    if (force || performance.now() - lastYield >= 25) {
                        await yieldIO();
                        lastYield = performance.now();
                        signal.throwIfAborted();
                    }
                },
                async finish() {
                    standalone.delete(key);
                    stopImport?.();
                    stopImport = undefined;
                    await importDots.flush();
                },
            };
            standalone.set(key, importWork);
            stopImport = state.watchWork?.();
            return importWork;
        }
        let stopStandalone;
        let stopDna;
        const attachmentSet = platform === 'wb' && state ? randomBytes(12).toString('hex') : null;
        const publishAttachment = attachmentSet ? async (chat_id, reply_parameters, format, make, measure = (_stage, run) => run()) => {
            const operation = randomBytes(12).toString('hex');
            const user = (cq?.from ?? incoming.from)?.id;
            const button = `work:cancel:${user}:${operation}`;
            const markup = { inline_keyboard: [[{ text: '❌', callback_data: button }]] };
            const empty = { inline_keyboard: [] };
            const controller = new AbortController();
            const signal = AbortSignal.any([controller.signal, ...[exportSignal, exportWork?.signal, state.pollSignal].filter(Boolean)]);
            const mark = (stage, fields = {}) => log.log('WB Chat: attachment ' + JSON.stringify({ set: attachmentSet,
                operation, format, stage, ms: Math.round(performance.now() - started), ...fields }));
            const started = performance.now();
            let target, key, stop, dots, inPlace = false;
            try {
                const label = progressLabel() || exportProgress(format);
                const usePanel = panel => {
                    if (key) standalone.delete(key);
                    target = panel;
                    key = `${chat_id}:${panel.message_id}`;
                    inPlace = panel === source;
                    standalone.set(key, { controller, user, button, source: inPlace });
                    dots = indicator(target, label, inPlace ? sourceMarkup : markup, signal,
                        err => mark('progress.error', { code: err.code ?? null }), inPlace && Boolean(sourceMedia));
                };
                const openReply = async () => {
                    const panel = await call('sendMessage', { chat_id, reply_parameters, text: label, reply_markup: markup,
                        ...(thread > 0 ? { message_thread_id: thread } : {}) }, signal, true);
                    if (!Number.isSafeInteger(panel?.message_id) || panel.message_id <= 0) throw new Error('Export panel not confirmed');
                    usePanel({ chat_id, message_id: panel.message_id });
                };
                if (source && chat_id === source.chat_id && reply_parameters?.message_id === source.message_id) {
                    try {
                        if (sourceMedia) await editSource('editMessageCaption', { caption: label, reply_markup: sourceMarkup }, signal);
                        else await editSource('editMessageText', { text: label, reply_markup: sourceMarkup }, signal);
                        usePanel(source);
                    } catch (error) { if (!canFallback(error)) throw error; }
                }
                if (!target) await openReply();
                stop = state.watchWork?.();
                mark('build');
                const [document, caption, text] = await make(signal, () => dots.show());
                signal.throwIfAborted();
                await dots.flush();
                const restore = () => sourceMedia
                    ? call('editMessageCaption', { ...source, caption: incoming.caption ?? '', reply_markup: sourceMarkup }, signal, true)
                    : call('editMessageText', { ...source, text: incoming.text || label, reply_markup: sourceMarkup }, signal, true);
                const fallback = async () => {
                    await restore().catch(err => mark('restore.error', { code: err.code ?? null }));
                    signal.throwIfAborted();
                    await openReply();
                };
                if (!document) {
                    if (text) {
                        if (inPlace) {
                            try {
                                mark('text.edit', { panel: target.message_id });
                                if (format === 'pdf' && sourceMedia)
                                    await editSource('editMessageCaption', { caption: text, reply_markup: sourceMarkup }, signal);
                                else await editSource('editMessageText', { text, reply_markup: sourceMarkup }, signal);
                                mark('text.confirmed', { panel: target.message_id });
                                return;
                            } catch (error) { if (!canFallback(error)) throw error; }
                            await fallback();
                        }
                        await call('editMessageText', { ...target, text, reply_markup: empty }, signal, true);
                    } else if (inPlace) await restore();
                    else await call('deleteMessage', target, signal, true);
                    return;
                }
                mark('publish', { bytes: document.bytes.length });
                const upload = () => publish({ ...target, reply_markup: inPlace ? sourceMarkup : empty,
                    media: { type: 'document', media: document, caption } }, document, signal, () => dots.show(), () => standalone.delete(key), inPlace);
                const sent = await measure('upload_publish', async () => {
                    try { return await upload(); }
                    catch (error) { if (!inPlace || !canFallback(error)) throw error; }
                    await fallback();
                    return upload();
                }, Boolean, { format, bytes: document.bytes.length });
                mark('sent');
                return sent;
            } catch (err) {
                mark(signal.aborted ? 'cancelled' : 'error', { code: err.code ?? null });
                if (key) standalone.delete(key);
                if (target && !controller.signal.aborted) {
                    await dots?.flush();
                    const reply_markup = inPlace ? sourceMarkup : empty;
                    if (signal.aborted && !inPlace) await call('deleteMessage', target, undefined, true).catch(() => {});
                    else if (signal.aborted) await call('editMessageReplyMarkup', { ...target, reply_markup }, undefined, true).catch(() => {});
                    else await call('editMessageText', { ...target, text: 'Не удалось выложить файл.', reply_markup }, signal, true)
                        .catch(() => call('editMessageReplyMarkup', { ...target, reply_markup }, signal, true).catch(() => {}));
                }
                if (!controller.signal.aborted) throw err;
            } finally { if (key) standalone.delete(key); stop?.(); }
        } : undefined;
        const buildExport = async (chat, format, settings, input, fileSignal, progress) => {
            const signal = fileSignal || exportSignal || exportWork?.signal;
            if (!signal) throw new Error('Export indicator not available');
            const lease = await openExport(chat, settings, input, signal, progress ?? (() => exportWork?.progress.show()));
            try {
                const caption = await lease.step('public_head');
                const result = await lease.step(format);
                if (format === 'gedcom' && input.radius === 0 && result === null) return null;
                const [name, bytes] = Array.isArray(result) ? result
                    : [await lease.step('filename_base') + (format === 'gedcom' ? '.ged' : '.pdf'), result];
                return { caption, name, bytes: typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes, type: mime[format] };
            } catch (err) {
                if (signal.aborted) throw new BotApiError('message to edit not found', 400);
                throw err;
            } finally { lease.release(); }
        };
        const parseImport = async (op, text, parse) => {
            importWork?.signal.throwIfAborted();
            if (text.length < 8192) return parse(text);
            const chat = incoming.chat.id;
            if (importWork) {
                const { signal } = importWork;
                const lease = await pool.open({ manualCancel: true }, { platform, chat }, signal, text.length * 2, importWork.show);
                try { return await lease.step(op, text); }
                finally { lease.release(); }
            }
            const user = (cq?.from ?? incoming.from)?.id;
            const controller = new AbortController();
            const signal = state.pollSignal ? AbortSignal.any([controller.signal, state.pollSignal]) : controller.signal;
            const markup = { inline_keyboard: [[{ text: '❌', callback_data: `work:cancel:${user}` }]] };
            const panel = await call('sendMessage', { chat_id: chat, text: '⏳', reply_markup: markup,
                ...(thread > 0 ? { message_thread_id: thread } : {}),
                reply_parameters: { message_id: incoming.message_id, allow_sending_without_reply: true } });
            if (!Number.isSafeInteger(panel?.message_id) || panel.message_id <= 0) throw new Error('Import panel not confirmed');
            const target = { chat_id: chat, message_id: panel.message_id }, key = `${chat}:${panel.message_id}`;
            const dots = indicator(target, '⏳', markup, signal);
            standalone.set(key, { controller, user });
            const stop = state.watchWork?.();
            let lease;
            try {
                lease = await pool.open({ manualCancel: true }, { platform, chat }, signal, text.length * 2, () => dots.show());
                const parsed = await lease.step(op, text);
                signal.throwIfAborted();
                return parsed;
            } catch (err) {
                if (controller.signal.aborted && !state.pollSignal?.aborted) return undefined;
                throw err;
            } finally {
                lease?.release();
                standalone.delete(key);
                stop?.();
                await dots.flush();
                if (!signal.aborted) await call('deleteMessage', target, signal, true).catch(() => {});
            }
        };
        const buildFlat = async (chat, keys, branch = false, publicExport = false, fileSignal, progress) => {
            const signal = fileSignal || exportSignal || exportWork?.signal || state.pollSignal || new AbortController().signal;
            const selection = keys?.xrefs ? { xrefs: keys.xrefs, heroXref: keys.heroXref } : keys;
            const lease = await openExport(chat, {}, { keys: selection, publicExport }, signal,
                progress ?? (() => (dnaProgress || exportWork?.progress)?.show()));
            try { return await lease.step(branch ? 'branch' : publicExport ? 'export_flat' : 'flat',
                branch ? (keys?.xref ? { xref: keys.xref } : keys) : undefined); }
            finally { lease.release(); }
        };
        const buildSpreadsheet = format => async (chat, key, head, settings, fileSignal, progress, radius) => {
            const signal = fileSignal || exportWork?.signal || state.pollSignal || new AbortController().signal;
            const heroKey = typeof key === 'string' ? key : key?.heroKey ?? null, heroXref = key?.xref ?? key?.familyXref;
            const lease = await openExport(chat, settings, { head: key ? head : 'Древо чата', heroKey, heroXref, radius, publicExport: true }, signal,
                progress ?? (() => exportWork?.progress.show()));
            try {
                const result = await lease.step(format, key?.familyXref ? { familyXref: key.familyXref } : heroXref ? { xref: heroXref } : heroKey || undefined);
                if (!result) return null;
                const title = key ? await lease.step('public_head') : 'Древо чата';
                const base = await lease.step('filename_base');
                if (format === 'xlsx') {
                    const { XLSX_TYPE } = await import('../tgcloud/lib/xlsx.cjs');
                    return { bytes: result, name: base + '.xlsx', type: XLSX_TYPE, title };
                }
                return { content: '\uFEFF' + result, name: base + '.ged.csv', type: 'text/csv', title };
            } finally { lease.release(); }
        };
        const spreadsheets = { buildCsv: buildSpreadsheet('csv'), ...(state && { buildXlsx: buildSpreadsheet('xlsx') }) };
        const context = cq && state ? { ...local, parseImport, buildFlat, ...spreadsheets,
            ...(source && { setFocusExportHead: head => { focusHead = head; } }),
            get publishAttachment() { return tgOrigin?.attachment ?? publishAttachment; },
            ...(tgKey && { runSourceExport }),
            startImport, async publishBackup(chat, makeFile, caption, measure) {
            const id = randomBytes(12).toString('hex');
            const controller = new AbortController();
            const empty = { inline_keyboard: [] };
            const markup = { inline_keyboard: [[{ text: '❌', callback_data: `backup:cancel:${id}` }]] };
            const prompt = await call('sendMessage', { chat_id: chat, text: `${caption} ⏳`,
                ...(thread > 0 ? { message_thread_id: thread } : {}),
                ...(incoming.message_id > 0 ? { reply_parameters: { message_id: incoming.message_id, allow_sending_without_reply: true } } : {}),
                reply_markup: markup });
                 if (!Number.isSafeInteger(prompt?.message_id) || prompt.message_id <= 0) return false;
            const job = { controller, chat, user: cq.from?.id, message: prompt.message_id };
            backups.set(id, job);
            const target = { chat_id: chat, message_id: job.message };
            const stop = state.watchWork?.();
            const signal = AbortSignal.any([controller.signal, importWork?.signal ?? state.pollSignal ?? controller.signal]);
            const backupProgress = indicator(target, `${caption} ⏳`, markup, signal);
            try {
                let file;
                try {
                    file = await makeFile(async settings => {
                         const lease = await openExport(chat, settings, { publicExport: false }, signal, () => {
                             importWork?.show();
                             return backupProgress.show();
                         });
                        try { return await lease.step('gedcom'); }
                        finally { lease.release(); }
                    });
                    await backupProgress.flush();
                } catch (err) {
                    if (!signal.aborted) {
                        await call('editMessageReplyMarkup', { ...target, reply_markup: empty }, undefined, true).catch(() => {});
                        throw err;
                    }
                }
                const body = file && multipart({ ...target, media: { type: 'document', media: file, caption }, reply_markup: markup }, file);
                for (let attempt = 1; !signal.aborted; attempt++) {
                    try {
                        const sent = await measure('backup_upload_publish', () => call('editMessageMedia', body, signal, true),
                            result => result?.message_id === job.message);
                        if (sent?.message_id !== job.message) throw new Error('Backup edit not confirmed');
                        if (signal.aborted) break;
                        await call('editMessageReplyMarkup', { ...target, reply_markup: empty }, signal, true).catch(() => {});
                        if (signal.aborted) break;
                        importWork?.show();
                        return true;
                    } catch (err) {
                        if (signal.aborted) break;
                        if (err.code >= 400 && err.code < 500 && ![408, 429].includes(err.code)) {
                            await call('editMessageReplyMarkup', { ...target, reply_markup: empty }, undefined, true).catch(() => {});
                            return false;
                        }
                        console.warn('backup publish retry:', logFields({ platform, chat, attempt, code: err.code ?? null }));
                        importWork?.show();
                        await backupProgress.show(true);
                        await wait(Math.max(10000, err.retryMs || 0), undefined, { signal }).catch(err => {
                            if (!signal.aborted) throw err;
                        });
                    }
                }
                 if (controller.signal.aborted || importWork?.signal.aborted) await call('deleteMessage', target, undefined, true).catch(() => {});
                 return controller.signal.aborted || importWork?.signal.aborted ? 'cancelled' : false;
            } finally { backups.delete(id); stop?.(); }
        }, exportSignal, activateExport: dna ? () => {
            exports.set(panelKey(cq), dna);
            stopDna = state.watchWork?.();
        } : undefined, buildExport, openExport: dna ? (chat, settings, input, signal = exportSignal, onProgress = () => dnaProgress?.show()) =>
            openExport(chat, settings, input, signal, onProgress) : undefined }
            : { ...local, buildExport, parseImport, buildFlat, ...spreadsheets, publishAttachment,
                ...(platform === 'tg' && state && { relayHtml0: rec => runViewerRelay(incoming, '', 0, 'html', rec) }) };
        if (local.focusBell) context.focusBell = focusWithProgress;
        let answered = false;
        const acknowledge = (text, params = {}) => {
            if (answered) return Promise.resolve();
            answered = true;
            return answerCallback(cq, text, params);
        };
        return withBotApi(async (method, params) => {
            if (cq?.id && method === 'answerCallbackQuery') return acknowledge(params?.text, params);
            if (method === 'getMe') return bot;
            if (method === 'getFileContent') {
                const fileId = typeof params === 'string' ? params : params?.file_id;
                const result = await call('getFile', { file_id: fileId }, importWork?.signal);
                if (!result?.file_path) throw new BotApiError('File unavailable', 400);
                return download(result.file_path, importWork?.signal);
            }
            const args = { ...params };
            const isExportPanel = state && (update.message || tappedFormat) && method === 'sendMessage' && isFileProgress.test(args.text ?? '')
                && args.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === `work:cancel:${(cq?.from ?? incoming.from)?.id}`;
            if (isExportPanel && source) args.text = progressLabel();
            if (['sendMessage', 'sendDocument'].includes(method) && args.chat_id === incoming?.chat?.id
                && Number.isSafeInteger(thread) && thread > 0) args.message_thread_id ??= thread;
            let body = args;
            const file = method === 'sendDocument' ? args.document : method === 'editMessageMedia' ? args.media?.media : null;
            try {
                if (tgOrigin && args.chat_id === tgOrigin.origin.chat_id) {
                    tgOrigin.signal.throwIfAborted();
                    // Adapt the shared Bell work panel and empty/error notices, not other callbacks or commands.
                    if (method === 'sendMessage') return args.text === exportProgress('bell')
                        && args.reply_parameters?.message_id === tgOrigin.origin.message_id ? tgOrigin.origin : tgOrigin.finish(args.text);
                    if (method === 'editMessageText' && args.message_id === tgOrigin.origin.message_id) return tgOrigin.finish(args.text);
                }
                exportSignal?.throwIfAborted();
                exportWork?.signal.throwIfAborted();
                if (dna && method === 'sendDocument' && file instanceof InputFile) {
                    const prompt = await call('sendMessage', { chat_id: args.chat_id, reply_parameters: args.reply_parameters,
                        message_thread_id: args.message_thread_id, text: '⏳ ' + args.caption }, exportSignal);
                    if (!Number.isSafeInteger(prompt?.message_id) || prompt.message_id <= 0) throw new Error('Export panel not confirmed');
                    const target = { chat_id: args.chat_id, message_id: prompt.message_id };
                    try {
                        return await publish({ ...target, media: { type: 'document', media: file, caption: args.caption } }, file, exportSignal,
                            () => dnaProgress?.show(true));
                    } catch (err) {
                        const cleanup = dna.controller.signal.aborted ? 'deleteMessage' : 'editMessageText';
                        await call(cleanup, cleanup === 'deleteMessage' ? target : { ...target, text: 'Не удалось выложить файл.' }, undefined, true).catch(() => {});
                        throw err;
                    }
                }
                if (method === 'editMessageMedia' && file instanceof InputFile && exportWork
                    && args.chat_id === incoming.chat.id && args.message_id === exportWork.messageId) {
                    await exportWork.progress.flush();
                    exportWork.timing.mark('prepare');
                    const sent = await exportWork.timing.measure('upload_publish',
                        () => publish({ ...args, reply_markup: exportWork.markup }, file, exportWork.signal,
                            () => exportWork.progress.show(true), () => standalone.delete(exportWork.key)), Boolean, { bytes: file.bytes?.length });
                    exportWork.status = 'ok';
                    standalone.delete(exportWork.key);
                    await call('editMessageReplyMarkup', { chat_id: args.chat_id, message_id: args.message_id,
                        reply_markup: { inline_keyboard: [] } }, undefined, true).catch(() => {});
                    return sent;
                }
                if (method === 'editMessageText' && dna && args.message_id === incoming.message_id) await dnaProgress?.flush();
                if (method === 'editMessageText' && args.chat_id === incoming.chat.id && args.message_id === exportWork?.messageId) {
                    const work = exportWork;
                    await work.progress.flush();
                    work.signal.throwIfAborted();
                    if (bellReplacesFile) {
                        if (work.finishAttempted) return;
                        work.finishAttempted = true;
                        const failed = /^(?:💥|Не удалось)/.test(args.text);
                        if (work.source && !failed) {
                            const mark = (stage, fields = {}) => log.log('WB Chat: bell ' + JSON.stringify({ stage, panel: source.message_id, ...fields }));
                            try {
                                mark('text.edit');
                                await editSource('editMessageText', { text: args.text, reply_markup: sourceMarkup }, work.signal);
                                work.signal.throwIfAborted();
                                mark('text.confirmed');
                                standalone.delete(work.key);
                                work.status = 'ok';
                                return;
                            } catch (error) {
                                work.signal.throwIfAborted();
                                const fallback = canFallback(error);
                                mark(fallback ? 'text.refused' : 'text.unconfirmed', { code: error.code ?? null });
                                if (!fallback) {
                                    work.status = 'error';
                                    throw error;
                                }
                            }
                        }
                        if (!work.source) {
                            const changed = await call('editMessageText', { ...args, reply_markup: sourceMarkup }, work.signal, true);
                            if (changed !== true && changed?.message_id !== work.messageId) throw new Error('Bell result not confirmed');
                        } else if (failed) {
                            await editSource('editMessageCaption', { caption: args.text, reply_markup: sourceMarkup }, work.signal);
                        } else {
                            try {
                                const sent = await call('sendMessage', { chat_id: source.chat_id, text: args.text, reply_markup: sourceMarkup,
                                    reply_parameters: originalReply,
                                    ...(thread > 0 ? { message_thread_id: thread } : {}) }, work.signal, true);
                                if (!Number.isSafeInteger(sent?.message_id) || sent.message_id <= 0 || sent.message_id === source.message_id)
                                    throw new Error('Bell result not confirmed');
                            } catch (err) {
                                if (!work.signal.aborted) await editSource('editMessageCaption', { caption: incoming.caption ?? '',
                                    reply_markup: sourceMarkup }, work.signal).catch(() => {});
                                throw err;
                            }
                        }
                        work.status = failed ? 'error' : 'ok';
                        standalone.delete(work.key);
                        if (!failed) {
                            try {
                                if (await call('deleteMessage', source, undefined, true) !== true) throw new Error('deleteMessage not confirmed');
                            } catch (err) {
                                if (!missingWorkMessage(err)) {
                                    work.status = 'error';
                                    console.warn('WB Bell: could not remove the previous file message:', err.message);
                                    if (work.source) await editSource('editMessageCaption', { caption: incoming.caption ?? '',
                                        reply_markup: sourceMarkup }, undefined).catch(() => {});
                                }
                            }
                        }
                        return;
                    }
                    if (work.source) {
                        if (work.finishAttempted) return;
                        work.finishAttempted = true;
                        try {
                            work.status = /(?:💥|Не удалось)/.test(args.text) ? 'error' : 'ok';
                            return await editSource(sourceMedia ? 'editMessageCaption' : 'editMessageText', {
                                [sourceMedia ? 'caption' : 'text']: args.text, reply_markup: sourceMarkup,
                            }, work.signal);
                        } catch (error) {
                            if (error.code === 400 && /not modified/i.test(error.description ?? error.message)) return;
                            work.status = 'error';
                            if (!canFallback(error)) throw new BotApiError(error.description ?? error.message, error.code);
                            await editSource(sourceMedia ? 'editMessageCaption' : 'editMessageText', {
                                [sourceMedia ? 'caption' : 'text']: sourceMedia ? incoming.caption ?? '' : incoming.text || sourceLabel,
                                reply_markup: sourceMarkup,
                            }, work.signal).catch(() => {});
                            work.signal.throwIfAborted();
                            const sent = await call('sendMessage', { chat_id: source.chat_id, text: args.text,
                                reply_parameters: { message_id: source.message_id, allow_sending_without_reply: false },
                                ...(thread > 0 ? { message_thread_id: thread } : {}) }, work.signal, true);
                            work.status = /(?:💥|Не удалось)/.test(args.text) || !(sent?.message_id > 0) ? 'error' : 'ok';
                            return sent;
                        } finally {
                            if (!work.signal.aborted) standalone.delete(work.key);
                        }
                    }
                }
                if (file instanceof InputFile) body = multipart(args, file);
                if (isExportPanel && publishAttachment) args.reply_markup.inline_keyboard[0][0].callback_data += ':' + attachmentSet;
                let result, inPlace = false;
                if (isExportPanel && source && tappedFormat === 'bell') {
                    try {
                        if (sourceMedia) await editSource('editMessageCaption', { caption: args.text, reply_markup: sourceMarkup }, state.pollSignal);
                        else await editSource('editMessageText', { text: args.text, reply_markup: sourceMarkup }, state.pollSignal);
                        result = { message_id: source.message_id };
                        inPlace = true;
                    } catch (error) { if (!canFallback(error)) throw error; }
                }
                if (!inPlace) {
                    if (isExportPanel && bellReplacesFile) args.reply_parameters = originalReply;
                    result = await call(method, body, exportSignal || exportWork?.signal, Boolean(isExportPanel && publishAttachment));
                }
                if (exportWork && method === 'editMessageText' && args.message_id === exportWork.messageId && !/⏳\.*$/.test(args.text ?? ''))
                    exportWork.status = /(?:💥|Не удалось)/.test(args.text ?? '') ? 'error' : 'ok';
                if (dna && method === 'editMessageText' && args.message_id === incoming.message_id && /⏳\.*$/.test(args.text ?? '')) {
                    dnaProgress = indicator({ chat_id: args.chat_id, message_id: args.message_id }, args.text, args.reply_markup, exportSignal);
                }
                if (isExportPanel && Number.isSafeInteger(result?.message_id) && result.message_id > 0) {
                    const controller = new AbortController();
                    const signal = state.pollSignal ? AbortSignal.any([controller.signal, state.pollSignal]) : controller.signal;
                    const key = `${args.chat_id}:${result.message_id}`;
                    const markup = inPlace ? sourceMarkup : args.reply_markup;
                    exportWork = { controller, signal, key, user: (cq?.from ?? incoming.from).id, button: args.reply_markup.inline_keyboard[0][0].callback_data,
                        messageId: result.message_id, markup, source: inPlace,
                        progress: indicator({ chat_id: args.chat_id, message_id: result.message_id }, args.text, markup, signal,
                            undefined, inPlace && Boolean(sourceMedia)),
                        status: 'error', timing: createExportTiming({ platform, chat: args.chat_id,
                            message_id: result.message_id, scope: tappedFormat ? 'callback' : 'command',
                            command: tappedFormat ? '/' + tappedFormat : incoming.text?.trim().split(/\s/, 1)[0] }) };
                    standalone.set(key, exportWork);
                    stopStandalone = state.watchWork?.();
                }
                return result;
            }
            catch (err) {
                if (exportWork?.controller.signal.aborted) throw new BotApiError('message to edit not found', 400);
                const menuEdit = platform === 'tg' && /^(?:rel:|tree:delete|(?:foc:)?(?:det|mon):)/.test(action ?? '') && /^editMessage/.test(method);
                throw new BotApiError(tgOrigin || menuEdit ? apiDescription(err) : err.message, err.code);
            }
        }, async () => {
            const localDetailTap = platform === 'tg' && /^(?:foc:)?(?:det|mon):/.test(action ?? '');
            const timer = cq?.id && !localDetailTap && setTimeout(() => { acknowledge('Обрабатываю…').catch(() => {}); }, 750);
            try {
                return await router.invoke(event, { update, local: context });
             } finally {
                await importWork?.finish();
                if (dna) { await dnaProgress?.flush(); exports.delete(panelKey(cq)); stopDna?.(); }
                if (exportWork) {
                    await exportWork.progress.flush();
                    standalone.delete(exportWork.key);
                    stopStandalone?.();
                    exportWork.timing.finish(exportWork.signal.aborted ? 'closed' : exportWork.status);
                }
                if (timer) clearTimeout(timer);
                if (cq?.id && !answered) await acknowledge('Кнопка недоступна').catch(() => {});
            }
        });
    };
}
