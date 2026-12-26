"use strict";
const { fileBaseOf } = require('../../tgcloud/lib/chart.cjs');
const { cutLines, treeReport } = require('../../tgcloud/lib/flat.cjs');
const { NOT_FOR_GRAFT, trimImport, withGraftMark } = require('../../tgcloud/lib/parse.cjs');
const { REL_DEFS, religiousYear } = require('../../tgcloud/lib/religion.cjs');
const { helpText } = require('../../tgcloud/lib/text.cjs');
const { focusDepth, normalizeFocusRadius } = require('../../tgcloud/lib/tree.cjs');
const { createImportTiming } = require('../../tgcloud/lib/import-timing.cjs');
const cards = require('../../tgcloud/lib/card-buttons.cjs');
const eventConflicts = require('../../tgcloud/lib/event-conflicts.cjs');
const { inboxTransaction } = require('../../runtime/sqlite-inbox.cjs');

module.exports = async (o, { deps, peerId, source, ownerId, groupId, apply }) => {
    const {
        GED_TTL, cancelDnaExport, answerEvent, applyTree, computeExport, exportFocused, exportWhole, parseImport,
        clearChatTree, deleteByCmid, deleteEventCascade, editOrigin,
        editOriginDoc, focusHead, focusKeyboard, focusLabel, focusSpousePairs, focusText,
        gedImports, getSettings, isChatAdmin, jubileeKeyboard, jubileeText, linkPairs, messagesSend, sq,
        mskNowParts, peerKeyboard, personRows, pkey, relKeyboard, replaceWithGedcom,
        sendChatFlatArtifacts, sendTailDoc, sendTreeBackup, setChatSetting,
        splitText, unpay, upcomingEvents, vkApi, vkUploadDoc, weddingRows,
    } = deps;
    let p = unpay(o.payload);
    const card = cards.decodeCard(p?.card);
    let selected;
    if (p?.card !== undefined || ['dateless', 'foc', 'foc:bell', 'foc:tree', 'foc:flat', 'del1', 'det', 'mon'].includes(p?.c)) {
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
        const panel = card ? { xref: card.xref, name: selected.n, line: deps.datelessCardLine(peerId, selected), radius: card.radius } : deps.datelessPanel(peerId, cmid, p.id);
        const answer = text => answerEvent(o.event_id || o.id, o.user_id, peerId, text);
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
        const { head, kb, scope, radius } = deps.datelessView(peerId, panel, p.a === 'radius' ? p.r : panel.radius);
        const label = { radius: '', bell: 'список ', tree: 'древо ', branch: 'роспись ветви ' }[p.a];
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
            const loading = head + '\n' + (p.a === 'bell' ? '🔔' : '-+=') + '⏳';
            const indicator = { cmid, text: loading, keyboard: kb };
            if (p.a === 'bell') {
                const { mo, d } = mskNowParts();
                const mmdd = String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
                const text = await computeExport(peerId, 'dateless_bell', { head, heroXref: panel.xref, radius }, { mmdd }, indicator);
                if (current()) await edit(text, kb);
                return;
            }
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
    if (['foc', 'foc:bell', 'foc:flat', 'bell', 'flat', 'det', 'mon', 'del1'].includes(action))
        cancelDnaExport(peerId, o.conversation_message_id);
    // кнопки фокус-сообщения: радиус родни 1–5, 🔔/🧬 в радиусе, «-+=» ветвь
    if (p && typeof p === "object" && (p.c === "foc" || p.c === "foc:bell" || p.c === "foc:tree" || p.c === "foc:flat")) {
        const rec = selected;
        if (!rec) {
            await answerEvent(o.event_id || o.id, o.user_id, peerId, "персона не найдена");
            return;
        }
        const key = pkey(rec);
        const depth = focusDepth(linkPairs(peerId), focusSpousePairs(peerId), key);
        // радиус не глубже имеющихся предков (старые сообщения могут нести снятые кнопки)
        const radius = normalizeFocusRadius(p.r, depth);
        await answerEvent(o.event_id || o.id, o.user_id, peerId,
            p.c === "foc" ? focusLabel(radius)
                : (p.c === "foc:bell" ? "список " : (p.c === "foc:flat" ? "роспись ветви " : "древо ")) + focusLabel(radius));
        if (p.c === "foc:tree") {
            const head = focusHead(key, radius, rec.dd, rec.dabt);
            const kb = await focusKeyboard(peerId, o.user_id, key, radius, depth, rec);
            try {
                await exportFocused(o, head, key, radius, kb, undefined, rec.fx ?? rec.xref);
            } catch (e) {
                console.error("DNA export:", e);
                await editOrigin(o, head + "\n💥 Не удалось подготовить древо. Попробуйте ещё раз.", kb);
            }
            return;
        }
        // «-+=» на фокусе: роспись ВЕТВИ героя (.ged.txt) — вся глубина, герой
        // первой строкой; реплай правленной росписью на цитату заменяет ветвь
        if (p.c === "foc:flat") {
            const head = focusHead(key, radius, rec.dd, rec.dabt);
            const kb = await focusKeyboard(peerId, o.user_id, key, radius, depth, rec);
            if (!deps.withWorkerUpdate || source !== 'long_poll') await vkApi("messages.edit", { peer_id: peerId, conversation_message_id: o.conversation_message_id,
                message: head + "\n-+=⏳", keyboard: kb }).catch(e => console.error("flat loading:", e.message));
            try {
            const pack = await computeExport(peerId, 'branch', {}, key,
                { cmid: o.conversation_message_id, text: head + '\n-+=⏳', keyboard: kb });
            if (!pack) { await editOrigin(o, head + "\n(ветвь пуста)", kb); return; }
            const txt = focusHead(key, radius, rec.dd, rec.dabt) + "\n" + pack;
            if (txt.length <= 4000) { await editOrigin(o, txt, kb); return; }
            // перелив: держ = голова, метка, обрезанные целые строки росписи
            // (до ~4000) и ✂️⏳ в конце; роспись — файлом, после прицепа — тот
            // же текст со ✂️ без часов (правка текста обязательно с
            // повторным attachment — ВК сбрасывает вложения у правки без них)
            const fh = focusHead(key, radius, rec.dd, rec.dabt);
            const inner = cutLines(pack, 4000,
                fh.length + 1 + NOT_FOR_GRAFT.length + 1 + "\n✂️⏳".length, false);
            const holdTxt = fh + "\n" + NOT_FOR_GRAFT + "\n" + inner + "\n✂️⏳";
            const finalTxt = fh + "\n" + NOT_FOR_GRAFT + "\n" + inner + "\n✂️";
            await editOrigin(o, holdTxt, kb);
            try {
                const att = await vkUploadDoc(o.peer_id,
                    fileBaseOf(fh) + ".ged.txt", "\uFEFF" + pack);
                try {
                    await vkApi("messages.edit", {
                        peer_id: peerId, conversation_message_id: o.conversation_message_id,
                        attachment: att, keyboard: kb });
                    await vkApi("messages.edit", {
                        peer_id: peerId, conversation_message_id: o.conversation_message_id,
                        attachment: att, keyboard: kb, message: finalTxt });
                } catch (e2) {
                    console.error("foc:flat edit:", e2.message, "— отношу файлом");
                    try { await editOrigin(o, finalTxt, kb); } catch {}
                    await messagesSend(peerId, finalTxt, 0, 0, kb, att);
                }
                console.log("foc:flat doc:", att, "peer", peerId);
            } catch (e) {
                console.error("foc:flat doc upload:", e.message);
                await sendTailDoc(peerId, pack, fileBaseOf(fh), ".ged.txt", o.conversation_message_id);
                await editOrigin(o, finalTxt + "\n💥 Не удалось прикрепить файл к сообщению.", kb);
            }
            } catch (e) {
                if (deps.isWorkerCancelled?.(e)) return;
                console.error("flat export:", e);
                await editOrigin(o, head + "\n💥 Не удалось подготовить ветвь. Попробуйте ещё раз.", kb);
            }
            return;
        }
        // список всегда по ММ-ДД (сортировка подписки касается только дампа)
        const byFull = false;
        const head = focusHead(key, radius, rec.dd, rec.dabt);
        const kb = await focusKeyboard(peerId, o.user_id, key, radius, depth, rec);
        if (p.c === "foc") {
            await editOrigin(o, head, kb);
            return;
        }
        const loading = "🔔⏳";
        // Не используем fallback отправки для промежуточных часов.
        if (!deps.withWorkerUpdate || source !== 'long_poll') await vkApi("messages.edit", {
            peer_id: peerId, conversation_message_id: o.conversation_message_id,
            message: head + "\n" + loading, keyboard: kb
        }).catch(e => console.error("focus loading:", e.message));
        let text;
        try {
            text = await focusText(peerId, key, radius, rec.dd, byFull,
                { cmid: o.conversation_message_id, text: head + '\n' + loading, keyboard: kb }, rec.dabt);
        } catch (e) {
            if (deps.isWorkerCancelled?.(e)) return;
            console.error("focus list:", e);
            text = head + "\nНе удалось подготовить список. Попробуйте ещё раз.";
        }
        await editOrigin(o, text, kb);
        return;
    }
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
    // нормализуем: {c} / {rel} либо строка "del" / "del:yes" / "rel:orth"
    const payload = typeof p === "object" ? (p.rel ? "rel:" + p.rel : String(p.c ?? "")) : p;
    console.log("event:", payload, "peer", peerId);
    if (!["del", "del:yes", "del:no", "bell", "flat", "tree", "close", "ged:rep", "ged:bak", "ged:ign"].includes(payload) && !payload.startsWith("rel:")) {
        await answerEvent(o.event_id || o.id, o.user_id, peerId, "неизвестная кнопка");
        return;
    }
    // 🗑/❌ в групповом чате — только админ беседы или создатель сообщества
    if (peerId >= 2000000000 && ["del", "del:yes", "del:no"].includes(payload) && !(await isChatAdmin(peerId, o.user_id))) {
        await answerEvent(o.event_id || o.id, o.user_id, peerId, "только владелец");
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
    if (payload === 'del:yes' || payload === 'del:no') {
        const deletions = deps.deleteRequests();
        if (typeof p?.id !== 'string' || !deletions.match(peerId, p.id, o.conversation_message_id, o.user_id, GED_TTL)) {
            console.log('кнопка: запрос устарел или недоступен', payload, 'peer', peerId);
            await answerEvent(o.event_id || o.id, o.user_id, peerId, 'Запрос устарел или недоступен');
            return;
        }
    }
    if (payload === "del") {
        // подтверждение: список событий чата по полной дате ГГГГ-ММ-ДД + 🗑/❌
        // (🗑-радиус снят: удаление — только глобальное)
        const list = upcomingEvents(peerId, true); // по полной дате, со смертями
        if (!list) {
            await answerEvent(o.event_id || o.id, o.user_id, peerId, "событий нет");
            return;
        }
        const head = "Удалить все события чата?";
        await answerEvent(o.event_id || o.id, o.user_id, peerId, "подтвердите удаление");
        const deletions = deps.deleteRequests();
        const id = deletions.offer(peerId, o.user_id, '', '');
        deletions.bind(peerId, id, o.conversation_message_id);
        const kb = JSON.stringify({
            inline: true,
            buttons: [[
                { action: { type: "callback", label: "🗑", payload: JSON.stringify({ c: "del:yes", id }) }, color: "secondary" },
                { action: { type: "callback", label: "❌", payload: JSON.stringify({ c: "del:no", id }) }, color: "secondary" }
            ]]
        });
        // длинный список — голова + ✂️⏳, весь список — одним .txt-вложением
        // в это же сообщение (как «-+=» и .ged/.pdf), потом ⏳ снят (✂️ остаётся)
        if ((head + "\n" + list).length >= 4000) {
            const head0 = (head + "\n" + list).split("\n")[0];
            if (!await editOrigin(o, NOT_FOR_GRAFT + "\n" + head0 + "\n✂️⏳", kb, true)) { deletions.consume(peerId, id); return; }
            await editOriginDoc(o, fileBaseOf(head0) + ".txt",
                "\uFEFF" + withGraftMark(head + "\n" + list), kb);
            try { if (!await editOrigin(o, NOT_FOR_GRAFT + "\n" + head0 + "\n✂️", kb, true)) deletions.consume(peerId, id); } catch {}
            return;
        }
        if (!await editOrigin(o, head + "\n" + list, kb, true)) deletions.consume(peerId, id);
    } else if (payload === "del:yes") {
        // глобальное удаление: древо чата (персоны/свадьбы/связи/семьи) целиком
        const n = personRows(peerId).length + weddingRows(peerId).length;
        const transaction = apply ?? (run => inboxTransaction(sq(), run));
        transaction(() => {
            if (!deps.deleteRequests().consume(peerId, p.id)) throw new Error('Delete request superseded');
            clearChatTree(peerId);
        });
        console.log("deleted", n, "records peer", peerId);
        await answerEvent(o.event_id || o.id, o.user_id, peerId, "удалено событий: " + n);
        await editOrigin(o, "Удалено событий: " + n + "\n" + helpText(getSettings(peerId)), deps.helpKeyboard(await peerKeyboard(peerId, o.user_id)));
    } else if (payload === "del:no") {
        deps.deleteRequests().consume(peerId, p.id);
        await answerEvent(o.event_id || o.id, o.user_id, peerId, "отмена удаления");
        await editOrigin(o, helpText(getSettings(peerId)), deps.helpKeyboard(await peerKeyboard(peerId, o.user_id)));
    } else if (payload === "bell") {
        // список событий (не родословная роспись -+=): всегда рендер по ММ-ДД,
        // без подписного переключения тапом; список начинается с сегодня —
        // что не влезает в сообщение, просто отрезаем (целые строки)
        // «от сегодня» (МСК) — MM-DD
        const { mo, d: dToday } = mskNowParts();
        const list = upcomingEvents(peerId, false,
            String(mo).padStart(2, "0") + "-" + String(dToday).padStart(2, "0"));
        if (!list) {
            await answerEvent(o.event_id || o.id, o.user_id, peerId, "событий нет");
            if (!p?.help)
                await editOrigin(o, "Событий нет", await peerKeyboard(peerId, o.user_id));
            return;
        }
        // снекбар останавливает «вращение» на кнопке
        await answerEvent(o.event_id || o.id, o.user_id, peerId, "список событий");
        const shownList = cutLines(list, 4000);
        await editOrigin(o, shownList || "Событий нет", await peerKeyboard(peerId, o.user_id));
    } else if (payload === "flat") {
        // «-+=» — родословная роспись -+= древа чата: файлами .ged.txt и .ged.csv (зеркало ТГ:
        // sendFlatPack key=null) — правка этого сообщения «-+=⏳», вложение
        // правкой в него же (editOrigin без attachment сбросил бы вложение),
        // потом держатель → «-+=» (видимая метка — цитата живёт); клавиатура
        // (kb0) остаётся на сообщении; провал — правка «💥». Метка
        // NOT_FOR_GRAFT — первой строкой файла
        const kb0 = await peerKeyboard(peerId, o.user_id);
        await answerEvent(o.event_id || o.id, o.user_id, peerId, "родословная роспись чата");
        try {
        const flat = await computeExport(peerId, 'flat', {}, undefined,
            { cmid: o.conversation_message_id, text: '-+=⏳', keyboard: kb0 });
        if (!flat) {
            if (source === 'long_poll') await editOrigin(o, 'Древо пусто', kb0);
            return;
        }
            await editOrigin(o, "-+=⏳", kb0);
            await sendChatFlatArtifacts(peerId, flat,
                { conversation_message_id: o.conversation_message_id }, kb0);
        } catch (e) {
            console.error("flat doc:", e.message);
            await editOrigin(o, "💥 Не удалось выложить файл «Древо чата.ged.txt»", kb0);
        }
    } else if (payload === "tree") {
        try { await exportWhole(o, await peerKeyboard(peerId, o.user_id)); }
        catch (e) {
            console.error('DNA export:', e);
            await editOrigin(o, '💥 Не удалось подготовить древо. Попробуйте ещё раз.', await peerKeyboard(peerId, o.user_id));
        }
    } else if (payload.startsWith("rel:")) {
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
