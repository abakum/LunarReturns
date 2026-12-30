"use strict";
const { fileBaseOf } = require('../../tgcloud/lib/chart.cjs');
const { cutLines, treeReport } = require('../../tgcloud/lib/flat.cjs');
const { trimImport, withGraftMark } = require('../../tgcloud/lib/parse.cjs');
const { REL_DEFS, religiousYear } = require('../../tgcloud/lib/religion.cjs');
const { helpText } = require('../../tgcloud/lib/text.cjs');
const { localDbStats, localTreeRowCount, treeRowCount, presentDbStats, deleteQuestion, emptyTree, staleDelete } = require('../../tgcloud/lib/tree-stats.cjs');
const { focusDepth, normalizeFocusRadius } = require('../../tgcloud/lib/tree.cjs');
const { exportProgress } = require('../../tgcloud/lib/menu-layout.cjs');
const { createImportTiming } = require('../../tgcloud/lib/import-timing.cjs');
const cards = require('../../tgcloud/lib/card-buttons.cjs');
const eventConflicts = require('../../tgcloud/lib/event-conflicts.cjs');
const { inboxTransaction } = require('../../runtime/sqlite-inbox.cjs');
const legacyExports = new Map([['bell', 'bell'], ['tree', 'gedcom'], ['flat', 'links']]);

