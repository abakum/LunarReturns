"use strict";
const conflicts = require('../../tgcloud/lib/event-conflicts.cjs');
const { fileBaseOf } = require('../../tgcloud/lib/chart.cjs');
const { cutLines, flatHitKey, parseSearchQuery, searchHead, treeReport } = require('../../tgcloud/lib/flat.cjs');
const { gedStats, NOT_FOR_GRAFT, parseTrigger, withGraftMark, FLAT_FILE_SUFFIX } = require('../../tgcloud/lib/parse.cjs');
const { CHAT_SWITCH_COMMAND, CHAT_SWITCH_REPLY_ERROR, REPLY_TARGET_ERROR, TREE_EXPORT_COMMAND, BELL_COMMAND, addressedExport, chatSwitchText, eventDate, exportReplyRadius, helpText, weddingSearchKey, findWeddingSearch } = require('../../tgcloud/lib/text.cjs');
const { COMMAND_MAX_RADIUS, focusDepth, isExactEvent, normalizeFocusRadius, prepareReplySearch, searchChain, searchProgressHead, searchRadius } = require('../../tgcloud/lib/tree.cjs');

// «Начать» (payload {"command":"start"}) работает как «/»
const isStart = (text, payload) => {
    if (text.trim() === "/" || /^\/start(?:@[a-z0-9_]+)?$/i.test(text.trim())) return true;
    if (payload && typeof payload === "object") return payload.command === "start";
    return payload === "start";
};

