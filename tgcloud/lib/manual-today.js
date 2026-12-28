import { api, db, tasks } from 'sdk';
import { TZ_MS } from './astro.cjs';
import { getSettings, sendLong } from './bot.js';
import { todayCalendar } from './today.cjs';
import { readExportGate } from './chat-gate.js';
import { changeExport, claimExport, createExport, exportPartPrefix, exportSqlOwner, exportState, finishExport, nextExport } from './export-watchdog.js';
import { exportPublicationRetryAt, guardGedcom, writeExportPart } from './gedcom-job.js';
import { importBlocksEdit } from './import-task-state.js';
import { collectTodayPage } from './today-collection.js';

const task = 'manualToday';
const busy = 'Древо чата занято. Повторите после завершения операции.';
const interrupted = 'Сводка /today прервана. Повторите команду.';
const badRead = 'Не удалось подготовить сводку /today.';
const topic = threadId => threadId > 0 ? { message_thread_id: threadId } : {};

async function enqueue(state, journal) {
    const { chatId, id, step, attempt, notBefore, source: panelId } = state;
    try {
        const delay = Math.max(0, Math.ceil((notBefore - Date.now()) / 1000));
        await tasks.enqueue(task, { chatId, id, step, attempt, panelId }, delay ? { delay } : undefined);
        journal.step(`today.enqueue step=${step} phase=${state.phase}`);
    } catch (error) { journal.error('today.enqueue', error); }
}

export async function queueManualToday(message, journal) {
    const chatId = message.chat.id, source = message.message_id;
    const requested = Date.now();
    if (!Number.isSafeInteger(source) || source <= 0) return;
    const id = 'today:' + source;
    const row = await createExport(chatId, id, { status: 'today', phase: 'prepare', requested, source, resultPanel: source,
        threadId: message.message_thread_id, cursor: 0, pageNumber: 1, text: interrupted });
    const blocked = async reason => {
        journal.step(`today.blocked reason=${reason}`);
        await journal.flush();
        const sent = await api.sendMessage({ chat_id: chatId, ...topic(message.message_thread_id), text: busy });
        journal.step(`today.blocked.delivery result=${sent?.message_id > 0 ? 'confirmed' : 'unconfirmed'}`);
    };
    if (!row) {
        if (!await readExportGate(chatId, id)) await blocked('gate');
        return;
    }
    journal.step('today.gate.acquired');
    try {
        if (await importBlocksEdit(chatId)) {
            await finishExport(row, journal, 'cancelled');
            return await blocked('import');
        }
    } catch (error) {
        await finishExport(row, journal, 'failed', { text: badRead });
        throw error;
    }
    journal.step('today.accept');
    await journal.flush();
    await enqueue(exportState(row), journal);
}

export async function runManualToday({ chatId, id, step, attempt }, journal) {
    const deadline = Date.now() + 8000;
    let row = await claimExport(chatId, id, step, attempt, 'today');
    if (!row) return;
    let state = exportState(row);
    const key = exportPartPrefix(state) + 'today';
    const now = new Date(state.requested + TZ_MS);
    journal.step(`today.step=${step} phase=${state.phase} cursor=${state.cursor}`);
    journal.checkpoints(true);
    const trace = (name, durable) => durable ? journal.checkpoint(name) : journal.step(name);
    const advance = async (fields, at) => {
        const queued = await nextExport(row, { ...state, ...fields }, at);
        if (queued) await enqueue(exportState(queued), journal);
    };
    try {
        if (await importBlocksEdit(chatId)) return await finishExport(row, journal, 'failed', { text: busy, deadline });
        if (state.phase === 'prepare') {
            await journal.checkpoint('today.read.settings');
            const settings = await getSettings(chatId);
            journal.step(`today.read.settings.done bell=${Number(settings.bell)}`);
            await journal.checkpoint('today.render.calendar');
            const summary = todayCalendar(now, settings).render();
            const result = await writeExportPart({ key, kind: 'summary', seq: 1, content: JSON.stringify({ text: summary }), owner: exportSqlOwner(row) });
            if (result.rowsAffected !== 1) return;
            return await advance({ phase: settings.bell ? 'indi' : 'publish', table: settings.bell ? 'indi' : 'summary' });
        }
        if (state.phase === 'indi' || state.phase === 'fam') {
            const page = await collectTodayPage(chatId, now, state.phase, { after: state.cursor, size: state.pageRows, number: state.pageNumber },
                { key, owner: exportSqlOwner(row), expires: Date.now() + 3600000, deadline, journal, tracePage: trace });
            if (!page.done) return await advance({ cursor: page.after, pageRows: page.size, pageNumber: page.number });
            if (state.phase === 'indi') return await advance({ phase: 'fam', cursor: 0, pageRows: undefined,
                pageNumber: 1 });
            return await advance({ phase: 'publish', table: 'indi', cursor: 0 });
        }

        const kinds = ['indi', 'fam', 'summary'];
        let { table, cursor } = state;
        const args = { ':key': key };
        let part;
        for (let i = kinds.indexOf(table); i >= 0 && i < kinds.length; i++) {
            table = kinds[i];
            [part] = await db.all(`SELECT seq,content FROM ged_export_part WHERE job_key=:key AND kind=:kind
                AND seq>:after AND json_extract(content,'$.text')<>'' ORDER BY seq LIMIT 1`, { ...args, ':kind': table, ':after': cursor });
            if (part) break;
            cursor = 0;
        }
        if (!part) return await finishExport(row, journal, 'done', { deadline });
        const index = (state.sent ?? 0) + 1;
        const tries = (state.tries ?? 0) + 1;
        await journal.checkpoint(`today.send part=${index} table=${table} seq=${part.seq}`);
        guardGedcom(deadline);
        const claimed = { ...state, textPublication: 'sending', table, cursor };
        const sending = await changeExport(row, claimed);
        if (!sending) return;
        row = sending;
        state = claimed;
        let method;
        if (Date.now() >= deadline) return await advance({ textPublication: 'ready' });
        let sent;
        try {
            sent = await sendLong(chatId, JSON.parse(part.content).text, undefined, 'Сегодня', 0, true, journal, {
                threadId: state.threadId, send: (name, params) => { method = name; return api[name](params); },
                fallback: error => [400, 413].includes(error?.code),
            });
        } catch (error) {
            journal.error('today.send', error);
            const at = exportPublicationRetryAt(error);
            if (at && tries < 3) return await advance({ textPublication: 'ready', tries }, at);
            if (error?.code >= 400 && error.code < 500 && error.code !== 408) {
                const rejected = await changeExport(row, { ...state, textPublication: 'failed' });
                if (rejected) await finishExport(rejected, journal, 'failed', { deadline });
            } else await finishExport(row, journal, 'failed', { deadline });
            return;
        }
        const confirmed = Number.isSafeInteger(sent?.message_id) && sent.message_id > 0;
        journal.step(`today.delivery part=${index} method=${method === 'sendDocument' ? 'document' : 'message'} result=${confirmed ? 'confirmed' : 'unconfirmed'}`);
        if (!confirmed) return await finishExport(row, journal, 'failed', { deadline });
        if (table === 'summary') {
            const done = await changeExport(row, { ...state, textPublication: 'done' });
            if (done) await finishExport(done, journal, 'done', { deadline });
            return;
        }
        return await advance({ cursor: part.seq, sent: index, textPublication: 'ready', tries: 0 });
    } catch (error) {
        journal.error(null, error);
        await finishExport(row, journal, 'failed', { text: state.phase === 'publish' ? interrupted : badRead, deadline });
    }
}
