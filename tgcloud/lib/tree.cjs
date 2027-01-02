// tree.cjs — общий канон фокус-родни (чистая логика) для ВК и ТГ (план
// .kilo/plans/20261107-shared-modules-plan.md): ВК require-ит из lunarreturns.js, ТГ импортирует
// tgcloud/lib/bot.js → './tree.cjs'; правки — только здесь, копий больше нет.
// С A3 — ещё списки: focusListText (формат+сортировка фокуса) и eventListText
// (формат/фильтр/круговой MM-DD порядок колокольчика); строки выборки БД
// остаются в адаптерах ботов (план .kilo/plans/20261108-canon-pure-a3-plan.md).
const { kinLabel, createKinLabels } = require('./kinship.cjs');
const { eventDate } = require('./text.cjs');
const { newStyleDate } = require('./religion.cjs');

const COMMAND_MAX_RADIUS = 9;

function normalizeFocusRadius(radius, depth, maxRadius = 5) {
    return Math.min(maxRadius, Math.max(1, Number(radius) || 1), Math.max(1, depth));
}

function focusListMessage(head, body) {
    // flat.cjs also imports tree helpers; defer access until initialization ends.
    const { cutLines } = require('./flat.cjs');
    const header = cutLines(head, 4000, 0, false);
    if (header !== head) return header;
    const shown = cutLines(body, 4000, head.length + 1, false);
    return head + (shown ? "\n" + shown : "");
}

function focusDepth(pairs, spousePairs, key, maxRadius = 5, check) {
    let m = 0;
    for (const d of focusGraphDist(pairs, spousePairs, key, maxRadius, check).values())
        if (d > m) { m = d; if (m >= maxRadius) return maxRadius; }
    return m;
}

// множество родни персоны key в радиусе radius — «ромб»: узел включён, если
// есть путь от key с ≤ radius шагами «вверх» (к родителям) И ≤ radius шагами
// «вниз» (к детям); пары родитель-ребёнок держатся вместе в пределах окна
// (сиблинги — u1d1, племянники — u1d2 с радиуса 2, троюродные — с 4).
// Супруги доклеиваются отдельно (focusWithSpouses). pairs — [[parent, child]].
// Each blood segment ascends first, then descends, never ascending again.
// Optional spousePairs starts a new segment after an explicit marriage.
function makeFocusWalk(pairs, spousePairs, check) {
    const kidsOf = new Map(), parentsOf = new Map();
    const spousesOf = new Map();
    for (const [a, b] of spousePairs) {
        if (!spousesOf.has(a)) spousesOf.set(a, []);
        if (!spousesOf.has(b)) spousesOf.set(b, []);
        spousesOf.get(a).push(b); spousesOf.get(b).push(a);
    }
    for (const [p, c] of pairs) {
        if (!kidsOf.has(p)) kidsOf.set(p, []);
        kidsOf.get(p).push(c);
        if (!parentsOf.has(c)) parentsOf.set(c, []);
        parentsOf.get(c).push(p);
    }
    return (key, radius) => walkFocus(kidsOf, parentsOf, spousesOf, key, radius, check);
}

function focusKeys(pairs, key, radius, spousePairs = [], check) {
    return makeFocusWalk(pairs, spousePairs, check)(key, radius);
}

function unlimitedFocusKeys(pairs, spouses, roots) {
    const parents = new Map(), children = new Map();
    const add = (map, key, value) => {
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(value);
    };
    for (const [p, c] of pairs) {
        add(parents, c, p);
        add(children, p, c);
    }
    const blood = new Set(roots);
    // Set iteration visits newly added entries, so each pass also handles cycles.
    for (const key of blood) for (const parent of parents.get(key) ?? []) blood.add(parent);
    for (const key of blood) for (const child of children.get(key) ?? []) blood.add(child);
    const selected = new Set(blood);
    for (const [a, b] of spouses) {
        if (blood.has(a)) selected.add(b);
        if (blood.has(b)) selected.add(a);
    }
    return [...selected];
}

