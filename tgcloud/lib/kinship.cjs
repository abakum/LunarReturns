// kinship.cjs — ярлыки родства «кто цитируемому кто»: мать, сын, внучка,
// двоюродный брат, жена внука, муж дочки… Чистый модуль без зависимостей;
// **канон обоих ботов** (план: .kilo/plans/20261107-shared-modules-plan.md):
// его требует ВК-бот (lunarreturns.js, в т.ч. копия в /var/lib/lunarreturns)
// и импортирует ТГ-копия через ESM-шим kinship.js. Правки — только здесь;
// дословных копий больше нет. Контракт — dev/sync-check.mjs (раздел kinLabel).
//
// pairs — [[родитель, ребёнок], …]; spousePairs — [[ключ, ключ], …];
// sexOf(key) → 'M' | 'F' | null. Возвращает ярлык или «» (без ярлыка —
// родство не прослеживается по крови/браку либо совсем вне таблицы степеней;
// где короткого слова нет — составной ярлык: «двоюродная сестра бабушки»,
// «троюродный брат отца», «двоюродный внучатый племянник»). Родство через
// супруга в обе стороны: «жена внука», «муж дочки» (кровь цитируемого —
// у партнёра) и «отец жены», «племянник мужа», «отец жены внука» (кровь —
// у партнёра, ярлык партнёра к цитируемому — по браку, не глубже двух
// браковых шагов — иначе «муж жены мужа…» зациклится).
//
// fynny = 1 — ярлыки-цепочки по реальному древу: каждое слово — один реальный
// шаг к конкретной персоне («отец отца» вместо «дедушка», «сын сестры» вместо
// «племянник», «сын сестры отца» вместо «двоюродный брат»); никаких
// обобщающих слов (дядя, тётя, дед, внук…). Первое слово — в именительном
// падеже (оно про to), остальные — родительном; при неизвестном поле —
// нейтральные «родитель/ребёнок/сиблинг». Радиус всегда ограничивает длину
// цепочки независимо от fynny; переключатель меняет только отображение.

const fynny = 0;

// depth — «бюджет браковых шагов»: каждый переход через супруга (ярлык
// партнёра по браку или «to — родня X, X — супруг») съедает 1; дефолт 2 =
// прежнее поведение (не глубже двух браковых шагов — иначе «муж жены
// мужа…» зациклится); радиусная фильтрация зовёт с budget = radius —
// любой ярлык ≤ radius слов строится ≤ radius браковыми шагами, а цепочки
// длиннее radius всё равно отфильтруются. Перебор кандидатов разматывается
// мемо-кэшем (to, depth) — без него комбинаторика супругов взрывается
// chain=true принудительно строит цепочку для измерения радиуса.
function kinLabel(pairs, spousePairs, sexOf, from, to, depth = 2, chain = fynny, check) {
    return labeler(pairs, spousePairs, sexOf, from, chain, check)(to, depth);
}

function kinGraph(pairs, check) {
    check?.();
    const kidsOf = new Map(), parentsOf = new Map(), ancestors = new Map();
    for (const [p, c] of pairs) {
        if (!kidsOf.has(p)) kidsOf.set(p, []);
        kidsOf.get(p).push(c);
        if (!parentsOf.has(c)) parentsOf.set(c, []);
        parentsOf.get(c).push(p);
    }
    const up = start => {
        if (ancestors.has(start)) return ancestors.get(start);
        const result = new Map([[start, 0]]);
        let frontier = [start];
        for (let depth = 1; frontier.length; depth++) {
            check?.();
            const next = [];
            for (const k of frontier) for (const p of parentsOf.get(k) || []) if (!result.has(p)) {
                result.set(p, depth);
                next.push(p);
            }
            frontier = next;
        }
        if (ancestors.size >= 256) ancestors.delete(ancestors.keys().next().value);
        ancestors.set(start, result);
        return result;
    };
    return { kidsOf, parentsOf, up };
}

