"use strict";
const { fileBaseOf } = require('../../tgcloud/lib/chart.cjs');
const { cutLines, treeReport } = require('../../tgcloud/lib/flat.cjs');
const { trimImport, withGraftMark } = require('../../tgcloud/lib/parse.cjs');
const { REL_DEFS, religiousYear } = require('../../tgcloud/lib/religion.cjs');
const { helpText } = require('../../tgcloud/lib/text.cjs');
const { localDbStats, localTreeRowCount, treeRowCount, presentDbStats, deleteQuestion, emptyTree, staleDelete } = require('../../tgcloud/lib/tree-stats.cjs');
const { focusDepth, normalizeFocusRadius } = require('../../tgcloud/lib/tree.cjs');
const { createImportTiming } = require('../../tgcloud/lib/import-timing.cjs');
const cards = require('../../tgcloud/lib/card-buttons.cjs');
const eventConflicts = require('../../tgcloud/lib/event-conflicts.cjs');
const { inboxTransaction } = require('../../runtime/sqlite-inbox.cjs');
const legacyExports = new Map([['bell', 'bell'], ['tree', 'gedcom'], ['flat', 'links']]);

module.exports = async (o, { deps, peerId, ownerId, groupId, apply }) => {
    const {
        GED_TTL, cancelDnaExport, answerEvent, applyTree, computeExport, exportFocused, parseImport,
        clearChatTree, deleteByCmid, deleteEventCascade, editOrigin,
        focusHead, focusKeyboard, focusLabel, focusSpousePairs,
        gedImports, getSettings, isChatAdmin, jubileeKeyboard, jubileeText, linkPairs, messagesSend, sq,
        peerKeyboard, pkey, relKeyboard, replaceWithGedcom,
        runVkExport, vkExportLabel, sendTreeBackup, setChatSetting,
        splitText, unpay, vkApi, vkUploadDoc,
    } = deps;
    let p = unpay(o.payload);
    const card = cards.decodeCard(p?.card);
    const answer = text => answerEvent(o.event_id || o.id, o.user_id, peerId, text);
    const legacyBell = p?.card === undefined && p?.c === 'foc:bell';
    let selected;
    if (legacyBell) {
        selected = await deps.legacyBellReply(peerId, o.conversation_message_id, p).catch(() => null);
        if (!selected) return answer(cards.STALE);
    } else if (p?.card !== undefined || ['dateless', 'foc', 'foc:tree', 'foc:flat', 'foc:export', 'foc:formats', 'foc:main', 'del1', 'det', 'mon'].includes(p?.c)) {
        const closeOnly = cards.isCardClose(card, peerId) || p?.c === 'dateless' && p.a === 'close';
        if (!closeOnly) {
            if (!card || card.chat !== peerId) return answerEvent(o.event_id || o.id, o.user_id, peerId, cards.STALE);
            selected = deps.cardRecordByXref(peerId, card.kind, card.xref);
            if (!selected || cards.fingerprint(selected) !== card.hash) {
                await answerEvent(o.event_id || o.id, o.user_id, peerId, cards.STALE);
                if (selected && card.kind === 'dateless') await deps.sendDatelessCard(peerId, selected, card.radius, 0, o.conversation_message_id);
                else if (selected && card.kind === 'family') await deps.sendJubileeMsg(peerId, selected, '', 0, o.conversation_message_id, o.user_id);
                else if (selected) await deps.sendFocus(peerId, pkey(selected), 0, o.conversation_message_id, o.user_id,
                    selected.dd, selected.dabt, selected, card.radius);
                return;
            }
        }
        p = closeOnly ? { c: 'close' } : card.kind === 'dateless' ? { c: 'dateless', a: card.action.slice(9), r: card.target }
            : card.action.startsWith('foc:export:') ? { c: 'foc:export', f: card.action.slice(11), r: card.radius }
                : { c: card.action, r: card.target || card.radius };
    }
    const action = p && typeof p === "object" ? p.c : p;
    if (action === 'voice:original') return deps.voiceLibrary?.sendOriginal(o, peerId, groupId, unpay, p.bound === true);
    if (action === 'voice:add') return deps.voiceLibrary?.confirm(o, p, peerId, ownerId);
    if (action === 'voice:cancel') return deps.voiceLibrary?.cancel(o, p, peerId, ownerId);
    if (action === 'voice:delete') return deps.voiceLibrary?.deleteAudio(o, peerId, p.reply === true);
    if (action === 'voice:play') return deps.voiceLibrary?.play(o, peerId);
    if (action === 'voice:binding') return deps.voiceLibrary?.bindingAction(o, peerId, p.action);
    if (action === 'voice:list') return deps.voiceLibrary?.listAction(o, peerId, p, deps.splitText, groupId, unpay);
    if (action === 'work:cancel') return deps.cancelWorkerIndicator(o, p.id);
    if (action === 'dateless') {
        const cmid = o.conversation_message_id;
        const panel = card ? { xref: card.xref, name: selected.n, radius: card.radius } : deps.datelessPanel(peerId, cmid, p.id);
        const current = () => {
            if (!card) return !!panel && deps.datelessPanel(peerId, cmid, panel.id) === panel;
            const rec = deps.cardRecordByXref(peerId, card.kind, card.xref);
            return rec && cards.fingerprint(rec) === card.hash;
        };
        if (!current()) return answer('панель устарела — повторите поиск');
        if (p.a === 'delete' && peerId >= 2000000000 && !(await isChatAdmin(peerId, o.user_id)))
            return answer('только владелец');
        if (!current()) return answer('панель устарела — повторите поиск');
        if (!['radius', 'bell', 'tree', 'branch', 'delete', 'close'].includes(p.a)
            || (p.a === 'radius' && (!Number.isInteger(p.r) || p.r < 1 || p.r > 5)))
            return answer('неизвестная кнопка');
        const job = cancelDnaExport(peerId, cmid);
        if (p.a === 'close') {
            deps.closeDatelessPanel(panel);
            await answer(job ? 'экспорт отменён' : 'закрыто');
            await job?.progressTail;
            await deleteByCmid(peerId, cmid);
            return;
        }
        const edit = (message, keyboard, attachment = '') => vkApi('messages.edit', {
            peer_id: peerId, conversation_message_id: cmid, message, keyboard, attachment,
        });
        if (p.a === 'delete') {
            if (!deps.deleteDatelessPerson(peerId, cmid, panel, card, apply)) return answer('панель устарела — повторите поиск');
            await answer('удалено');
            await job?.progressTail;
            await edit('🗑 Персона удалена: ' + panel.name, JSON.stringify({ inline: true, buttons: [] }));
            return;
        }
        if (p.a === 'bell') {
            await answer('список ' + focusLabel(panel.radius));
            await job?.progressTail;
            if (!current()) return;
            const keyboard = deps.datelessKeyboard(peerId, panel, panel.radius, panel.radius);
            return runVkExport(peerId, 'bell', { hero: selected ?? { n: panel.name, d: null, xref: panel.xref },
                radius: panel.radius, cmid, keyboard, current,
                bellView: result => deps.datelessKeyboard(peerId, panel, result.radius, result.depth) });
        }
        panel.line ??= deps.datelessCardLine(peerId, selected);
        const { head, kb, scope, radius } = deps.datelessView(peerId, panel, p.a === 'radius' ? p.r : panel.radius);
        const label = { radius: '', tree: 'древо ', branch: 'роспись ветви ' }[p.a];
        await answer(label + focusLabel(radius));
        await job?.progressTail;
        if (!current()) return;
        try {
            if (p.a === 'radius') {
                await edit(head, kb);
                panel.radius = radius;
                return;
            }
            if (p.a === 'tree') {
                const xrefs = [...scope.keysOf(panel.xref, radius)];
                if (!xrefs.includes(panel.xref)) throw new Error('Нет персоны в росписи радиуса');
                await exportFocused(o, head, null, radius, kb,
                    { heroXref: panel.xref, keys: { xrefs }, title: panel.name, current });
                return;
            }
            const loading = head + '\n🔗⏳';
            const indicator = { cmid, text: loading, keyboard: kb };
            const pack = await computeExport(peerId, 'branch', {}, { xref: panel.xref }, indicator);
            if (!current()) return;
            if (!pack) { await edit(head + '\n(ветвь пуста)', kb); return; }
            if (head.length + 1 + pack.length <= 4000) { await edit(head + '\n' + pack, kb); return; }
            const preview = head + '\n' + cutLines(pack, 4000, head.length + '\n\n✂️⏳'.length, false) + '\n✂️';
            await edit(preview + '⏳', kb);
            const att = await vkUploadDoc(peerId, fileBaseOf(panel.name) + '.ged.txt', '\uFEFF' + withGraftMark(pack));
            if (current()) await edit(preview, kb, att);
        } catch (e) {
            if (deps.isWorkerCancelled?.(e) || !current()) return;
            console.error('dateless ' + p.a + ':', e);
            await edit(head + '\n💥 Не удалось выполнить действие. Попробуйте ещё раз.', kb);
        }
        return;
    }
    if (action === 'close') {
        const job = cancelDnaExport(peerId, o.conversation_message_id);
        await answerEvent(o.event_id || o.id, o.user_id, peerId, job ? 'Отменяю' : 'Закрываю');
        await job?.progressTail;
        if (job?.published?.length) {
            try {
                await vkApi('messages.edit', { peer_id: peerId, conversation_message_id: o.conversation_message_id,
                    message: 'Выгрузка отменена.', attachment: job.published.join(','),
                    keyboard: JSON.stringify({ inline: true, buttons: [] }) });
            } catch (err) { console.error('DNA cancel panel:', err.message); }
            return;
        }
        const result = await deleteByCmid(peerId, o.conversation_message_id);
        if (result === 'keyboard_removed' || result === 'failed') await messagesSend(peerId, result === 'keyboard_removed'
            ? 'Клавиатура убрана, но сообщение удалить не удалось.' : 'Не удалось удалить сообщение.');
        return;
    }
    const cmid = o.conversation_message_id;
    const globalFormat = action === 'export' ? p.f : legacyExports.get(action);
    if (globalFormat || action === 'export') {
        if (typeof globalFormat !== 'string' || !Object.hasOwn(vkExportLabel, globalFormat))
            return answerEvent(o.event_id || o.id, o.user_id, peerId, 'неизвестная кнопка');
        await answerEvent(o.event_id || o.id, o.user_id, peerId, vkExportLabel[globalFormat] + ' Готовлю');
        return runVkExport(peerId, globalFormat, { cmid, keyboard: await peerKeyboard(peerId, o.user_id, action === 'export') });
    }
    if (action === 'menu:exports' || action === 'menu:main') {
        if (peerId >= 2000000000) return answerEvent(o.event_id || o.id, o.user_id, peerId, 'неизвестная кнопка');
        const formats = action === 'menu:exports';
        const job = cancelDnaExport(peerId, cmid);
        await answerEvent(o.event_id || o.id, o.user_id, peerId, formats ? 'Форматы выгрузки' : 'Главное меню');
        await job?.progressTail;
        return editOrigin(o, formats ? 'Форматы выгрузки' : helpText(getSettings(peerId)), await peerKeyboard(peerId, o.user_id, formats));
    }
    const focusFormat = action === 'foc:export' ? p.f : typeof action === 'string' && action.startsWith('foc:') ? legacyExports.get(action.slice(4)) : null;
    if (focusFormat || action === 'foc:export' || ['foc', 'foc:formats', 'foc:main'].includes(action) || card?.focus && ['det', 'mon'].includes(action)) {
        const rec = selected;
        if (!rec) {
            await answerEvent(o.event_id || o.id, o.user_id, peerId, "персона не найдена");
            return;
        }
        const key = pkey(rec);
        const detail = action === 'det' || action !== 'mon' && card?.detail === true;
        const formats = action === 'foc:formats' || action !== 'foc:main' && card?.formats === true;
        const makeKeyboard = (radius, depth) => card?.focus
            ? focusKeyboard(peerId, o.user_id, key, radius, depth, rec, detail, formats)
            : jubileeKeyboard(peerId, o.user_id, key, depth, detail, rec.n.includes('+'), rec, radius);
        if (focusFormat === 'bell') {
            await answer(vkExportLabel.bell + ' Готовлю');
            const radius = normalizeFocusRadius(p.r, 5, 5);
            return runVkExport(peerId, 'bell', { hero: rec, radius, cmid, keyboard: await makeKeyboard(radius, radius),
                bellView: result => makeKeyboard(result.radius, result.depth) });
        }
        const depth = focusDepth(linkPairs(peerId), focusSpousePairs(peerId), key);
        // Радиус не глубже имеющейся родни.
        const radius = normalizeFocusRadius(p.r, depth);
        if (focusFormat || action === 'foc:export') {
            if (typeof focusFormat !== 'string' || !Object.hasOwn(vkExportLabel, focusFormat))
                return answerEvent(o.event_id || o.id, o.user_id, peerId, 'неизвестная кнопка');
            await answerEvent(o.event_id || o.id, o.user_id, peerId, vkExportLabel[focusFormat] + ' Готовлю');
            const keyboard = await makeKeyboard(radius, depth);
            return runVkExport(peerId, focusFormat, { hero: rec, radius, cmid, keyboard });
        }
        const job = cancelDnaExport(peerId, cmid);
        await answerEvent(o.event_id || o.id, o.user_id, peerId,
            { det: 'Подробно', mon: 'Сжато', 'foc:formats': 'Форматы выгрузки' }[action] ?? focusLabel(radius));
        await job?.progressTail;
        const head = focusHead(key, radius, rec.dd, rec.dabt);
        const text = detail ? head + '\n\n' + jubileeText(rec, '', true).split('\n').slice(1).join('\n') : head;
        return editOrigin(o, text, await focusKeyboard(peerId, o.user_id, key, radius, depth, rec, detail, formats));
    }
    if (['det', 'mon', 'del1'].includes(action)) await cancelDnaExport(peerId, cmid)?.progressTail;
    // кнопки сообщения-юбилея: 👎 — удалить событие, 👀/🌙 — тоггл
    // детальности (как реакции 👀/снятие, но тапом; клавиатура едина с ТГ).
    if (p && typeof p === "object" && (p.c === "del1" || p.c === "det" || p.c === "mon")) {
        const rec = selected;
        if (!rec) { await answerEvent(o.event_id || o.id, o.user_id, peerId, "Событие не найдено"); return; }
        const key = pkey(rec);
        if (p.c === "del1") {
            // связи персоны, свадьба пары «Имя+Имя», висячие кандидаты, семьи
            const duplicates = deps.eventRows && eventConflicts.matches(deps.eventRows(peerId), key);
            if (!rec.fx && duplicates?.length > 1) {
                await answer('Сначала разделите совпадающие записи');
                for (const part of splitText(eventConflicts.report(duplicates))) await messagesSend(peerId, part);
                return;
            }
            const remove = () => deleteEventCascade(peerId, key, rec);
            if (apply) apply(remove); else remove();
            await answerEvent(o.event_id || o.id, o.user_id, peerId, "удалено");
            console.log("кнопка 👎: удалено событие", rec.n, rec.d, "peer", peerId);
            await editOrigin(o, "🗑 Событие удалено: " + rec.n + " " + rec.d,
                JSON.stringify({ inline: true, buttons: [] }));
            return;
        }
        // det — развернуть (кнопка 🌙), mon — сжать обратно (как снятие реакции)
        const detail = p.c === "det";
        const depth = focusDepth(linkPairs(peerId), focusSpousePairs(peerId), key);
        await answerEvent(o.event_id || o.id, o.user_id, peerId, detail ? "подробно" : "сжато");
        await editOrigin(o, jubileeText(rec, "", detail),
             await jubileeKeyboard(peerId, o.user_id, key, depth, detail, rec.n.includes("+"), rec, card.radius));
        return;
    }
    // Нормализуем {c} / {rel} и строковые payload.
    const payload = typeof p === "object" ? (p?.rel ? "rel:" + p.rel : String(p?.c ?? "")) : p;
    console.log("event:", payload, "peer", peerId);
    if (staleDelete.test(payload) || ['tree:delete', 'tree:delete:yes', 'tree:delete:no'].includes(payload))
        return handleTreeDelete(o, deps, peerId, payload, p?.id, apply);
    if (!["ged:rep", "ged:bak", "ged:ign"].includes(payload) && !payload?.startsWith("rel:")) {
        await answerEvent(o.event_id || o.id, o.user_id, peerId, "неизвестная кнопка");
        return;
    }
    // «Нет / Да» на дроп: замена с резервом или отказ.
    // ged:bak остаётся для уже отправленных подтверждений живого дропа.
    // (в группе — только отправивший файл)
    if (payload === "ged:rep" || payload === "ged:bak" || payload === "ged:ign") {
        const emptyKeyboard = JSON.stringify({ inline: true, buttons: [] });
        const imports = gedImports();
        const pend = typeof p?.id === 'string' && imports.match(peerId, p.id, o.conversation_message_id, o.user_id, GED_TTL);
        if (!pend) {
            console.log('кнопка: запрос устарел или недоступен', JSON.stringify({ action: payload,
                request: typeof p?.id === 'string' ? p.id : null, prompt_cmid: o.conversation_message_id ?? null, peer: peerId }));
            await answerEvent(o.event_id || o.id, o.user_id, peerId, 'запрос устарел или недоступен');
            return;
        }
        // тост сразу: event_id у ВК живёт секунды, а замена большого древа
        // идёт дольше — поздний answerEvent ВК отвергает (100 invalid
        // event_id), и «вращение» висит на кнопке до конца работы
        if (payload === "ged:ign") {
            await answerEvent(o.event_id || o.id, o.user_id, peerId, 'не добавлено');
            imports.consume(peerId, p.id);
            await editOrigin(o, "Файл не добавлен: " + pend.name, emptyKeyboard);
            return;
        }
        const { measure, finish } = createImportTiming({ platform: 'vk', chat: peerId, request: p.id, file: pend.name });
        let status = 'error';
        try {
        await measure('ack', () => answerEvent(o.event_id || o.id, o.user_id, peerId, 'идёт замена древа…'));
        await measure('progress', () => editOrigin(o, "Идёт замена древа: " + pend.name, emptyKeyboard));
        const origin = { userId: pend.fromId, convMsgId: o.conversation_message_id, apply };
        const transaction = apply ?? (run => inboxTransaction(sq(), run));
        // роспись .ged.txt: ЗАМЕНА древа чата (с резервом — прежнее древо файлом)
        if (/\.ged\.txt$/i.test(pend.name)) {
            const tree = await measure('parse', () => parseImport(peerId, 'parse_flat', pend.text), Boolean);
            if (getSettings(peerId).trim) trimImport(tree);
            const backupError = await measure('backup_total', () => sendTreeBackup(peerId, origin, measure), error => !error);
            if (backupError) return await measure('report', () => editOrigin(o, backupError, emptyKeyboard));
            let rep;
            try { rep = await measure('transaction', () => transaction(() => {
                if (!imports.consume(peerId, p.id)) throw new Error('Import request superseded');
                clearChatTree(peerId);
                return applyTree(peerId, tree, true);
            })); } catch (error) {
                console.error('flat replacement:', error.message);
                await measure('report', () => editOrigin(o, '💥 Не удалось заменить древо; прежнее древо сохранено.', emptyKeyboard));
                return;
            }
            status = 'ok';
            const parts = splitText(treeReport(rep));
            await measure('report', async () => {
                await editOrigin(o, parts[0], emptyKeyboard);
                for (const part of parts.slice(1)) await messagesSend(peerId, part);
            });
            console.log("txt replace:", rep.persons, "персон,", rep.links, "детей, peer", peerId);
            return;
        }
        const g = await measure('parse', () => parseImport(peerId, 'parse_gedcom', pend.text), Boolean);
        if (!g) {
            await editOrigin(o, "Файл не добавлен: " + pend.name + " (ждём GEDCOM в UTF-8)", emptyKeyboard);
            return;
        }
        let r;
        try { r = await replaceWithGedcom(peerId, getSettings(peerId).trim ? trimImport(g) : g, origin, p.id, measure); }
        catch (error) {
            console.error('GEDCOM replacement:', error.message);
            await measure('report', () => editOrigin(o, '💥 Не удалось заменить древо; прежнее древо сохранено.', emptyKeyboard));
            return;
        }
        status = r.ok ? 'ok' : 'error';
        const parts = splitText(r.head);
        await measure('report', async () => {
            await editOrigin(o, parts[0], emptyKeyboard);
            for (const part of parts.slice(1)) await messagesSend(peerId, part);
        });
        console.log("ged replace:", r.head, "peer", peerId);
        } catch (error) {
            if (status !== 'ok') throw error;
            console.error('Импорт завершён, но не удалось отправить итог:', error.message);
        } finally { finish(status); }
        return;
    }
    if (payload.startsWith("rel:")) {
        const key = payload.slice(4);
        if (!Object.hasOwn(REL_DEFS, key)) return answerEvent(o.event_id || o.id, o.user_id, peerId, 'неизвестная кнопка');
        const head = REL_DEFS[key].icon + " " + REL_DEFS[key].name + " дни";
        // календарь уже показан в этом сообщении (заголовок совпадает) — toggle,
        // иначе первый тап: показать календарь
        const shown = p?.shown === true;
        if (shown) {
            const toggle = () => setChatSetting(peerId, key);
            const on = apply ? apply(toggle) : toggle();
            // снекбар останавливает «вращение» на кнопке
            await answerEvent(o.event_id || o.id, o.user_id, peerId, on ? "🔔 включены" : "🔕 выключены");
            await editOrigin(o, head + "\n" + religiousYear(key), relKeyboard(peerId, key));
        } else {
            await answerEvent(o.event_id || o.id, o.user_id, peerId, "календарь на год");
            await editOrigin(o, head + "\n" + religiousYear(key), relKeyboard(peerId, key));
        }
    }
};