function unlimitedGedcomSelection(people, families, children, heroXref, family = false) {
    const byId = new Map(people.map(p => [p.xref, p]));
    const target = family && families.find(f => f.xref === heroXref);
    const roots = (family ? [target?.husb, target?.wife] : [heroXref]).filter(x => byId.has(x));
    if (!roots.length) return null;
    const links = [], spouses = [], parents = new Map();
    for (const { xref, husb, wife } of families) {
        const pair = [husb, wife].filter(x => byId.has(x));
        parents.set(xref, pair);
        if (pair.length === 2 && husb !== wife) spouses.push(pair);
    }
    for (const { fam, indi } of children) if (byId.has(indi))
        for (const parent of parents.get(fam) ?? []) links.push([parent, indi]);
    return { xrefs: unlimitedFocusKeys(links, spouses, roots),
        heroXref: roots.find(x => (byId.get(x).birtD ?? byId.get(x).birt_d) != null) ?? roots[0] };
}

function walkFocus(kidsOf, parentsOf, spousesOf, key, radius, check) {
    // обход состояний (узел, вверх, вниз); на узле — недоминируемые вектора
    const best = new Map([[key, [[0, 0, 0]]]]);
    const dominated = (arr, u, d, s) => arr.some(v => v[0] <= u && v[1] <= d && v[2] <= s);
    const queue = [[key, 0, 0, 0]];
    while (queue.length) {
        check?.();
        const [k, u, d, s] = queue.pop();
        const step = (adj, nu, nd, ns = s) => {
            if (nu > radius || nd > radius) return;
            // Цепочный ромб: боковая родня (u,d ≥ 1) — по числу слов цепочки
            // (u+d−1 ≤ radius); 5-й радиус — обычный (слова ≤ 5),
            // «показать всех» снято (PDF был слишком велик и долог)
            if (nu && nd && nu + nd - 1 > radius) return;
            // PDF-only optional marriage traversal. Keep the cheap blood
            // lower bound; labels, not graph distances, decide membership.
            if (ns && nu + nd - (nu && nd ? 1 : 0) + ns > radius) return;
            for (const x of (adj.get(k) || [])) {
                let arr = best.get(x);
                if (!arr) best.set(x, arr = []);
                if (dominated(arr, nu, nd, ns)) continue;
                for (let i = arr.length - 1; i >= 0; i--)
                    if (nu <= arr[i][0] && nd <= arr[i][1] && ns <= arr[i][2]) arr.splice(i, 1);
                arr.push([nu, nd, ns]);
                queue.push([x, nu, nd, ns]);
            }
        };
        if (!d) step(parentsOf, u + 1, d);
        step(kidsOf, u, d + 1);
        // Each marriage starts a new blood segment. Each segment retains
        // u+d-1 (e.g. brother of a spouse of a brother costs 1+1+1).
        step(spousesOf, 0, 0, s + u + d - (u && d ? 1 : 0) + 1);
    }
    return [...best.keys()];
}

function prepareFocusList(pairs, spousePairs, sexOf, check, label = createKinLabels(pairs, spousePairs, sexOf, check)) {
    const spouses = new Map(), keys = makeFocusWalk(pairs, [], check);
    for (const [i, pair] of spousePairs.entries()) for (const k of new Set(pair)) {
        if (!spouses.has(k)) spouses.set(k, []);
        spouses.get(k).push(i);
    }
    return { spouses, keys, label };
}

