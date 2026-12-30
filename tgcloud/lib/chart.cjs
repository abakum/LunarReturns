// chart.cjs — общий канон для ВК и ТГ (план .kilo/plans/20261107-shared-modules-plan.md):
// TTF-парсер, chartModel/chartPdf; шрифт — require FONT_B64, fs-хак ВК уходит. ВК require-ит из lunarreturns.js, ТГ импортирует через
// ESM-шим tgcloud/lib/chart.js; правки — только здесь, дословных копий больше нет.
// ============================== ГЕДКОМ → PDF ==============================
// Диаграмма «линии жизни»: бары рождения–смерти (без даты смерти — до правого
// края), связи родитель→ребёнок в год рождения ребёнка. Отправляется файлом
// <имя>.pdf вместе с <имя>.ged (имя — из заголовка, fileBaseOf). Чистая логика
// дословно продублирована в lunarreturns.js (проверка синхронности —
// dev/sync-check.mjs, раздел chartPdf).
//
// PDF 1.4 собирается вручную, несжатые стримы (zlib в V8-изоляте нет): весь
// чарт один раз рисуется в Form XObject (координаты чарта, y вниз — флип cm),
// а страницы A4 landscape показывают его горизонтальными полосами (клип
// страницы + сдвиг cm) — «нарисовать один чарт и разрезать на страницы».
// Кириллица — встроенный сабсет DejaVu Sans (tgcloud/lib/font-cyr.js,
// генерируется dev/font-subset.mjs) как CIDFontType2/Identity-H: TTF кладётся
// в PDF как есть (FontFile2), из него парсятся только cmap/hmtx/head/OS2.

const {FONT_B64} = require('./font-cyr.cjs');
const {fynny, createKinLabels} = require('./kinship.cjs');
const {focusKeys} = require('./tree.cjs');
const {approxOut} = require('./text.cjs');
const {LIFESPAN_YEARS, DEAT_Y_ABT} = require('./event-time.cjs');

// Called after adapter additions (including anchored dateless spouses).
// The label cache belongs to this render and is reused by chartModel.
function chartRows(rows, rel, check) {
    if (!rel || !rel.hero || !rel.range) {
        checkChartLimit(rows.length);
        return rows;
    }
    const candidates = new Set(focusKeys(rel.pairs, rel.hero, rel.range, undefined, check));
    const blood = new Set(candidates);
    for (const [a, b] of rel.spouses) {
        if (blood.has(a)) candidates.add(b);
        if (blood.has(b)) candidates.add(a);
    }
    rel.labels = new Map();
    const labelOf = createKinLabels(rel.pairs, rel.spouses, k => rel.sex[k] ?? null, check);
    let count = 0;
    return rows.filter(r => {
        const key = r.k ?? r.name + " " + r.birth;
        if (key === rel.hero) {
            checkChartLimit(++count);
            return true;
        }
        if (!candidates.has(key)) return false;
        check?.();
        const label = labelOf(rel.hero, key, rel.range, rel.fynny);
        rel.labels.set(key, label);
        const chain = (rel.fynny ?? fynny) ? label : labelOf(rel.hero, key, rel.range, true);
        if (!chain || chain.trim().split(/\s+/).length > rel.range) return false;
        checkChartLimit(++count);
        return true;
    });
}

const CHART_MAX = 1000;  // персон (PDF многостраничный, режется по высоте)
const CHART_LIMIT_MESSAGE = `🖨️ Лимит ${CHART_MAX} персон превышен.`;
function checkChartLimit(count) {
    if (count > CHART_MAX) throw new RangeError(CHART_LIMIT_MESSAGE);
}

// «диапазон» радиуса: 1 родители-дети, 2 деды-внуки, 3 прадеды-правнуки,
// 4 пра2деды-пра2внуки, 5 пра3деды-пра3внуки (один «пра» на половину:
// 3 = прадеды-правнуки) — в чарте у героя и в тостах фокус-кнопок
const rangeLevel = L => L === 1 ? "родители-дети" : L === 2 ? "деды-внуки"
    : L === 3 ? "прадеды-правнуки"
    : "пра" + (L - 2) + "деды-пра" + (L - 2) + "внуки";
const KIND_W = 170;          // колонка подписей слева (минимум)
const PLOT_TOP = 30;         // первая строка начинается сразу под заголовком
const ROW_H = 16;            // высота строки персоны
const PLOT_W = 950;          // ширина поля графика
const BAR_H = 11;            // высота бара жизни
// бар жизни: мужчины темнее, женщины светлее, без пола — чёрный контур
const BAR_M = "#5f6b76";
const BAR_F = "#9aa5b0";
const BAR_N = "#000000";
// связи — цвета спектра, все семь различимы на глаз: второй синий #0082c8
// заменён на мадженту — рядом в один год (шаг толщины линии) не спутать
const FAM_COLORS = ["#911eb4", "#e0cc33", "#e6194b", "#ff9d45", "#3584cc", "#3cb44b", "#f032e6"];
const PAGE_W = 842;          // страница A4 landscape, pt
const PAGE_H = 595;

// base64 → байты (без atob — в V8-изоляте платформы его может не быть)
function b64ToBytes(s) {
    const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const idx = new Map([...A].map((c, i) => [c, i]));
    const out = new Uint8Array(Math.floor(s.length * 3 / 4));
    let o = 0, buf = 0, bits = 0;
    for (const c of s) {
        const i = idx.get(c);
        if (i === undefined) continue;   // «=», переносы, пробелы
        buf = (buf << 6) | i;
        if ((bits += 6) >= 8) out[o++] = (buf >> (bits -= 8)) & 0xff;
    }
    return out.subarray(0, o);
}