module.exports = async (o, { deps, peerId, ownerId, groupId, apply }) => {
    const {
        GED_TTL, cancelDnaExport, answerEvent, computeExport, exportFocused, parseImport,
        deleteByCmid, deleteImportPanel, deleteEventCascade, editOrigin,
        focusHead, focusKeyboard, focusLabel, focusSpousePairs,
        gedImports, gedImportPanels, gedImportKeyboard, readGedImport, getSettings, isChatAdmin, jubileeKeyboard, jubileeText, linkPairs, messagesSend, sq,
        peerKeyboard, pkey, relKeyboard, replaceImportedTree,
        runVkExport, vkExportLabel, setChatSetting,
        splitText, unpay, vkApi, vkUploadDoc,
    } = deps;
    let p = unpay(o.payload);
    const card = cards.decodeCard(p?.card);
    const answer = text => answerEvent(o.event_id || o.id, o.user_id, peerId, text);
    const personalCalendar = Number.isSafeInteger(peerId) && peerId > 0 && peerId < 2000000000 && o.user_id === peerId;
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
            const loading = head + '\n' + exportProgress('links');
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
        return runVkExport(peerId, globalFormat, { cmid, keyboard: await peerKeyboard(peerId, o.user_id) });
    }
    if (['menu:calendar', 'menu:exports', 'menu:main'].includes(action)) {
        if (!personalCalendar) return answer('Календарь доступен только в личном чате');
        const calendar = action === 'menu:calendar';
        const job = cancelDnaExport(peerId, cmid);
        await answer(calendar ? 'Календари' : 'Главное меню');
        await job?.progressTail;
        const keyboard = calendar ? relKeyboard(peerId) : await peerKeyboard(peerId, o.user_id);
        if (action !== 'menu:exports') return editKeyboard(vkApi, peerId, cmid, keyboard);
        const current = await deps.cmidText(peerId, cmid);
        const help = current?.startsWith('Отправьте событие') ? current : helpText(getSettings(peerId));
        return editOrigin(o, help, keyboard);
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
        const makeKeyboard = (radius, depth) => card?.focus
            ? focusKeyboard(peerId, o.user_id, key, radius, depth, rec, detail)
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
            { det: 'Подробно', mon: 'Сжато' }[action] ?? focusLabel(radius));
        await job?.progressTail;
        const head = focusHead(key, radius, rec.dd, rec.dabt);
        const text = detail ? head + '\n\n' + jubileeText(rec, '', true).split('\n').slice(1).join('\n') : head;
        return editOrigin(o, text, await focusKeyboard(peerId, o.user_id, key, radius, depth, rec, detail));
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
    const deferred = payload === 'doc:yes' || payload === 'doc:no';
    const legacy = payload === 'ged:rep' || payload === 'ged:bak' || payload === 'ged:ign';
    if (!deferred && !legacy && !payload?.startsWith('rel:')) {
        await answerEvent(o.event_id || o.id, o.user_id, peerId, "неизвестная кнопка");
        return;
    }
    // «Нет / Да» на дроп: замена с резервом или отказ.
    // ged:bak остаётся для уже отправленных подтверждений живого дропа.
    // (в группе — только отправивший файл)
    if (deferred || legacy) {
        const emptyKeyboard = JSON.stringify({ inline: true, buttons: [] });
        const panel = o.conversation_message_id;
        const source = p?.source;
        const store = deferred ? gedImportPanels() : gedImports();
        const stale = 'запрос устарел или недоступен';
        if (!Number.isSafeInteger(panel) || panel <= 0 || !Number.isSafeInteger(o.user_id) || o.user_id <= 0)
            return answer(stale);
        const pending = deferred ? Number.isSafeInteger(source) && source > 0 && source < panel && store.match(peerId, panel, source)
            : typeof p?.id === 'string' && store.match(peerId, p.id, panel, o.user_id, GED_TTL);
        if (!pending) return answer(stale);
        if (deferred && peerId > 2000000000 && pending.fromId !== o.user_id) return answer('только отправивший файл');

        const name = deferred ? pending.fileName : pending.name;
        const consume = () => deferred ? store.remove(peerId, panel) : store.consume(peerId, p.id);
        if (payload === 'doc:no' || payload === 'ged:ign') {
            await answer('не добавлено');
            if (!(apply ? apply(consume, Boolean) : consume())) return;
            const removed = deferred && await deleteImportPanel(peerId, panel);
            if (removed !== 'deleted' && removed !== 'missing') await editOrigin(o, 'Файл не добавлен: ' + name, emptyKeyboard);
            return;
        }
        const { measure, finish } = createImportTiming({ platform: 'vk', chat: peerId, request: deferred ? source : p.id, file: name });
        const retryKeyboard = deferred ? gedImportKeyboard(source) : emptyKeyboard;
        const attempt = deps.startImportAttempt(peerId, panel, o.user_id);
        const { signal } = attempt;
        const updatePanel = (text, keyboard) => deferred && keyboard === retryKeyboard
            ? editOrigin(o, text, keyboard, text) : editOrigin(o, text, keyboard);
        const report = (text, keyboard = retryKeyboard) => measure('report', async () => {
            attempt.close();
            const parts = splitText(text);
            await updatePanel(parts[0], keyboard);
            for (const part of parts.slice(1)) await messagesSend(peerId, part);
        });
        const cancelled = async () => {
            attempt.close();
            status = 'cancelled';
            if (apply) apply(consume, Boolean); else consume();
            await report('Замена отменена, прежнее древо цело. Для новой попытки перешлите файл.', emptyKeyboard);
        };
        let status = 'error';
        try {
            // VK event IDs expire before large downloads or replacements complete.
            await measure('ack', () => answer('идёт замена древа…'));
            const progress = 'Идёт замена древа: ' + name;
            const ready = await measure('progress', () => editOrigin(o, progress, attempt.keyboard,
                'Не удалось обновить панель импорта. Прежнее древо цело.'), Boolean);
            if (!ready) return;
            signal.throwIfAborted();
            const flat = /\.ged\.txt$/i.test(name);
            let text = pending.text;
            if (deferred) {
                try { text = await measure('download', () => readGedImport(peerId, source, pending, flat, signal)); }
                catch (error) {
                    signal.throwIfAborted();
                    console.error('VK import download:', error.vkCode ?? error.httpStatus ?? error.name);
                    return await report('💥 Не удалось скачать файл. Прежнее древо цело.');
                }
            }
            let tree;
            try { tree = await measure('parse', () => parseImport(peerId, flat ? 'parse_flat' : 'parse_gedcom', text, signal),
                result => Boolean(result && (!deferred || (flat ? result.persons : result.indis).length))); }
            catch (error) {
                if (deps.isWorkerCancelled(error)) throw error;
                console.error('VK import parse:', error.message);
            }
            if (!tree || deferred && !(flat ? tree.persons : tree.indis).length)
                return await report('💥 Не удалось разобрать файл. Прежнее древо цело.');
            if (getSettings(peerId).trim) trimImport(tree);
            const origin = { userId: o.user_id, convMsgId: panel, apply, signal };
            let result;
            try { result = await replaceImportedTree(peerId, tree, flat, origin, consume, measure); }
            catch (error) {
                if (deps.isWorkerCancelled(error)) throw error;
                console.error('VK import replacement:', error.message);
                return await report('💥 Не удалось заменить древо; прежнее древо сохранено.');
            }
            if (signal.aborted || result.cancelled) return await cancelled();
            status = result.ok ? 'ok' : 'error';
            await report(result.head, result.ok ? emptyKeyboard : retryKeyboard);
            console.log(flat ? 'txt replace:' : 'ged replace:', result.head, 'peer', peerId);
        } catch (error) {
            if (deps.isWorkerCancelled(error)) return await cancelled();
            if (!deferred && status !== 'ok') throw error;
            console.error('VK import panel update:', error.message);
        } finally { attempt.close(); finish(status); }
        return;
    }
    if (payload.startsWith("rel:")) {
        if (!personalCalendar) return answer('Календарь доступен только в личном чате');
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

async function editKeyboard(vkApi, peerId, cmid, keyboard) {
    try {
        // VK has no markup-only edit. Round-trip the original text and attachments.
        const res = await vkApi('messages.getByConversationMessageId', { peer_id: peerId, conversation_message_ids: cmid });
        const item = res?.items?.find(message => message.conversation_message_id === cmid);
        if (!item || typeof item.text !== 'string' || item.geo || item.template) return;
        const attachments = [];
        for (const { type, ...attachment } of item.attachments ?? []) {
            if (type === 'link') continue; // keep_snippets retains the existing link preview.
            const media = attachment[type];
            if (!media?.owner_id || !media.id) return;
            attachments.push(`${type}${media.owner_id}_${media.id}${media.access_key ? '_' + media.access_key : ''}`);
        }
        await vkApi('messages.edit', { peer_id: peerId, conversation_message_id: cmid, message: item.text,
            attachment: attachments.join(','), keep_forward_messages: 1, keep_snippets: 1, keyboard });
    } catch (error) {
        if (!/message is not modified/i.test(error.message)) console.error('edit keyboard:', error.message);
    }
}

async function handleTreeDelete(o, deps, peerId, action, id, apply) {
    const { sq, vkApi, answerEvent, canDeleteChatTree, editOrigin, messagesSend } = deps;
    const cmid = o.conversation_message_id, userId = o.user_id;
    const answer = text => answerEvent(o.event_id || o.id, userId, peerId, text);
    const empty = JSON.stringify({ inline: true, buttons: [] });
    const strip = () => editKeyboard(vkApi, peerId, cmid, empty);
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
        if (!await editOrigin(o, text, kb, 'Не удалось открыть подтверждение. Повторите команду.')) requests.consume(peerId, request);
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