// уровневая достижимость «жизненного» радиуса: фазовый BFS —
// кровь (родитель↔ребёнок) 1, брак 1, полнокровные сиблинги 1 (см. ниже);
// полукровная родня сама выходит на 2 (вверх+вниз), сводные — на 3
// (вверх+брак+вниз). Супермножество ярлыков: каждое слово fynny-цепочки
// покрывает ≥1 ребро (сиблинговое слово — ровно ребро полнокровным).
// Возвращает Map ключ → дистанция (узлы дальше radius не включаются)
// В кровном сегменте подъём разрешён только до первого спуска/сиблинга;
// явный брак начинает новый сегмент. Общий ребёнок не заменяет брак.
function focusGraphDist(pairs, spousePairs, key, radius, check) {
    const parentsOf = new Map(), kidsOf = new Map(), spousesOf = new Map(), siblingsOf = new Map();
    const put = (map, a, b) => { if (!map.has(a)) map.set(a, []); map.get(a).push(b); };
    for (const [p, c] of pairs) {
        put(kidsOf, p, c); put(parentsOf, c, p);
    }
    for (const [a, b] of spousePairs) { put(spousesOf, a, b); put(spousesOf, b, a); }
    // сиблинговое ребро — только полнокровным: дети одной родительской пары
    // (полукровные без ребра идут вверх+вниз = 2, сводные — через брак = 3);
    // Keep clique distances and order without materializing quadratic edges.
    const groups = new Map(); // «родитель1|родитель2» → дети
    for (const [c, ps] of parentsOf) {
        if (ps.length === 2) {
            const g = ps.slice().sort().join("|");
            if (!groups.has(g)) groups.set(g, []);
            const members = groups.get(g);
            members.push(c);
            siblingsOf.set(c, members);
        }
    }
    const expanded = new Map();
    const dist = new Map([[key, 0]]);
    // The same person reached during descent cannot veto an ascending state.
    const seen = [new Set([key]), new Set()];
    const queue = [[key, 0, 0]];
    for (let qi = 0; qi < queue.length; qi++) {
        if (!(qi % 256)) check?.();
        const [k, d, down] = queue[qi];
        if (d >= radius) continue;
        const step = (members, phase, except) => {
            if (!members) return;
            for (const [i, x] of members.entries()) {
                if (!(i % 256)) check?.();
                if (x === except) continue;
                if (seen[phase].has(x)) continue;
                seen[phase].add(x);
                if (!dist.has(x)) dist.set(x, d + 1);
                queue.push([x, d + 1, phase]);
            }
        };
        if (!down) {
            step(parentsOf.get(k), 0);
            const siblings = siblingsOf.get(k);
            if (siblings) {
                // After the first expansion, only its source can still lack a down state.
                if (expanded.has(siblings)) step([expanded.get(siblings)], 1, k);
                else { expanded.set(siblings, k); step(siblings, 1, k); }
            }
        }
        step(kidsOf.get(k), 1);
        step(spousesOf.get(k), 0);
    }
    return dist;
}

// ключи уровневого радиуса: дистанция ≤ radius (см. focusGraphDist)
function focusGraphKeys(pairs, spousePairs, key, radius) {
    return [...focusGraphDist(pairs, spousePairs, key, radius).keys()];
}

// входит ли событие-пара «Имя1+Имя2 ДАТА» в фокус: оба имени среди персон множества
function focusHasPair(name, keys) {
    if (!name.includes("+")) return false;
    const names = new Set(keys.map(k => k.slice(0, -11)));
    return name.split("+").every(n => names.has(n));
}

// дополнить множество супругами (для связности фрагмента): spousePairs —
// [[ключ, ключ], …] — пары семей с 2 родителями и свадеб «Имя+Имя»;
// супруг добавляется, только если его половина уже в множестве
function focusWithSpouses(keys, spousePairs) {
    const set = new Set(keys);
    for (const [a, b] of spousePairs) {
        if (set.has(a) && !set.has(b)) set.add(b);
        else if (set.has(b) && !set.has(a)) set.add(a);
    }
    return [...set];
}

// Ключи списка: граф даёт кандидатов, окончательный радиус всегда измеряется
// цепочкой реальных шагов, независимо от режима отображения fynny.
// core — уровневый BFS по объединённому графу
// при levels («жизненный» радиус: кровь 1, брак 1, полнокровный сиблинг 1;
// уровни = числам слов ярлыка: «отец жены» и «брат жены» — 2️⃣), либо
// кровный ромб для экспорта 🧬/PDF (оба режима обходят только кровь);
// далее супруги доклеиваются без продолжения в другие браки;
// каждый кандидат остаётся, только если его ярлык-цепочка влезает в радиус
// (супруг героя «муж/жена» — всегда; «жена брата» — с 2️⃣…);
// 5-й радиус — обычный, как остальные (слова ≤ 5; «показать всех» снято).
// Дословная копия — tgcloud/lib/bot.js.
function focusListKeys(pairs, spousePairs, key, radius, sexOf, levels, check, prepared) {
    const core = new Set(levels
        ? focusGraphKeys(pairs, [], key, radius)
        : prepared ? prepared.keys(key, radius) : focusKeys(pairs, key, radius, undefined, check));
    const spouseRows = prepared ? [...new Set([...core].flatMap(k => prepared.spouses.get(k) ?? []))].sort((a, b) => a - b).map(i => spousePairs[i]) : spousePairs;
    const keys = [...new Set([
        ...core,
        ...spouseRows.flatMap(([a, b]) => [
            ...(core.has(a) ? [b] : []), ...(core.has(b) ? [a] : []),
        ]),
    ])];
    // Все кандидаты, кроме героя: цепочка непуста и влезает в радиус.
    // бюджет браковых шагов kinLabel = radius (цепочки длиннее радиуса
    // всё равно отфильтруются); пустой ярлык — исключён (не «1 слово»)
    const label = prepared?.label ?? createKinLabels(pairs, spousePairs, sexOf, check);
    return keys.filter(s => s === key || (l => l && l.trim().split(/\s+/).length <= radius)(label(key, s, radius, true)));
}