async function handleTreeDelete(o, deps, peerId, action, id, apply) {
    const { sq, vkApi, answerEvent, canDeleteChatTree, editOrigin, messagesSend } = deps;
    const cmid = o.conversation_message_id, userId = o.user_id;
    const answer = text => answerEvent(o.event_id || o.id, userId, peerId, text);
    const empty = JSON.stringify({ inline: true, buttons: [] });
    const strip = async () => {
        try {
            // VK has no markup-only edit. Round-trip the original text and attachments.
            const res = await vkApi('messages.getByConversationMessageId', { peer_id: peerId, conversation_message_ids: cmid });
            const item = res?.items?.find(message => message.conversation_message_id === cmid);
            if (!item || typeof item.text !== 'string') return;
            const attachments = [];
            for (const { type, ...attachment } of item.attachments ?? []) {
                if (type === 'link') continue; // keep_snippets retains the existing link preview.
                const media = attachment[type];
                if (!media?.owner_id || !media.id) return;
                attachments.push(`${type}${media.owner_id}_${media.id}${media.access_key ? '_' + media.access_key : ''}`);
            }
            await vkApi('messages.edit', { peer_id: peerId, conversation_message_id: cmid, message: item.text,
                attachment: attachments.join(','), keep_forward_messages: 1, keep_snippets: 1, keyboard: empty });
        } catch (error) { console.error('delete keyboard:', error.message); }
    };
    if (staleDelete.test(action)) {
        await answer('Устарело');
        await strip();
        return;
    }
    if (!Number.isSafeInteger(cmid) || cmid <= 0) return answer('Кнопка недоступна');
    if (action === 'tree:delete') {
        if (!await canDeleteChatTree(peerId, userId)) return answer('Только владелец чата');
        await answer('Статистика древа');
        let rows;
        try { rows = localDbStats(sq(), peerId); }
        catch (error) {
            console.error('delete stats:', error.message);
            await messagesSend(peerId, 'Не удалось получить статистику БД.', 0, cmid);
            return;
        }
        const hasTree = treeRowCount(rows) > 0;
        const text = `${presentDbStats(rows)}\n${hasTree ? deleteQuestion : emptyTree}`;
        if (!hasTree) return editOrigin(o, text, empty);
        const requests = deps.deleteRequests();
        const request = requests.offer(peerId, userId, '', '');
        requests.bind(peerId, request, cmid);
        const kb = JSON.stringify({ inline: true, buttons: [[['yes', 'Да'], ['no', 'Нет']].map(([key, label]) => ({
            action: { type: 'callback', label, payload: JSON.stringify({ c: `tree:delete:${key}`, id: request }) }, color: 'secondary',
        }))] });
        if (!await editOrigin(o, text, kb, true)) requests.consume(peerId, request);
        return;
    }

    const requests = deps.deleteRequests();
    const match = () => typeof id === 'string' && requests.match(peerId, id, cmid, userId, deps.GED_TTL);
    const stale = 'Запрос устарел или недоступен';
    if (!match()) return answer(stale);
    if (action === 'tree:delete:no') {
        if (!requests.consume(peerId, id)) return answer(stale);
        await answer('Отменено');
        await strip();
        return;
    }
    if (!await canDeleteChatTree(peerId, userId)) return answer('Только владелец чата');
    const transaction = apply ?? (run => inboxTransaction(sq(), run));
    let count;
    try {
        count = transaction(() => {
            if (!match() || !requests.consume(peerId, id)) return;
            const n = localTreeRowCount(sq(), peerId);
            if (n) deps.clearChatTree(peerId);
            return n;
        });
    } catch (error) {
        console.error('delete tree:', error.message);
        await answer('Не удалось удалить древо');
        return;
    }
    if (count == null) return answer(stale);
    await answer(count ? 'Древо чата удалено' : emptyTree);
    await editOrigin(o, count ? `Древо чата удалено. Строк древа: ${count}.` : emptyTree, empty);
}