function labeler(pairs, spousePairs, sexOf, from, chain, check, graph = kinGraph(pairs, check), indexedSpouses) {
    const memo = new Map();
    const label = (to, depth) => {
        if (from === to || depth < 0) return "";
        const key = to + "|" + depth;
        if (memo.has(key)) return memo.get(key);
        const r = calc(to, depth);
        memo.set(key, r);
        return r;
    };
    const calc = (to, depth) => {
        check?.();
        const blood = kinBlood(pairs, sexOf, from, to, check, graph);
        if (blood) return chain ? kinChain(pairs, sexOf, from, to, check, graph) : blood;
        let best = "";                                  // кратчайший из кандидатов
        const nwords = l => l.split(" ").length;
        const put = cand => { if (cand && (!best || nwords(cand) < nwords(best))) best = cand; };
        // кровь не прослеживается — супруги: «муж/жена + родство партнёра»
        // (жена внука, муж дочки…); у супруга цитируемого партнёр = from →
        // просто «муж»/«жена»; партнёр вне родни — без ярлыка; среди супругов
        // to выбираем кратчайший ярлык (несколько браков)
        for (const [x, y] of (indexedSpouses ? indexedSpouses.get(to) : spousePairs) || []) {
            const partner = x === to ? y : y === to ? x : null;
            if (partner === null) continue; // to — не супруг ни одной из пар
            if ((x === from && y === to) || (y === from && x === to)) {
                const s = sexOf ? sexOf(to) : null;
                return s === "M" ? "муж" : s === "F" ? "жена" : "супруг";
            }
            const l = chain ? label(partner, depth - 1)
                : kinBlood(pairs, sexOf, from, partner, check, graph);
            if (l) {
                const s = sexOf ? sexOf(to) : null;
                const who = s === "M" ? "муж" : s === "F" ? "жена" : "супруг";
                put(who + " " + genLabel(l));
            }
        }
        // «родство партнёра + супруг»: to — кровный родственник X (сиблинг,
        // ребёнок или родитель to), а X связан с цитируемым — часто через
        // брак: «отец жены», «племянник мужа», «отец жены внука»; ярлык X
        // к цитируемому — в родительном падеже; в fynny звено to—X — тоже
        // цепочка реальных шагов (kinChain), никаких «внук/дядя/двоюродный»
        if (depth > 0) {
            const { kidsOf, parentsOf } = graph;
            // кандидаты: сиблинги to (дают «племянник мужа»), дети («отец
            // жены»), дядья/тётья to и родители — выигрывает кратчайший
            const sibs = new Set(), uncles = new Set();
            for (const par of parentsOf.get(to) || []) {
                for (const c of kidsOf.get(par) || []) if (c !== to) sibs.add(c);
                for (const gp of parentsOf.get(par) || [])
                    for (const c of kidsOf.get(gp) || []) if (c !== par) uncles.add(c);
            }
            for (const X of [...sibs, ...(kidsOf.get(to) || []), ...uncles, ...(parentsOf.get(to) || [])]) {
                if (X === from) continue;
                // to — родня X; в fynny звено — цепочка реальных шагов
                const rl = chain ? kinChain(pairs, sexOf, X, to, check, graph) : kinBlood(pairs, sexOf, X, to, check, graph);
                const pl = rl ? label(X, depth - 1) : "";
                if (pl) put(rl + " " + genLabel(pl));
            }
        }
        return best;
    };
    return label;
}

function createKinLabels(pairs, spousePairs, sexOf, check) {
    const graph = kinGraph(pairs, check), indexedSpouses = new Map();
    for (const pair of spousePairs || []) for (const person of new Set(pair)) {
        if (!indexedSpouses.has(person)) indexedSpouses.set(person, []);
        indexedSpouses.get(person).push(pair);
    }
    const cached = new Map();
    return (from, to, depth = 2, chain = fynny) => {
        const key = `${chain ? 1 : 0}:${from}`;
        if (!cached.has(key)) {
            if (cached.size >= 4) cached.delete(cached.keys().next().value);
            cached.set(key, labeler(pairs, spousePairs, sexOf, from, chain, check, graph, indexedSpouses));
        }
        return cached.get(key)(to, depth);
    };
}