module.exports = async (msg, { deps, peerId, source, groupId, ownerId, apply }) => {
    const {
        applyTree, bellKeyboard, computeExport, cutAndGraft, editTrigger, parseImport,
        focusSpousePairs, getSettings, promptGedImport, handleTxtDrop, holdAttach,
        linkPairs, messagesSend, peerKeyboard, personRows, pkey,
        recordOf, replaceImportedTree, resolveReply, runVkExport, sendFocus,
        sendExactSearchResult, sendJubileeMsg, setChatSetting, splitText, unpay,
        todayMessages, upsertPerson, vkApi, voiceLibrary, weddingRows,
    } = deps;
    const richText = voiceLibrary?.isRichText(msg);
    if (source === "catch_up") {
        if (richText || msg.reply_message || msg.action) return;
        const text = String(msg.text || "");
        if (text) return handleMessage(peerId, text, msg.id, msg.conversation_message_id);
        return;
    }
    if (msg.action) { // сервисное: вход/выход участника и т.п.
        console.log("action:", msg.action.type, "peer", peerId, "member", msg.action.member_id ?? "");
        if (msg.action.type === "chat_invite_user" && msg.action.member_id !== -groupId) {
            await messagesSend(peerId, helpText(getSettings(peerId), true, true), 0, msg.conversation_message_id,
                bellKeyboard());
        }
        return;
    }
    // дроп .ged-документа → вопрос «Да/Нет» (до разбора текста:
    // сообщение может быть без текста, caption не разбираем)
    const attachments = msg.attachments || [];
    const docs = attachments.filter(a => a?.type === 'doc' && a.doc).map(a => a.doc);
    const isFlat = d => FLAT_FILE_SUFFIX.test(String(d.title ?? '').trim());
    const hasSuffix = d => /\.[^.]+$/.test(String(d.title ?? '').trim());
    let txtDoc = docs.find(isFlat) ?? docs.find(d => !hasSuffix(d) && /^\.?gedcom$/i.test(String(d.ext ?? '').trim()));
    if (txtDoc && !isFlat(txtDoc)) txtDoc = { ...txtDoc, title: (String(txtDoc.title ?? '').trim() || 'роспись') + '.gedcom' };
    const gedDoc = docs.find(d => /\.ged$/i.test(String(d.title ?? '').trim())
        || !hasSuffix(d) && /^\.?ged$/i.test(String(d.ext ?? '').trim()));
    if (attachments.length && (peerId > 2000000000 || gedDoc || txtDoc)) {
        console.log('VK: attachment received', JSON.stringify({ peer: peerId, cmid: msg.conversation_message_id,
            types: attachments.map(a => a?.type), documents: docs.map(d => ({
                ext: /^[\w.]{1,16}$/.test(String(d.ext ?? '').trim()) ? String(d.ext).trim() : null,
                hasUrl: Boolean(d.url),
            })), import: gedDoc ? 'ged' : txtDoc ? 'flat' : null }));
    }
    if (gedDoc) {
        const title = String(gedDoc.title ?? '').trim() || 'gedcom';
        await promptGedImport(peerId, /\.ged$/i.test(title) ? gedDoc : { ...gedDoc, title: title + '.ged' }, msg.id, msg.conversation_message_id, msg.from_id);
        return;
    }
    if (txtDoc) {
        if (msg.reply_message) await handleTxtDrop(peerId, txtDoc, msg.id, msg.conversation_message_id, msg.reply_message, apply);
        else await promptGedImport(peerId, txtDoc, msg.id, msg.conversation_message_id, msg.from_id, true);
        return;
    }
    async function offerGift(textOnly = false) {
        const reply = msg.reply_message;
        const event = groupId > 0 && reply?.from_id === -groupId
            && /\n#\d{4}г\s/.test(reply.text || '') && !/^[1-9] /.test(reply.text || '') && resolveReply(peerId, reply, true);
        const wedding = event && event.fx;
        const personKey = event && (wedding ? !event.partialWedding && isExactEvent(event)
            : personRows(peerId).some(row => pkey(row) === pkey(event))) ? pkey(event) : '';
        if (wedding && !personKey) {
            await messagesSend(peerId, 'Для подарка к свадьбе нужны оба имени и точная дата свадьбы.', msg.id, msg.conversation_message_id);
            return true;
        }
        return voiceLibrary.offer(msg, peerId, ownerId, personKey, textOnly);
    }
    const giftDialog = voiceLibrary && !msg.out && peerId === msg.from_id && peerId > 0 && peerId < 2000000000;
    const textGift = giftDialog && !msg.payload && voiceLibrary.isTextGift(msg);
    if (richText) {
        const firstLine = String(msg.text || '').split(/\r?\n/).map(line => line.trim())
            .find(line => line && !line.startsWith('#'));
        if (msg.payload || firstLine?.startsWith('/')) return;
        if (giftDialog && (textGift || msg.attachments?.length)) await offerGift(textGift);
        return;
    }
    if (giftDialog && msg.reply_message && !msg.payload) {
        const command = String(msg.text || '').trim();
        const match = /^\/([^\s/#!?=+\r\n][^/#!?=\r\n]*?) (\d{4}(?:-\d{2}-\d{2}|_\d{2}_\d{2}))$/.exec(command);
        if (command === '/' || match) {
            const target = () => {
                if (!match) return '';
                const [, name, date] = match;
                const rows = name.includes('+') ? weddingRows(peerId, true, null, true) : personRows(peerId);
                const targets = rows.filter(row => row.n === name && !row.partialWedding && isExactEvent(row)
                    && (date.includes('_') ? eventDate(row.d, row.mabt) === date : row.d === date));
                return targets.length === 1 ? pkey(targets[0]) : null;
            };
            const result = await voiceLibrary.rebind(peerId, msg.from_id, groupId, ownerId, msg.reply_message, target);
            if (result !== undefined) {
                if (typeof result === 'string') return messagesSend(peerId, result, msg.id, msg.conversation_message_id);
                return voiceLibrary.showBinding(peerId, result);
            }
            if (await voiceLibrary.offerReply(peerId, msg.from_id, ownerId, msg.reply_message, target)) return;
        }
    }
    if (giftDialog && msg.attachments?.length && !textGift && await offerGift()) return;
    if (!msg.text && !msg.payload && !textGift) return;
    return handleMessage(peerId, String(msg.text || ""), msg.id, msg.conversation_message_id, msg.from_id, unpay(msg.payload || ""), msg.reply_message || null);

    async function handleMessage(peerId, text, msgId, convMsgId, fromId = 0, payload = "", replyMsg = null) {
        const command = text.trim();
        const rmGedcom = /^\/rm(?:@(\w+))?\s+gedcom$/i.exec(command);
        if (rmGedcom) {
            if (!rmGedcom[1] || deps.matchesBot(rmGedcom[1]))
                await messagesSend(peerId, 'Для удаления древа откройте / → 🗑️ и подтвердите действие.', msgId, convMsgId);
            return;
        }
        const address = addressedExport(command);
        if (address?.bot && !deps.matchesBot(address.bot)) return;
        const originalReply = address ? null : replyMsg;
        const resolved = originalReply && resolveReply(peerId, originalReply, false, false, BELL_COMMAND.test(command));
        if (process.env.LOG_UPDATES) console.log("msg from", peerId, ":", text);
        if (!address && command.startsWith("/")) console.log("команда:", JSON.stringify(command), "peer", peerId);
        async function listConflicts(rows, query) {
            const report = conflicts.report(rows);
            if (query && report.length >= 4000) return sendSearchFile(query, rows.length, report);
            for (const part of splitText(report)) await messagesSend(peerId, part, msgId, convMsgId);
        }
        if (resolved?.conflicts) return listConflicts(resolved.conflicts);
        const search = address ? '/' + address.target : command;
        if (deps.addressedEvents && !originalReply && search.startsWith('/')) {
            const key = search.slice(1).trim(), rows = deps.addressedEvents(peerId, key);
            if (rows.length > 1) return listConflicts(rows, search);
            if (address && rows.length === 1) return exportAction(address.format, rows[0], address.radius);
            const exact = conflicts.explicit(rows, key);
            if (exact !== undefined) {
                if (!exact) await messagesSend(peerId, 'Карточка устарела', msgId, convMsgId);
                else await sendFocus(peerId, pkey(exact), msgId, convMsgId, fromId, exact.dd, exact.dabt,
                    { ...exact, repairLabel: conflicts.label(exact) });
                return;
            }
        }
        if (address) return runSearch();
        const searchInput = /^\//.test(command.split(/\r?\n/).find(l => l.trim() && !l.trimStart().startsWith('#')) || '');
        const anchorInput = !searchInput && (text.split(/\r?\n/).some(l => /^\s*[-+=]/.test(l))
            || (text.split(/\r?\n/).length === 1 && parseTrigger(text)));
        if (/^\/today(?:@[a-z0-9_]+)?$/i.test(text.trim())) {
            const { day, anniversaries, summary } = todayMessages(peerId);
            const gifts = source !== 'catch_up' && (peerId > 2000000000 || (peerId > 0 && fromId === peerId));
            const sendText = async text => {
                let confirmed = true;
                for (const part of splitText(text)) {
                    const id = await messagesSend(peerId, part);
                    confirmed &&= Number.isSafeInteger(id) && id > 0;
                }
                return confirmed;
            };
            let anniversarySent = false;
            for (const { text, giftKey } of anniversaries) {
                if (await sendText(text)) {
                    anniversarySent = true;
                    if (gifts && giftKey) await voiceLibrary?.sendGift(peerId, giftKey, day);
                }
            }
            const confirmed = await sendText(summary);
            if (gifts && anniversarySent && confirmed) await voiceLibrary?.sendGift(peerId, '', day);
            return;
        }
        const ls = /^\/ls(?:@[a-z0-9_]+)?(?:\s+(.+))?$/i.exec(text.trim());
        const rm = /^\/rm(?:@[a-z0-9_]+)?(?:\s+(.+))?$/i.exec(text.trim());
        if (rm && !rm[1] && msg.reply_message && source === 'long_poll') {
            for (const part of splitText(await deps.removeQuotedCard(peerId, msg, apply))) await messagesSend(peerId, part, msgId, convMsgId);
            return;
        }
        if (ls || rm) {
            if (source === 'catch_up') return;
            if (ls && !ls[1]) return voiceLibrary?.list(peerId, fromId, msgId, convMsgId, splitText, groupId);
            const result = rm ? await voiceLibrary?.remove(peerId, fromId, rm[1])
                : await voiceLibrary?.show(peerId, fromId, ls[1]);
            if (result !== undefined) for (const part of splitText(result)) await messagesSend(peerId, part);
            return;
        }
        const hidden = /^\/hide([01])(?:@[a-z0-9_]+)?$/i.exec(text.trim());
        if (hidden) {
            const enabled = hidden[1] === '1';
            setChatSetting(peerId, 'hide', enabled);
            await messagesSend(peerId, enabled
                ? 'Экспорт: только годы событий потенциально живых и без свободных примечаний. Сообщения и резерв остаются полными.'
                : 'Экспорт: полные данные.', msgId, convMsgId);
            return;
        }
        const setting = CHAT_SWITCH_COMMAND.exec(text.trim());
        if (setting && (!originalReply || setting[2] === "0")) {
            if (originalReply) await messagesSend(peerId, CHAT_SWITCH_REPLY_ERROR, msgId, convMsgId);
            else {
                const key = setting[1].toLowerCase(), enabled = setting[2] === "1";
                setChatSetting(peerId, key, enabled);
                await messagesSend(peerId, chatSwitchText(enabled), msgId, convMsgId);
            }
            return;
        }
        const exportCommand = TREE_EXPORT_COMMAND.exec(text.trim());
        const bm = BELL_COMMAND.exec(text.trim());
        const flatCommand = /^\/(links|csv|xlsx)(?:@\S+)?$/i.exec(text.trim());
        const format = exportCommand?.[1].toLowerCase() ?? (bm ? 'bell'
            : flatCommand?.[1].toLowerCase() ?? (text.trim().toLowerCase() === 'связи' ? 'links' : null));
        const scopedCommand = isStart(text, payload) || format;
        let ged;
        const getGed = async () => ged === undefined ? (ged = await parseImport(peerId, 'parse_gedcom', text)) : ged;
        if (originalReply && (scopedCommand || anchorInput) && !await getGed()) {
            if (!resolved || resolved.d == null && format && format !== 'bell') {
                await messagesSend(peerId, REPLY_TARGET_ERROR, msgId, convMsgId);
                return;
            }
        }
        if (isStart(text, payload)) {
            // «/» ответом на триггер — фокус-сообщение с радиусом родни
            // (заголовок фокуса «2 Имя ГГГГ-ММ-ДД» — цифру радиуса снимаем)
            if (resolved) {
                const rec = resolved;
                if (rec) {
                    await sendFocus(peerId, rec.n + " " + rec.d, msgId, convMsgId, fromId, rec.dd, rec.dabt, rec, rec.cardRadius);
                    return;
                }
            }
            await messagesSend(peerId, helpText(getSettings(peerId), true, true), msgId, convMsgId, await peerKeyboard(peerId, fromId));
            return;
        }
        const t = text.trim().toLowerCase();
        const tm = t.match(/^\/trim([01])(?:@[a-z0-9_]+)?$/);
        if (tm) {
            const mode = Number(tm[1]);
            setChatSetting(peerId, "trim", !!mode);
            await messagesSend(peerId, "Импорт: " + (mode ? "инициалы, без мест и примечаний." : "полные данные."), msgId, convMsgId);
            return;
        }
        const fm = t.match(/^\/fynny([01])(?:@[a-z0-9_]+)?$/);
        if (fm) {
            const mode = Number(fm[1]);
            setChatSetting(peerId, "fynny", !!mode);
            await messagesSend(peerId, "Родство: " + (mode ? "цепочки." : "обычные названия."), msgId, convMsgId);
            return;
        }
        if (format) {
            const suffix = exportCommand?.[2] ?? bm?.[1];
            const requested = bm ? Number(suffix) || 1 : (!suffix && resolved?.cardRadius)
                || exportReplyRadius(suffix, replyMsg?.from_id < 0 ? replyMsg.text : null);
            return exportAction(format, resolved, requested);
        }
        function exportAction(format, hero, requested) {
            const radius = hero && !['links', 'csv', 'xlsx'].includes(format)
                ? (format === 'bell' || hero.fx ? requested
                    : normalizeFocusRadius(requested, focusDepth(linkPairs(peerId), focusSpousePairs(peerId), pkey(hero), requested), COMMAND_MAX_RADIUS)) : 1;
            return runVkExport(peerId, format, { hero, radius, msgId, convMsgId });
        }
        // /Иван — префиксный поиск по родословной росписи -+= (/-Пётр — только
        // мужчины глубины 0, /--Иван — глубины 1, /=… — женщины); "/ текст" —
        // подстрока. В reply — события родни героя, включая неточные даты.
        if (searchInput) return runSearch();
        async function runSearch() {
            const q = search;
            let parsed;
            try { parsed = parseSearchQuery(q); }
            catch (e) {
                await messagesSend(peerId, e.message, msgId, convMsgId);
                return;
            }
            const replySearch = !!originalReply;
            if (replySearch && (!resolved || !resolved.xref || resolved.n.includes("+"))) {
                await messagesSend(peerId, REPLY_TARGET_ERROR, msgId, convMsgId);
                return;
            }
            const plan = replySearch ? prepareReplySearch(parsed, getSettings(peerId).fynny) : null;
            const chain = plan?.chain ?? searchChain(parsed, false);
            const radius = plan?.radius ?? searchRadius(parsed, chain);
            if (plan?.error) {
                await messagesSend(peerId, plan.error, msgId, convMsgId);
                return;
            }
            if (replySearch) {
                const fullHead = searchProgressHead(radius, chain, parsed, plan.decomposition);
                const head = fullHead.length > 2500
                    ? searchProgressHead(radius, chain, parsed) + '\nПолное разложение — в файле.' : fullHead;
                if (head.length + NOT_FOR_GRAFT.length + 40 > 4000) {
                    await messagesSend(peerId, "Ошибка поискового запроса: слишком длинный заголовок", msgId, convMsgId);
                    return;
                }
                const sent = await messagesSend(peerId, head + "\n⏳", msgId, convMsgId);
                try {
                    const hits = await computeExport(peerId, 'focus_search', { heroKey: pkey(resolved), radius },
                        { weddings: weddingRows(peerId), query: parsed });
                    const found = hits.join("\n");
                    const prefix = head + "\n" + NOT_FOR_GRAFT;
                    if (fullHead !== head || (found && prefix.length + 1 + found.length >= 4000)) {
                        const inner = cutLines(found, 4000, prefix.length + 1 + "\n✂️⏳".length);
                        const body = prefix + (inner ? "\n" + inner : "");
                        const holdTxt = body + "\n✂️⏳", finalTxt = body + "\n✂️";
                        await vkApi("messages.edit", { peer_id: peerId, message_id: sent, message: holdTxt });
                        await holdAttach(peerId, "search", sent, holdTxt, finalTxt,
                            fileBaseOf(searchHead(q, hits.length)) + ".txt", "\uFEFF" + fullHead + '\n' + NOT_FOR_GRAFT + "\n" + (found || 'Ничего не найдено'),
                            null, head, msgId, convMsgId);
                    } else {
                        await vkApi("messages.edit", { peer_id: peerId, message_id: sent,
                            message: found ? prefix + "\n" + found : head + "\nНичего не найдено" });
                    }
                } catch (e) {
                    if (deps.isWorkerCancelled?.(e)) {
                        if (sent) await vkApi('messages.delete', { peer_id: peerId, message_ids: sent, delete_for_all: 1 }).catch(() => {});
                        throw e;
                    }
                    console.error("reply search:", e);
                    await vkApi("messages.edit", { peer_id: peerId, message_id: sent,
                        message: head + "\nНе удалось выполнить поиск" });
                }
                return;
            }
            let hits, hit, line;
            try {
                if (!originalReply && !/[\r\n\u2028\u2029]/.test(q)) {
                    const exactWedding = weddingSearchKey(q, parsed);
                    if (exactWedding) {
                        const rec = findWeddingSearch(weddingRows(peerId), exactWedding);
                        if (rec) {
                            await sendFocus(peerId, pkey(rec), msgId, convMsgId, fromId, rec.dd, rec.dabt, rec);
                            return;
                        }
                    }
                    ({ hits, hit, line } = await computeExport(peerId, 'flat_search', {}, { query: parsed, exact: true }));
                    if (hit && await sendExactSearchResult(peerId, hit, line, msgId, convMsgId, fromId)) return;
                    if (hit && !hits?.length) hits = await computeExport(peerId, 'flat_search', {}, parsed);
                } else hits = await computeExport(peerId, 'flat_search', {}, parsed);
            }
            catch (e) {
                if (deps.isWorkerCancelled?.(e)) throw e;
                console.error('flat search:', e.message);
                await messagesSend(peerId, 'Не удалось выполнить поиск. Попробуйте ещё раз.', msgId, convMsgId);
                return;
            }
            if (hits.length) {
                // ровно одно попадание, резолвящееся в персону, — фокус;
                // нерезолвимое (свадьба, заглушка, тёзки) —
                // списком/файлом как прежде
                if (hit == null && hits.length === 1) {
                    const key = flatHitKey(hits[0], personRows(peerId));
                    const rec = key ? recordOf(peerId, key) : null;
                    if (rec) {
                        await sendFocus(peerId, key, msgId, convMsgId, fromId, rec.dd, rec.dabt, rec);
                        console.log("flat search:", JSON.stringify(q), "-> фокус", key, "peer", peerId);
                        return;
                    }
                }
                console.log("результат готов:", hits.length, "строк");
                // частые имена (Андрей) длиннее лимита ВК — файлом, как /links
                // (ТГ: sendLong делает то же)
                const found = hits.join("\n");
                if (NOT_FOR_GRAFT.length + 1 + found.length > 4000) {
                    // заголовок + ✂️⏳, ВЕСЬ список — файлом асинхронно (upload
                    // долгий, ответ — сразу); файл правкой в то же сообщение
                    // (⏳ снят, ✂️ остаётся)
                    return sendSearchFile(q, hits.length, found);
                } else {
                    await messagesSend(peerId, NOT_FOR_GRAFT + "\n" + found, msgId, convMsgId);
                }
                return;
            }
            await messagesSend(peerId, "Ничего не найдено", msgId, convMsgId);
            return;
        }
        async function sendSearchFile(query, count, found) {
            const head = searchHead(query, count);
            const inner = cutLines(found, 4000, NOT_FOR_GRAFT.length + '\n\n✂️⏳'.length, false);
            const finalTxt = NOT_FOR_GRAFT + (inner ? '\n' + inner : '') + '\n✂️';
            const holdTxt = finalTxt + '⏳';
            const sent = await messagesSend(peerId, holdTxt, msgId, convMsgId);
            void holdAttach(peerId, 'search', sent, holdTxt, finalTxt,
                fileBaseOf(head) + '.txt', '\uFEFF' + withGraftMark(found), null, head, msgId, convMsgId);
        }
        // цитата для родословной росписи -+=: ветвь цитируемого срезана, роспись привита
        const replyHead = resolved;
        // сообщение-гедком → замена древа (до разбора триггеров); не пустой чат —
        // сначала автоматический резерв прежнего древа файлом
        const g = await getGed();
        if (g) {
            const st = gedStats(g);
            if (st.persons || st.links) {
                const r = await replaceImportedTree(peerId, g, false, { userId: fromId, msgId, convMsgId, apply });
                for (const part of splitText(r.head)) await messagesSend(peerId, part, msgId, convMsgId);
                return;
            }
            // гедком без персон с датами — молчим, дальше как триггеры
        }
        // родословная роспись -+=: строки с маркерами '-'/'=' (глубина), «+дата»/«+»
        // (свадьбы) и безмарковыми именами вторых половин — весь разбор одним
        // сообщением; в ответе сводка + ошибки построчно. В ответе на триггер —
        // резка-прививка: ветвь цитируемого срезана, роспись (герой = цитируемый,
        // ветвь целиком) привита; мимо цитаты — добавление merger'ем. (ТГ: handlers/message.js)
        const lines0 = String(text).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        if (lines0.some(l => /^[-+=]/.test(l))) {
            const tree = await parseImport(peerId, 'parse_flat', text);
            if (tree.persons.length || tree.errors.length) {
                // в ответе на триггер — ветвь цитируемого заменяется росписью
                let anchor = null;
                if (replyHead) {
                    const sh = resolved;
                    if (sh) anchor = sh.n + " " + sh.d;
                }
                if (anchor && deps.eventRows) {
                    const hits = conflicts.matches(deps.eventRows(peerId), anchor);
                    if (hits.length > 1) return listConflicts(hits);
                }
                const write = () => anchor ? cutAndGraft(peerId, anchor, tree) : applyTree(peerId, tree);
                const rep = apply ? apply(write) : write();
                const body = treeReport(rep);
                for (const part of splitText(body)) await messagesSend(peerId, part, msgId, convMsgId);
                console.log("tree:", rep.cut !== undefined ? "срезано " + rep.cut + ", " : "", rep.persons, "персон,", rep.fams, "семей,", rep.links, "детей,", rep.errors.length, "ошибок, peer", peerId);
                return;
            }
        }
        // поштучного ввода детей больше нет: ребёнок/ветвь добавляется родословной
        // росписью -+= в ответе на героя (cutAndGraft выше)
        const lines = String(text).split(/\s*\n+\s*/).filter(Boolean);
        if (source !== 'catch_up' && textGift && !lines.some(line => parseTrigger(line)) && await offerGift(true)) return;
        // точечная правка: одна строка без маркера в ответе на триггер (сообщение
        // пользователя) — ПОЛНАЯ замена записи цитируемого (пол не трогается,
        // ветвь и связи целы); якорь не персона — правки нет, обычный ввод
        // (ТГ-копия: tgcloud/handlers/message.js)
        if (lines.length === 1 && replyHead) {
            const parsed = parseTrigger(lines[0]);
            if (parsed && !parsed.error) {
                const sh = resolved;
                const anchor = sh ? sh.n + " " + sh.d : "";
                const write = () => editTrigger(peerId, anchor,
                    Object.assign({}, parsed.rec, parsed.tail ? { note: parsed.tail } : {}), sh);
                const ed = apply ? apply(write, Boolean) : write();
                if (ed) {
                    if (ed.error) {
                        await messagesSend(peerId, "💥 " + lines[0] + "\n" + ed.error, msgId, convMsgId);
                        return;
                    }
                    await sendJubileeMsg(peerId, ed.rec, parsed.note, msgId, convMsgId, fromId);
                    console.log("edit:", anchor, "->", ed.rec.n, ed.rec.d, "peer", peerId);
                    return;
                }
            }
        }
        function prepare(line) {
            const parsed = parseTrigger(line);
            if (!parsed) return;
            if (parsed.error) return { error: "💥 " + line + "\n" + parsed.error };
            if (deps.eventRows && parsed.rec.d) {
                const hits = conflicts.matches(deps.eventRows(peerId), pkey(parsed.rec));
                if (hits.length > 1) return { hits };
            }
            const rec = upsertPerson(peerId, parsed.rec) ?? parsed.rec;
            return { rec, note: parsed.note };
        }
        const prepared = apply ? apply(() => lines.map(prepare), rows => rows.some(row => row?.rec)) : null;
        for (const [index, line] of lines.entries()) {
            const result = prepared ? prepared[index] : prepare(line);
            if (!result) continue;
            if (result.error) { await messagesSend(peerId, result.error, msgId, convMsgId); continue; }
            if (result.hits) { await listConflicts(result.hits); continue; }
            await sendJubileeMsg(peerId, result.rec, result.note, msgId, convMsgId, fromId);
            console.log("record:", result.rec.n, result.rec.d, "peer", peerId);
        }
    }
};