// минимальный парсер TTF (head/hhea/maxp/hmtx/cmap/OS2): метрики для эмбеддера
// PDF (FontBBox/Ascent/…) и ширины глифов для раскладки текста; glyf не нужен —
// TTF уходит в PDF как есть
function parseTtf(b) {
    const u16 = o => (b[o] << 8) | b[o + 1];
    const i16 = o => { const v = u16(o); return v >= 0x8000 ? v - 0x10000 : v; };
    const u32 = o => b[o] * 0x1000000 + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
    const tag = o => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
    const tabs = {};
    for (let i = 0; i < u16(4); i++) tabs[tag(12 + 16 * i)] = u32(12 + 16 * i + 8);
    if (!tabs.head || !tabs.hhea || !tabs.maxp || !tabs.hmtx || !tabs.cmap)
        throw new Error("ttf: нет обязательных таблиц");
    const upem = u16(tabs.head + 18) || 1000;
    const numGlyphs = u16(tabs.maxp + 4);
    const numH = u16(tabs.hhea + 34);
    const adv = new Array(numGlyphs).fill(0);       // ширины глифов, font units
    // hmtx: numH длинных записей (advance+lsb, 4 байта), дальше «хвост» lsb —
    // advance последних глифов равен advance последней длинной записи
    for (let g = 0; g < numGlyphs; g++) {
        const i = numH ? Math.min(g, numH - 1) : 0;
        adv[g] = numH ? u16(tabs.hmtx + 4 * i) : 0;
    }
    // cmap (3,1)/(0,x), формат 4 (Unicode BMP) → [[код, gid], …] по возрастанию
    let cmap = null;
    for (let i = 0; i < u16(tabs.cmap + 2); i++) {
        const so = tabs.cmap + 4 + 8 * i;
        if (!(u16(so) === 3 && u16(so + 2) === 1) && u16(so) !== 0) continue;
        const b4 = tabs.cmap + u32(so + 4);
        if (u16(b4) !== 4) continue;
        cmap = [];
        const seg = u16(b4 + 6) / 2;
        const eo = b4 + 14, st = eo + seg * 2 + 2, dl = st + seg * 2, ro = dl + seg * 2;
        for (let j = 0; j < seg; j++) {
            const end = u16(eo + 2 * j), start = u16(st + 2 * j);
            const d = i16(dl + 2 * j), r = u16(ro + 2 * j);
            for (let c = start || 1; c <= end; c++) {
                let g = 0;
                if (r === 0) g = (c + d) & 0xffff;
                else {
                    const gi = u16(ro + 2 * j + r + 2 * (c - start));
                    g = gi ? (gi + d) & 0xffff : 0;
                }
                if (g) cmap.push([c, g]);
            }
        }
        break;
    }
    if (!cmap) throw new Error("ttf: нет Unicode-подтаблицы cmap (формат 4)");
    const k = 1000 / upem;
    let asc = 0, desc = 0, cap = 0;
    if (tabs["OS/2"]) {
        asc = i16(tabs["OS/2"] + 68);    // sTypoAscender
        desc = i16(tabs["OS/2"] + 72);   // sTypoDescender
        cap = i16(tabs["OS/2"] + 88);    // sCapHeight (OS/2 v2+)
    }
    const bbox = [i16(tabs.head + 36), i16(tabs.head + 38), i16(tabs.head + 40), i16(tabs.head + 42)];
    return {
        upem, numGlyphs, adv, cmap,
        bbox: bbox.map(v => Math.round(v * k)),
        asc: Math.round((asc || bbox[3]) * k),
        desc: Math.round((desc || bbox[1]) * k),
        cap: Math.round((cap || asc || bbox[3]) * k),
    };
}

// Match PDF /W (integer thousandths of an em), including missing-glyph skips.
function fontGlyphs(f) {
    const cmap = new Map(f.cmap);
    return s => {
        let hexStr = "", units = 0;
        for (const ch of String(s)) {
            const g = cmap.get(ch.codePointAt(0));
            if (!g) continue;
            hexStr += g.toString(16).padStart(4, "0");
            units += Math.round(f.adv[g] * 1000 / f.upem);
        }
        return { hexStr, w: units / 1000 };
    };
}

// rows — [{ name, birth: "ГГГГ-ММ-…", death: "…"/null, sex: "M"/"F"/null }];
// бездатный супруг — { name, birth: null, anchor: <год ДР супруга>, death,
// sex }: левая колонка пустая, бар от якорного года; без якоря не рисуется.
// links — [{ child: <ключ «Имя год»>, parents: [ключ, …] }]. rel — данные
// родства к герою (не задан — колонка «Год» без ярлыков):
//   { hero: <ключ «Имя год»>, pairs: [[родитель, ребёнок], …] } — в колонке
//   «уровень год»: поколенческий диапазон уровня по крови к герою
//   (1 родители-дети, 2 деды-внуки, 3 прадеды-правнуки, 4 пра2деды-пра2внуки,
//   5 пра3деды-пра3внуки); у героя и вне крови — просто «Год»
// rel.phantoms — дети супругов вне чарта (не попали в радиус): рисовать
//   линию между супругами в годы их рождения — [{ fam: [супруг, супруг],
//   years: [год…] }]; fam из одного супруга (второй вне чарта — при
//   радиусе 1 полукровные сиблинги героя вырезаются из строк чарта) —
//   точка + зарубка на баре присутствующего
// marriages — свадьбы с датой: [{ fam: [супруг, супруг], year: год свадьбы }]
//   — вертикаль между супругами в год свадьбы, без точек, цветом семьи; год
//   учитывается в распределении цветов и слотах вертикалей своего года
// Вычисляет всю геометрию (без рендера) → модель с примитивами draws
// (rect/rrect/line/dot/text) в порядке отрисовки — единая основа для
// PDF-эммитера
function chartDiagnostics(rows, links, font = null) {
    const errors = [];
    if (!rows.length) errors.push("персоны пусты");
    const year = d => Number(String(d).slice(0, 4));
    const byKey = new Map(), taken = new Set();
    for (const r of rows) {
        if (r.birth == null && !Number.isFinite(r.anchor)) continue;
        let k = r.k ?? r.name + " " + (r.birth != null ? r.birth : r.anchor);
        if (r.k == null) while (taken.has(k)) k += " ";
        taken.add(k);
        byKey.set(k, r);
        if (r.birth != null && r.death && year(r.death) < year(r.birth))
            errors.push("смерть раньше рождения " + k);
    }
    if (rows.length && !byKey.size) errors.push("персоны пусты");
    for (const l of links) {
        const child = byKey.get(l.child);
        if (!child) errors.push("имя не найдено " + l.child);
        if (!l.parents.length || l.parents.length > 2) errors.push("родителей не 1–2 " + l.child);
        for (const p of l.parents) {
            const parent = byKey.get(p);
            if (!parent) errors.push("имя не найдено " + p);
            else if (child && parent.birth != null
                && year(parent.birth) > (child.birth != null ? year(child.birth) : child.anchor))
                errors.push("родитель не старше ребёнка " + p + " → " + l.child);
        }
    }
    if (font !== null) {
        try { parseTtf(font); }
        catch (e) { errors.push(e.message || String(e)); }
    }
    return [...new Set(errors)];
}