// список событий по множеству фокуса с ярлыками родства (kinLabel):
// «Имя Д [Д(смерти)] [ЧЧ:ММ] родство»; items — записи {n, d, h, m, dd};
// params — (items, keys, key, pairs, spousePairs, sexOf, byFullDate, mmddToday, depth);
// byFullDate=false — круговой порядок «от сегодня» (как religiousYear),
// true — все по полной дате ГГГГ-ММ-ДД (подтверждение удаления);
// depth — бюджет браковых шагов kinLabel (= радиус списка, дефолт 2)
function eventSortKey(byFullDate, mmddToday) {
    const fullKey = r => newStyleDate(r.d) + " " + (r.h !== undefined ? String(r.h).padStart(2, "0") + String(r.m ?? 0).padStart(2, "0") : "");
    const cum = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
    const dayIdx = d => cum[Number(d.slice(5, 7)) - 1] + Number(d.slice(8)) - 1;
    const nowIdx = mmddToday ? cum[Number(mmddToday.slice(0, 2)) - 1] + Number(mmddToday.slice(3)) - 1 : 0;
    return byFullDate ? fullKey : r => String((dayIdx(newStyleDate(r.d)) - nowIdx + 365) % 365).padStart(3, "0") + " " + fullKey(r);
}

function sortEvents(rows, byFullDate, mmddToday) {
    const key = eventSortKey(byFullDate, mmddToday);
    return rows.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
}

// Only the anniversary date matters; uncertain death/divorce does not hide it.
function isExactEvent(row) {
    return !!row.d && !row.abt && !row.mabt;
}

function isAnniversary(row, mmdd) {
    return isExactEvent(row) && newStyleDate(row.d).slice(5, 10) === mmdd;
}

function eventRows(rows, byFullDate) {
    return byFullDate ? rows : rows.filter(isExactEvent);
}

function focusListFormat(keys, key, pairs, spousePairs, sexOf, depth, chain, rowKey) {
    const set = new Set(keys);
    const names = rowKey ? null : new Set([...set].map(k => k.slice(0, -11)));
    const contains = r => rowKey ? (r.members?.every(x => set.has(x)) ?? set.has(rowKey(r)))
        : set.has(r.n + " " + r.d) || (r.n.includes("+") && r.n.split("+").every(n => names.has(n)));
    const render = r => r.n + " " + eventDate(r.d, r.abt || r.mabt || 0)
            + (r.dd ? " " + eventDate(r.dd, r.dabt || 0) : "")
            + (r.h !== undefined ? " " + String(r.h).padStart(2, "0") + ":" + String(r.m).padStart(2, "0") : "")
            + (() => {
                const to = rowKey ? rowKey(r) : r.n + " " + r.d;
                const l = to == null ? "" : kinLabel(pairs, spousePairs, sexOf, key, to, depth, chain);
                return l ? " " + l : "";
            })();
    return { contains, render };
}

function focusListText(items, keys, key, pairs, spousePairs, sexOf, byFullDate = false, mmddToday = "", depth = 2, chain, rowKey) {
    const { contains, render } = focusListFormat(keys, key, pairs, spousePairs, sexOf, depth, chain, rowKey);
    return sortEvents(eventRows(items, byFullDate).filter(contains), byFullDate, mmddToday).map(render).join("\n");
}