// кровное родство (без супруговых переходов): ближайший общий предок (a↑b↓),
// a⊕b — прямая линия, a=b=… — боковые степени; вне таблицы — «»
function kinBlood(pairs, sexOf, from, to, check, graph = kinGraph(pairs, check)) {
    check?.();
    const { kidsOf, up } = graph;
    // «пра»-приставка глубины n: n = 1 — просто «пра», n ≥ 2 — «праN»
    // («прадед», «пра2дед» вместо «прапрадед», «пра3дед» вместо «прапрапрадед»);
    // n ≤ 0 — без приставки
    const pra = n => n === 1 ? "пра" : n > 1 ? "пра" + n : "";
    // слова женского рода (для согласования прилагательных) кончаются на «а»
    const fem = w => /а$/.test(w);
    // ярлык прямой линии (up: other — предок from; down: потомок); d ≥ 1
    const line = (isUp, d, sex) => {
        const f = sex === "F", u = sex !== "M" && sex !== "F";
        if (d === 1) return isUp ? (u ? "родитель" : f ? "мать" : "отец")
            : (u ? "ребёнок" : f ? "дочь" : "сын");
        if (d === 2) return isUp ? (u ? "прародитель" : f ? "бабушка" : "дедушка")
            : (f ? "внучка" : "внук");
        // у «правнук/правнучка» само слово содержит один «пра»: всего их
        // d − 2 («правнучка», «пра2внучка», «пра3внучка» — вместо «прапра…»)
        return isUp ? pra(d - 2) + (f ? "бабушка" : "дед")
            : (d === 3 ? (f ? "правнучка" : "правнук")
                : "пра" + (d - 2) + (f ? "внучка" : "внук"));
    };
    // словесная степень родства: 1 двоюродный, 2 троюродный, 3 четвероюродный
    const degree = w => w === 1 ? "двоюродный" : w === 2 ? "троюродный" : w === 3 ? "четвероюродный" : null;
    // боковые линии: a — вверх до общего предка, b — вниз к other
    const side = (a, b, sex, anc) => {
        if (b === 0) return line(true, a, sex);  // other — прямой предок
        if (a === 0) return line(false, b, sex); // прямой потомок
        const f = sex === "F", u = sex !== "M" && sex !== "F";
        const sib = u ? "сиблинг" : f ? "сестра" : "брат";
        const niece = u ? "племянник" : f ? "племянница" : "племянник";
        if (a === b) { // a=b=1 сиблинги, далее двоюродные/троюродные…
            const w = a - 1;
            return w < 1 ? sib : (degree(w) ? (fem(sib) ? degree(w).replace(/ый$/, "ая") : degree(w)) + " " + sib : "");
        }
        if (a > b && b === 1) { // брат/сестра предка: дядя, двоюродный дед…
            if (a === 2) return u ? "дядя" : f ? "тётя" : "дядя";
            // сиблинг предка глубины a — сам предок глубины a-1
            // (брат деда = двоюродный дед, брат прадеда = двоюродный прадед)
            const base = line(true, a - 1, sex);
            const noun = base === "дедушка" ? "дед" : base;
            return (fem(noun) ? "двоюродная" : "двоюродный") + " " + noun; // двоюродный дед/бабушка, двоюродный прадед…
        }
        if (b > a) { // потомки сиблинга/кузенов: племянник, внучатый, правнучатый…
            if (a === 1) {
                if (b === 2) return niece;
                if (b === 3) return (fem(niece) ? "внучатая" : "внучатый") + " " + niece;
                // «правнучатый» сам содержит один «пра»: всего их b − 3
                if (b === 4) return (fem(niece) ? "правнучатая " : "правнучатый ") + niece;
                return "пра" + (b - 3) + (fem(niece) ? "внучатая " : "внучатый ") + niece;
            }
            const p = degree(a - 1);
            if (!p) return "";
            return (fem(niece) ? p.replace(/ый$/, "ая") : p) + " " + (b - a === 1 ? niece
                // «внучатый» сам содержит один «пра»: всего их b − a − 1
                : b - a === 2 ? (fem(niece) ? "внучатая " : "внучатый ") + niece
                : "пра" + (b - a - 1) + (fem(niece) ? "внучатая " : "внучатый ") + niece);
        }
        // кузены предков: X — кузен глубины b-1 от предка from на глубине a-b
        // («двоюродная сестра бабушки», «троюродный брат отца»); anc — родительный
        // падеж ярлыка того предка (род известен из БД); (3,2) — короткое слово
        if (a === 3 && b === 2) return u ? "двоюродный дядя" : f ? "двоюродная тётя" : "двоюродный дядя";
        const w = b - 1;
        if (!degree(w) || !anc) return "";
        return (fem(sib) ? degree(w).replace(/ый$/, "ая") : degree(w)) + " " + sib + " " + anc;
    };
    const self = up(from);               // предки цитируемого
    const other = up(to);                // предки другого (могут включать from)
    let best = null, idx = 0;
    for (const [k, a] of self) {
        const b = other.get(k);
        if (b === undefined) continue;
        const i = idx++;
        if (!best || a + b < best[0] + best[1] || (a + b === best[0] + best[1] && a < best[0]))
            best = [a, b, i, k];
    }
    if (best) {
        const [a, b, , k] = best;
        // для составного ярлыка кузенов предков нужен предок from на глубине
        // a-b, лежащий на пути к общему предку k (спуск от k на b шагов вниз
        // по крови; фильтр по self отсекает не-предков from)
        let anc = "";
        if (a > b && b > 1) {
            let frontier = [k];
            const seen = new Set([k]);
            for (let d = 1; d <= b && !anc; d++) {
                const next = [];
                for (const x of frontier) for (const c of (kidsOf.get(x) || []))
                    if (!seen.has(c)) { seen.add(c); next.push(c); }
                frontier = next;
                if (d === b) for (const c of next)
                    if (self.get(c) === a - b) { anc = genLabel(line(true, a - b, sexOf ? sexOf(c) : null)); break; }
            }
        }
        return side(a, b, sexOf ? sexOf(to) : null, anc);
    }
    return "";
}