function chartModel(title, rows, links, rel = null, marriages = null,
    glyphs = fontGlyphs(parseTtf(chartFont())), check) {
    if (!rows.length) throw new Error("chart: персоны пусты");
    const year = d => Number(String(d).slice(0, 4));
    // бездатные (birth null): год — якорь от ДР супруга (левая колонка пустая,
    // бар от якоря); без якоря строка не рисуется
    const yrOf = r => r.birth != null ? year(r.birth) : (Number.isFinite(r.anchor) ? r.anchor : null);
    rows = rows.filter(r => yrOf(r) !== null);
    checkChartLimit(rows.length);
    const TODAY_Y = new Date().getFullYear(); // «сегодня» — гранулярность оси (годы)
    // ключи: датированные — «Имя полная дата», бездатные — «Имя якорь»;
    // коллизии (дубли записей, одноимённые заглушки на одном якоре) —
    // невидимый суффикс « », диаграмма строится всегда
    const keys = new Map();
    {
        const taken = new Set();
        for (const r of rows) {
            if (r.k != null) { taken.add(r.k); keys.set(r, r.k); continue; }
            let k = r.name + " " + (r.birth != null ? r.birth : r.anchor);
            while (taken.has(k)) k += " ";
            taken.add(k);
            keys.set(r, k);
        }
    }
    const keyOf = r => keys.get(r);
    const errors = chartDiagnostics(rows, links);
    if (errors.length) throw new Error("chart: " + errors[0]);
    const byKey = new Map(rows.map(r => [keyOf(r), r]));
    // The same 10px glyph advances as PDF anchoring, for labels and names.
    const textW = s => glyphs(s).w * 10;
    // порядок строк: (год рождения/якорь, имя) — ключи «Имя год»
    const people = [...rows].sort((a, b) => yrOf(a) - yrOf(b)
        || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map(r => ({ r, key: keyOf(r), yr: yrOf(r), dy: r.death ? year(r.death) : null,
            deathBefore: r.dabt === DEAT_Y_ABT || Math.floor((r.dabt ?? 0) / 3) === 3, row: 0 }));
    // у героя в колонке — «диапазон» радиуса (уровень из кейкапа заголовка,
    // rel.range — rangeLevel(L)); у остальных строк — прежние индивидуальные
    // ярлыки родства (как в 🔔-списке); у героя и вне родни (без героя/
    // диапазона) — подпись «Год»; бездатным год неизвестен, у фиктивных ДР
    // (abt >= 15: EST — от супруга или сдвинутый дубль) год тоже не печатается
    let labelOf;
    const kin = rel && rel.hero
        ? new Map(people.map(p => {
            check?.();
            return [p.key, rel.labels?.has(p.key) ? rel.labels.get(p.key)
                : p.key === rel.hero && rel.range ? ""
                : (labelOf ??= createKinLabels(rel.pairs || [], rel.spouses || [], k2 => (rel.sex || {})[k2] ?? null, check))
                    (rel.hero, p.key, rel.range || undefined, rel.fynny)];
        }))
        : null;
    if (kin && rel.range) kin.set(rel.hero, rangeLevel(rel.range));
    people.forEach((p, i) => {
        p.row = i;
        const label = kin?.get(p.key);
        const birth = p.r.birth != null && (p.r.abt ?? 0) < 15 ? (p.r.hiddenBirth ?? p.yr) : "";
        p.label = (label ? label + " " : "") + birth;
    });
    const rowOf = new Map(people.map(p => [p.key, p]));
    const allYears = [
        ...people.map(p => p.yr),
        ...people.filter(p => p.dy !== null).map(p => p.dy),
        // без даты смерти бар ограничен 100 годами или сегодня — ось X должна
        // их покрыть
        ...people.filter(p => p.dy === null).map(p => Math.min(p.yr + LIFESPAN_YEARS, TODAY_Y)),
        ...links.map(l => yrOf(byKey.get(l.child))),
    ];
    // колонка подписей «Связь год»: под самую длинную строку, все — одной строкой
    const labelWidth = Math.ceil(Math.max(...people.map(p => textW(p.label))));
    const KW = Math.max(KIND_W, labelWidth + 12);
    const xS = x => KW + (Math.min(x, xMax) - xMin) / (xMax - xMin) * PLOT_W;
    let acc = 0;
    for (const p of people) { p.h = ROW_H; p.y0 = acc; acc += p.h; }
    const plotTop = PLOT_TOP;
    const H = plotTop + acc + 42;
    const W = KW + PLOT_W + 16;

    // family-связи: цвет — из спектра без коллизий внутри года рождения её
    // детей (близнецы разных пар не спутать); ключ семьи — каноничный
    // (отсортированная пара ключей), чтобы ссылки одного семейства с разным
    // порядком родителей не плодили разные цвета
    const famOf = new Map();        // fam → номер появления
    const famYears = new Map();     // fam → годы рождения её детей
    const famStr = l => [...l.parents].sort().join(" и ");
    const annotationRegions = [];
    for (const l of links) {
        const fam = famStr(l);
        const y = yrOf(byKey.get(l.child));
        if (!famOf.has(fam)) { famOf.set(fam, famOf.size); famYears.set(fam, new Set()); }
        famYears.get(fam).add(y);
    }
    // фантомные рождения (rel.phantoms): те же fam-структуры + записи для
    // рисования; годы детей вне чарта — в диапазон оси X; у семьи без ссылок
    // в чарте цвет берётся от её порядкового номера
    const phantom = [];             // { fam, year, a, b? } — a/b ключи супругов (b может не быть)
    if (rel && Array.isArray(rel.phantoms))
        for (const ph of rel.phantoms) {
            const ks = Array.isArray(ph.fam) && (ph.fam.length === 1 || ph.fam.length === 2) ? ph.fam : null;
            if (!ks || (ks.length === 2 && ks[0] === ks[1]) || ks.some(k => !rowOf.has(k))) continue;
            const fam = ks.length === 2 ? [...ks].sort().join(" и ") : ks[0];
            if (!famOf.has(fam)) { famOf.set(fam, famOf.size); famYears.set(fam, new Set()); }
            for (const yr of ph.years || [])
                if (Number.isFinite(yr)) {
                    famYears.get(fam).add(yr);
                    phantom.push({ fam, year: yr, a: ks[0], b: ks[1] ?? null,
                        r: (ph.children || []).find(c => c.year === yr)?.r });
                    allYears.push(yr);
                }
        }
    // свадьбы: вертикаль между супругами в год свадьбы, без точек; год
    // свадьбы — в famYears (распределение цветов семей) и в ось X; один
    // супруг в чарте (второй вне радиуса) — зарубка на баре присутствующего
    // (cy…cy+8, как хвост фантомной вертикали); пара не в чарте — пропускается
    const married = [];             // { fam, year, a, b? } — b может не быть
    if (Array.isArray(marriages))
        for (const mg of marriages) {
            const ks = mg && Array.isArray(mg.fam) && (mg.fam.length === 1 || mg.fam.length === 2) ? mg.fam : null;
            const yr = mg ? mg.year : null;
            if (!ks || (ks.length === 2 && ks[0] === ks[1]) || !Number.isFinite(yr)
                || ks.some(k => !rowOf.has(k))) continue;
            const fam = ks.length === 2 ? [...ks].sort().join(" и ") : ks[0];
            if (!famOf.has(fam)) { famOf.set(fam, famOf.size); famYears.set(fam, new Set()); }
            famYears.get(fam).add(yr);
            allYears.push(yr);
            married.push({ fam, year: yr, a: ks[0], b: ks[1] });
        }
    const famColorIdx = new Map();
    const busy = new Map();         // год → занятые индексы FAM_COLORS
    for (const [fam] of famOf) {
        const yrs = [...famYears.get(fam)];
        let c = famOf.get(fam) % FAM_COLORS.length, tries = 0;
        while (tries++ < FAM_COLORS.length
            && yrs.some(y => (busy.get(y) || new Set()).has(c)))
            c = (c + 1) % FAM_COLORS.length;
        famColorIdx.set(fam, c);
        for (const y of yrs) {
            const s = busy.get(y) || new Set();
            s.add(c);
            busy.set(y, s);
        }
    }
    const famColor = fam => FAM_COLORS[famColorIdx.get(fam)];

    // минимальный год (после фантомных рождений — ось X должна их покрыть):
    // между колонкой подписей и баром каждой персоны должно помещаться её имя
    // (имя выровнено перед баром) — xMin уходит в прошлое, пока хватает места
    // у самой стеснённой персоны; итерация до сходимости (span растёт вместе
    // с xMin назад)
    const xMinRaw = Math.floor(Math.min(TODAY_Y - 1, ...allYears) / 10) * 10;
    const xMax = Math.min(TODAY_Y, Math.max(Math.ceil(Math.max(...allYears) / 10) * 10, xMinRaw + 10));
    let xMin = xMinRaw;
    for (let it = 0; it < 8; it++) {
        const span = xMax - xMin;
        let cand = xMinRaw;
        for (const p of people)
            cand = Math.min(cand, p.yr - Math.ceil((textW(p.r.name) + 8) * span / PLOT_W));
        if (cand >= xMin) break;
        xMin = cand;
    }

    const draws = [];
    // фон и заголовок
    draws.push({ k: "rect", x: 0, y: 0, w: W, h: H, fill: "#ffffff" });
    draws.push({ k: "text", x: KW + PLOT_W / 2, y: 22, s: title, size: 12, fill: "#111111", bold: true, anchor: "mid" });
    // сетка-декады и подписи оси X (от первой декады — ниже некруглого xMin — xMin может
    // уйти в прошлое на некруглое число лет ради места под имена)
    const ticks = [];
    for (let x = Math.ceil(xMin / 10) * 10; x < xMax; x += 10) {
        check?.();
        ticks.push(x);
    }
    // Prefer the final year when its label would overlap the preceding decade.
    if (xS(xMax) - xS(ticks.at(-1)) < 14) ticks.pop();
    ticks.push(xMax);
    for (const x of ticks) {
        draws.push({ k: "line", x1: xS(x), y1: plotTop, x2: xS(x), y2: H - 38, stroke: "#eeeeee", w: 1 });
        draws.push({ k: "line", x1: xS(x), y1: H - 38, x2: xS(x), y2: H - 32, stroke: "#888888", w: 1 });
        const year = String(x).padStart(4, "0");
        draws.push({ k: "text", x: xS(x), y: H - 20, s: year.slice(0, -2), size: 10, fill: "#666666", anchor: "mid" });
        draws.push({ k: "text", x: xS(x), y: H - 8, s: year.slice(-2), size: 10, fill: "#666666", anchor: "mid" });
    }
    draws.push({ k: "line", x1: KW, y1: H - 38, x2: KW + PLOT_W, y2: H - 38, stroke: "#888888", w: 1 });
    // подписи «Связь год» слева; имя — слева от бара (перед его началом),
    // выноска — до имени, её хвост (тонкая линия) тянется от колонки
    for (const p of people) {
        const cy = plotTop + p.y0 + p.h / 2;
        p.cy = cy;
        draws.push({ k: "text", x: KW - 8, y: cy + 3.5, s: p.label, size: 10, fill: "#333333", anchor: "end" });
        // без даты смерти — до 100 лет от рождения, но не дальше сегодня
        // (прожитая жизнь); с известной датой смерти за баром пишем N —
        // сколько лет прожито; без даты смерти — ничего
        const end = p.dy ?? Math.max(p.yr, Math.min(p.yr + LIFESPAN_YEARS, TODAY_Y));
        const x1 = xS(p.yr), x2 = xS(end);
        const bar = p.r.sex === "M" ? BAR_M : p.r.sex === "F" ? BAR_F : BAR_N;
        // выноска («отступ»): тонкая линия от колонки подписей до имени;
        // места от колонки до бара не хватает (поздний год рождения) — линии нет
        const nw = textW(p.r.name);
        const lnEnd = x1 - nw - 10;
        if (lnEnd > KW - 6)
            draws.push({ k: "line", x1: KW - 6, y1: cy, x2: lnEnd, y2: cy, stroke: "#bbbbbb", w: 1 });
        // имя героя чарта — жирным
        draws.push({ k: "text", x: x1 - 6, y: cy + 3.5, s: p.r.name, size: 10, fill: "#111111", anchor: "end", bold: rel != null && p.key === rel.hero });
        p.bar = { x: x1, y: cy - BAR_H / 2, w: Math.max(2, x2 - x1), h: BAR_H };
        draws.push({ k: "rrect", ...p.bar, r: 2,
            ...(p.r.sex === "M" || p.r.sex === "F" ? { fill: bar } : { stroke: bar, lineWidth: 1 }) });
        if (p.dy !== null && p.dy <= TODAY_Y && !p.deathBefore && p.r.birth != null && (p.r.abt ?? 0) < 15)
            draws.push({ k: "text", x: x2 + 4, y: cy + 3.5, s: String(p.dy - p.yr), size: 10, fill: bar });
    }
    // связи родитель→ребёнок (в год рождения ребёнка), точки на строках;
    // по родителю — одна точка даже при близнецах; цвет — цвет связи (семьи);
    // близнецы одной семьи — одна вертикаль; несколько семей в один год —
    // вертикали рядом: каждая следующая на толщину линии правее (детская
    // точка остаётся в баре), вместе с точками
    const slotOf = new Map();       // «fam\0год» → сдвиг (номер семьи на год)
    const yearCount = new Map();    // год → сколько семей уже заняли столбец
    const famSeen = new Set();
    for (const l of links) {
        const y = yrOf(byKey.get(l.child));
        const kk = famStr(l) + "\0" + y;
        if (!famSeen.has(kk)) {
            famSeen.add(kk);
            slotOf.set(kk, yearCount.get(y) || 0);
            yearCount.set(y, (yearCount.get(y) || 0) + 1);
        }
    }
    // фантомные рождения занимают свои столбцы (близнецы-год: включённый и
    // вырезанный ребёнок — на разных вертикалях); год, у этой семьи уже
    // занятый включённым ребёнком, не дублируем — дуга уже нарисована
    for (const ph of phantom) {
        const kk = ph.fam + "\0" + ph.year;
        if (famSeen.has(kk)) continue;
        famSeen.add(kk);
        slotOf.set(kk, yearCount.get(ph.year) || 0);
        yearCount.set(ph.year, (yearCount.get(ph.year) || 0) + 1);
    }
    // свадьбы занимают свои столбцы: год свадьбы совпал с событием той же
    // семьи (рождение/фантом) — одна вертикаль на оба; чужие события года — рядом
    for (const mg of married) {
        const kk = mg.fam + "\0" + mg.year;
        if (famSeen.has(kk)) continue;
        famSeen.add(kk);
        slotOf.set(kk, yearCount.get(mg.year) || 0);
        yearCount.set(mg.year, (yearCount.get(mg.year) || 0) + 1);
    }
    const parentPoints = new Set(), pointRegions = [];
    for (const l of links) {
        const fam = famStr(l);
        const col = famColor(fam);
        const y = yrOf(byKey.get(l.child));
        const ps = l.parents.map(p => rowOf.get(p)).sort((a, b) => a.cy - b.cy);
        const ch0 = rowOf.get(l.child);
        // слот семьи в этом году — толщина линии на семью вправо от линии года
        const x = xS(y) + 1.5 * slotOf.get(fam + "\0" + y);
        const chY = ch0.cy;
        const ys = [...ps.map(p => p.cy), chY];
        annotationRegions.push({ r: ch0.r, x: x - 0.75, y: Math.min(...ys),
            w: 1.5, h: Math.max(...ys) - Math.min(...ys) });
        pointRegions.push({ r: ch0.r, x: x - 3.5, y: chY - 3.5, w: 7, h: 7, childPoint: true });
        for (const p of ps) {
            if (p.cy === chY) continue;
            const point = JSON.stringify([fam, y, p.key]);
            if (parentPoints.has(point)) continue;
            parentPoints.add(point);
            pointRegions.push({ r: ch0.r, x: x - 3.5, y: p.cy - 3.5, w: 7, h: 7, parentPoint: true });
        }
        // прямая между двумя родителями и к ребёнку — всегда вертикали на x семьи
        if (ps.length === 2 && ps[0].cy !== ps[1].cy)
            draws.push({ k: "line", x1: x, y1: ps[0].cy, x2: x, y2: ps[1].cy, stroke: col, w: 1.5 });
        const lo = ps[ps.length - 1];
        if (lo.key !== ch0.key)
            draws.push({ k: "line", x1: x, y1: lo.cy, x2: x, y2: chY, stroke: col, w: 1.5 });
        // точки поверх линий
        for (const p of ps)
            draws.push({ k: "dot", x, y: p.cy, r: 3.5, fill: col });
        draws.push({ k: "dot", x, y: chY, r: 3.5, fill: col });
    }
    // фантомные рождения: вертикаль между супругами в год рождения ребёнка
    // (ребёнка в чарте нет), точки на строках супругов — как у связей;
    // вниз линия переходит нижнюю точку на 8px — не спутать с прямой
    // родитель→ребёнок (у неё точка на одной строке родителей); сдвиг по
    // слоту — единый со связями: толщина линии вправо (точка супруга в баре);
    // супруг в чарте один (второй вне радиуса) — точка + зарубка на его баре
    for (const ph of phantom) {
        const col = famColor(ph.fam);
        const kk = ph.fam + "\0" + ph.year;
        const x = xS(ph.year) + 1.5 * slotOf.get(kk);
        const p1 = rowOf.get(ph.a), p2 = ph.b != null ? rowOf.get(ph.b) : null;
        if (ph.r) {
            const y0 = Math.min(p1.cy, p2?.cy ?? p1.cy);
            const y1 = Math.max(p1.cy, p2?.cy ?? p1.cy) + 8;
            if (!p2 || p1.cy !== p2.cy)
                annotationRegions.push({ r: ph.r, x: x - 0.75, y: y0, w: 1.5, h: y1 - y0 });
            for (const cy of new Set([p1.cy, p2?.cy ?? p1.cy]))
                pointRegions.push({ r: ph.r, x: x - 3.5, y: cy - 3.5, w: 7, h: 7, parentPoint: true });
        }
        if (!p2) { // второй супруг вне чарта — точка + зарубка вниз от бара
            draws.push({ k: "dot", x, y: p1.cy, r: 3.5, fill: col });
            draws.push({ k: "line", x1: x, y1: p1.cy, x2: x, y2: p1.cy + 8, stroke: col, w: 1.5 });
            continue;
        }
        const yTop = Math.min(p1.cy, p2.cy), yBot = Math.max(p1.cy, p2.cy) + 8;
        if (p1.cy !== p2.cy)
            draws.push({ k: "line", x1: x, y1: yTop, x2: x, y2: yBot, stroke: col, w: 1.5 });
        draws.push({ k: "dot", x, y: p1.cy, r: 3.5, fill: col });
        draws.push({ k: "dot", x, y: p2.cy, r: 3.5, fill: col });
    }
    // свадьбы: вертикаль между супругами в год свадьбы — без точек, цвет семьи;
    // точек нет и потому, что у связей/фантомов они и так есть, а свадьба —
    // событие пары, не персоны. Один супруг в чарте (второй вне радиуса) —
    // зарубка вниз от бара (cy…cy+8) — как хвост фантомной вертикали
    for (const mg of married) {
        const p1 = rowOf.get(mg.a), p2 = mg.b != null ? rowOf.get(mg.b) : null;
        const x = xS(mg.year) + 1.5 * slotOf.get(mg.fam + "\0" + mg.year);
        if (!p2) { // свадьба с выбывшим супругом — зарубка на баре присутствующего
            draws.push({ k: "line", x1: x, y1: p1.cy, x2: x, y2: p1.cy + 8, stroke: famColor(mg.fam), w: 1.5 });
            continue;
        }
        draws.push({ k: "line", x1: x, y1: p1.cy, x2: x, y2: p2.cy, stroke: famColor(mg.fam), w: 1.5 });
    }
    // Shared parent points use the first child. Keep point targets above verticals.
    annotationRegions.push(...pointRegions);
    // Put person targets last: at a parent's bar start, prefer their own R1.
    for (const p of people)
        annotationRegions.push({ r: p.r, x: p.bar.x, y: p.cy - ROW_H / 2, w: 16, h: ROW_H, bar: p.bar });
    const left = rel?.hero ? 0 : Math.max(0, KW - labelWidth - 16);
    return { title, W, H, KW, left, draws, annotationRegions };
}

function chartSvg({ W, H, left, draws, annotationRegions }) {
    const escape = s => String(s).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '')
        .replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
    const n = v => Math.round(v * 1000) / 1000;
    const rect = ({ x, y, w, h }) => `x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"`;
    const shapes = draws.map(d => {
        if (d.k === 'rect') return `<rect ${rect(d)} fill="${d.fill}"/>`;
        if (d.k === 'rrect') return `<rect ${rect(d)} rx="${d.r}" fill="${d.fill ?? 'none'}"${d.stroke ? ` stroke="${d.stroke}" stroke-width="${d.lineWidth ?? 1}"` : ''}/>`;
        if (d.k === 'line') return `<line x1="${n(d.x1)}" y1="${n(d.y1)}" x2="${n(d.x2)}" y2="${n(d.y2)}" stroke="${d.stroke}" stroke-width="${d.w}"/>`;
        if (d.k === 'dot') return `<circle cx="${n(d.x)}" cy="${n(d.y)}" r="${d.r}" fill="${d.fill}" stroke="white"/>`;
        return `<text x="${n(d.x)}" y="${n(d.y)}" font-size="${d.size}" fill="${d.fill}" text-anchor="${d.anchor === 'mid' ? 'middle' : d.anchor ?? 'start'}"${d.bold ? ' font-weight="bold"' : ''}>${escape(d.s)}</text>`;
    });
    const targets = [], bars = [], points = [];
    for (const { r, x, y, w, h, bar, childPoint, parentPoint } of annotationRegions) {
        if (!r.xref || h <= 0) continue;
        const data = `data-xref="${escape(r.xref)}" aria-label="${escape('Роспись: ' + r.name)}"`;
        const target = `<rect ${rect({ x, y, w, h })} ${data}${bar ? ' data-row=""' : childPoint ? ' data-child-point=""' : parentPoint ? ' data-parent-point=""' : ''}/>`;
        (childPoint || parentPoint ? points : targets).push(target);
        if (bar) bars.push(`<rect ${rect(bar)} ${data} data-bar=""${r.birth != null ? ` data-birth="${escape(r.hiddenBirth ?? approxOut(r.displayBirth ?? r.birth, r.abt))}"` : ''}/>`);
    }
    return `<svg id="life-chart" xmlns="http://www.w3.org/2000/svg" aria-label="График жизни" width="${W - left}" height="${H}" viewBox="${left} 0 ${W - left} ${H}"><g>${shapes.join('')}</g><g id="life-targets" visibility="hidden" fill="transparent">${bars.join('')}${targets.join('')}${points.join('')}</g></svg>`;
}