function focusEventPrefix(keys, key, pairs, spouses, sexOf, mmdd, depth, chain, budget, rowKey) {
    const { contains, render } = focusListFormat(keys, key, pairs, spouses, sexOf, depth, chain, rowKey);
    const prefix = eventListPrefix(mmdd, Math.max(0, budget), render);
    return Object.assign(prefix, { contains });
}

// A weight of one denotes the chain alphabet; larger weights are short labels.
function searchWordDepth(word) {
    if (/^(?:сын|сына|дочь|дочери|дочка|дочки|отец|отца|мать|матери|брат|брата|сестра|сестры|муж|мужа|жена|жены|супруг|супруга|супруги|родитель|родителя|ребенок|ребенка|сиблинг|сиблинга)$/.test(word)) return 1;
    if (/^прародител[ья]$/.test(word)) return 2;
    const [, pra, count, base] = word.match(/^(?:(пра)(\d*))?(.+)$/);
    let depth = /^(?:дядя|дяди|тетя|тети|племянник|племянника|племянница|племянницы|дед|деда|дедушка|дедушки|бабушка|бабушки|внук|внука|внучка|внучки)$/.test(base) ? 2
        // Short labels also cover half-sibling paths, one step longer.
        : /^(?:внучатый|внучатая|внучатого|внучатой)$/.test(base) ? 2
        : /^(?:двоюродный|двоюродная|двоюродного|двоюродной)$/.test(base) ? 2
        : /^(?:троюродный|троюродная|троюродного|троюродной)$/.test(base) ? 4
        : /^(?:четвероюродный|четвероюродная|четвероюродного|четвероюродной)$/.test(base) ? 6 : 0;
    if (depth && pra) depth += count ? Number(count) : 1;
    return depth;
}

function searchWords(query) {
    return String(query).toLowerCase().replace(/ё/g, "е").match(/[\p{L}\p{N}_]+/gu) || [];
}

function searchConditions(query) {
    const { parseSearchQuery } = require('./flat.cjs');
    return parseSearchQuery(query);
}

function searchChain(query, chain = false) {
    const depths = searchConditions(query).conditions.flatMap(c => searchWords(c.needle)).map(searchWordDepth);
    if (depths.some(d => d > 1)) return false;
    return depths.length && depths.every(d => d === 1) ? true : !!chain;
}

function searchProgressHead(radius, chain, query, decomposition) {
    const parsed = searchConditions(query);
    const last = parsed.conditions.at(-1);
    const lastLine = parsed.postfix?.lastLine ?? last.endLine ?? last.line;
    const lines = parsed.lines.slice(0, lastLine);
    lines[lastLine - 1] = lines[lastLine - 1].split('#', 1)[0] + "#" + radius + " /fynny" + Number(!!chain);
    return lines.join("\n") + (decomposition ? '\n\n' + decomposition : '');
}

// Only reject known contradictions, never unknown names or partial words.
function searchKinshipPossible(query, chain = searchChain(query)) {
    return searchConditions(query).conditions.every(c => searchKinshipWordsPossible(c.needle, chain));
}

function searchKinshipWordsPossible(query, chain) {
    const words = searchWords(query);
    if (!words.length || !words.every(w => searchWordDepth(w))) return true;
    const female = /^(?:мать|матери|дочь|дочери|дочка|дочки|сестра|сестры|жена|жены|тетя|тети|племянница|племянницы|(?:пра\d*)?бабушк[аи]|(?:пра\d*)?внучк[аи])$/;
    const male = /^(?:отец|отца|сын|сына|брат|брата|муж|мужа|дядя|дяди|племянник|племянника|(?:пра\d*)?дед(?:а|ушка|ушки)?|(?:пра\d*)?внук(?:а)?)$/;
    const ancestor = /^(?:отец|отца|мать|матери|родитель|родителя|прародитель|прародителя|(?:пра\d*)?дед(?:а|ушка|ушки)?|(?:пра\d*)?бабушк[аи])$/;
    const descendant = /^(?:сын|сына|дочь|дочери|дочка|дочки|ребенок|ребенка|(?:пра\d*)?внук(?:а)?|(?:пра\d*)?внучк[аи])$/;
    for (let i = 0; i + 1 < words.length; i++) {
        const a = words[i];
        let j = i + 1;
        while (j + 1 < words.length && /родн|внучат/.test(words[j])) j++;
        const b = words[j];
        if (/^(?:жена|жены)$/.test(a) && female.test(b)) return false;
        if (/^(?:муж|мужа)$/.test(a) && male.test(b)) return false;
        if (!chain && ((ancestor.test(a) && ancestor.test(b))
            || (descendant.test(a) && descendant.test(b))
            || (/^племянни(?:к|ка|ца|цы)$/.test(a) && ancestor.test(b)))) return false;
    }
    return true;
}