// fynny-цепочка: ярлык-путь по реальному древу вместо короткого слова —
// «отец отца» (дедушка), «мать отца» (бабушка), «сын сестры» (племянник),
// «сын сестры отца» (двоюродный брат); вызывается только для кровной родни
// (kinBlood уже дал ярлык) — но возвращает «», если родство не нашлось.
// Слово каждого шага — по полу реальной персоны; первое слово (про to) — в
// именительном падеже, хвост пути от to обратно к from — в родительном.
function kinChain(pairs, sexOf, from, to, check, graph = kinGraph(pairs, check)) {
    check?.();
    const { kidsOf, parentsOf, up } = graph;
    const self = up(from), other = up(to);
    let best = null;
    for (const [k, a] of self) {
        const b = other.get(k);
        if (b === undefined) continue;
        if (!best || a + b < best[0] + best[1] || (a + b === best[0] + best[1] && a < best[0]))
            best = [a, b, k];
    }
    if (!best) return "";
    const [a, b, k] = best;
    const sex = x => sexOf ? sexOf(x) : null;
    const parWord = s => s === "F" ? "мать" : s === "M" ? "отец" : "родитель";
    const kidWord = s => s === "F" ? "дочь" : s === "M" ? "сын" : "ребёнок";
    const sibWord = s => s === "F" ? "сестра" : s === "M" ? "брат" : "сиблинг";
    // первое слово — в именительном, хвост — родительным (genLabel)
    const link = words => !words.length ? "" : words.length === 1 ? words[0]
        : words[0] + " " + genLabel(words.slice(1).join(" "));
    // путь вверх: [A_1 … A_a] — реальные предки from, A_a = k (первый найденный)
    const upPath = (node, depth, seen) => {
        check?.();
        if (depth === a) return node === k ? [] : null;
        for (const p of (parentsOf.get(node) || [])) {
            if (seen.has(p)) continue;
            const rest = upPath(p, depth + 1, new Set(seen).add(p));
            if (rest) return [p, ...rest];
        }
        return null;
    };
    // путь вниз: [C_1 … C_b] — реальные потомки, C_b = to (первый найденный)
    const downPath = (node, depth, seen) => {
        check?.();
        if (depth === b) return node === to ? [] : null;
        for (const c of (kidsOf.get(node) || [])) {
            if (seen.has(c)) continue;
            const rest = downPath(c, depth + 1, new Set(seen).add(c));
            if (rest) return [c, ...rest];
        }
        return null;
    };
    if (!b) return link(upPath(from, 0, new Set([from])).reverse().map(p => parWord(sex(p))));
    if (!a) return link(downPath(k, 0, new Set([k])).reverse().map(p => kidWord(sex(p))));
    // боковая: спуск от to к перелому «брат/сестра» предка на глубине a−1,
    // затем подъём к цитируемому: «сын сына сестры отца». Обваливаем
    // «вверх+вниз» в слово «брат/сестра» только полнокровным сиблингам
    // (общих родителей ≥ 2, либо у одной из сторон другой родитель неизвестен
    // — лакуны не наказываем); полукровный сиблинг идёт двумя словами:
    // «сын отца/дочь матери» — 2 слова = 2 шага (уровни = словам ярлыка)
    const ups = upPath(from, 0, new Set([from]));
    const downs = downPath(k, 0, new Set([k])); // [C_1 … C_b], C_1 — сиблинг A_{a−1}
    const words = [];
    for (let i = b - 1; i >= 1; i--) words.push(kidWord(sex(downs[i])));
    if (fullSiblings(parentsOf, a > 1 ? ups[a - 2] : from, downs[0], k))
        words.push(sibWord(sex(downs[0])));
    else words.push(kidWord(sex(downs[0])), parWord(sex(k)));
    for (let i = a - 2; i >= 0; i--) words.push(parWord(sex(ups[i])));
    return link(words);
}