// имя файла (без расширения) из заголовка: убрать эмодзи/не-BMP и символы,
// недопустимые в файловых системах и API мессенджеров (/ \ : * ? " < > | #,
// VS16, ZWJ), схлопнуть пробелы, обрезать концевые точку/пробел; не длиннее
// 64 кодточек; пусто → «tree»
function fileBaseOf(head) {
    const s = String(head)
        .replace(/[\u{10000}-\u{10FFFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, "")
        .replace(/[\/\\:*?"<>|#]/g, " ")
        .replace(/\s+/g, " ")
        .replace(/^[ .]+|[ .]+$/g, "");
    const cps = [...s];
    if (cps.length > 64) return cps.slice(0, 64).join("");
    return s || "tree";
}

// диаграмма → PDF (строка latin1, байт на символ): страницы A4 landscape
// режут единое полотно чарта на горизонтальные полосы (Form XObject + клип)
function chartPdf(title, rows, links, fontBytes, rel = null, marriages = null, annotationText = null, metadata = {}, model = null, check) {
    const f = parseTtf(fontBytes);
    const glyphs = fontGlyphs(f);
    const m = model ?? chartModel(title, rows, links, rel, marriages, glyphs);
    const n = v => String(Math.round(v * 1000) / 1000);
    const col = hex => [1, 3, 5].map(i => n(parseInt(hex.slice(i, i + 2), 16) / 255)).join(" ");
    // операторы чарта (координаты y вниз; флип — cm XObject'а, для текста
    // двойной флип в Tm оставляет его прямым)
    const chartOps = [], axisOps = [];
    for (const d of m.draws) {
        check?.();
        const axis = d.k === "text" && d.y >= m.H - 42
            || d.k === "line" && d.y1 >= m.H - 42;
        const ops = axis ? axisOps : chartOps;
        if (d.k === "rect") {
            ops.push(col(d.fill) + " rg",
                n(d.x) + " " + n(d.y) + " " + n(d.w) + " " + n(d.h) + " re f");
        } else if (d.k === "rrect") {   // бар со скруглёнными углами
            const r = Math.min(d.r, d.w / 2, d.h / 2), k = 0.55228 * r;
            const R = n(d.x + d.w), L = n(d.x), T = n(d.y), B = n(d.y + d.h);
            ops.push(d.stroke ? n(d.lineWidth ?? 1) + " w " + col(d.stroke) + " RG" : col(d.fill) + " rg",
                n(d.x + r) + " " + T + " m " + n(d.x + d.w - r) + " " + T + " l "
                + n(d.x + d.w - r + k) + " " + T + " " + R + " " + n(d.y + r - k) + " " + R + " " + n(d.y + r) + " c "
                + R + " " + n(d.y + d.h - r) + " l "
                + R + " " + n(d.y + d.h - r + k) + " " + n(d.x + d.w - r + k) + " " + B + " " + n(d.x + d.w - r) + " " + B + " c "
                + n(d.x + r) + " " + B + " l "
                + n(d.x + r - k) + " " + B + " " + L + " " + n(d.y + d.h - r + k) + " " + L + " " + n(d.y + d.h - r) + " c "
                + L + " " + n(d.y + r) + " l "
                + L + " " + n(d.y + r - k) + " " + n(d.x + r - k) + " " + T + " " + n(d.x + r) + " " + T + " c h " + (d.stroke ? "S" : "f"));
        } else if (d.k === "line") {
            ops.push(n(d.w) + " w " + col(d.stroke) + " RG "
                + n(d.x1) + " " + n(d.y1) + " m " + n(d.x2) + " " + n(d.y2) + " l S");
        } else if (d.k === "dot") {     // точка: заливка цветом семьи + белая обводка
            const k = 0.55228 * d.r;
            ops.push(col(d.fill) + " rg 1 1 1 RG 1 w "
                + n(d.x + d.r) + " " + n(d.y) + " m "
                + n(d.x + d.r) + " " + n(d.y + k) + " " + n(d.x + k) + " " + n(d.y + d.r) + " " + n(d.x) + " " + n(d.y + d.r) + " c "
                + n(d.x - k) + " " + n(d.y + d.r) + " " + n(d.x - d.r) + " " + n(d.y + k) + " " + n(d.x - d.r) + " " + n(d.y) + " c "
                + n(d.x - d.r) + " " + n(d.y - k) + " " + n(d.x - k) + " " + n(d.y - d.r) + " " + n(d.x) + " " + n(d.y - d.r) + " c "
                + n(d.x + k) + " " + n(d.y - d.r) + " " + n(d.x + d.r) + " " + n(d.y - k) + " " + n(d.x + d.r) + " " + n(d.y) + " c h B");
        } else if (d.k === "text") {
            const g = glyphs(d.s);
            if (!g.hexStr) continue;
            const x = d.anchor === "end" ? d.x - g.w * d.size
                : d.anchor === "mid" ? d.x - g.w * d.size / 2 : d.x;
            const c = col(d.fill);
            ops.push("BT /F1 " + n(d.size) + " Tf " + c + " rg "
                + (d.bold ? c + " RG 0.3 w 2 Tr" : "0 w 0 Tr") + " "
                + "1 0 0 -1 " + n(x) + " " + n(d.y) + " Tm "
                + "<" + g.hexStr + "> Tj ET");
        }
    }
    const chart = "q\n1 0 0 -1 0 " + n(m.H) + " cm\n" + chartOps.join("\n") + "\nQ";
    const axis = "q\n1 0 0 -1 0 " + n(m.H) + " cm\n" + axisOps.join("\n") + "\nQ";

    // страницы: полотно масштабируется на ширину A4 landscape, режется по
    // высоте на полосы не выше страницы; границы полос — строго по границам
    // строк персон — персона не делится пополам между страницами.
    // Шкала — отдельный XObject: над нижним полем, на последней — под строками.
    const s = PAGE_W / (m.W - m.left);
    const shiftX = n(-s * m.left);
    const footer = 42;
    const contentH = m.H - footer;
    const bottomMargin = s * ROW_H;
    const avail = (PAGE_H - bottomMargin) / s - footer;
    const cuts = [];
    for (let t = 0; contentH - t > avail + 1e-9;) {
        let c = PLOT_TOP + ROW_H * Math.floor((Math.min(t + avail, contentH) - PLOT_TOP) / ROW_H);
        if (c <= t) c = t + ROW_H;
        cuts.push(c);
        t = c;
    }
    const bands = [0, ...cuts, contentH];
    const pages = bands.length - 1;

    const parts = [];
    let len = 0;
    const off = [];
    const push = t => { parts.push(t); len += t.length; };
    const obj = (num, body) => { off[num] = len; push(num + " 0 obj\n" + body + "\nendobj\n"); };
    const stream = (num, dict, body) =>
        obj(num, "<< " + dict + " /Length " + body.length + " >>\nstream\n" + body + "\nendstream");
    push("%PDF-1.4\n%\u00E2\u00E3\u00CF\u00D3\n");
    obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    const kids = [];
    for (let i = 0; i < pages; i++) kids.push(3 + 2 * i + " 0 R");
    obj(2, "<< /Type /Pages /Kids [" + kids.join(" ") + "] /Count " + pages + " >>");
    const chartObj = 3 + 2 * pages;      // Form XObject чарта
    const f0 = chartObj + 1;             // Type0 (Identity-H)
    const f1 = chartObj + 2;             // CIDFontType2
    const f2 = chartObj + 3;             // FontDescriptor
    const f3 = chartObj + 4;             // FontFile2 (TTF как есть)
    const f4 = chartObj + 5;             // ToUnicode — поиск/копирование текста
    const axisObj = chartObj + 6;
    // PDF text strings are UTF-16BE, independent of the chart's embedded font.
    const pdfString = text => {
        let hex = "FEFF";
        for (let i = 0; i < text.length; i++) hex += text.charCodeAt(i).toString(16).padStart(4, "0");
        return "<" + hex + ">";
    };
    let lastObj = axisObj;
    const extra = [];
    let extraBytes = 0;
    const add = body => {
        extraBytes += body.length;
        check?.(extraBytes);
        const id = ++lastObj;
        extra.push([id, body]);
        return id;
    };
    const texts = new Map();
    const annotations = Array.from({ length: pages }, () => []);
    if (annotationText) {
        const annotationDate = "D:" + new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "") + "Z";
        const normal = add("<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Resources << >> /Length 0 >>\nstream\n\nendstream");
        const textOf = new Map();
        for (const p of m.annotationRegions) {
            check?.();
            if (!textOf.has(p.r)) textOf.set(p.r, annotationText(p.r));
            const text = textOf.get(p.r);
            if (!text) continue;
            const birth = p.r.birth != null ? (p.r.hiddenBirth ?? approxOut(p.r.displayBirth ?? p.r.birth, p.r.abt)) : "";
            const heading = p.r.name + (birth ? " " + birth : "");
            const dateParts = !p.r.hideDate && birth.match(/^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/);
            // Birth times are stored in Moscow time (UTC+3), including historical dates.
            const instant = dateParts ? new Date(dateParts[1] + "-" + (dateParts[2] || "01")
                + "-" + (dateParts[3] || "01") + "T00:00:00Z") : null;
            if (instant) instant.setUTCMinutes((p.r.h ?? 12) * 60 + (p.r.h == null ? 0 : p.r.m ?? 0) - 180);
            const date = instant ? "D:" + instant.toISOString().slice(0, 19).replace(/[-:T]/g, "") + "Z" : annotationDate;
            let contents = texts.get(text);
            if (contents == null) { contents = add(pdfString(text)); texts.set(text, contents); }
            // Connections can cross several page bands, unlike person rows.
            for (let page = 0; page < pages; page++) {
                const y0 = Math.max(p.y, bands[page]), y1 = Math.min(p.y + p.h, bands[page + 1]);
                if (y1 <= y0) continue;
                const bottom = PAGE_H - s * (y1 - bands[page]);
                const top = PAGE_H - s * (y0 - bands[page]);
                const id = add("<< /Type /Annot /Subtype /Square /P " + (3 + 2 * page) + " 0 R"
                    + " /Rect [" + n(s * (p.x - m.left)) + " " + n(bottom) + " " + n(s * (p.x + p.w - m.left)) + " " + n(top) + "]"
                    + " /Border [0 0 0] /BS << /W 0 >> /F 0"
                    + " /T " + pdfString(heading)
                    + " /M (" + date + ")"
                    + " /Contents " + contents + " 0 R"
                    + " /AP << /N " + normal + " 0 R >> >>");
                annotations[page].push(id + " 0 R");
            }
        }
    }
    for (let i = 0; i < pages; i++) {
        check?.();
        const band = bands[i + 1] - bands[i];        // высота полосы, единицы чарта
        const axisY = i === pages - 1 ? Math.max(bottomMargin, PAGE_H - s * (band + footer)) : bottomMargin;
        obj(3 + 2 * i, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + PAGE_W + " " + PAGE_H + "]"
            + " /Resources << /XObject << /C " + chartObj + " 0 R /A " + axisObj + " 0 R >> >> /Contents " + (4 + 2 * i) + " 0 R"
            + (annotations[i].length ? " /Annots [" + annotations[i].join(" ") + "]" : "") + " >>");
        stream(4 + 2 * i, "",
            "q\n0 " + n(PAGE_H - s * band) + " " + PAGE_W + " " + n(s * band) + " re W n\n"
            + n(s) + " 0 0 " + n(s) + " " + shiftX + " " + n(PAGE_H - s * (m.H - bands[i])) + " cm\n/C Do\nQ\n"
            + "q\n0 " + n(axisY) + " " + PAGE_W + " " + n(s * footer) + " re W n\n"
            + n(s) + " 0 0 " + n(s) + " " + shiftX + " " + n(axisY) + " cm\n/A Do\nQ");
    }
    stream(chartObj, "/Type /XObject /Subtype /Form /BBox [0 0 " + n(m.W) + " " + n(m.H) + "]"
        + " /Resources << /Font << /F1 " + f0 + " 0 R >> >>", chart);
    const wArr = [];
    for (let g = 1; g < f.numGlyphs; g++) {
        const w = Math.round(f.adv[g] * 1000 / f.upem);
        if (w) wArr.push(g + " [" + w + "]");
    }
    obj(f0, "<< /Type /Font /Subtype /Type0 /BaseFont /LRChart /Encoding /Identity-H"
        + " /DescendantFonts [" + f1 + " 0 R] /ToUnicode " + f4 + " 0 R >>");
    obj(f1, "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /LRChart"
        + " /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >>"
        + " /FontDescriptor " + f2 + " 0 R /DW 1000 /W [" + wArr.join(" ") + "] /CIDToGIDMap /Identity >>");
    obj(f2, "<< /Type /FontDescriptor /FontName /LRChart /Flags 4"
        + " /FontBBox [" + f.bbox.join(" ") + "] /ItalicAngle 0"
        + " /Ascent " + f.asc + " /Descent " + f.desc + " /CapHeight " + f.cap + " /StemV 80"
        + " /FontFile2 " + f3 + " 0 R >>");
    let bin = "";
    for (let i = 0; i < fontBytes.length; i += 8192)
        bin += String.fromCharCode.apply(null, fontBytes.subarray(i, i + 8192));
    stream(f3, "/Length1 " + fontBytes.length, bin);
    // ToUnicode: bfchar gid → Unicode (код из cmap), блоки по 100 записей
    const tu = ["/CIDInit /ProcSet findresource begin", "12 dict begin", "begincmap",
        "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
        "/CMapName /Adobe-Identity-UCS def", "/CMapType 2 def",
        "1 begincodespacerange", "<0000> <ffff>", "endcodespacerange"];
    for (let i = 0; i < f.cmap.length; i += 100) {
        tu.push(Math.min(100, f.cmap.length - i) + " beginbfchar");
        for (let j = i; j < Math.min(i + 100, f.cmap.length); j++)
            tu.push("<" + f.cmap[j][1].toString(16).padStart(4, "0") + "> <"
                + f.cmap[j][0].toString(16).padStart(4, "0") + ">");
        tu.push("endbfchar");
    }
    tu.push("endcmap", "CMapName currentdict /CMap defineresource pop", "end", "end");
    stream(f4, "", tu.join("\n"));
    stream(axisObj, "/Type /XObject /Subtype /Form /BBox [0 0 " + n(m.W) + " " + footer + "]"
        + " /Resources << /Font << /F1 " + f0 + " 0 R >> >>", axis);
    const info = add("<< /Title " + pdfString(metadata.title ?? title)
        + (metadata.creationDate ? " /CreationDate (D:" + metadata.creationDate + ")" : "")
        + (metadata.author ? " /Author " + pdfString(metadata.author) : "")
        + (metadata.subject ? " /Subject " + pdfString(metadata.subject) : "") + " >>");
    for (const [id, body] of extra) obj(id, body);
    const xref = len;
    push("xref\n0 " + (lastObj + 1) + "\n0000000000 65535 f \n");
    for (let i = 1; i <= lastObj; i++)
        push(String(off[i]).padStart(10, "0") + " 00000 n \n");
    push("trailer\n<< /Size " + (lastObj + 1) + " /Root 1 0 R /Info " + info + " 0 R >>\nstartxref\n" + xref + "\n%%EOF");
    return parts.join("");
}

// байты шрифта (кэш): ТГ берёт FONT_B64 импортом tgcloud/lib/font-cyr.js —
// единственный источник; ВК-копия читает тот же файл с диска (это осознанная
// платформенная разница, остальной код блока идентичен)
let FONT_CACHE = null;
function chartFont() {
    return FONT_CACHE ??= b64ToBytes(FONT_B64);
}


// ——— общий канон: экспорт (shorthand-идентификаторы под cjs-module-lexer)
module.exports = { CHART_MAX, CHART_LIMIT_MESSAGE, checkChartLimit, b64ToBytes, chartFont, chartDiagnostics, chartModel, chartPdf, chartRows, chartSvg, fileBaseOf, parseTtf, rangeLevel };