// Infer without traversing the tree; an explicit comment overrides the heuristic.
function searchRadius(query, chain = false) {
    const parsed = searchConditions(query);
    if (parsed.radii.length) return Math.max(...parsed.radii);
    chain = searchChain(query, chain);
    const radius = Math.max(1, ...parsed.conditions.map(c => {
        const words = searchWords(c.needle);
        let depth = words.reduce((sum, word) => {
            const weight = searchWordDepth(word);
            return sum + (chain && weight !== 1 ? 0 : weight);
        }, 0);
        // A cousin grandparent is a sibling of an ancestor, not an extra cousin branch.
        if (!chain) for (let i = 0; i + 1 < words.length; i++) {
            if (/^двоюрод(?:ный|ная|ного|ной)$/.test(words[i])
                && /^(?:пра\d*)?(?:дед|деда|дедушка|дедушки|бабушка|бабушки)$/.test(words[i + 1])) depth--;
        }
        // A degree adjective alone still implies a sibling: "двоюродный [брат]".
        return depth + (!chain && /^(?:двоюрод|троюрод|четвероюрод)(?:ный|ная|ного|ной)$/.test(words.at(-1) || "") ? 1 : 0);
    }));
    return normalizeFocusRadius(radius, 5);
}

function prepareReplySearch(query, chatChain = false) {
    const { compileKinship, kinshipFragment } = require('./search-kinship.cjs');
    const parsed = searchConditions(query);
    const chain = searchChain(parsed, chatChain);
    const compiled = parsed.conditions.map(c => c.sub && !c.mark && c.needle
        ? compileKinship(c.needle, !!c.endLine) : null);
    const expand = compiled.some((p, i) => p?.known && (p.neutral
        || !searchKinshipWordsPossible(parsed.conditions[i].needle, chain)));
    if (!expand) return { query: parsed, chain, radius: searchRadius(parsed, chain),
        decomposition: '',
        error: parsed.conditions.every(c => !c.sub || searchKinshipWordsPossible(c.needle, chain))
            ? null : 'Нет такой родственной связи' };
    const previews = [];
    let error = null;
    const conditions = parsed.conditions.map((c, i) => {
        const p = compiled[i];
        if (p?.known) {
            previews.push('Строка ' + c.line + ': ' + c.needle + '\n'
                + (p.preview.length ? p.preview.join('\n') : p.parsed.join(' → '))
                + (p.previewTruncated ? '\n(варианты сокращены)' : ''));
            if (!p.valid) error ||= 'Нет такой родственной связи: строка ' + c.line + ': ' + c.needle
                + (p.error ? '\n' + p.error : '');
            return { ...c, test: p.test };
        }
        previews.push('Строка ' + c.line + ': ' + c.raw + '\n(без преобразования)');
        if (c.sub && kinshipFragment(c.needle))
            error ||= 'Не удалось разобрать родственную связь: строка ' + c.line + ': ' + c.needle;
        return c;
    });
    const radius = parsed.radii.length ? Math.max(...parsed.radii)
        : normalizeFocusRadius(Math.max(1, ...compiled.map((p, i) => p?.known && p.valid
            ? p.depth : searchRadius({ ...parsed, conditions: [parsed.conditions[i]], radii: [] }, true))), 5);
    if (error) {
        const detail = previews.join('\n');
        error += detail ? '\nРазобрано:\n' + (detail.length > 2500 ? detail.slice(0, 2500) + '\n(разбор сокращён)' : detail) : '';
        if (error.length > 3500) error = error.slice(0, 3450) + '\n(разбор сокращён)';
    }
    let detail = '';
    try { detail = parsed.conditions.map((c, i) => {
        const p = compiled[i];
        if (!p?.valid) return c.endLine ? c.raw + '\n' + parsed.lines[c.endLine - 1] : c.raw;
        return p.allVariants().map((variant, j) => (c.op === null ? '' : c.op === '!' ? '!' : j ? '|' : c.op) + ' ' + variant
            + (c.endLine ? '\n$' : '')).join('\n');
    }).filter(Boolean).join('\n\n'); }
    catch (e) { error ||= e.message; }
    const decomposition = detail && (parsed.postfix || (parsed.conditions.length > 1 && parsed.conditions.some(c => c.endLine)))
        ? 'Разложение по условиям (варианты внутри блока):\n' + detail : detail;
    return { query: { ...parsed, conditions, expanded: true }, chain: true, radius, error, decomposition };
}