// полнокровные ли X и Y (оба — дети общего родителя k — по нему и смотрим):
// общих родителей ≥ 2; если у одной из сторон известен только k (неполные
// данные) — считаем полнокровными (лакуны не наказываем); полукровные идут
// «вверх+вниз» двумя словами — «сын отца/дочь матери», сводные — через брак
function fullSiblings(parentsOf, X, Y, k) {
    const px = parentsOf.get(X) || [], py = parentsOf.get(Y) || [];
    if (px.length <= 1 || py.length <= 1) return true;
    return px.filter(p => py.includes(p)).length >= 2;
}

// родительный падеж ярлыка: «сын» → «сына», «двоюродный брат» → «двоюродного
// брата», «пра2бабушка» → «пра2бабушки» (для «жена сына», «муж двоюродного
// брата» и т.п.); незнакомые слова остаются как есть
function genLabel(label) {
    const GEN = {
        мать: "матери", отец: "отца", сын: "сына", дочь: "дочки",
        брат: "брата", сестра: "сестры", родитель: "родителя",
        ребёнок: "ребёнка", сиблинг: "сиблинга", прародитель: "прародителя",
        дедушка: "дедушки", бабушка: "бабушки", дед: "деда",
        внук: "внука", внучка: "внучки", правнук: "правнука", правнучка: "правнучки",
        дядя: "дяди", тётя: "тёти", племянник: "племянника",
        племянница: "племянницы", муж: "мужа", жена: "жены", супруг: "супруга",
    };
    const fold = w => {
        if (GEN[w]) return GEN[w];
        if (/^(двоюродный|троюродный|четвероюродный|внучатый)$/.test(w)) return w.slice(0, -2) + "ого";
        if (/^(двоюродная|троюродная|четвероюродная|внучатая)$/.test(w)) return w.slice(0, -2) + "ой";
        if (/внучатая$/.test(w)) return w.replace(/внучатая$/, "внучатой");   // «пра2внучатая…»
        if (/внучатый$/.test(w)) return w.replace(/внучатый$/, "внучатого");  // «пра2внучатый…»
        if (/внучка$/.test(w)) return w.replace(/внучка$/, "внучки");         // «пра2внучка»
        if (/внук$/.test(w)) return w.replace(/внук$/, "внука");             // «правнук», «пра2внук»
        if (/бабушка$/.test(w)) return w.replace(/бабушка$/, "бабушки");
        if (/дед$/.test(w)) return w.replace(/дед$/, "деда");
        return w;
    };
    return label.split(" ").map(fold).join(" ");
}

module.exports = { fynny, kinLabel, createKinLabels, kinBlood, kinChain, fullSiblings, genLabel };