// Search the complete selected-radius list, not a truncated bell message.
function focusSearch(persons, weddings, pairs, spousePairs, key, query, chain, radius = searchRadius(query, chain)) {
    const { flatSearch } = require('./flat.cjs');
    if (!query?.expanded) chain = searchChain(query, chain);
    const sexMap = new Map(persons.map(r => [r.n + " " + r.d, r.sex ?? null]));
    const sexOf = k => sexMap.get(k) ?? null;
    const keys = focusListKeys(pairs, spousePairs, key, radius, sexOf, true);
    const list = focusListText([...persons, ...weddings], keys, key,
        pairs, spousePairs, sexOf, true, "", radius, chain);
    return flatSearch(list, query, true);
}

// список колокольчика «Имя ГГГГ-ММ-ДД[ ГГГГ-ММ-ДД смерти][ ЧЧ:ММ]»;
// "" — событий нет; rows — готовые записи персон и свадеб (выборка БД —
// в адаптерах ботов). byFullDate=false — круговой порядок «от сегодня»
// (как religiousYear): ММ-ДД сегодня первым, события прошлой части года —
// в конце; примерные основные даты (abt/mabt) — мимо оповещений;
// true — все события по полной дате ГГГГ-ММ-ДД (подтверждение удаления),
// примерные остаются. Текущая дата — явно (mmddNow «ММ-ДД»), без
// чтения времени внутри
function eventListLine(r) {
    return r.n + " " + eventDate(r.d, r.abt || r.mabt || 0)
            + (r.dd !== undefined ? " " + eventDate(r.dd, r.dabt || 0) : "")
            + (r.h !== undefined ? " " + String(r.h).padStart(2, "0") + ":" + String(r.m).padStart(2, "0") : "");
}

function eventListText(rows, byFullDate = false, mmddNow = "") {
    return sortEvents(eventRows(rows, byFullDate), byFullDate, mmddNow).map(eventListLine).join("\n");
}

function eventListPrefix(mmdd, budget = 4000, render = eventListLine) {
    const keyOf = eventSortKey(false, mmdd), prefix = [];
    let length = 0;
    return {
        add(event) {
            if (!isExactEvent(event)) return;
            const key = keyOf(event);
            if (length > budget && key >= prefix.at(-1).key) return;
            const text = render(event).slice(0, budget + 1);
            let low = 0, high = prefix.length;
            // Preserve the stable order of ties and the first line that cannot fit.
            while (low < high) {
                const mid = (low + high) >>> 1;
                if (prefix[mid].key <= key) low = mid + 1;
                else high = mid;
            }
            prefix.splice(low, 0, { key, text });
            length += text.length + 1;
            while (length - prefix.at(-1).text.length - 1 > budget) length -= prefix.pop().text.length + 1;
        },
        get size() { return prefix.length; },
        text: () => prefix.map(row => row.text).join('\n'),
    };
}

// GEDCOM 5.5.1 по чату — выгрузка древа: INDI из персон (плюс заглушки-
// супруги без даты — без BIRT), FAM из семей (усекаются до выбранных
// персон; каждая запись семьи сохраняется отдельно).
// keys — необязательный набор персон: фрагмент только по ним (для
// сообщений-связей)
// семьи в поколениях: семьи родителей раньше семей детей — канонический
// порядок строк семей в росписи (.ged.txt) и нумерации FAM в .ged независимо
// от порядка вставки: номер семьи детей бывает меньше номера семьи родителей
// (upload/GK.ged), и тогда визит-порядок корней в flatTreeText работает лишь
// как страховка. Связь: семья g, где половина f — ребёнок, идёт перед f;
// сторонние семьи и циклы — в прежнем порядке (стабильно).
function famsByGenerations(fams, halvesOf, kidsOf, check) {
    const familiesOfChild = new Map();
    for (const f of fams) for (const child of kidsOf(f)) {
        if (!familiesOfChild.has(child)) familiesOfChild.set(child, new Set());
        familiesOfChild.get(child).add(f);
    }
    const parents = new Map(fams.map(f => {
        check?.();
        const dependencies = new Set();
        for (const half of halvesOf(f)) for (const parent of familiesOfChild.get(half) ?? []) {
            if (parent !== f) dependencies.add(parent);
        }
        return [f, [...dependencies]];
    }));
    const done = new Set(), out = [];
    while (out.length < fams.length) {
        check?.();
        let step = false;
        for (const f of fams)
            if (!done.has(f) && parents.get(f).every(g => done.has(g))) {
                done.add(f); out.push(f); step = true;
            }
        if (!step) break;
    }
    for (const f of fams) if (!done.has(f)) out.push(f);
    return out;
}

// Resolve textual family aliases without ever claiming a different couple's row.
// Collisions use deterministic database xrefs, so the same input can be reapplied.
function familyXref(rows, mx, fx, alias, date, used) {
    const same = f => (f.husb ?? null) === mx && (f.wife ?? null) === fx;
    const safe = x => String(x).replace(/#/g, "№");
    if (alias) {
        const direct = rows.find(f => f.xref === alias) || rows.find(f => safe(f.xref) === alias);
        if (direct && same(direct) && !used.has(direct.xref)) return direct.xref;
        if (!direct) return alias;
        for (let n = 2; ; n++) {
            const x = alias + "_" + n, f = rows.find(f => safe(f.xref) === x);
            if (!f || (same(f) && (f.marrD ?? null) === (date ?? null) && !used.has(f.xref))) return f ? f.xref : x;
        }
    }
    const f = rows.find(f => same(f) && (f.marrD ?? null) === (date ?? null) && !used.has(f.xref));
    return f ? f.xref : null;
}

// ——— общий канон: экспорт (shorthand-идентификаторы под cjs-module-lexer)
function gedcomBacklinks(fams, adoptedOf) {
    const personLinks = new Map(), stubLinks = new Map();
    const addLink = (links, xref, ...lines) => {
        if (!links.has(xref)) links.set(xref, []);
        links.get(xref).push(...lines);
    };
    for (const f of fams) {
        const ref = '@' + f.xref + '@';
        for (const x of new Set(f.chd.map(c => c.x))) {
            addLink(personLinks, x, '1 FAMC ' + ref);
            if (adoptedOf.get(x) === f.xref) addLink(personLinks, x, '1 ADOP', '2 FAMC ' + ref);
        }
        for (const x of new Set(f.par.map(p => p.x))) addLink(personLinks, x, '1 FAMS ' + ref);
        for (const x of new Set(f.stubs.map(s => s.xref))) addLink(stubLinks, x, '1 FAMS ' + ref);
        for (const x of new Set(f.kstubs.map(s => s.xref))) addLink(stubLinks, x, '1 FAMC ' + ref);
    }
    return { personLinks, stubLinks };
}

module.exports = { COMMAND_MAX_RADIUS, isExactEvent, isAnniversary, normalizeFocusRadius, focusListMessage, familyXref, focusDepth, focusKeys, unlimitedFocusKeys, unlimitedGedcomSelection, focusGraphDist, focusGraphKeys, focusHasPair, focusWithSpouses, focusListKeys, prepareFocusList, focusListText, focusEventPrefix, prepareReplySearch, searchKinshipPossible, searchProgressHead, searchChain, searchRadius, focusSearch, eventListText, eventListPrefix, famsByGenerations, gedcomBacklinks };
