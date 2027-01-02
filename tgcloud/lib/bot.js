// Общий код TG-бота: настройки, клавиатуры, тексты «сегодня»/«список».
import { db, api, BotApiError } from 'sdk';
import { and, eq, or, inArray, sql } from 'sdk/db';
import { indi, fam, chil, edges, settings, focusView } from '../schema.js';
import { TZ_MS, mskToday } from './astro.cjs';
import { kinLabel, fynny } from './kinship.cjs';
import { todayCalendar } from './today.cjs';
import { exportProgress, mainLayout, focusLayout } from './menu-layout.cjs';
export { focusMarkupState } from './menu-layout.cjs';
import { normalizeSettings, settingPatch } from './settings.cjs';
import { jubileeText, approxOut } from './text.js';
import { findShownRecord, GEDCOM_BACKUP_NAME, REPLY_TARGET_ERROR } from './text.cjs';
import { graftError } from './flat.cjs';
import { localRecord, mskGedcom, DEAT_Y_ABT, DIV_Y_ABT, familyEvent } from './event-time.cjs';
import { weddingEvent } from './event-query.cjs';
import { viewerAnnotations, viewerAnnotationSource, viewerRenderInputs } from './viewer.cjs';
import { createPdfAnnotationText, pdfPersonMetadata, prepareXrefChart } from './annotations.cjs';
import { viewerWithChart, viewerEpub, epubCreators, EPUB_TYPE, epubBase, checkEpubLimit, epubChart, chartBarXrefs } from './epub.cjs';
import { exportPrivacy, redactGedcom } from './export-privacy.cjs';
import { chatFlatArtifacts, gedNoteLines, gedText, gedFictiveDates, packToCsv, flatExportFilename, trimImport } from './parse.cjs';
import { familyXref, focusDepth, focusKeys, focusGraphKeys, focusHasPair, focusWithSpouses, focusListKeys, famsByGenerations, gedcomBacklinks, eventListText, isAnniversary, normalizeFocusRadius } from './tree.cjs';
// фокус-список (focusListText) — канон tree.cjs (с A3): реэкспорт — точки
// импорта handlers не менялись
// чистые функции родословной росписи -+= — общий канон tgcloud/lib/flat.cjs
// (волна A2): handlers берут flatSearch/flatHitKey/treeReport реэкспортом
// ниже; правки — только в .cjs
import { flatTreeText, subsetBranch, flatSearch, flatHitPerson, flatHitKey, treeReport, rootOf, cutLines,
    createFlatAnnotationScope, datelessSearchLine, flatImportCounters } from './flat.cjs';
// реэкспорт: точки импорта handlers не менялись с волны A
export { flatTreeText, subsetBranch, flatSearch, flatHitPerson, flatHitKey, treeReport, rootOf } from './flat.cjs';
export { searchHead, cutLines } from './flat.cjs';
export { focusListText } from './tree.cjs';

export { HELP, helpText, isHelpText } from './text.cjs';

// сколько живёт «Да/Нет»-вопрос на дроп .ged-файла (час)
export const GED_TTL = 3600000;

export async function getSettings(chatId) {
    const row = await db.select({ config: settings.config }).from(settings).where(eq(settings.chatId, chatId)).get();
    return { chatId, ...normalizeSettings(row?.config) };
}

export async function patchSetting(chatId, key, value) {
    const { initial, expression, params } = settingPatch(key, value);
    const parts = expression.split('?').map(part => sql.raw(part));
    const config = params.reduce((expr, param, i) => sql`${expr}${param}${parts[i + 1]}`, parts[0]);
    const [row] = await db.insert(settings).values({ chatId, config: initial })
        .onConflictDoUpdate({ target: settings.chatId, set: { config } })
        .returning({ config: settings.config }).run();
    return normalizeSettings(row.config)[key];
}

const menuMarkup = rows => ({ inline_keyboard: rows.map(row => row.map(([text, callback_data]) => ({ text, callback_data }))) });

export function relMarkup(chatId, s, panel) {
    return menuMarkup(mainLayout('private', s, panel));
}

export function ownerMarkup() {
    return menuMarkup(mainLayout('owner'));
}

export function bellMarkup() {
    return menuMarkup(mainLayout('member'));
}

// ============================== STORE (sdk/db, xref-древо) ==============================
// Источник истины — древо чата с идентичностью по xref (как в гедкоме),
// дословный зеркалон store-слоя VK-бота (lunarreturns.js):
//   indi — персоны (birtD NULL — заглушки-половины свадеб без даты),
//   fam  — пары (husb/wife = xref'ы, marr/div с датами и местами),
//   chil — дети в семье (adopted), edges — рёбра родитель→ребёнок «Имя Д»
//   + состояние сообщений-связей (who/pairCand/famXref).
// «Имя Д» и «Имя+Имя Д» — производные виды (personRows/weddingRows):
// свадьба всегда привязана к xref'ам супругов, поисков «по первому имени»
// нет — тёзки не перехватывают чужие свадьбы. Конвертация старой плоской
// базы = повторный импорт (ЗАМЕНА: старое древо стирается и заливается).

const pkey = r => r.n + " " + r.d;
const keyN = k => k.slice(0, -11);               // имя из ключа
const keyY = k => Number(k.slice(-10, -6));      // год рождения из ключа

const indiRows = chatId => db.select().from(indi).where(eq(indi.chatId, chatId)).all();
const famRowsOf = chatId => db.select().from(fam).where(eq(fam.chatId, chatId)).all();
const chilRows = chatId => db.select().from(chil).where(eq(chil.chatId, chatId)).all();
const edgeRows = chatId => db.select().from(edges).where(eq(edges.chatId, chatId)).all();

// fam/raw-строка по xref
async function getIndi(chatId, xref) {
    if (!xref) return null;
    return (await db.select().from(indi).where(and(eq(indi.chatId, chatId), eq(indi.xref, xref))).get());
}
async function getFam(chatId, xref) {
    if (!xref) return null;
    return (await db.select().from(fam).where(and(eq(fam.chatId, chatId), eq(fam.xref, xref))).get());
}

function nextXref(rows, pref) {
    let max = 0;
    for (const r of rows.filter(r => String(r.xref).startsWith(pref)))
        max = Math.max(max, Number(String(r.xref).slice(pref.length)) || 0);
    return pref + (max + 1);
}
const nextIndiXref = async (chatId, pref) => nextXref(await indiRows(chatId), pref);
const nextFamXref = async (chatId, pref) => nextXref(await famRowsOf(chatId), pref);

// ---- виды: «Имя Д» и «Имя+Имя Д» — выборка из древа ----

// строка indi (с birt_d) в виде записи-события {n,d,h,m,srcH,srcM,dd,dh,dm,dsrcH,dsrcM,sex,plac,xref}
// abt/dabt — квалификатор×гранулярность ДР/смерти (abt = Q*3+G, см.
// lib/parse.cjs): юбилеи по abt!=0 не оповещаются
export const recOfIndi = r => {
    const o = { n: r.name, d: r.birtD };
    if (r.birtAbt) o.abt = r.birtAbt;
    if (r.deatAbt) o.dabt = r.deatAbt;
    if (r.birtH !== null && r.birtH !== undefined) { o.h = r.birtH; o.m = r.birtM ?? 0; }
    if (r.srcH !== null && r.srcH !== undefined) { o.srcH = r.srcH; o.srcM = r.srcM ?? 0; }
    if (r.sex) o.sex = r.sex;
    if (r.deatD || r.deatAbt === DEAT_Y_ABT) {
        if (r.deatD) o.dd = r.deatD;
        if (r.deatH !== null && r.deatH !== undefined) { o.dh = r.deatH; o.dm = r.deatM ?? 0; }
        if (r.dsrcH !== null && r.dsrcH !== undefined) { o.dsrcH = r.dsrcH; o.dsrcM = r.dsrcM ?? 0; }
        if (r.deatPlac) o.dp = r.deatPlac;
    }
    if (r.plac) o.plac = r.plac;
    if (r.note) o.note = r.note;
    o.xref = r.xref;
    return o;
};

// персоны чата (только с датой рождения), порядок вставки
export async function personRows(chatId, source) {
    const rows = (source?.people ?? await indiRows(chatId)).filter(r => r.birtD != null)
        .sort((a, b) => a.id - b.id);
    return rows.map(recOfIndi);
}

// свадьбы чата: fam с marr и хоть одним супругом (имена по xref — точно);
// отсутствующая половина — заглушка «Муж»/«Жена» (персоны в БД нет);
// та же пара+дата у второй семьи (после confirmPair) — один раз
export async function weddingRows(chatId, includeDuplicates = false, source) {
    const fs = [...(source?.families ?? await famRowsOf(chatId))].sort((a, b) => a.id - b.id);
    const nameOf = new Map((source?.people ?? await indiRows(chatId)).map(r => [r.xref, r.name]));
    const out = [], seen = new Set();
    for (const f of fs) {
        if (f.marrD === null || f.marrD === undefined) continue;
        const hn = f.husb ? nameOf.get(f.husb) || null : null;
        const wn = f.wife ? nameOf.get(f.wife) || null : null;
        const o = weddingEvent(f, hn, wn);
        if (!o || !includeDuplicates && seen.has(pkey(o))) continue;
        seen.add(pkey(o));
        out.push(o);
    }
    return out;
}

// запись по ключу «Имя Д» или «Имя+Имя Д»
export async function recordOf(chatId, key) {
    return (await personRows(chatId)).find(r => pkey(r) === key)
        || (await weddingRows(chatId)).find(r => pkey(r) === key)
        || null;
}

// ключ из показанного текста (новый стиль + суффикс: юбилей/🔔 печатает
// приближённые даты через approxOut): точный ключ — как хранение; мимо —
// поиск по отображённой форме (имя ≃ и approxOut(newStyleDate) совпал);
// `_` — маркер нового стиля; нормализация только в общем fallback
export async function recordShownOf(chatId, key) {
    const exact = await recordOf(chatId, key);
    if (exact) return exact;
    return findShownRecord([...await personRows(chatId), ...await weddingRows(chatId)], key);
}

// запись по xref (индивидуальный — даже без birt_d — либо fam-пара со свадьбой)
export async function recordByXref(chatId, xref, kind) {
    const i = kind !== 'family' && await getIndi(chatId, xref);
    if (i && i.birtD != null && kind !== 'dateless') return recOfIndi(i);
    if (kind === 'dateless') return i && i.birtD == null ? { n: i.name, xref, d: null } : null;
    if (kind === 'person') return null;
    const f = await getFam(chatId, xref);
    if (f && f.marrD) return (await weddingRows(chatId, kind === 'family')).find(w => w.fx === xref) || null;
    return null;
}

// ключи «Имя Д» по xref
// есть ли древо чата как структура (fam с хоть одной половиной или хоть
// один ребёнок в fam): гейт выгрузки 🧬/.ged — численность связей «Имя Д»
// (edges) для бездатных древ всегда ноль, хотя выгрузка по xref работает
export async function hasTree(chatId, trace) {
    await trace?.('check.fam');
    const fam = (await famRowsOf(chatId)).some(f => f.husb !== null || f.wife !== null);
    if (fam) return true;
    await trace?.('check.chil');
    return (await chilRows(chatId)).length > 0;
}
export async function keyOfXref(chatId, xref) {
    const i = await getIndi(chatId, xref);
    return i && i.birtD != null ? i.name + " " + i.birtD : null;
}
export async function xrefOfKey(chatId, key) {
    const r = (await indiRows(chatId)).find(x => x.name === keyN(key) && x.birtD === key.slice(-10));
    return r ? r.xref : null;
}

// fam в виде {xref, adhoc, parents/children — ключи «Имя Д», marr, div}
export async function famView(chatId, fx) {
    const f = await getFam(chatId, fx);
    if (!f) return null;
    const parents = await Promise.all([...new Set([f.husb, f.wife].filter(Boolean))].map(x => keyOfXref(chatId, x)));
    const children = await Promise.all((await db.select().from(chil)
        .where(and(eq(chil.chatId, chatId), eq(chil.fam, fx))).all()).sort((a, b) => a.id - b.id)
        .map(r => keyOfXref(chatId, r.indi)));
    return familyView(f, parents, children);
}

function familyView(f, parents, children) {
    return {
        xref: f.xref, adhoc: !!f.adhoc,
        parents: parents.filter(Boolean), children: children.filter(Boolean),
        marr: familyEvent(f.marrD, f.marrAbt, f.marrPlac),
        div: familyEvent(f.divD, f.divAbt, f.divPlac, true),
    };
}
export async function famList(chatId, snapshot) {
    const saved = snapshot && exportRows.get(snapshot);
    const [families, people, children] = saved ? [saved.families, saved.people, saved.children]
        : await Promise.all([famRowsOf(chatId), indiRows(chatId), chilRows(chatId)]);
    const keys = new Map(people.filter(person => person.birtD != null).map(person => [person.xref, person.name + ' ' + person.birtD]));
    const childrenByFamily = new Map();
    for (const child of [...children].sort((a, b) => a.id - b.id)) {
        const key = keys.get(child.indi);
        if (!key) continue;
        if (!childrenByFamily.has(child.fam)) childrenByFamily.set(child.fam, []);
        childrenByFamily.get(child.fam).push(key);
    }
    return [...families].sort((a, b) => a.id - b.id).map(f => familyView(f,
        [...new Set([f.husb, f.wife].filter(Boolean))].map(x => keys.get(x)), childrenByFamily.get(f.xref) ?? []));
}
export async function linkPairs(chatId) {
    return (await edgeRows(chatId)).sort((a, b) => a.id - b.id).map(l => [l.parent, l.child]);
}

// строка-связь в прежнем виде (+adopted из chil семьи связи)
async function linkRowOf(chatId, r) {
    const cx = r.famXref ? await xrefOfKey(chatId, r.child) : null;
    let adopted = false;
    if (r.famXref && cx) {
        const c = (await db.select().from(chil).where(and(eq(chil.chatId, chatId), eq(chil.fam, r.famXref), eq(chil.indi, cx))).get());
        adopted = !!(c && c.adopted);
    }
    return { id: r.id, peerId: chatId, p: r.parent, c: r.child, who: r.who, famXref: r.famXref,
        pairCand: r.pairCand ? JSON.parse(r.pairCand) : null, adopted };
}
export async function linkById(chatId, id) {
    const r = (await db.select().from(edges).where(and(eq(edges.chatId, chatId), eq(edges.id, id))).get());
    return r ? linkRowOf(chatId, r) : null;
}
export async function linksAll(chatId) {
    return Promise.all((await edgeRows(chatId))
        .map(r => linkRowOf(chatId, r)));
}

export async function setLinkCand(link, cand) {
    await db.update(edges).set({ pairCand: cand ? JSON.stringify(cand) : null })
        .where(and(eq(edges.chatId, link.peerId), eq(edges.id, link.id))).run();
    link.pairCand = cand || null;
}

// ---- мутации ----

// событие своё у каждого чата, ключ — имя+дата: повторный триггер с той же
// датой обновляет (только заданные поля), с другой — отдельное событие
// (Георгий 1910 и Георгий 1963). «Имя+Имя Д» — свадьба: пара-заглушка
// (половины без дат рождения) с marr/div
export async function upsertPerson(chatId, rec, plan) {
    if (rec.n.includes("+")) return upsertWedding(chatId, rec, plan);
    const existing = plan ? plan.dated.get(JSON.stringify([rec.n, rec.d])) : rec.d == null ? null
        : await db.select().from(indi).where(eq(indi.chatId, chatId), eq(indi.name, rec.n), eq(indi.birtD, rec.d)).get();
    if (existing) {
        const set = {};
        if (rec.h !== undefined) { set.birtH = rec.h; set.birtM = rec.m ?? 0; }
        if (rec.srcH !== undefined) { set.srcH = rec.srcH; set.srcM = rec.srcM ?? 0; }
        if (rec.dd !== undefined) {
            set.deatD = rec.dd || null;
            if (rec.dh !== undefined) { set.deatH = rec.dh; set.deatM = rec.dm ?? 0; }
            if (rec.dsrcH !== undefined) { set.dsrcH = rec.dsrcH; set.dsrcM = rec.dsrcM ?? 0; }
        } else if (rec.dh !== undefined) { set.deatH = rec.dh; set.deatM = rec.dm ?? 0; }
        if (rec.sex !== undefined) set.sex = rec.sex || null;
        if (rec.plac !== undefined) set.plac = rec.plac || null;
        if (rec.plac2 !== undefined) set.deatPlac = rec.plac2 || null;
        if (rec.note !== undefined) set.note = rec.note || null;
        if (rec.abt !== undefined) set.birtAbt = rec.abt || 0;
        if (rec.dabt !== undefined) set.deatAbt = rec.dabt || 0;
        if (plan) {
            if (Object.keys(set).length) await plan.update?.(indi, existing, set);
            Object.assign(existing, set);
            return recOfIndi(existing);
        }
        if (Object.keys(set).length)
            await db.update(indi).set(set)
                .where(and(eq(indi.chatId, chatId), eq(indi.xref, existing.xref))).run();
        return recOfIndi({ ...existing, ...set });
    }
    const xref = plan ? plan.next('P') : await nextIndiXref(chatId, "P");
    const row = {
        chatId, xref, name: rec.n,
        birtD: rec.d, birtH: rec.h ?? null, birtM: rec.h !== undefined ? (rec.m ?? 0) : null,
        srcH: rec.srcH ?? null, srcM: rec.srcH !== undefined ? (rec.srcM ?? 0) : null,
        deatD: rec.dd ?? null, deatH: rec.dh ?? null, deatM: rec.dh !== undefined ? (rec.dm ?? 0) : null,
        dsrcH: rec.dsrcH ?? null, dsrcM: rec.dsrcH !== undefined ? (rec.dsrcM ?? 0) : null,
        sex: rec.sex ?? null, plac: rec.plac ?? null, deatPlac: rec.plac2 ?? null, note: rec.note ?? null,
        birtAbt: rec.abt ?? 0, deatAbt: rec.dabt ?? 0,
    };
    if (plan) { await plan.person(row); return recOfIndi(row); }
    await db.insert(indi).values(row).run();
    return recOfIndi(row);
}

// заглушка-половина свадьбы: персона без даты (одна на все свадьбы с именем)
async function stubOf(chatId, name, plan) {
    const cur = plan ? plan.stubs.get(name) : (await indiRows(chatId)).find(r => r.name === name && r.birtD == null);
    if (cur) return cur.xref;
    const xref = plan ? plan.next('S') : await nextIndiXref(chatId, "S");
    const row = { chatId, xref, name, birtD: null };
    if (plan) await plan.person(row);
    else await db.insert(indi).values(row).run();
    return xref;
}

export async function weddingByFx(chatId, fx) {
    return (await weddingRows(chatId)).find(w => w.fx === fx) || null;
}

async function upsertWedding(chatId, rec, plan) {
    const [a, b] = rec.n.split("+");
    // повторный триггер «Имя1+Имя2 Д» правит сценар: пара — якорь (без даты),
    // так что дата свадьбы тоже правится; новая пара — новая fam-заглушка
    const nameOf = async x => x ? (plan ? plan.people.get(x) : await getIndi(chatId, x))?.name : null;
    for (const f of (plan ? plan.families.values() : await famRowsOf(chatId))) {
        const hn = await nameOf(f.husb), wn = await nameOf(f.wife);
        if ((hn === a && wn === b) || (hn === b && wn === a)) {
            const fields = {
                marrD: rec.d,
                marrAbt: rec.abt ?? 0,
                ...(rec.plac !== undefined ? { marrPlac: rec.plac || null } : {}),
                ...(rec.note !== undefined ? { note: rec.note || null } : {}),
                ...(rec.dd !== undefined ? { divD: rec.dd || null, divAbt: rec.dabt ?? 0 } : {}),
                ...(rec.plac2 !== undefined ? { divPlac: rec.plac2 || null } : {}),
            };
            if (plan) { await plan.update?.(fam, f, fields); Object.assign(f, fields); return { fx: f.xref }; }
            await db.update(fam).set(fields).where(and(eq(fam.chatId, chatId), eq(fam.xref, f.xref))).run();
            return weddingByFx(chatId, f.xref);
        }
    }
    const ha = await stubOf(chatId, a, plan), hb = await stubOf(chatId, b, plan);
    const xref = plan ? plan.next('W') : await nextFamXref(chatId, "W");
    const row = {
        chatId, xref, adhoc: true, husb: ha, wife: hb,
        marrD: rec.d, marrAbt: rec.abt ?? 0, marrPlac: rec.plac ?? null, note: rec.note ?? null,
        divD: rec.dd ?? null, divAbt: rec.dabt ?? 0, divPlac: rec.plac2 ?? null,
    };
    if (plan) { await plan.family(row); return { fx: xref }; }
    await db.insert(fam).values(row).run();
    return weddingByFx(chatId, xref);
}

function flatWritePlan(writer) {
    const people = new Map(), named = new Map(), stubs = new Map(), dated = new Map(), families = new Map(), children = new Map();
    const counters = flatImportCounters();
    return {
        people, named, stubs, dated, families, children, update: writer?.update,
        next: counters.next,
        async person(row) {
            if (writer) await writer.insert(indi, row);
            people.set(row.xref, row);
            if (!named.has(row.name)) named.set(row.name, []);
            named.get(row.name).push(row);
            if (row.birtD == null) stubs.set(row.name, row);
            else dated.set(JSON.stringify([row.name, row.birtD]), row);
        },
        async family(row) {
            if (writer) await writer.insert(fam, row);
            families.set(row.xref, row);
            counters.family(row.xref);
        },
    };
}

async function writeImportRows(table, rows, journal, label) {
    if (!rows.length) return;
    await journal.checkpoint(`import.write.${label} total=${rows.length}`);
    // Stay below the classic SQLite parameter limit and bound each request's text.
    const encoder = new TextEncoder();
    const columns = [...new Set(rows.flatMap(Object.keys))];
    const limit = Math.min(50, Math.floor(900 / columns.length));
    let from = 0, number = 0, batch = [], bytes = 0;
    const flush = async () => {
        if (!batch.length) return;
        const stage = `import.write.${label} batch=${++number} rows=${batch.length} params=${batch.length * columns.length} data_bytes=${bytes} before=${from}/${rows.length}`;
        journal.step(stage);
        await journal.flush();
        await db.insert(table).values(batch).run();
        from += batch.length;
        if (from === batch.length || from % (limit * 20) === 0 || from === rows.length)
            await journal.checkpoint(`import.write.${label} written=${from}/${rows.length}`);
        batch = [];
        bytes = 0;
    };
    for (const values of rows) {
        const row = Object.fromEntries(columns.map(key => [key, values[key] ?? null]));
        const size = encoder.encode(JSON.stringify(row)).length;
        if (batch.length && (batch.length >= limit || bytes + size > 480 * 1024)) await flush();
        batch.push(row);
        bytes += size;
    }
    await flush();
}

// ============================== РОДОСЛОВНАЯ РОСПИСЬ -+= ==============================
// применить разбор parseTree: персоны (пол по маркеру, note), пары-свадьбы,
// дети; повтор по имя+дата переиспользует персону; родитель должен быть старше
// ребёнка как минимум на 12 лет (иначе связь не пишется, в отчёте ошибка).
// Роспись самодостаточна: корень (герой ветви) — первая персона, не ребёнок
// внутри росписи и не половина пары; его дети привязываются его семьями.
// → { persons, fams, links, errors }
export async function applyTree(chatId, tree, journal, cleared = false, writer, diagnose = !writer) {
    const plan = writer || cleared && journal?.checkpoint ? flatWritePlan(writer) : null;
    const rep = { persons: 0, fams: 0, links: 0, errors: tree.errors.map(e => ({ ...e })) };
    const sexN = i => (i !== null && i !== undefined && tree.persons[i] ? tree.persons[i].sex : null);
    const nameN = i => (i !== null && i !== undefined && tree.persons[i] ? tree.persons[i].rec.n : "");
    const usedSolo = new Set(), weddingXrefs = [], implicitXrefs = new Map();
    // Every wedding consumes a distinct family; aliases are checked against spouses.
    const famForPair = async (mx, fx, md, alias, fields) => {
        const rows = plan ? [...plan.families.values()] : (await famRowsOf(chatId)).sort((a, b) => a.id - b.id);
        const match = familyXref(rows, mx, fx, alias, md, usedSolo);
        const x = match || (plan ? plan.next('W') : await nextFamXref(chatId, "W"));
        usedSolo.add(x);
        const existing = rows.find(f => f.xref === x);
        const mergedInsert = Boolean(writer?.insertCompleteFamily && !existing);
        if (!existing) {
            const row = { chatId, xref: x, adhoc: true, husb: mx || null, wife: fx || null, ...(mergedInsert ? fields : null) };
            if (plan) await plan.family(row);
            else await db.insert(fam).values(row).run();
            rep.fams++;
        }
        if (fields && !mergedInsert) {
            if (plan) {
                const row = plan.families.get(x);
                await writer?.update(fam, row, fields);
                Object.assign(row, fields);
            } else await db.update(fam).set(fields).where(and(eq(fam.chatId, chatId), eq(fam.xref, x))).run();
        }
        if (mx === null || fx === null) usedSolo.add(x);
        return x;
    };
    const xr = []; // индекс persons → xref
    const seen = new Set(); // реально учтённые записи: повторный «Имя Д»
    // (выкладка среди супругов + у родителей) входит в счёт один раз
    if (!plan) await journal?.checkpoint?.(`import.apply.persons total=${tree.persons.length}`);
    const personInterval = Math.max(250, Math.ceil(tree.persons.length / 8));
    for (let i = 0; i < tree.persons.length; i++) {
        const p = tree.persons[i], rec = p.rec;
        let x;
        if (rec.d === undefined && !rec.n.includes("+")) {
            const named = !p.spouseLine ? [] : plan ? (plan.named.get(rec.n) ?? []) : (await indiRows(chatId)).filter(r => r.name === rec.n);
            x = named.length === 1 ? named[0].xref : await stubOf(chatId, rec.n, plan);
            const fields = { sex: p.sex || null, ...(p.note ? { note: p.note } : {}), ...(rec.plac ? { plac: rec.plac } : {}) };
            const death = rec.dd || rec.dabt === DEAT_Y_ABT ? { deatD: rec.dd, deatH: rec.dh ?? null, deatM: rec.dm ?? null,
                dsrcH: rec.dsrcH ?? null, dsrcM: rec.dsrcM ?? null, deatPlac: rec.plac2 ?? null, deatAbt: rec.dabt ?? 0 } : null;
            if (plan) {
                const row = plan.people.get(x);
                await writer?.update(indi, row, fields);
                if (death) await writer?.update(indi, row, death);
                Object.assign(row, fields, death);
            }
            else {
                const match = and(eq(indi.chatId, chatId), eq(indi.xref, x));
                await db.update(indi).set(fields).where(match).run();
                if (death) await db.update(indi).set(death).where(match).run();
            }
        } else {
            const r = await upsertPerson(chatId, Object.assign({ sex: p.sex, note: p.note }, rec), plan);
            x = r ? r.xref : null;
        }
        xr.push(x);
        if (x != null && !seen.has(x)) { seen.add(x); rep.persons++; }
        if (!plan && journal && i + 1 < tree.persons.length && (i === 24 || i === 99 || (i + 1) % personInterval === 0)) {
            const stage = `import.apply.persons processed=${i + 1}/${tree.persons.length} persons=${rep.persons}`;
            if (journal.checkpoint) await journal.checkpoint(stage);
            else journal.step(stage);
        }
    }
    if (!plan) {
        if (journal?.checkpoint) await journal.checkpoint(`import.apply.families persons=${rep.persons}`);
        else journal?.step(`import.apply.families persons=${rep.persons}`);
    }
    for (const ch of tree.children) {
        if (ch.w != null || implicitXrefs.has(ch.o)) continue;
        const parent = tree.persons[ch.m ?? ch.f]?.rec, child = tree.persons[ch.c].rec;
        if (parent?.d && child.d && Number(child.d.slice(0, 4)) - Number(parent.d.slice(0, 4)) < 12) continue;
        implicitXrefs.set(ch.o, await famForPair(ch.m != null ? xr[ch.m] : null, ch.f != null ? xr[ch.f] : null));
    }
    for (const [wi, w] of tree.weddings.entries()) {
        const mx = w.m !== null ? xr[w.m] : null, fx = w.f !== null ? xr[w.f] : null;
        if (!mx && !fx) continue;
        const fields = {
            marrD: w.rec.d ?? null, marrAbt: w.rec.abt ?? 0, marrPlac: w.rec.plac ?? null, note: w.note || null,
            divD: w.rec.dd ?? null, divAbt: w.rec.dabt ?? 0, divPlac: w.rec.plac2 ?? null,
        };
        weddingXrefs[wi] = await famForPair(mx, fx, w.rec.d, w.xref, fields);
    }
    if (!plan) await journal?.checkpoint?.(`import.apply.children families=${rep.fams}`);
    const childInterval = Math.max(250, Math.ceil(tree.children.length / 8));
    for (const [index, ch] of tree.children.entries()) {
        if (!plan && journal?.checkpoint && index > 0 && index % childInterval === 0)
            await journal.checkpoint(`import.apply.children processed=${index}/${tree.children.length} children=${rep.links}`);
        const cx = xr[ch.c];
        if (!cx) continue;
        const cd = tree.persons[ch.c].rec.d ?? null;
        const ps = [];
        for (const pi of ["m", "f"]) {
            if (ch[pi] === null || !xr[ch[pi]]) continue;
            const pd = tree.persons[ch[pi]].rec.d ?? null;
            if (pd && cd && Number(cd.slice(0, 4)) - Number(pd.slice(0, 4)) < 12) {
                rep.errors.push({ line: 0, msg: "родитель «" + nameN(ch[pi]) + " " + pd
                    + "» слишком молод для «" + nameN(ch.c) + " " + cd + "»" });
                continue;
            }
            ps.push({ x: xr[ch[pi]], sex: sexN(ch[pi]) });
        }
        if (!ps.length) continue;
        // муж — первым: famForPair хранит пару {husb, wife} по xref'ам
        ps.sort((a, b) => (a.sex === "M" ? -1 : 1) - (b.sex === "M" ? -1 : 1));
        let fxx;
        if (ch.w != null && ps.length === [ch.m, ch.f].filter(p => p != null).length)
            fxx = weddingXrefs[ch.w];
        else if (ps.length === 2) fxx = await famForPair(ps[0].x, ps[1].x);
        else {
            const key = ch.o ?? ps[0].x;
            if (!implicitXrefs.has(key)) implicitXrefs.set(key,
                await famForPair(ps[0].sex === "M" ? ps[0].x : null, ps[0].sex !== "M" ? ps[0].x : null));
            fxx = implicitXrefs.get(key);
        }
        const key = JSON.stringify([fxx, cx]);
        const has = plan ? plan.children.has(key) : await db.select().from(chil)
            .where(and(eq(chil.chatId, chatId), eq(chil.fam, fxx), eq(chil.indi, cx))).get();
        if (!has) {
            const row = { chatId, fam: fxx, indi: cx };
            if (plan) {
                if (writer) await writer.insert(chil, row);
                plan.children.set(key, row);
            }
            else await db.insert(chil).values(row).run();
            rep.links++;
        }
    }
    // роспись без гедкома тоже восстанавливает интерактивные связи (edges) — иначе
    // /gedcom после импорта росписи .txt не видит связей
    if (writer && !diagnose) {
        for (const edge of missingEdges(chatId, [...plan.people.values()], plan.families.values(), plan.children.values(), []))
            await writer.insert(edges, edge);
    } else if (plan && !writer) {
        const people = [...plan.people.values()], families = [...plan.families.values()], children = [...plan.children.values()];
        await writeImportRows(indi, people, journal, 'persons');
        await writeImportRows(fam, families, journal, 'families');
        await writeImportRows(chil, children, journal, 'children');
        await writeImportRows(edges, [...missingEdges(chatId, people, families, children, [])], journal, 'edges');
    } else {
        if (journal?.checkpoint) await journal.checkpoint(`import.apply.edges children=${rep.links}`);
        else journal?.step('import.apply.edges');
        await restoreEdges(chatId, journal);
    }
    if (diagnose) rep.chartWarnings = await importChartWarnings(chatId, journal);
    return rep;
}

// ---- правка ветви: резать и прививать ----

// обновить поля персоны по xref (правка героя по якорю цитаты); поля, не
// заданные в rec, не перетираются; имя и дата рождения — тоже правимы.
// full=true — полная замена: не заданные поля стираются (кроме пола — он
// меняется только явным rec.sex). Смена имени/даты переименовывает ключ
// в связях (edges), фокус-строках (focus_view) и кандидатах-свадьбах
// (ВК-копия: lunarreturns.js, setPersonByXref)
export async function setPersonByXref(chatId, xref, rec, full = false) {
    const old = await getIndi(chatId, xref);
    const set = {};
    if (rec.n !== undefined) set.name = rec.n;
    if (rec.d !== undefined) set.birtD = rec.d;
    if (full) {
        set.birtH = rec.h ?? null; set.birtM = rec.h !== undefined ? (rec.m ?? 0) : null;
        set.srcH = rec.srcH ?? null; set.srcM = rec.srcH !== undefined ? (rec.srcM ?? 0) : null;
        set.deatD = rec.dd ?? null;
        set.deatH = rec.dh ?? null; set.deatM = rec.dh !== undefined ? (rec.dm ?? 0) : null;
        set.dsrcH = rec.dsrcH ?? null; set.dsrcM = rec.dsrcH !== undefined ? (rec.dsrcM ?? 0) : null;
        set.plac = rec.plac ?? null;
        set.note = rec.note ?? null;
        set.birtAbt = rec.abt ?? 0;
        set.deatAbt = rec.dabt ?? 0;
    } else {
        if (rec.abt !== undefined) set.birtAbt = rec.abt || 0;
        if (rec.dabt !== undefined) set.deatAbt = rec.dabt || 0;
        if (rec.h !== undefined) { set.birtH = rec.h; set.birtM = rec.m ?? 0; }
        if (rec.srcH !== undefined) { set.srcH = rec.srcH; set.srcM = rec.srcM ?? 0; }
        if (rec.dd !== undefined) {
            set.deatD = rec.dd || null;
            if (rec.dh !== undefined) { set.deatH = rec.dh; set.deatM = rec.dm ?? 0; }
            if (rec.dsrcH !== undefined) { set.dsrcH = rec.dsrcH; set.dsrcM = rec.dsrcM ?? 0; }
        } else if (rec.dh !== undefined) { set.deatH = rec.dh; set.deatM = rec.dm ?? 0; }
        if (rec.plac !== undefined) set.plac = rec.plac || null;
        if (rec.note !== undefined) set.note = rec.note || null;
    }
    if (rec.sex !== undefined) set.sex = rec.sex || null;
    if (Object.keys(set).length)
        await db.update(indi).set(set)
            .where(and(eq(indi.chatId, chatId), eq(indi.xref, xref))).run();
    // смена имени/даты — переименовать ключ персоны в связях, фокус-строках
    // и кандидатах-свадьбах (ветка и связи остаются при герое)
    if (old && old.birtD != null && (set.name !== undefined || set.birtD !== undefined)) {
        const oldKey = old.name + " " + old.birtD;
        const newKey = (set.name !== undefined ? set.name : old.name)
            + " " + (set.birtD !== undefined ? set.birtD : old.birtD);
        if (newKey !== oldKey) await rekeyPerson(chatId, oldKey, newKey);
    }
    return (await personRows(chatId)).find(r => r.xref === xref) || null;
}

// ключ персоны сменился: перевесить связи (parent/child), фокус-строки и
// кандидаты-свадьбы на новый ключ — иначе ветка «теряет» героя
// (ВК-копия: lunarreturns.js, rekeyPerson; в ВК фокус-таблицы нет)
async function rekeyPerson(chatId, oldKey, newKey) {
    const oldName = keyN(oldKey), newName = keyN(newKey);
    await db.update(edges).set({ parent: newKey })
        .where(and(eq(edges.chatId, chatId), eq(edges.parent, oldKey))).run();
    await db.update(edges).set({ child: newKey })
        .where(and(eq(edges.chatId, chatId), eq(edges.child, oldKey))).run();
    await db.update(focusView).set({ pkey: newKey })
        .where(and(eq(focusView.chatId, chatId), eq(focusView.pkey, oldKey))).run();
    for (const l of (await edgeRows(chatId)).filter(l => l.pairCand)) {
        const cur = JSON.parse(l.pairCand);
        let changed = false;
        for (const c of cur) {
            if (oldName !== newName && c.pair
                && keyN(c.pair).split("+").some(n => n === oldName)) {
                c.pair = keyN(c.pair).split("+").map(n => n === oldName ? newName : n).join("+")
                    + " " + c.pair.slice(-10); // дата свадьбы — своя, не трогается
                changed = true;
            }
            if (c.other === oldKey) { c.other = newKey; changed = true; }
        }
        if (changed)
            await db.update(edges).set({ pairCand: JSON.stringify(cur) })
                .where(and(eq(edges.chatId, chatId), eq(edges.id, l.id))).run();
    }
}

// точечная правка триггера: якорь-цитата — персона; rec заменяет запись
// ПОЛНОСТЬЮ (не заданные поля стираются), пол не трогается, ветвь и связи
// целы (ключи переименовываются). null — якорь не персона (правки нет);
// новый ключ занят — не отказ, а суффикс «~xref» правимой персоны
// (ВК-копия: lunarreturns.js, editTrigger)
export async function editTrigger(chatId, anchorKey, rec, target, conflicts) {
    if (target) {
        const current = await recordByXref(chatId, target.fx ?? target.xref, target.fx ? 'family' : 'person');
        if (!current || pkey(current) !== anchorKey) return { error: 'Карточка устарела' };
        const all = [...await personRows(chatId), ...await weddingRows(chatId, true)];
        if (!rec.d || conflicts.keyTaken(all, current, rec)) return { error: 'Новый ключ уже занят или не содержит даты.' };
        if (current.fx) {
            if (rec.n !== current.n) return { error: 'При правке свадьбы состав пары не меняется.' };
            await db.update(fam).set({ marrD: rec.d, marrAbt: rec.abt ?? 0, marrPlac: rec.plac ?? null,
                divD: rec.dd ?? null, divAbt: rec.dabt ?? 0, divPlac: rec.plac2 ?? null, note: rec.note ?? null })
                .where(and(eq(fam.chatId, chatId), eq(fam.xref, current.fx))).run();
            return { rec: await recordByXref(chatId, current.fx, 'family') };
        }
        if (rec.n.includes('+')) return { error: 'Исправьте имя и дату персоны.' };
        if (pkey(rec) !== anchorKey && all.filter(row => pkey(row) === anchorKey).length > 1
            && (await edgeRows(chatId)).some(edge => edge.parent === anchorKey || edge.child === anchorKey || edge.pairCand?.includes(current.n)))
            return { error: 'У общего ключа есть неоднозначные связи. Сначала проверьте их.' };
        return { rec: await setPersonByXref(chatId, current.xref, rec, true) };
    }
    const xref = await xrefOfKey(chatId, anchorKey);
    if (!xref) return null;
    if (rec.n + " " + rec.d !== anchorKey
        && (await indiRows(chatId)).some(r => r.xref !== xref && r.name === rec.n && r.birtD === rec.d))
        rec.n = rec.n.replace(/ ~\S+$/, "") + " ~" + xref;
    return { rec: await setPersonByXref(chatId, xref, rec, true) };
}

// резать ветвь персоны xref молча: все fams, где xref/потомок — половина,
// каскадно вниз; удалаются: потомки (записи indi), семьи ветви, ребра chil,
// связи edges и фокус-строки; вторые половины ветви — тоже, ПОКА они не
// участники семей вне ветви (тогда запись остаётся, связи рвутся, запись живёт)
async function cutBranch(chatId, px, extraNames = []) {
    const famRows = (await famRowsOf(chatId)).sort((a, b) => a.id - b.id);
    const kidsOfFam = new Map();
    for (const r of (await db.select().from(chil).where(eq(chil.chatId, chatId)).all())
        .sort((a, b) => a.id - b.id)) {
        if (!kidsOfFam.has(r.fam)) kidsOfFam.set(r.fam, []);
        kidsOfFam.get(r.fam).push(r.indi);
    }
    // интерактивные связи: «родитель(ключ) → дети(xref)» — цепочка по edges
    const rows0 = await indiRows(chatId);
    const keyOf = new Map(rows0.map(r => [r.xref, r.name + " " + r.birtD]));
    const kidsOfKey = new Map();
    for (const l of await edgeRows(chatId)) {
        const c = (await xrefOfKey(chatId, l.child));
        if (!c) continue;
        if (!kidsOfKey.has(l.parent)) kidsOfKey.set(l.parent, []);
        if (!kidsOfKey.get(l.parent).includes(c)) kidsOfKey.get(l.parent).push(c);
    }
    const inF = new Set();      // fam-xref'ы ветви
    const D = new Set([px]);    // потомки
    let frontier = [px];
    while (frontier.length) {
        const nf = [];
        for (const f of famRows) {
            if (inF.has(f.xref)) continue;
            const halves = [f.husb, f.wife].filter(Boolean);
            if (!halves.some(h => D.has(h))) continue;
            inF.add(f.xref);
            for (const c of kidsOfFam.get(f.xref) || [])
                if (!D.has(c)) { D.add(c); nf.push(c); }
        }
        for (const x of frontier)
            for (const c of kidsOfKey.get(keyOf.get(x)) || [])
                if (!D.has(c)) { D.add(c); nf.push(c); }
        frontier = nf;
    }
    const fams = [...inF];
    // Половина остаётся, если вне ветви она супруг или ребёнок семьи.
    const outF = new Set(famRows.filter(f => !inF.has(f.xref)).map(f => f.xref));
    const victims = new Set();
    for (const x of D) if (x !== px) victims.add(x);
    for (const fx of fams) {
        const f = famRows.find(t => t.xref === fx);
        for (const h of [f.husb, f.wife]) {
            if (!h || D.has(h)) continue;
            const outside = famRows.some(t => outF.has(t.xref)
                && (t.husb === h || t.wife === h || (kidsOfFam.get(t.xref) || []).includes(h)));
            if (!outside) victims.add(h);
        }
    }
    const rows = await indiRows(chatId);
    const victimKeys = new Set([...victims]
        .map(x => { const r = rows.find(t => t.xref === x); return r ? r.name + " " + r.birtD : null; })
        .filter(Boolean));
    // свадьбы-заглушки («Имя1+Имя2 Д») пары ветви: половины-заглушки по именам
    // попали в срез — fam-заглушки удаляем, иначе после прививки двойные события
    const names = new Set([...victimKeys].map(k => k.slice(0, -11)));
    const heroRow = rows.find(t => t.xref === px);
    if (heroRow) names.add(heroRow.name);
    // персонажи прививаемой росписи: их свадьбы-заглушки (пары по именам) — тоже
    for (const n of extraNames) names.add(n);
    let stubDel = 0;
    for (const f of famRows) {
        if (inF.has(f.xref) || !f.husb || !f.wife) continue;
        const hn = rows.find(t => t.xref === f.husb && t.birtD == null);
        const wn = rows.find(t => t.xref === f.wife && t.birtD == null);
        if (hn && wn && names.has(hn.name) && names.has(wn.name)) {
            await db.delete(fam).where(and(eq(fam.chatId, chatId), eq(fam.xref, f.xref))).run();
            await db.delete(chil).where(and(eq(chil.chatId, chatId), eq(chil.fam, f.xref))).run();
            stubDel++;
        }
    }
    // сами жертвы, их fams/chil, связи по ключам, кандидаты-свадьбы, фокус-строки
    for (const x of victims)
        await db.delete(indi).where(and(eq(indi.chatId, chatId), eq(indi.xref, x))).run();
    for (const fx of fams)
        await db.delete(fam).where(and(eq(fam.chatId, chatId), eq(fam.xref, fx))).run();
    const chConds = [];
    if (fams.length) chConds.push(inArray(chil.fam, fams));
    if (victims.size) chConds.push(inArray(chil.indi, [...victims]));
    if (chConds.length)
        await db.delete(chil).where(and(eq(chil.chatId, chatId), or(...chConds))).run();
    if (victimKeys.size)
        for (const k of victimKeys)
            await db.delete(edges).where(and(eq(edges.chatId, chatId),
                or(eq(edges.parent, k), eq(edges.child, k)))).run();
    for (const l of (await edgeRows(chatId)).filter(l => l.pairCand)) {
        const cur = JSON.parse(l.pairCand);
        // кандидаты-свадьбы с половинами-жертвами отваливаются (как в deleteEventCascade)
        const cand = cur.filter(c2 => !keyN(c2.pair).split("+").some(n => names.has(n)));
        if (cand.length !== cur.length)
            await db.update(edges).set({ pairCand: cand.length ? JSON.stringify(cand) : null })
                .where(and(eq(edges.chatId, chatId), eq(edges.id, l.id))).run();
    }
    for (const r of (await db.select().from(focusView).where(eq(focusView.chatId, chatId)).all()))
        if (victimKeys.has(r.pkey)) await db.delete(focusView).where(eq(focusView.id, r.id)).run();
    return { cut: victims.size, fams: fams.length + stubDel };
}

// правка ветви: цитируемый anchorKey — герой росписи tree. Молча: старая ветвь
// срезается (cutBranch), поля героя обновляются по строке героя росписи (имя и
// дата рождения правимы), новая ветвь прививается applyTree'ом. Цитируемый
// не найден или структура небезопасна — отказ до любых записей.
// Роспись РАДИУСА (chatFlatText по keys — .ged.txt третьего прицепа 🧬) несёт
// героя ВНУТРИ древа (первым корнем идёт старший предок) и открывается
// меткой NOT_FOR_GRAFT: радиус не несёт всех потомков героя, прививка
// обновила бы связи лишь частично. Такая роспись отвергается — правки нет,
// ответ-ошибка предлагает родословную роспись -+= тапа «-+=». Мимо якоря метка резке
// мешает, а добавлению нет: merge росписи радиуса в чистый чат работает как прежде
export async function cutAndGraft(chatId, anchorKey, tree, trim = false) {
    const error = graftError(tree, anchorKey, await personRows(chatId));
    if (error || !(await xrefOfKey(chatId, anchorKey)))
        return { persons: 0, fams: 0, links: 0, errors: [], graftError: error || REPLY_TARGET_ERROR };
    const px = await xrefOfKey(chatId, anchorKey);
    const root = rootOf(tree);
    if (trim) {
        trimImport(tree);
        const trimmedError = graftError(tree, anchorKey, (await personRows(chatId)).filter(r => r.xref !== px));
        if (trimmedError) return { persons: 0, fams: 0, links: 0, errors: [], graftError: trimmedError };
    }
    const cut = await cutBranch(chatId, px,
        tree.persons.map(p => p.rec.n)); // свадьбы-заглушки пар росписи тоже срезаются
    if (trim && root) await db.update(indi).set({ deatPlac: null })
        .where(and(eq(indi.chatId, chatId), eq(indi.xref, px))).run();
    await setPersonByXref(chatId, px, Object.assign({ sex: root.sex, note: root.note }, root.rec), trim);
    const rep = await applyTree(chatId, tree);
    await restoreEdges(chatId);
    return Object.assign(rep, { cut: cut.cut, famsCut: cut.fams });
}

// восстановление интерактивных связей (edges) после резки-прививки: у fam с
// детьми — по ребру на каждого реального родителя-половину; ребро
// (родитель → ребёнок) уже есть где-либо в чате — не дублируем
// (ВК-копия: lunarreturns.js, restoreEdges)
async function restoreEdges(chatId, journal) {
    const families = (await famRowsOf(chatId)).sort((a, b) => a.id - b.id);
    let written = 0;
    for (const edge of missingEdges(chatId, await indiRows(chatId), families, await chilRows(chatId), await edgeRows(chatId))) {
        await db.insert(edges).values(edge).run();
        if (journal?.checkpoint && ++written % 500 === 0) await journal.checkpoint(`import.apply.edges written=${written}`);
    }
}

function* missingEdges(chatId, rows, families, children, existing) {
    const keyOf = new Map(rows.filter(r => r.birtD != null).map(r => [r.xref, r.name + " " + r.birtD]));
    const seen = new Set(existing.map(l => JSON.stringify([l.parent, l.child])));
    const byFamily = new Map();
    for (const child of children) {
        if (!byFamily.has(child.fam)) byFamily.set(child.fam, []);
        if (keyOf.has(child.indi)) byFamily.get(child.fam).push(keyOf.get(child.indi));
    }
    for (const f of families) {
        const kids = byFamily.get(f.xref) ?? [];
        if (!kids.length) continue;
        for (const h of [f.husb, f.wife].filter(Boolean)) {
            if (!keyOf.get(h)) continue;
            for (const k of kids) {
                const parent = keyOf.get(h), key = JSON.stringify([parent, k]);
                if (seen.has(key)) continue;
                seen.add(key);
                yield { chatId, parent, child: k, who: 'p', famXref: f.xref };
            }
        }
    }
}
// добавить связь родитель→ребёнок; who — кто из двоих пришёл новым триггером.
// Интерактивная семья — adhoc fam на ребёнка: второй родитель добирается в
// неё же (третий — отдельной fam); ребро уже есть — dup
export async function addLink(chatId, parentKey, childKey, who) {
    const same = (await edgeRows(chatId)).find(l => l.parent === parentKey && l.child === childKey);
    if (same) return { link: await linkRowOf(chatId, same), dup: true };
    const px = await xrefOfKey(chatId, parentKey), cx = await xrefOfKey(chatId, childKey);
    if (!px || !cx) return { link: null, dup: false };
    const Ch = t => [and(eq(chil.chatId, chatId), eq(chil.fam, t.xref), eq(chil.indi, cx))];
    // adhoc-семья ребёнка (первая по порядку, где он в chil)
    let adhocFam = null;
    for (const f of (await famRowsOf(chatId)).sort((a, b) => a.id - b.id)) {
        const found = await db.select().from(chil).where(...Ch(f)).all();
        if (f.adhoc && found.length) { adhocFam = f; break; }
    }
    let fx;
    const newAdhocFam = async () => {
        const x = await nextFamXref(chatId, "L");
        await db.insert(fam).values({ chatId, xref: x, adhoc: true, husb: px, wife: null }).run();
        await db.insert(chil).values({ chatId, fam: x, indi: cx }).run();
        return x;
    };
    if (!adhocFam) fx = await newAdhocFam();
    else if (adhocFam.husb === null) {
        await db.update(fam).set({ husb: px }).where(and(eq(fam.chatId, chatId), eq(fam.xref, adhocFam.xref))).run();
        fx = adhocFam.xref;
    } else if (adhocFam.wife === null) {
        await db.update(fam).set({ wife: px }).where(and(eq(fam.chatId, chatId), eq(fam.xref, adhocFam.xref))).run();
        fx = adhocFam.xref;
    } else fx = await newAdhocFam(); // оба места заняты — ещё один родитель отдельной fam
    if (adhocFam && adhocFam.xref === fx) {
        const has = await db.select().from(chil).where(...Ch({ xref: fx })).all();
        if (!has.length)
            await db.insert(chil).values({ chatId, fam: fx, indi: cx }).run(); // INSERT OR IGNORE
    }
    await db.insert(edges).values({ chatId, parent: parentKey, child: childKey, who, famXref: fx }).run();
    const link = (await edgeRows(chatId)).find(l => l.parent === parentKey && l.child === childKey);
    return { link: await linkRowOf(chatId, link), dup: false };
}

// все родители ребёнка в чате
export async function parentKeys(chatId, childKey) {
    return [...new Set((await edgeRows(chatId)).filter(l => l.child === childKey).map(l => l.parent))];
}

async function normalizeFam(chatId, fx, expectedId = null) {
    const f = await getFam(chatId, fx);
    if (!f || expectedId !== null && f.id !== expectedId) return;
    const parents = [f.husb, f.wife].filter(Boolean).length;
    const children = await db.select().from(chil).where(and(eq(chil.chatId, chatId), eq(chil.fam, fx))).all();
    const linksN = (await edgeRows(chatId)).filter(l => l.famXref === fx).length;
    if (parents === 0 || (children.length === 0 && linksN === 0 && parents < 2 && !f.marrD)) {
        const deleted = await db.delete(fam).where(and(eq(fam.chatId, chatId), eq(fam.id, f.id))).run();
        if (deleted.rowsAffected && children.length)
            await db.delete(chil).where(and(eq(chil.chatId, chatId), inArray(chil.id, children.map(c => c.id)))).run();
    }
}

// кандидаты-свадьбы (интерактивное связывание): fam с marr, где половина
// имени — текущий родитель; когда у ребёнка два родителя — вторая половина
// другой родитель; свадьба позже рождения родителя (родителей); релевантные —
// по близости года свадьбы к году рождения ребёнка; при известном поле
// учитывается порядок в имени («первый — М, второй — Ж», как в confirmPair);
// свадьба уже на семье связи кандидатом не бывает
export async function pairRecords(chatId, link) {
    const cy = keyY(link.c), pn = keyN(link.p), out = [], seen = new Set();
    const persons = await personRows(chatId);
    const byKey = pk => persons.find(x => pkey(x) === pk);
    // половина пары согласуется с известным полом? (первая половина — М)
    const posMatch = (pk, isFirst) => {
        const r = byKey(pk);
        if (!r || !r.sex) return true;
        return r.sex === "M" ? isFirst : !isFirst;
    };
    const others = (await parentKeys(chatId, link.c)).filter(o => o !== link.p);
    for (const w of await weddingRows(chatId)) {
        if (w.fx === link.famXref) continue;
        const halves = w.n.split("+");
        const wy = keyY(pkey(w));
        if (others.length) {
            let hit = false;
            for (const o of others) {
                const a = halves[0] === pn && halves[1] === keyN(o);
                const b = halves[1] === pn && halves[0] === keyN(o);
                if (!a && !b) continue;
                if (!posMatch(link.p, halves[0] === pn) || !posMatch(o, halves[0] === keyN(o))) continue;
                if (wy <= keyY(link.p) || wy <= keyY(o)) continue;
                hit = true;
                if (!seen.has(pkey(w))) { seen.add(pkey(w)); out.push({ pair: pkey(w), other: o, wy, fx: w.fx }); }
            }
            if (!hit) continue;
        } else {
            // родитель пока один: кандидат — вторая половина «Имя+Имя», ключа у неё нет
            const i = halves.indexOf(pn);
            if (i !== 0 && i !== 1) continue;
            if (!posMatch(link.p, i === 0)) continue;
            if (wy <= keyY(link.p)) continue;
            if (seen.has(pkey(w))) continue;
            seen.add(pkey(w));
            out.push({ pair: pkey(w), other: i === 0 ? halves[1] : halves[0], wy, fx: w.fx });
        }
    }
    return out.sort((a, b) => Math.abs(a.wy - cy) - Math.abs(b.wy - cy)).slice(0, 5);
}

// заглушка без семьи и без детей — мусор после привязки свадьбы
async function dropStubIfOrphan(chatId, xref) {
    const i = await getIndi(chatId, xref);
    if (!i || i.birtD == null) return;
    if (await getFam(chatId, xref)) return;
    const famsRefTo = (await famRowsOf(chatId)).filter(x => x.husb === xref || x.wife === xref);
    if (famsRefTo.length) return;
    if ((await db.select().from(chil).where(and(eq(chil.chatId, chatId), eq(chil.indi, xref))).all()).length) return;
    await db.delete(indi).where(and(eq(indi.chatId, chatId), eq(indi.xref, xref))).run();
}

// подтвердить свадьбу: marr/div кандидата крепится к семье связи точно
// (по xref, без угадывания имён); пара-заглушка без детей убирается вместе
// с заглушками; пол родителей — по порядку половин (первый — М, второй — Ж)
export async function confirmPair(chatId, link, cand) {
    const f = await getFam(chatId, link.famXref);
    if (!f) return null;
    const w = cand.fx ? await getFam(chatId, cand.fx) : null;
    if (w && w.xref !== f.xref) {
        const fps = new Set([f.husb, f.wife].filter(Boolean));
        const wps = [w.husb, w.wife].filter(Boolean);
        const wKids = (await db.select().from(chil).where(and(eq(chil.chatId, chatId), eq(chil.fam, w.xref))).all()).length;
        if (wps.length && wps.every(x => fps.has(x))) {
            // та же пара (другая fam): детей и связи переносим в неё, дубль уходит
            const kids = await db.select().from(chil).where(and(eq(chil.chatId, chatId), eq(chil.fam, f.xref))).all();
            for (const r of kids) {
                const has = await db.select().from(chil)
                    .where(and(eq(chil.chatId, chatId), eq(chil.fam, w.xref), eq(chil.indi, r.indi))).get();
                if (!has) await db.insert(chil).values({ chatId, fam: w.xref, indi: r.indi, adopted: r.adopted }).run();
            }
            for (const e of (await edgeRows(chatId)).filter(e => e.famXref === f.xref))
                await db.update(edges).set({ famXref: w.xref }).where(eq(edges.id, e.id)).run();
            await db.delete(chil).where(and(eq(chil.chatId, chatId), eq(chil.fam, f.xref))).run();
            await db.delete(fam).where(and(eq(fam.chatId, chatId), eq(fam.xref, f.xref))).run();
            link.famXref = w.xref;
            f.xref = w.xref;
        } else if (wKids === 0) {
            // пара-заглушка (или бездетная пара): marr/div переезжает, fam уходит
            await db.update(fam).set({ marrD: w.marrD, marrAbt: w.marrAbt ?? 0, marrPlac: w.marrPlac, divD: w.divD, divAbt: w.divAbt ?? 0, divPlac: w.divPlac })
                .where(and(eq(fam.chatId, chatId), eq(fam.xref, f.xref))).run();
            await db.delete(chil).where(and(eq(chil.chatId, chatId), eq(chil.fam, w.xref))).run();
            for (const e of (await edgeRows(chatId)).filter(e => e.famXref === w.xref))
                await db.update(edges).set({ famXref: null }).where(eq(edges.id, e.id)).run();
            await db.delete(fam).where(and(eq(fam.chatId, chatId), eq(fam.xref, w.xref))).run();
            for (const x of wps) await dropStubIfOrphan(chatId, x);
        } else {
            // семья с детьми (напр., из гедкома): копируем marr, её не трогаем
            await db.update(fam).set({ marrD: w.marrD, marrAbt: w.marrAbt ?? 0, marrPlac: w.marrPlac, divD: w.divD, divAbt: w.divAbt ?? 0, divPlac: w.divPlac })
                .where(and(eq(fam.chatId, chatId), eq(fam.xref, f.xref))).run();
        }
    }
    const [n1, n2] = cand.pair.slice(0, -11).split("+");
    for (const pk of [link.p, ...(await parentKeys(chatId, link.c))]) {
        const x = await xrefOfKey(chatId, pk);
        if (!x) continue;
        if (keyN(pk) === n1) await db.update(indi).set({ sex: "M" }).where(and(eq(indi.chatId, chatId), eq(indi.xref, x))).run();
        else if (keyN(pk) === n2) await db.update(indi).set({ sex: "F" }).where(and(eq(indi.chatId, chatId), eq(indi.xref, x))).run();
    }
    await db.update(edges).set({ pairCand: null }).where(and(eq(edges.chatId, chatId), eq(edges.id, link.id))).run();
    link.pairCand = null;
    return famView(chatId, f.xref);
}

// очистить древо чата (замена при импорте; настройки остаются)
export async function clearChatTree(chatId, journal, deleteStage) {
    await journal?.checkpoint?.('import.clear.start');
    await deleteStage?.('clear.views');
    await clearDatelessViews(chatId);
    await deleteStage?.('clear.indi');
    await db.delete(indi).where(eq(indi.chatId, chatId)).run();
    await deleteStage?.('clear.fam');
    await db.delete(fam).where(eq(fam.chatId, chatId)).run();
    await deleteStage?.('clear.chil');
    await db.delete(chil).where(eq(chil.chatId, chatId)).run();
    await deleteStage?.('clear.edges');
    await db.delete(edges).where(eq(edges.chatId, chatId)).run();
    await deleteStage?.('clear.done');
    await journal?.checkpoint?.('import.clear.done');
}

export const isDatelessView = row => row?.pkey?.startsWith('dateless:[') && row.pkey.endsWith(']');

async function clearDatelessViews(chatId, person = null) {
    const rows = await db.select().from(focusView).where(eq(focusView.chatId, chatId)).all();
    const ids = rows.filter(r => person ? r.pkey === datelessViewKey(person) : isDatelessView(r)).map(r => r.id);
    for (let i = 0; i < ids.length; i += 100)
        await db.delete(focusView).where(and(eq(focusView.chatId, chatId), inArray(focusView.id, ids.slice(i, i + 100)))).run();
}

const datelessViewKey = p => 'dateless:' + JSON.stringify([p.key, p.id, p.name]);
export const VIEW_AGE = 7 * 24 * 3600000;

function datelessLine(snapshot, key) {
    const line = datelessSearchLine(snapshot, key);
    return line ? NOT_FOR_GRAFT + '\n' + (line.length > 3000 ? line.slice(0, 2999) + '…' : line) : null;
}

export async function sendDatelessView(chatId, person, snapshot, replyTo, cards, radius = 1) {
    let text = datelessLine(snapshot, person.key);
    if (!text || !Number.isSafeInteger(person.id)) return false;
    const scope = createFlatAnnotationScope(snapshot, await linkPairs(chatId), []);
    radius = normalizeFocusRadius(radius, scope.depthOf(person.key));
    let markup = datelessMarkup(radius, scope.depthOf(person.key));
    if (cards) {
        const card = cards.cardRecord(chatId, { n: person.name, xref: person.key, d: null }, radius);
        markup = cards.pollingMarkup(markup, card);
        if (!markup.inline_keyboard.length) text = cards.replyHint(card, `Без даты: ${person.name}\n${text}`);
    }
    const sent = await api.sendMessage({ chat_id: chatId, text,
        reply_markup: markup,
        ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}) });
    if (cards) return true;
    const now = Date.now();
    const rows = await db.select().from(focusView).where(eq(focusView.chatId, chatId)).all();
    const stale = rows.filter(r => r.ts < now - VIEW_AGE).map(r => r.id);
    for (const id of stale) await db.delete(focusView).where(eq(focusView.id, id)).run();
    await db.insert(focusView).values({ chatId, messageId: sent.message_id,
        pkey: datelessViewKey(person), radius: 1, ts: now }).run();
    return true;
}

export async function loadDatelessView(chatId, messageId, card) {
    const row = card ? { radius: card.radius } : await db.select().from(focusView)
        .where(and(eq(focusView.chatId, chatId), eq(focusView.messageId, messageId))).get();
    if (!card && (!isDatelessView(row) || row.ts < Date.now() - VIEW_AGE)) return null;
    let key = card?.xref;
    try { if (!card) [key] = JSON.parse(row.pkey.slice('dateless:'.length)); }
    catch { return null; }
    const snapshot = await flatRows(chatId);
    const person = snapshot[0].find(p => p.key === key);
    if (!person || !Number.isSafeInteger(person.id) || person.d != null || !card && datelessViewKey(person) !== row.pkey) return null;
    const scope = createFlatAnnotationScope(snapshot, await linkPairs(chatId), []);
    return { row, person, scope, snapshot, text: datelessLine(snapshot, person.key) };
}

export async function deleteDatelessPerson(chatId, p) {
    const cs = await chilRows(chatId);
    const childLinks = cs.filter(c => c.indi === p.key);
    const includedFamilies = new Set(childLinks.map(c => c.fam));
    const fs = (await famRowsOf(chatId)).filter(f => f.husb === p.key || f.wife === p.key || includedFamilies.has(f.xref));
    const current = await getIndi(chatId, p.key);
    if (!current || current.id !== p.id || current.birtD != null) return false;
    const deleted = await db.delete(indi).where(and(eq(indi.chatId, chatId), eq(indi.id, p.id),
        eq(indi.xref, p.key), eq(indi.name, p.name), sql`birt_d IS NULL`)).run();
    if (deleted.rowsAffected !== 1) return false;
    await clearDatelessViews(chatId, p);
    for (const c of childLinks) await db.delete(chil).where(and(eq(chil.chatId, chatId), eq(chil.id, c.id))).run();
    for (const f of fs) {
        const where = and(eq(fam.chatId, chatId), eq(fam.id, f.id));
        if (f.husb === p.key) await db.update(fam).set({ husb: null }).where(and(where, eq(fam.husb, p.key))).run();
        if (f.wife === p.key) await db.update(fam).set({ wife: null }).where(and(where, eq(fam.wife, p.key))).run();
        await normalizeFam(chatId, f.xref, f.id);
    }
    return true;
}

// удалить событие с каскадом: связи персоны; у пары «Имя+Имя» — свадьба/развод
// с семей; висячие кандидаты-свадьбы у оставшихся связей; пустые семьи чистятся
export async function deleteEventCascade(chatId, key, target) {
    if (target?.fx) {
        await db.update(fam).set({ marrD: null, marrAbt: 0, marrPlac: null, divD: null, divAbt: 0, divPlac: null })
            .where(and(eq(fam.chatId, chatId), eq(fam.xref, target.fx))).run();
        return;
    }
    const name = key.slice(0, -11), d = key.slice(-10);
    const person = target?.xref ? await getIndi(chatId, target.xref) : (await indiRows(chatId)).find(r => r.name === name && r.birtD === d);
    if (person) {
        const x = person.xref;
        const fams = new Set((await edgeRows(chatId))
            .filter(l => l.parent === key || l.child === key)
            .map(l => l.famXref).filter(Boolean));
        await db.delete(edges).where(and(eq(edges.chatId, chatId),
            or(eq(edges.parent, key), eq(edges.child, key)))).run();
        await db.delete(chil).where(and(eq(chil.chatId, chatId), eq(chil.indi, x))).run();
        await db.update(fam).set({ husb: null }).where(and(eq(fam.chatId, chatId), eq(fam.husb, x))).run();
        await db.update(fam).set({ wife: null }).where(and(eq(fam.chatId, chatId), eq(fam.wife, x))).run();
        // сама запись удаляется: «Событие удалено» — персона целиком (раньше
        // строка оставалась и персон показывали поиск/списки/роспись/гедком)
        await db.delete(indi).where(and(eq(indi.chatId, chatId), eq(indi.xref, x))).run();
        for (const fx of fams) await normalizeFam(chatId, fx);
    } else if (name.includes("+")) {
        // свадьба «Имя1+Имя2 Д»: снять marr/div с семей с этой датой и половиной
        const [n1, n2] = name.split("+");
        const nameOf = new Map((await indiRows(chatId)).map(r => [r.xref, r.name]));
        for (const f of (await famRowsOf(chatId)).filter(r => r.marrD === d)) {
            const hn = f.husb ? nameOf.get(f.husb) : null;
            const wn = f.wife ? nameOf.get(f.wife) : null;
            if (hn === n1 || hn === n2 || wn === n1 || wn === n2)
                await db.update(fam).set({ marrD: null, marrAbt: 0, marrPlac: null, divD: null, divAbt: 0, divPlac: null })
                    .where(and(eq(fam.chatId, chatId), eq(fam.xref, f.xref))).run();
        }
    }
    for (const l of (await edgeRows(chatId)).filter(l => l.pairCand)) {
        const cur = JSON.parse(l.pairCand);
        const cand = cur.filter(c2 => c2.pair !== key && !keyN(c2.pair).split("+").includes(name));
        if (cand.length !== cur.length)
            await db.update(edges).set({ pairCand: cand.length ? JSON.stringify(cand) : null })
                .where(and(eq(edges.chatId, chatId), eq(edges.id, l.id))).run();
    }
}

// ============================== ВЫВОД: сегодня/список ==============================

// Подписанные события чата, затем снимок «Сейчас» по МСК.
export async function todayMessages(chatId, { readEvents, trace } = {}) {
    const { parts } = await todayParts(chatId, new Date(Date.now() + TZ_MS), { readEvents, trace });
    if (trace) await trace('today.render', true);
    return parts.map(({ render }) => render());
}

export async function todayParts(chatId, now, { automatic = false, includeTree = true, readEvents, trace } = {}) {
    const parts = [];
    if (trace) await trace('today.read.settings', true);
    const settingsStarted = trace && Date.now();
    const s = await getSettings(chatId);
    if (trace) await trace(`today.read.settings.done bell=${Number(s.bell)} ms=${Date.now() - settingsStarted}`, false);
    if (s.bell && includeTree) {
        const mmdd = now.toISOString().slice(5, 10);
        if (trace) await trace('today.read.match', true);
        const matchStarted = trace && Date.now();
        const add = r => parts.push({
            key: r.fx ? 'w:' + r.fx : 'p:' + r.xref,
            render: () => jubileeText(r, "", false, now.getUTCFullYear()),
        });
        let candidates;
        if (readEvents) candidates = await readEvents(mmdd, add);
        else {
            const source = { people: await indiRows(chatId) };
            const rows = [...await personRows(chatId, source), ...await weddingRows(chatId, false, source)];
            candidates = rows.length;
            for (const row of rows) if (isAnniversary(row, mmdd)) add(row);
        }
        if (trace) await trace(`today.read.match.done candidates=${candidates} anniversaries=${parts.length} scan_ms=${Date.now() - matchStarted}`, false);
    }
    const { digest, render } = todayCalendar(now, s);
    if (!automatic || parts.length || digest) parts.push({ key: 'z:summary', render });
    return { parts, bell: s.bell };
}

// «Имя ГГГГ-ММ-ДД[ ГГГГ-ММ-ДД смерти][ ЧЧ:ММ]»; "" — событий нет.
// формат, фильтр примерных и порядок (круговой «от сегодня» / по полной
// дате) — канон eventListText из './tree.cjs' (с A3, общий с ВК);
// здесь только выборка БД
export async function upcomingText(chatId, byFullDate = false, mmddNow = "", source) {
    return eventListText([...await personRows(chatId, source), ...await weddingRows(chatId, false, source)], byFullDate, mmddNow);
}

// сегодняшний MM-DD по МСК — отсечка «от сегодня» для списков колокольчика
export function mmddToday() {
    const [, mo, d] = mskToday();
    return String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0");
}

// кнопки под ответом на триггер и под найденной одним попаданием персоной:
// ряд 1 — цифры радиуса (по фактической глубине focusDepth, радиус 1 скрыт)
// и 👎 — удалить событие (как реакция 👎 в VK-боте); ряд 2 — 👀/🌙 тоггл
// детальности, 🔔/🧬/🔗 в радиусе 1 (callback_data — xref; фок-кнопки
// работают через строку focus_view, которую вставляет отправитель);
// handlers/callback_query.js det:/mon:; у свадьбы (wed) цифры/🔔/🧬/🔗
// бессмысленны (пара-заглушка) — один ряд [👀|🌙 👎 ❌]
export function jubileeMarkup(xref, depth, detail = false, wed = false, wb = false) {
    if (wb) return menuMarkup(focusLayout(1, depth, xref, detail));
    const btn = (text, data) => ({ text, callback_data: data });
    if (wed) return { inline_keyboard: [[
        btn(detail ? "🌙" : "👀", (detail ? "mon:" : "det:") + xref),
        btn("👎", "del1:" + xref), btn("❌", "close"),
    ]] };
    const digits = [2, 3, 4, 5]
        .filter(n => n <= (depth === undefined ? 5 : depth))
        .map(n => btn(String(n), "foc" + n));
    return {
        inline_keyboard: [
            [...digits, btn("👎", "del1:" + xref)],
            [btn(detail ? "🌙" : "👀", (detail ? "mon:" : "det:") + xref),
                btn("🔔", "focbell"), btn("🧬", "foctree"), btn("🔗", "focflat"), btn("❌", "close")],
        ]
    };
}

// админ ли пользователь в чате (в личке — да, роли нет)
export async function chatAdmin(chat, userId, journal) {
    if (!chat || chat.type === 'private') return true;
    if (!userId) return false;
    try {
        const m = await api.getChatMember({ chat_id: chat.id, user_id: userId });
        return !!m && (m.status === 'creator' || m.status === 'administrator');
    } catch (e) {
        journal?.error('permissions.getChatMember', e);
        console.error('getChatMember:', e.message);
        return false;
    }
}

export async function canDeleteChatTree(chat, userId, journal) {
    if (!Number.isSafeInteger(userId) || userId <= 0) return false;
    if (chat?.type === 'private') return true;
    if (!['group', 'supergroup'].includes(chat?.type)) return false;
    try {
        const member = await api.getChatMember({ chat_id: chat.id, user_id: userId });
        return member?.status === 'creator';
    } catch (error) {
        journal?.error('delete.getChatMember', error);
        return false;
    }
}

export async function countTreeRows(chatId) {
    let count = 0;
    for (const table of [indi, fam, chil, edges]) count += await db.$count(table, eq(table.chatId, chatId));
    return count;
}

export function startMarkup(chat, canDelete, chatId, s) {
    return chat.type === 'private' ? relMarkup(chatId, s) : canDelete ? ownerMarkup() : bellMarkup();
}

// фокус-родня: чистая логика (focusKeys…focusListKeys, focusDepth,
// famsByGenerations) — общий канон tgcloud/lib/tree.cjs
// супруги персон чата: fam с двумя датированными родителями — пары точные
// (по xref); интерактивные свадьбы-заглушки без персон сюда не попадают —
// привязываются confirmPair'ом (раньше «по первому имени» и тёзки ловили
// чужие свадьбы)
export async function focusSpousePairs(chatId, snapshot) {
    return (await famList(chatId, snapshot)).filter(f => f.parents.length === 2).map(f => f.parents);
}

// подпись радиуса в тостах фокус-кнопок (цифры и 🧬): «диапазон» уровня —
// как в колонке чарта у героя (rangeLevel)
export const focusLabel = rangeLevel;

// заголовок фокус-сообщения; dd — дата смерти/развода, если есть;
// радиус — цифрой перед ключом
export const focusHead = (key, radius, dd, dabt) =>
    String(radius) + " " + key + (dd && dabt !== DEAT_Y_ABT ? " " + dd : "");

// список событий по множеству фокуса (focusListText) — канон tgcloud/lib/tree.cjs
// (с A3): формат строки и сортировки общие с ВК; handlers берут его реэкспортом ниже,
// копий больше нет.

export function focusMarkup(chat, chatId, s, radius, depth, xref, detail = false) {
    return menuMarkup(focusLayout(radius, depth, xref, detail));
}

export function datelessMarkup(radius, depth) {
    const btn = (text, action) => ({ text, callback_data: 'dateless:' + action });
    const digits = [1, 2, 3, 4, 5].filter(n => n !== radius && n <= depth).map(n => btn(String(n), n));
    return { inline_keyboard: [[...digits, btn('👎', 'delete')],
        [btn('🔔', 'bell'), btn('🧬', 'tree'), btn('🔗', 'flat'), btn('❌', 'close')]] };
}

// разбить длинный текст на куски < 4000 по границам строк (как splitText VK)
export function splitText(text, MAX = 4000) {
    if (text.length <= MAX) return [text];
    const parts = [];
    let rest = text;
    while (rest.length > MAX) {
        let cut = rest.lastIndexOf("\n", MAX);
        if (cut < MAX / 2) cut = MAX;
        parts.push(rest.slice(0, cut));
        rest = rest.slice(cut).replace(/^\n/, "");
    }
    if (rest) parts.push(rest);
    return parts;
}

// ============================== ГЕДКОМ: экспорт ==============================

// GEDCOM 5.5.1 по чату — выгрузка древа: INDI из персон (плюс заглушки-
// супруги без даты — без BIRT), FAM из семей (усекаются до выбранных
// персон; одна строка fam БД — ровно одна FAM, без схлопывания по ключам:
// у бездатных половин ключа нет, и семьи разных жён одного мужа сливаться
// не должны). keys — необязательный набор персон: фрагмент только по ним (для
// сообщений-связей)
export async function gedcomText(...args) {
    const records = [];
    for await (const record of gedcomRecords(...args)) records.push(record);
    return records.join('\n');
}

async function* gedcomRecords(chatId, keys, privacy = null, snapshot = keys?.snapshot, trace, rows, check, startRecord = 0) {
    const MON = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
    const gdate = d => { const [y, mo, dd] = d.split("-").map(Number); return dd + " " + MON[mo - 1] + " " + y; };
    // хвост-метка заглушки «Имя ~xref» живёт в БД для уникальности ключей
    // печатей (росписи/древо), но в гедкоме избыточен — xref и так в
    // идентикаторе INDI @…@; в NAME метку снимаем (реимпорт восстановит её
    // из файлового xref — круглый trip остаётся идемпотентным)
    const cleanName = n => n.replace(/ ~\S+$/, "");
    // примерная дата в гедком: гранулярность — форма даты (год-only «ГГГГ»,
    // месяц-only «JUN 1987», полный день «6 MAY 1234»), квалификатор —
    // префикс на любой гранулярности («ABT MAY 1985», «EST 1985»)
    const ABT_TAG = { 1: "ABT", 2: "CAL", 3: "BEF", 4: "AFT", 5: "EST" };
    const gdateAbt = (d, abt) => {
        const a = abt || 0, q = Math.floor(a / 3), g = a % 3;
        const s = g === 2 ? d.slice(0, 4)
            : g === 1 ? MON[Number(d.slice(5, 7)) - 1] + " " + d.slice(0, 4)
            : gdate(d);
        return (ABT_TAG[q] ? ABT_TAG[q] + " " : "") + s;
    };
    const xrefs = Array.isArray(keys?.xrefs) ? new Set(keys.xrefs) : null;
    const hasKeys = Array.isArray(keys) && keys.length > 0;
    const source = rows ?? (privacy && exportRows.get(snapshot));
    if (privacy && !source) throw new Error('Export snapshot is missing.');
    await trace?.(source ? 'snapshot.ready' : 'read.indi');
    const people = source?.people ?? (await indiRows(chatId)).sort((a, b) => a.id - b.id);
    const byXref = new Map(people.map(r => [r.xref, r]));
    const keyOf = x => {
        const i = byXref.get(x);
        return i?.birtD != null ? i.name + ' ' + i.birtD : null;
    };
    const selected = xrefs ? people.filter(r => xrefs.has(r.xref)) : null;
    if (keys?.snapshot && selected) {
        const expected = new Map(keys.snapshot[0].filter(p => xrefs.has(p.key)).map(p => [p.key, p]));
        if (expected.size !== selected.length || selected.some(r => {
            const p = expected.get(r.xref);
            return !p || p.id !== r.id || p.name !== r.name || (p.d ?? null) !== (r.birtD ?? null);
        })) throw new Error('Выбранные персоны изменились.');
    }
    const dated = selected ? selected.filter(r => r.birtD != null).map(recOfIndi)
        : people.filter(r => r.birtD != null && (!hasKeys || keys.includes(keyOf(r.xref)))).map(recOfIndi);
    const persons = dated.map(localRecord);
    const idOf = new Map(persons.map(r => [r.xref, r.xref]));
    // усыновления: xref ребёнка → xref семьи (chil.adopted)
    if (!source) await trace?.(`read.chil persons=${people.length}`);
    const children = source?.children ?? (await chilRows(chatId)).sort((a, b) => a.id - b.id);
    const adoptedOf = new Map();
    for (const c of children) if (c.adopted) adoptedOf.set(c.indi, c.fam);
    const childrenOf = new Map();
    for (const c of children) {
        if (!childrenOf.has(c.fam)) childrenOf.set(c.fam, []);
        childrenOf.get(c.fam).push(c);
    }
    // fam-строки в {xref, par — [{x, k}] датированные половины (k — ключ,
    // только для фильтра фрагмента), stubs — бездатные супруги, kstubs —
    // бездатные дети, chd — датированные дети, marr, div}: семьи НЕ схлопываются
    // — каждая строка fam БД даёт ровно одну FAM (у двух жён одного мужа
    // остаются две FAM, а не один FAM с двумя WIFE)
    const fams = [], stubInfo = new Map();
    const stubFrom = i => ({ xref: i.xref, name: i.name, sex: i.sex || null, plac: i.plac, deat: i.deatD || null, dp: i.deatPlac || null,
        dh: i.deatH, dm: i.deatM, dsrcH: i.dsrcH, dsrcM: i.dsrcM,
        dabt: i.deatAbt || 0, note: i.note || null });
    if (selected) for (const i of selected) if (i.birtD == null) stubInfo.set(i.xref, stubFrom(i));
    if (!source) await trace?.(`read.fam children=${children.length}`);
    const families = source?.families ?? (await famRowsOf(chatId)).sort((a, b) => a.id - b.id);
    await trace?.(`build persons=${people.length} families=${families.length} children=${children.length}`);
    for (const f of families) {
        check?.();
        const par = [], chd = [], stubs = [], kstubs = [];
        const stubOfX = x => {
            if (xrefs) return stubInfo.get(x) || null;
            const i = byXref.get(x);
            return i?.name ? stubFrom(i) : null;
        };
        for (const [role, x] of [['HUSB', f.husb], ['WIFE', f.wife]]) {
            if (!x || xrefs && !xrefs.has(x)) continue;
            const k = xrefs ? idOf.get(x) : keyOf(x);
            if (k) par.push({ x, k, role });
            else {
                const st = stubOfX(x);
                if (st) stubs.push({ ...st, role });
            }
        }
        for (const r of childrenOf.get(f.xref) || []) {
            if (xrefs && !xrefs.has(r.indi)) continue;
            const k = xrefs ? idOf.get(r.indi) : keyOf(r.indi);
            if (k) chd.push({ x: r.indi, k });
            else {
                const st = stubOfX(r.indi);
                if (st) kstubs.push(st);
            }
        }
        const marr = familyEvent(f.marrD, f.marrAbt, f.marrPlac);
        const div = familyEvent(f.divD, f.divAbt, f.divPlac, true);
        const fnote = f.note || null;
        if (hasKeys) {
            // фрагмент: семья остаётся при ХОТЬ ОДНОЙ датированной половине
            // в keys (как в росписи chatFlatText — famBody печатает свадьбы
            // половин из keys): бездетные свадьбы и семьи с детьми за
            // пределами keys тоже идут, иначе роспись .ged.txt и гедком .ged
            // одной росписи расходились бы (round-trip терял свадьбы и ломал
            // глубины). famc за радиусом (в keys лишь ребёнок) — мимо:
            // в росписи таких строк нет, глубины он не меняет
            const ps = par.filter(p => keys.includes(p.k));
            if (!ps.length) continue;
            par.length = 0; par.push(...ps);
            const ks = chd.filter(c => keys.includes(c.k));
            chd.length = 0; chd.push(...ks);
            // фрагмент — датированные персоны из keys; заглушки-половины/дети — как есть
        } else if (!par.length && !stubs.length && !kstubs.length && !chd.length) continue;
        fams.push({ xref: f.xref, par, chd, stubs, kstubs, marr, div, fnote });
    }
    // поколения: семьи родителей раньше семей детей — каноническая нумерация
    // FAM независимо от порядка вставки (см. famsByGenerations)
    const famsOrd = famsByGenerations(fams,
        f => [...f.par.map(p => p.x), ...f.stubs.map(s => s.xref)],
        f => [...f.chd.map(c => c.x), ...f.kstubs.map(s => s.xref)], check);
    for (let i = 0; i < fams.length; i++) fams[i] = famsOrd[i];
    // заглушки-INDI и FAM печатаются собственными xref'ами БД (уникальны
    // по построению): round-trip .ged → .ged сохраняет xref'ы, а значит
    // и метки «~xref» в именах заглушек
    const stubId = new Map([...stubInfo.keys()].map(x => [x, x]));
    const addStub = st => {
        if (!stubId.has(st.xref)) { stubId.set(st.xref, st.xref); stubInfo.set(st.xref, st); }
    };
    for (const f of fams) {
        for (const st of f.stubs) addStub(st);
        for (const st of f.kstubs) addStub(st);
    }
    const { personLinks, stubLinks } = gedcomBacklinks(fams, adoptedOf);
    const record = lines => {
        const text = lines.join('\n');
        return privacy ? redactGedcom(text, privacy) : text;
    };
    if (startRecord === 0) yield '0 HEAD\n1 SOUR LunarReturns\n1 GEDC\n2 VERS 5.5.1\n2 FORM LINEAGE-LINKED\n1 CHAR UTF-8';
    for (let i = Math.max(0, startRecord - 1); i < persons.length; i++) {
        const r = persons[i];
        const out = ["0 @" + idOf.get(r.xref) + "@ INDI"];
        out.push("1 NAME " + cleanName(r.n));
        if (r.sex) out.push("1 SEX " + r.sex);
        out.push("1 BIRT", "2 DATE " + gdateAbt(r.d, r.abt));
        if (r.srcH !== undefined) out.push("3 TIME " + String(r.srcH).padStart(2, "0") + ":" + String(r.srcM).padStart(2, "0"));
        if (r.plac) out.push("2 PLAC " + r.plac);
        if (r.dabt === DEAT_Y_ABT) {
            out.push('1 DEAT Y');
            if (r.dp) out.push('2 PLAC ' + r.dp);
        } else if (r.dd) {
            out.push("1 DEAT", "2 DATE " + gdateAbt(r.dd, r.dabt));
            if (r.dsrcH !== undefined) out.push("3 TIME " + String(r.dsrcH).padStart(2, "0") + ":" + String(r.dsrcM).padStart(2, "0"));
            if (r.dp) out.push("2 PLAC " + r.dp);
        }
        out.push(...gedNoteLines(r.note, true, out));
        for (const line of personLinks.get(r.xref) ?? []) out.push(line);
        yield record(out);
    }
    // заглушки (бездатные супруги/дети): имя + пол + смерть/место, если известны
    const stubStart = Math.max(0, startRecord - 1 - persons.length);
    for (const [x, st] of stubStart ? [...stubInfo].slice(stubStart) : stubInfo) {
        const out = ["0 @" + stubId.get(x) + "@ INDI"];
        out.push("1 NAME " + cleanName(st.name));
        if (st.sex) out.push("1 SEX " + st.sex);
        if (st.plac) out.push('1 BIRT', '2 PLAC ' + st.plac);
        if (st.dabt === DEAT_Y_ABT) {
            out.push('1 DEAT Y');
            if (st.dp) out.push('2 PLAC ' + st.dp);
        } else if (st.deat) {
            const r = localRecord({ ...st, dd: st.deat });
            out.push("1 DEAT", "2 DATE " + gdateAbt(r.dd, st.dabt));
            if (r.dsrcH !== undefined) out.push("3 TIME " + String(r.dsrcH).padStart(2, "0") + ":" + String(r.dsrcM).padStart(2, "0"));
            if (st.dp) out.push("2 PLAC " + st.dp);
        }
        out.push(...gedNoteLines(st.note, true, out));
        for (const line of stubLinks.get(x) ?? []) out.push(line);
        yield record(out);
    }
    for (let i = Math.max(0, startRecord - 1 - persons.length - stubInfo.size); i < fams.length; i++) {
        const f = fams[i];
        const out = ["0 @" + f.xref + "@ FAM"];
        // Family slots are independent of SEX.
        const all = [
            ...f.par.map(p => ({ ref: p.x, role: p.role })),
            ...f.stubs.map(s => ({ ref: stubId.get(s.xref), role: s.role })),
        ];
        for (const role of ['HUSB', 'WIFE']) for (const x of all.filter(x => x.role === role)) out.push("1 " + role + " @" + x.ref + "@");
        for (const c of f.chd) {
            out.push("1 CHIL @" + idOf.get(c.x) + "@");
            if (adoptedOf.get(c.x) === f.xref) out.push("2 PEDI adopted");
        }
        for (const s of f.kstubs) out.push("1 CHIL @" + stubId.get(s.xref) + "@");
        if (f.marr) {
            out.push('1 MARR');
            if (f.marr.d) out.push('2 DATE ' + gdateAbt(f.marr.d, f.marr.abt));
            if (f.marr.plac) out.push("2 PLAC " + f.marr.plac);
        }
        if (f.div) {
            if (f.div.d) out.push('1 DIV', '2 DATE ' + gdateAbt(f.div.d, f.div.abt));
            else out.push('1 DIV Y');
            if (f.div.plac) out.push("2 PLAC " + f.div.plac);
        }
        out.push(...gedNoteLines(f.fnote, false, out));
        yield record(out);
    }
    if (startRecord <= 1 + persons.length + stubInfo.size + fams.length) yield '0 TRLR';
}

// ============================== РОДОСЛОВНАЯ РОСПИСЬ -+=: вывод ==============================
// Родословная роспись -+= чата (ввод/вывод симметричны, как Romanov_family.txt):
// '-'×n — свой мужчина глубины n−1; '='×n — своя женщина; «+»×n (n−1 —
// глубина владельца) — свадьба, вторая половина — строкой ниже без маркера
// (пол выводится); одностороняя семья — «+»×n сама по себе; дети — глубина пары+1; заглушки
// (без события) — именные строки. Показ — тапом на колокольчик (🔔/🔕).
// Примечание — с маркером «^» (см. грамматику пакета в tgcloud/lib/parse.cjs).
// Чистая логика дословно продублирована в lunarreturns.js (dev/sync-check.mjs).

// fam в виде полу: hKey/wKey — xref реальных персон, hName/wName — имена
// заглушек (супруг без записи), children — xref детей, marr/div/note;
// строки персон/семей чата — общий вход chatFlatText и branchFlatText
// A protected export must classify and serialize the same version of each xref.
const exportRows = new WeakMap();

export async function flatRows(chatId, trace) {
    await trace?.('snapshot.read.indi');
    const rows = (await indiRows(chatId)).sort((a, b) => a.id - b.id);
    await trace?.(`snapshot.read.chil persons=${rows.length}`);
    const childRows = (await chilRows(chatId)).sort((a, b) => a.id - b.id);
    await trace?.(`snapshot.read.fam children=${childRows.length}`);
    const familyRows = (await famRowsOf(chatId)).sort((a, b) => a.id - b.id);
    await trace?.(`snapshot.build families=${familyRows.length}`);
    return flatRowsFrom({ people: rows, children: childRows, families: familyRows });
}

export function flatRowsFrom(source, check) {
    const { people: rows, children: childRows, families: familyRows } = source;
    const persons = rows.map(r => ({
        key: r.xref, id: r.id, name: r.name, sex: r.sex || null,
        d: r.birtD ?? undefined, dd: r.deatD ?? undefined,
        h: r.birtH ?? undefined, m: r.birtM ?? undefined,
        srcH: r.srcH ?? undefined, srcM: r.srcM ?? undefined,
        dh: r.deatH ?? undefined, dm: r.deatM ?? undefined,
        dsrcH: r.dsrcH ?? undefined, dsrcM: r.dsrcM ?? undefined,
        plac: r.plac ?? undefined, dp: r.deatPlac ?? undefined,
        note: r.note ?? undefined, nameOnly: r.birtD == null,
        abt: r.birtAbt ?? undefined, dabt: r.deatAbt || undefined,
    }));
    const known = new Set(persons.map(p => p.key));
    const children = new Map();
    for (const r of childRows) {
        if (!known.has(r.indi)) continue;
        if (!children.has(r.fam)) children.set(r.fam, []);
        children.get(r.fam).push(r.indi);
    }
    const fams = [];
    for (const f of familyRows) {
        const F = { xref: f.xref, hKey: null, hName: null, wKey: null, wName: null, children: [], marr: null, div: null, note: f.note || null };
        for (const [slot, x] of [['hKey', f.husb], ['wKey', f.wife]]) {
            if (known.has(x)) F[slot] = x;
        }
        F.children = children.get(f.xref) || [];
        F.marr = familyEvent(f.marrD, f.marrAbt, f.marrPlac);
        F.div = familyEvent(f.divD, f.divAbt, f.divPlac, true);
        fams.push(F);
    }
    // поколения до построения росписи: семьи родителей раньше семей детей
    // (см. famsByGenerations) — familyOf (первая семья ребёнка), «mine»
    // (порядок браков) и famsDone не зависят от порядка вставки семей
    const famsOrd = famsByGenerations(fams,
        f => [f.hKey, f.wKey].filter(k => k != null), f => f.children, check);
    for (let i = 0; i < fams.length; i++) fams[i] = famsOrd[i];
    const snapshot = [persons, fams];
    exportRows.set(snapshot, source);
    return snapshot;
}

export function snapshotGedcomRecords(chatId, rows, hide) {
    const snapshot = hide ? flatRowsFrom(rows) : undefined;
    return gedcomRecords(chatId, undefined, snapshot ? exportPrivacy(snapshot) : null, snapshot, undefined, rows);
}

// метка росписи РАДИУСА (chatFlatText по keys — .ged.txt третьего прицепа 🧬):
// герой посередине, радиус не несёт всех потомков героя — для резки-прививки
// такая роспись не годится. parseTree (tgcloud/lib/parse.cjs) читает метку
// первой непустой строкой в tree.noGraft, cutAndGraft её отвергает;
// строки «#» парсер росписи пропускает как комментарии — состав не меняется
export const NOT_FOR_GRAFT = "#not for cut and graft";

export async function chatFlatText(chatId, keys = null, snapshot = null, privacy = null) {
    // keys (опционально) — фокус-радиус: роспись только этого подмножества
    // (сродни gedcomText); семьи фильтруются по касанию персон/детей
    const hasKeys = Array.isArray(keys) && keys.length > 0;
    const [allPersons, allFams] = snapshot ?? await flatRows(chatId);
    const render = (persons, fams) => {
        const [publicPersons, publicFams] = privacy ? privacy.rows([persons, fams]) : [persons, fams];
        return (privacy || hasKeys || Array.isArray(keys?.xrefs) ? NOT_FOR_GRAFT + '\n' : '')
            + flatTreeText(publicPersons, publicFams, true);
    };
    if (Array.isArray(keys?.xrefs)) {
        const xrefs = new Set(keys.xrefs);
        const selected = allPersons.filter(p => xrefs.has(p.key));
        if (!selected.length) return '';
        const fams = allFams.map(f => ({ ...f, hKey: xrefs.has(f.hKey) ? f.hKey : null,
            wKey: xrefs.has(f.wKey) ? f.wKey : null, children: f.children.filter(k => xrefs.has(k)) }))
            .filter(f => f.hKey || f.wKey || f.children.length);
        return render(selected, fams);
    }
    const persons = allPersons.filter(p => !hasKeys
        || keys.includes(p.name + " " + (p.d ?? "")));
    if (!hasKeys) return render(persons, allFams); // canonical — рецепт порядка
    const kOf = new Map(allPersons.map(p => [p.key, p.name + " " + (p.d ?? "")]));
    // роспись радиуса — тот же канонический рецепт, что и у целого древа:
    // порядок больше не «героевоцентричный» (герой посередине), семьи —
    // по дате свадьбы/старшему супругу. Для резки-прививки не годится всё
    // равно: первой строкой метка NOT_FOR_GRAFT, parseTree читает её в
    // tree.noGraft, cutAndGraft такую роспись отвергает
    return render(persons, allFams.filter(f =>
        [f.hKey, f.wKey, ...f.children].some(k => k != null
            && keys.includes(kOf.get(k) || ""))));
}

// чистые подмножества росписи ветви героя: fams, где герой/потомок является
// половиной (его браки, рекурсивно до листьев); вторые половины включаются в
// печать, но ветвь НЕ продолжают — другие семьи супруга в ветвь не годятся;
// extraKids — интерактивные связи (edges, «родитель→ребёнок»): потомки
//

// карта интерактивных связей «родитель(xref) → [дети xref]» по edges
export async function edgeKids(chatId, rows = null, links = null) {
    rows ??= await indiRows(chatId);
    const xOf = new Map(rows.map(r => [r.name + " " + r.birtD, r.xref]));
    const kids = new Map();
    for (const l of links ?? await edgeRows(chatId)) {
        const c = xOf.get(l.child);
        if (!c) continue;
        const p = xOf.get(l.parent);
        if (!p) continue;
        if (!kids.has(p)) kids.set(p, []);
        if (!kids.get(p).includes(c)) kids.get(p).push(c);
    }
    return kids;
}

// роспись ветви персоны key («Имя ГГГГ-ММ-ДД»): поддерево потомков на всю
// глубину (семьи + интерактивные связи), герой — корневой строкой
// «-»×1/«=»×1; ввод/вывод симметричны
export async function branchFlatText(chatId, key) {
    const [allPersons, allFams] = key?.snapshot ?? await flatRows(chatId);
    const family = key?.familyXref && allFams.find(f => f.xref === key.familyXref);
    const x = family ? family.hKey ?? family.wKey ?? family.children[0]
        : allPersons.find(p => key?.xref != null ? p.key === key.xref : p.name + " " + (p.d ?? "") === key)?.key;
    if (x == null) return "";
    const kids = key?.kids ?? (key?.pairs ? new Map() : await edgeKids(chatId));
    if (key?.pairs) for (const [p, c] of key.pairs) {
        if (!kids.has(p)) kids.set(p, []);
        kids.get(p).push(c);
    }
    const [picked, fams] = subsetBranch(allPersons, allFams, x, kids, key?.familyXref);
    // герой — первой строкой росписи ветви (корень разбора): переставляем
    // его вперёд массива персон — корни flatTreeText визитуются
    // в порядке массива
    const hi = picked.findIndex(p => p.key === x);
    const persons = hi > 0 ? [picked[hi], ...picked.slice(0, hi), ...picked.slice(hi + 1)] : picked;
    if (key?.privacy) return flatTreeText(...key.privacy.rows([persons, fams]));
    return flatTreeText(persons, fams);
}

// fam в виде полу: hName/wName — имена заглушек ...
// fams of slot; чистая логика — дословно в обеих копиях.
// canonical (рецепт порядка, только полная роспись): семьи — по дате свадьбы,
// без даты — по дате рождения старшего супруга; дети в семье — по возрасту;
// браки одной персоны — по тому же ключу; корни-владельцы семей — в порядке
// их семей; плавающие и остаток — по возрасту. Росписи радиуса и ветви героя
//

// поиск по родословной росписи -+= (chatFlatText): "/Иван" — префикс от начала
// строки (ведущие маркеры '-'/'='/'+' строк сняты); "/-Пётр" — только мужчины
// глубины 0, "/--Иван" — глубины 1, "/=…" — женщины (серия маркеров запроса
// должна совпасть с серией строки); "/ текст" — подстрока в строке без
// маркера; "/-", "/==", "/++" — все строки с такой серией маркеров (все
//

// ==================== поиск: единственное попадание → фокус ====================

// строку-попадание поиска «/Имя» в персону {n, d}: маркеры сняты, хвост
// (даты/время, место «(…)», примечание «^…») отрезается — имя до первого
// такого токена; строка свадьбы («+…» или начинающаяся с даты/места)
//

// ключ персоны (из persons = personRows(chatId)) по строке-попаданию —
// для фокус-панели вместо списка; имя разыскивается дословно, дата — через
// approxOut (приблизительнные и урезанные даты совпадают по печати);
// не резолвится (не персона, имя не найдено, дата не совпала, тёзка без
//

// ============================== ГЕДКОМ → PDF ==============================
// Чистая логика дословно продублирована в lunarreturns.js (dev/sync-check.mjs)

import { InputFile } from 'sdk';
import { CHART_LIMIT_MESSAGE, chartModel, chartPdf, chartRows, chartFont, chartDiagnostics, fileBaseOf, rangeLevel } from './chart.cjs';

// диаграммные данные чата/фрагмента (как у gedcomText: те же INDI, свадьбы
// «Имя+Имя» вне; семьи усекаются до персон фрагмента). heroKey — pkey героя
// (персона фокуса): ярлыки родства «Связь год» в колонке подписей; без героя
// — просто «Год» (древо чата). Бездатные именованные супруги датированных
// персон — строками с якорем (бар от года ДР супруга, колонка года пустая);
// без датированного супруга — не рисуются
export async function importChartWarnings(chatId, journal) {
    if (journal?.checkpoint) {
        journal.step('import.write.done');
        journal.step('import.apply.chart');
        await journal.flush();
    }
    try { return await chartFor(chatId, null, "", null, null, true); }
    catch (e) { return [String(e.message || e).replace(/^chart:\s*/, "")]; }
    finally {
        if (journal?.checkpoint) {
            journal.step('import.apply.chart.done');
            await journal.flush();
        }
    }
}

export async function chartFor(chatId, keys, title, heroKey = null, range = null, diagnose = false) {
    const chart = await prepareChart(chatId, keys, title, heroKey, range, diagnose);
    return diagnose ? chart : { pdf: await chart.renderPdf(), persons: chart.persons };
}

async function prepareChart(chatId, keys, title, heroKey, range, diagnose = false, fynnySetting,
    { snapshot = keys?.snapshot, privacy, heroXref, graph, check } = {}) {
    snapshot ??= await flatRows(chatId);
    const pairs = graph?.pairs ?? await linkPairs(chatId);
    const familyViews = graph?.families ?? await famList(chatId, snapshot);
    const spousePairs = graph?.spouses ?? familyViews.filter(f => f.parents.length === 2).map(f => f.parents);
    if (Array.isArray(keys?.xrefs)) {
        const fynny = fynnySetting ?? (await getSettings(chatId)).fynny;
        return prepareXrefChart(snapshot, pairs, spousePairs, keys.xrefs,
            title, keys.heroXref, range, fynny, privacy, check);
    }
    const xOf = new Map(snapshot[0].filter(p => p.d != null).map(p => [p.name + " " + p.d, p.key]));
    const hasKeys = Array.isArray(keys) && keys.length > 0;
    const source = exportRows.get(snapshot);
    const allPeople = source?.people ?? await indiRows(chatId);
    const dated = allPeople.filter(r => r.birtD != null).sort((a, b) => a.id - b.id).map(recOfIndi);
    const persons = dated.filter(r => !hasKeys || keys.includes(pkey(r)));
    const keySet = new Set(persons.map(r => pkey(r)));
    let rows = persons.map(r => ({ xref: r.xref, name: r.n, birth: r.d, h: r.h, m: r.m,
        death: r.dd || null, dabt: r.dabt, sex: r.sex || null, abt: r.abt ?? 0 }));
    const stubSpouses = [];
    // якоря бездатных: год ДР датированного супруга (первой семьи по порядку)
    const stubs = allPeople.filter(r => r.birtD == null && r.name !== "");
    const byXref = new Map(allPeople.map(r => [r.xref, r]));
    const stubOf = new Map(stubs.map(r => [r.xref, r]));
    const anchor = new Map(); // xref бездатного → { yr, spKey, fam }
    for (const f of source?.families ?? (await famRowsOf(chatId)).sort((a, b) => a.id - b.id)) {
        for (const [a, b] of [[f.husb, f.wife], [f.wife, f.husb]]) {
            if (!a || !b || !stubOf.has(a) || anchor.has(a)) continue;
            const sp = byXref.get(b);
            if (sp && sp.birtD != null)
                anchor.set(a, { yr: Number(sp.birtD.slice(0, 4)), spKey: sp.name + " " + sp.birtD, fam: f.xref });
        }
    }
    // явные ключи бездатных «Имя якорь»: суффиксы « » строит сам chartModel
    // (ключи датированных — «Имя полная дата», с «Имя якорь» не пересекаются);
    // taken — для коллизий одноимённых заглушек на одном якорном году
    const taken = new Set();
    for (const r of persons) taken.add(r.n + " " + r.d);
    const famStubKey = new Map();   // fam.xref → ключ бездатного супруга в чарте
    for (const [x, an] of anchor) {
        if (hasKeys && !keys.includes(an.spKey)) continue;
        const s = stubOf.get(x);
        let k = s.name + " " + an.yr;
        while (taken.has(k)) k += " ";
        taken.add(k);
        stubSpouses.push([an.spKey, k]);
        if (!famStubKey.has(an.fam)) famStubKey.set(an.fam, k);
        rows.push({ xref: x, name: s.name, k, birth: null, anchor: an.yr,
            death: s.deatD || null, dabt: s.deatAbt, sex: s.sex || null });
    }
    // родители ребёнка: датированные, вошедшие в чарт + бездатный супруг
    // (свой ключ «Имя якорь»); fill ds/sk, ключ бездатного не под ckey
    const parentsOf = new Map();    // ребёнок (ключ «Имя ГГГГ-…») → { ds, sk }
    for (const f of familyViews) {
        const ps = f.parents.filter(p => keySet.has(p));
        const sk = famStubKey.get(f.xref) || null;
        for (const c of f.children) {
            if (!keySet.has(c)) continue;
            const arr = parentsOf.get(c) || { ds: [], sk: null };
            for (const p of ps) if (!arr.ds.includes(p)) arr.ds.push(p);
            if (sk && !arr.sk) arr.sk = sk;
            parentsOf.set(c, arr);
        }
    }
    // ключи датированных — pkey как есть («Имя ГГГГ-ММ-ДД»); бездатный
    // супруг под ckey не проходит (свой «Имя якорь»)
    const ckey = k => k;
    let links = [...parentsOf].filter(([, ps]) => ps.ds.length || ps.sk)
        .map(([c, ps]) => ({ child: ckey(c), parents: [...ps.ds.map(ckey), ...(ps.sk ? [ps.sk] : [])] }));
    // ярлыки родства — как в 🔔-списке (focusListText): linkPairs +
    // супруги fam-семей + пол; подписи в чарте всё равно «Связь год»;
    // диапазон героя rel.range (цифра кейапа заголовка, 4⃣ … → 4) — из sendGedPdf
    const hero = heroKey ? ckey(heroKey) : null;
    const rel = hero ? {
        hero,
        range,
        fynny: fynnySetting ?? (await getSettings(chatId)).fynny,
        pairs: pairs.map(([p, c]) => [ckey(p), ckey(c)]),
        spouses: [...spousePairs.map(sp => sp.map(ckey)), ...stubSpouses],
        sex: Object.fromEntries([...dated.map(r => [pkey(r), r.sex || null]),
            ...rows.filter(r => r.k).map(r => [r.k, r.sex])]),
    } : null;
    if (diagnose) return chartDiagnostics(rows, links, chartFont());
    rows = chartRows(rows, rel, check);
    const visible = new Set(rows.map(r => r.k ?? r.name + " " + r.birth));
    for (const k of keySet) if (!visible.has(k)) keySet.delete(k);
    for (const [f, k] of famStubKey) if (!visible.has(k)) famStubKey.delete(f);
    links = links.filter(l => visible.has(l.child)).map(l => ({ ...l,
        parents: l.parents.filter(p => visible.has(p)) })).filter(l => l.parents.length);
    // дети супругов вне фрагмента/радиуса: годы их рождения — вертикалью
    // между супругами (дата рождения берётся из всех персон чата;
    // заглушки без даты — пропускаются). Пара: обе датированные — как
    // прежде; датированный + бездатный в чарте — ключ бездатного («Имя
    // якорь»); бездатный не в чарте (вне фрагмента) — вертикали нет
    const bornOf = new Map(dated.map(r => [pkey(r), r.d]));
    const phantoms = [];
    const marriages = [];           // свадьбы с датой: { fam: [ключ, ключ], year };
                                    // один супруг в чарте — fam: [ключ] (зарубка)
    for (const f of familyViews) {
        check?.();
        const ps = f.parents.filter(p => keySet.has(p));
        const sk = famStubKey.get(f.xref) || null;
        const pair = ps.length === 2 ? ps.map(ckey)
            : ps.length === 1 && sk ? [ckey(ps[0]), sk]
            : ps.length === 1 ? [ckey(ps[0])] : null;
        if (!pair) continue;
        // дата свадьбы — вертикаль между супругами в год свадьбы (без точек);
        // один супруг в чарте — зарубка на его баре (свадьба с выбывшим)
        if (f.marr && f.marr.d)
            marriages.push({ fam: pair, year: Number(f.marr.d.slice(0, 4)) });
        const yrs = [...new Set(f.children.filter(c => !keySet.has(c) && bornOf.has(c))
            .map(c => Number(bornOf.get(c).slice(0, 4))))].sort((a, b) => a - b);
        if (yrs.length) phantoms.push({ fam: pair, years: yrs,
            children: f.children.filter(c => !keySet.has(c) && bornOf.has(c)).map(c => ({
                year: Number(bornOf.get(c).slice(0, 4)),
                r: { xref: xOf.get(c), name: snapshot[0].find(p => p.key === xOf.get(c))?.name || c,
                    birth: bornOf.get(c), h: persons.find(p => pkey(p) === c)?.h, m: persons.find(p => pkey(p) === c)?.m,
                    abt: snapshot[0].find(p => p.key === xOf.get(c))?.abt ?? 0 },
            })) });
    }
    if (privacy) {
        rows = rows.map(r => privacy.row(r));
        for (const p of phantoms) for (const child of p.children) child.r = privacy.row(child.r);
    }
    const model = chartModel(title, rows, links, { ...rel, phantoms }, marriages, undefined, check);
    const pdfInputs = async () => {
        const annotationText = createPdfAnnotationText(snapshot, pairs, spousePairs,
            rel?.fynny ?? fynnySetting ?? (await getSettings(chatId)).fynny, privacy, check);
        const xref = heroXref ?? xOf.get(heroKey);
        const metadata = pdfPersonMetadata(snapshot, privacy ? privacy.key(heroKey, xref) : heroKey, xref, range);
        return { annotationText, metadata };
    };
    return { model, persons: rows.length, pdfInputs, async renderPdf() {
        const { annotationText, metadata } = await pdfInputs();
        return chartPdf(title, rows, links, chartFont(), rel, marriages, annotationText, metadata, model);
    } };
}

export const missingWorkMessage = e => e instanceof BotApiError && e.code === 400
    && /\b(?:reply )?message (?:to (?:edit|reply(?: to)?|be replied(?: to)?|delete) )?not found\b/i.test(e.description || e.message);

export async function editWorkText(chatId, messageId, text, markup) {
    try {
        await api.editMessageText({ chat_id: chatId, message_id: messageId, text, reply_markup: markup });
        return true;
    } catch (e) {
        if (missingWorkMessage(e)) return false;
        if (e instanceof BotApiError && e.code === 400 && /message is not modified/i.test(e.description || e.message)) return true;
        throw e;
    }
}

const noWorkButtons = { inline_keyboard: [] };
export async function startWork(chatId, message, text) {
    const markup = { inline_keyboard: [[{ text: '❌', callback_data: 'work:cancel:' + (message.ownerId ?? message.from?.id ?? 0) }]] };
    const { message_id } = await api.sendMessage({ chat_id: chatId, text, reply_markup: markup,
        ...(message.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}),
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } });
    return { message_id, markup, finish: text => editWorkText(chatId, message_id, text, noWorkButtons) };
}

async function sendWorkDocument(chatId, message, format, make, journal, trace, fileExport) {
    const publish = fileExport?.publishAttachment ?? message.publishAttachment;
    const captionOf = caption => format === 'gedcom' && caption === 'Древо чата' ? undefined : caption?.slice(0, 1024);
    if (publish) return publish(chatId, { message_id: message.message_id, allow_sending_without_reply: true },
        format, async (signal, progress) => {
            try {
                const [caption, file, text] = await make(signal, progress);
                return [file, captionOf(caption), text];
            } catch (error) {
                signal?.throwIfAborted();
                if (format !== 'pdf' || error?.message !== CHART_LIMIT_MESSAGE) throw error;
                return [null, undefined, CHART_LIMIT_MESSAGE];
            }
        });
    const label = format.toUpperCase();
    await trace?.('panel');
    const work = await startWork(chatId, message, exportProgress(format));
    try {
        const [caption, media, text] = await make();
        if (!media) return await work.finish(text);
        const shownCaption = captionOf(caption);
        await trace?.('upload');
        await api.editMessageMedia({ chat_id: chatId, message_id: work.message_id,
            media: { type: 'document', media, ...(shownCaption === undefined ? {} : { caption: shownCaption }) }, reply_markup: noWorkButtons });
        await trace?.('sent');
    } catch (e) {
        if (missingWorkMessage(e)) return;
        journal?.error('export.' + format, e);
        await trace?.('failed');
        console.error(format + ':', e.message);
        const text = e.message === CHART_LIMIT_MESSAGE || e.message.startsWith(label + ': лимит ') ? e.message
            : format === 'pdf' && e.message.includes('персоны пусты') ? 'Нет персон с датами для диаграммы.'
                : 'Не удалось выгрузить ' + label + '.';
        // A lost response can leave a document in place; a text edit cannot replace it.
        await work.finish(text).catch(err => {
            journal?.error('export.status', err);
            console.error('export status:', err.message);
        });
    }
}

async function localExportDocument(local, format, chatId, settings, input, signal, progress) {
    const artifact = await local.buildExport(chatId, format, settings, input, signal, progress);
    if (!artifact) return [null, null, REPLY_TARGET_ERROR];
    const { caption, name, bytes, type } = artifact;
    return [caption, new InputFile(bytes, name ?? fileBaseOf(caption) + (format === 'gedcom' ? '.ged' : '.' + format), { type })];
}

export async function sendGedcom(chatId, keys, head, message, heroKey = null, heroXref = null, local, journal, fileExport, radius = 1,
    filenameKey = heroKey) {
    const file = fileExport?.file ?? ((...args) => new InputFile(...args));
    const trace = journal && (async stage => { journal.step('export.gedcom.' + stage); await journal.flush(); });
    return sendWorkDocument(chatId, message, 'gedcom', async (signal, progress) => {
        await trace?.('settings');
        const s = await getSettings(chatId);
        if (local?.buildExport) return localExportDocument(local, 'gedcom', chatId, s, { keys, head, heroKey, heroXref, radius, filenameKey }, signal, progress);
        const source = keys ? await fileExport?.readFlat() : undefined;
        const snapshot = source ? flatRowsFrom(source) : s.hide ? keys?.snapshot ?? await flatRows(chatId, trace) : null;
        if (s.hide && snapshot) await trace?.('privacy');
        const privacy = s.hide && snapshot ? exportPrivacy(snapshot) : null;
        const title = privacy ? privacy.head(head, heroKey, heroXref ?? keys?.heroXref) : head;
        const bytes = new TextEncoder().encode(await gedcomText(chatId, keys, privacy, snapshot, trace, source));
        await trace?.(`built bytes=${bytes.length}`);
        const base = filenameKey ? epubBase(privacy?.key(filenameKey, heroXref ?? keys?.heroXref) ?? filenameKey, radius) : fileBaseOf(title);
        return [title, file(bytes, base + '.ged', { type: 'text/plain' })];
    }, journal, trace, fileExport);
}

export async function sendPdf(chatId, head, heroKey, radius, message, heroXref = null, local, journal, fileExport, keys) {
    const file = fileExport?.file ?? ((...args) => new InputFile(...args));
    return sendWorkDocument(chatId, message, 'pdf', async (signal, progress) => {
        const s = await getSettings(chatId);
        if (local?.buildExport) return localExportDocument(local, 'pdf', chatId, s, { head, heroKey, heroXref, radius, keys }, signal, progress);
        const source = heroKey ? await fileExport?.readFlat(true) : undefined;
        const snapshot = source ? flatRowsFrom(source) : await flatRows(chatId);
        const privacy = s.hide ? exportPrivacy(snapshot) : null;
        const title = privacy ? privacy.head(head, heroKey, heroXref) : head;
        const chart = await exportChart(chatId, title, heroKey, radius, s,
            { snapshot, privacy, heroXref, selector: keys, pairs: source?.edges.map(l => [l.parent, l.child]) });
        if (chart.error) throw chart.error;
        const pdf = await chart.renderPdf();
        return [title, file(Uint8Array.from(pdf, c => c.charCodeAt(0)),
            (heroKey ? epubBase(privacy?.key(heroKey, heroXref) ?? heroKey, radius) : fileBaseOf(title)) + '.pdf', { type: 'application/pdf' })];
    }, journal, undefined, fileExport);
}

const exportChart = (chatId, head, heroKey, radius, s, options) => epubChart(async () => {
    // PDF and SVG use the same chart candidates; viewer GEDCOM uses the list keys.
    const [pairs, families] = await Promise.all([options.pairs ?? linkPairs(chatId), famList(chatId, options.snapshot)]);
    const spouses = families.filter(f => f.parents.length === 2).map(f => f.parents);
    options.check?.();
    const keys = options.selector ?? (heroKey ? focusKeys(pairs, heroKey, radius, spouses, options.check) : undefined);
    options.graph = { pairs, families, spouses };
    return prepareChart(chatId, keys, head.replace(/^\d\s+/, ''), heroKey, radius, false, s.fynny, options);
});

// Focused cloud stages leave time for the caller to persist or relay the artifact.
// Memory and geometry bounds also cover dense families and large notes, not just bars.
const focusedViewerMaxSize = 8 * 1024 * 1024;
function focusedViewerCheck(format, deadline, artifactLimit = focusedViewerMaxSize) {
    const end = Math.min(deadline ?? Infinity, Date.now() + 5000);
    return (size = 0) => {
        if (size > artifactLimit || Date.now() >= end) throw new RangeError(
            `${format.toUpperCase()}: лимит объёма обработки. Выберите меньший фрагмент.`);
    };
}

export function focusedViewerGedcomRecords(chatId, { keys }, settings, source, deadline, format = 'html', artifactLimit, startRecord) {
    const check = focusedViewerCheck(format, deadline, artifactLimit);
    const snapshot = flatRowsFrom(source, check);
    return gedcomRecords(chatId, keys, settings.hide ? exportPrivacy(snapshot) : null, snapshot, undefined, source, check, startRecord);
}

export async function prepareFocusedViewer(chatId, format, { keys, head, heroKey, heroXref, epubMeta,
    radius = parseInt(head, 10) || 1 }, settings, source, deadline, stage, gedcom, onAnnotations, artifactLimit, batchAnnotations = false) {
    const check = focusedViewerCheck(format, deadline, artifactLimit);
    check();
    if (!Array.isArray(source?.people) || !Array.isArray(source.children) || !Array.isArray(source.families) || !Array.isArray(source.edges))
        throw new Error('Export snapshot is missing.');
    const s = { ...settings, fynny: settings.fynny ?? fynny };
    await stage?.('flat');
    const snapshot = flatRowsFrom(source, check);
    const privacy = s.hide ? exportPrivacy(snapshot) : null;
    const title = privacy ? privacy.head(head, heroKey, heroXref) : head;
    const publicKey = privacy?.key(heroKey, heroXref) ?? heroKey;
    const fileBase = epubBase(publicKey, radius);
    const selector = Array.isArray(keys?.xrefs) ? keys : null;
    const options = { snapshot, privacy, selector, heroXref, pairs: source.edges.map(l => [l.parent, l.child]), check };
    const isPdf = format === 'pdf';
    if (!isPdf) {
        if (gedcom == null) throw new Error('Viewer GEDCOM buffer is missing');
        checkEpubLimit(gedcom, format.toUpperCase());
    }
    await stage?.('chart');
    const chart = await exportChart(chatId, title, heroKey, radius, s, options);
    if (isPdf && chart.error) throw chart.error;
    check();
    const { model, notice } = chart;
    if (model) {
        // The renderer needs only heading fields, not the original chart keys or private dates.
        for (const region of model.annotationRegions) {
            const { xref, name, birth, displayBirth, hiddenBirth, abt, h, m, hideDate } = region.r;
            region.r = { xref, name, birth: hideDate ? displayBirth : birth, displayBirth, hiddenBirth, abt, h, m, hideDate };
        }
        if (model.draws.length + model.annotationRegions.length > 60000) check(Infinity);
    }
    if (isPdf) {
        const { annotationText, metadata } = await chart.pdfInputs();
        const texts = new Map();
        let size = 0;
        for (const { r } of model.annotationRegions) {
            if (!r.xref || texts.has(r.xref)) continue;
            const text = annotationText(r);
            size += text.length;
            check(size);
            texts.set(r.xref, text);
        }
        return { title, name: (heroKey ? fileBase : fileBaseOf(title)) + '.pdf', type: 'application/pdf', model, metadata,
            annotations: Object.fromEntries(texts) };
    }
    const base = selector && radius !== 0 ? fileBaseOf(focusHead(publicKey, radius)) : fileBase;
    const anchor = selector?.heroXref ?? heroXref;
    const { pairs, spouses } = options.graph;
    let annotations;
    if (!batchAnnotations) {
        await stage?.('annotations');
        annotations = viewerAnnotations(gedcom, snapshot, pairs, spouses, s.fynny, model, onAnnotations, privacy, check);
        check(gedcom.length + JSON.stringify(annotations).length);
    }
    const inputs = viewerRenderInputs(gedcom, snapshot, privacy, chartBarXrefs(model));
    const creators = (format === 'epub' || epubMeta) && batchAnnotations && publicKey ? epubCreators(gedcom, anchor) : undefined;
    check();
    return { title, name: fileBase + '.' + format, type: format === 'html' ? 'text/html' : EPUB_TYPE,
        base, fileBase, heroXref: anchor, publicKey, radius, chart: { model, notice }, annotations, inputs, creators };
}

export async function focusedViewerAnnotationSource(chatId, artifact, settings, source, deadline, artifactLimit, format = 'html') {
    const check = focusedViewerCheck(format, deadline, artifactLimit);
    const snapshot = flatRowsFrom(source, check);
    const families = await famList(chatId, snapshot);
    const spouses = families.filter(f => f.parents.length === 2).map(f => f.parents);
    return viewerAnnotationSource(new Set(artifact.inputs.treeXrefs), snapshot, source.edges.map(l => [l.parent, l.child]),
        spouses, settings.fynny ?? fynny, artifact.chart.model, settings.hide ? exportPrivacy(snapshot) : null, check);
}

export function renderFocusedViewer(format, artifact, deadline, artifactLimit) {
    const check = focusedViewerCheck(format, deadline, artifactLimit);
    check();
    if (format !== 'pdf') {
        const { gedcom, base, heroXref, annotations, chart, inputs } = artifact;
        const html = viewerWithChart(gedcom, base, heroXref, annotations, { chart, inputs });
        check(html.length);
        return html;
    }
    const { model, annotations, metadata } = artifact;
    const pdf = chartPdf(model.title, null, null, chartFont(), null, null,
        r => r.xref ? annotations[r.xref] ?? '' : '', metadata, model, check);
    check(pdf.length);
    const bytes = new Uint8Array(pdf.length);
    for (let i = 0; i < pdf.length; i++) {
        if (i % 16384 === 0) check();
        bytes[i] = pdf.charCodeAt(i);
    }
    check();
    return bytes;
}

async function exportViewer(chatId, g, heroKey, heroXref, radius, s, chart, { snapshot, privacy, selector, graph }, file = (...args) => new InputFile(...args)) {
    const title = selector ? fileBaseOf(focusHead(heroKey, radius)) : epubBase(heroKey, radius);
    const annotations = viewerAnnotations(g, snapshot, graph?.pairs ?? await linkPairs(chatId),
        graph?.spouses ?? await focusSpousePairs(chatId, snapshot), s.fynny, chart.model, undefined, privacy);
    const html = viewerWithChart(g, title, heroXref, annotations, { chart, snapshot, privacy });
    const base = epubBase(heroKey, radius);
    return format => format === 'html'
        ? file(new TextEncoder().encode(html), base + '.html', { type: 'text/html' })
        : file(viewerEpub(g, title, heroXref, annotations, { heroKey, radius, html }),
            base + '.epub', { type: EPUB_TYPE });
}

export async function sendViewer(format, chatId, keys, head, heroKey, heroXref, message, local, journal, fileExport, radius = 1) {
    return sendWorkDocument(chatId, message, format, async (signal, progress) => {
        const s = await getSettings(chatId);
        if (local?.buildExport) return localExportDocument(local, format, chatId, s,
            { keys, head, heroKey, heroXref, radius }, signal, progress);
        const source = heroKey && !keys?.snapshot ? await fileExport?.readFlat(true) : undefined;
        const snapshot = keys?.snapshot ?? (source ? flatRowsFrom(source) : await flatRows(chatId));
        const privacy = s.hide ? exportPrivacy(snapshot) : null;
        const selector = Array.isArray(keys?.xrefs) ? keys : null;
        const options = { snapshot, privacy, selector, heroXref, pairs: source?.edges.map(l => [l.parent, l.child]) };
        const title = privacy ? privacy.head(head, heroKey, heroXref) : head;
        const publicKey = privacy ? privacy.key(heroKey, heroXref) : heroKey;
        const g = await gedcomText(chatId, keys, privacy, snapshot, undefined, source);
        checkEpubLimit(g, format.toUpperCase());
        const chart = await exportChart(chatId, title, heroKey, radius, s, options);
        const documentFor = await exportViewer(chatId, g, publicKey, keys?.heroXref ?? heroXref, radius, s, chart, options, fileExport?.file);
        return [title, documentFor(format)];
    }, journal, undefined, fileExport);
}

export async function sendGedPdf(chatId, keys, head, heroKey, pack, s, replyTo, markup,
    snapshot = keys?.snapshot, heroXref = keys?.heroXref, timing, signal, local, journal, fileExport, radius = 1) {
    const makeFile = fileExport?.file ?? ((bytes, name, opts) => new InputFile(bytes, local ? name : flatExportFilename(name), opts));
    const measure = timing?.measure ?? ((_stage, run) => run());
    const reply_parameters = { message_id: replyTo, allow_sending_without_reply: false };
    const edit = text => editWorkText(chatId, replyTo, text, markup);
    const notice = text => api.sendMessage({ chat_id: chatId, reply_parameters, text }).catch(e => {
        journal?.error('export.notice', e);
        console.error('DNA notice:', e.message);
    });
    const enc = new TextEncoder();
    const selector = Array.isArray(keys?.xrefs) ? keys : null;
    const max = 4000;
    const suffix = '\n✂️⏳';
    const maxHead = max - suffix.length - NOT_FOR_GRAFT.length - 1;
    const heading = selector?.text ?? head;
    const prefix = !heroKey ? '' : (heading.length <= maxHead ? heading : heading.slice(0, maxHead - 1) + '…') + '\n';
    const overflow = prefix.length + pack.length + '\n⏳'.length > max;
    const preview = overflow ? (prefix + cutLines(pack, max, prefix.length + suffix.length, false)).trimEnd() : prefix + pack;
    const finalText = overflow ? (preview ? preview + '\n' : '') + '✂️' : preview;
    const errors = [];
    let title = head;
    const send = async (label, make) => {
        signal?.throwIfAborted();
        const format = label === 'роспись' ? 'ged.txt' : label.toLowerCase();
        const caption = () => format === 'gedcom' && title === 'Древо чата' ? undefined : title.slice(0, 1024);
        try {
            const publish = fileExport?.publishAttachment ?? local?.publishAttachment;
            if (publish) {
                await publish(chatId, reply_parameters, format, async (fileSignal, progress) => {
                    const perFile = local?.openExport && format !== 'ged.txt'
                        ? await local.openExport(chatId, s, { keys: selector ?? keys, head, heroKey: selector ? null : heroKey, heroXref, radius }, fileSignal, progress)
                        : null;
                    try {
                        const document = await measure('prepare', () => make(perFile, fileSignal, progress), Boolean, { format });
                        return [document, caption()];
                    } finally { perFile?.release(); }
                }, measure);
                return;
            }
            const document = await measure('prepare', make, Boolean, { format });
            signal?.throwIfAborted();
            if (document) {
                const result = await measure('upload_publish', () => api.sendDocument({
                    chat_id: chatId, reply_parameters, caption: caption(), document,
                }), result => Number.isSafeInteger(result?.message_id) && result.message_id > 0, { format, bytes: document.bytes?.length });
                if (timing && !(Number.isSafeInteger(result?.message_id) && result.message_id > 0)) errors.push(label);
            }
        } catch (e) {
            if (signal?.aborted || missingWorkMessage(e)) throw e;
            journal?.error('export.' + format, e);
            console.error('DNA ' + label + ':', e.message);
            errors.push(e.message === CHART_LIMIT_MESSAGE || e.message.startsWith(label + ': лимит ') ? e.message : label);
        }
    };
    const formats = ['epub', 'html'].filter(format => s[format]);
    const busy = overflow || s.gedcom || s.pdf || formats.length;
    let closed = false, lease;
    try {
        if (!busy) return 'no_files';
        if (!(await measure('progress', () => edit(finalText + (overflow ? '⏳' : '\n⏳')), Boolean))) { closed = true; return 'closed'; }
        snapshot ??= await flatRows(chatId);
        heroXref ??= heroKey ? snapshot[0].find(p => p.name + ' ' + p.d === heroKey)?.key : null;
        const privacy = s.hide ? exportPrivacy(snapshot) : null;
        const options = { snapshot, privacy, selector, heroXref };
        title = privacy ? privacy.head(head, heroKey, heroXref) : head;
        const publicKey = privacy ? privacy.key(heroKey, heroXref) : heroKey;
        const base = heroKey ? epubBase(publicKey, radius) : fileBaseOf(title);
        let ged, chart, viewer;
        if (local?.openExport && !local.publishAttachment && (formats.length || s.pdf || s.gedcom)) {
            lease = await local.openExport(chatId, s, { keys: selector ?? keys, head, heroKey: selector ? null : heroKey, heroXref, radius });
        }
        const getGed = () => ged ??= measure('viewer_gedcom', () => lease ? lease.step('gedcom') : gedcomText(chatId, keys, privacy, snapshot));
        const getChart = () => chart ??= measure('viewer_chart', () => exportChart(chatId, title, heroKey, radius, s, options));
        const getViewer = async g => {
            const anchor = heroXref && g.split('\n').includes('0 @' + heroXref + '@ INDI') ? heroXref : null;
            const model = await getChart();
            return measure('viewer_build', () => exportViewer(chatId, g, publicKey, anchor, radius, s, model, options, makeFile));
        };
        if (overflow) await send('роспись', async (_file, fileSignal, progress) => {
            const filePack = privacy ? await (local?.buildFlat ? local.buildFlat(chatId, keys, false, true, fileSignal, progress) : chatFlatText(chatId, keys, snapshot, privacy)) : pack;
            return makeFile(enc.encode('\uFEFF' + filePack), base + '.ged.txt', { type: 'text/plain' });
        });
        if (s.gedcom) await send('GEDCOM', async file => makeFile(enc.encode(await (file ? file.step('gedcom') : getGed())), base + '.ged', { type: 'text/plain' }));
        if (s.pdf) await send('PDF', async (file, fileSignal) => {
            try {
                if (file || lease) return new InputFile(await (file || lease).step('pdf'), base + '.pdf', { type: 'application/pdf' });
                const chart = await getChart();
                if (chart.error) throw chart.error;
                const pdf = await chart.renderPdf();
                return makeFile(Uint8Array.from(pdf, c => c.charCodeAt(0)), base + '.pdf', { type: 'application/pdf' });
            } catch (e) {
                fileSignal?.throwIfAborted();
                const reason = e.message.replace(/^chart:\s*/, '');
                if (reason !== 'персоны пусты') journal?.error('export.pdf', e);
                if (reason !== 'персоны пусты') await notice(privacy && reason !== CHART_LIMIT_MESSAGE
                    ? '💥 Диаграмма не построена.' : '💥 Диаграмма не построена: ' + reason);
                return null;
            }
        });
        for (const format of formats) await send(format.toUpperCase(), async file => {
            if (file || lease) {
                const [name, bytes] = await (file || lease).step(format);
                return new InputFile(bytes, name, { type: format === 'html' ? 'text/html' : EPUB_TYPE });
            }
            const g = await getGed();
            checkEpubLimit(g, format.toUpperCase());
            const documentFor = await (viewer ??= getViewer(g));
            return documentFor(format);
        });
    } catch (e) {
        if (signal?.aborted || missingWorkMessage(e)) { closed = true; return 'closed'; }
        journal?.error('export.dna', e);
        console.error('DNA export:', e.message);
        errors.push('экспорт');
    } finally {
        lease?.release();
        if (!closed && !signal?.aborted) {
            const errorText = errors.length ? '💥 Не удалось выложить файлы:\n' + errors.join('\n') : '';
            const inlineErrors = errorText && finalText.length + 1 + errorText.length <= max;
            const text = inlineErrors ? finalText + '\n' + errorText : finalText;
            const visible = await measure('report', () => edit(text), Boolean).catch(e => {
                journal?.error('export.status', e);
                console.error('DNA final edit:', e.message);
            });
            if (visible && errorText && !inlineErrors) await notice(errorText);
        }
    }
    return errors.length ? 'partial' : 'ok';
}

export { focusKeys, focusGraphKeys, focusHasPair, focusWithSpouses, focusListKeys, focusDepth };

// ============================== ГЕДКОМ: импорт = ЗАМЕНА ==============================

// импорт разобранного гедкома = ЗАМЕНА: древо чата очищается и заливается
// заново (слияние больше не делаем — смешивание источников ломало базу).
// уникальный ключ «Имя Д»: занят — дубли различаются суффиксом «~xref»
// («Иван 1954-05-10 ~I7»): дата не искажается, первая запись остаётся без
// суффикса; xref правимой персоны уникален в чате, коллизий после
// дописывания нет. Для фиктивных дат (yearly) — прежний сдвиг +1 год
// (ВК-копия: lunarreturns.js, uniqueKeyOf)
export async function uniqueKeyOf(chatId, name, birtD, approx, yearly, xref) {
    return uniqueImportKey(name, birtD, yearly, xref, (n, d) => db.select({ id: indi.id }).from(indi)
        .where(and(eq(indi.chatId, chatId), eq(indi.name, n), eq(indi.birtD, d))).get());
}

async function uniqueImportKey(name, birtD, yearly, xref, exists) {
    let attempt = 0;
    const base = name.replace(/ ~\S+$/, '') + ' ~' + gedText(xref);
    while (true) {
        if (!await exists(name, birtD)) return { name, birtD };
        if (yearly) {
            // фиктивные даты (второй проход): не близнецы — разводим по годам
            const dt = new Date(birtD + "T00:00:00Z");
            dt.setUTCFullYear(dt.getUTCFullYear() + 1);
            birtD = dt.toISOString().slice(0, 10);
        } else name = ++attempt === 1 ? base : `${base}.${attempt}`;
        // суффикс всегда свободен: xref персоны уникален в чате (в импорте —
        // файловый, дубль xref парсер схлопывает Map'ом; в правке — её же)
    }
}

// та же дата через N лет (29 фев → 1 мар в невисокосный год — само собой)
//

// fam — по одному на каждый FAM файла с точными xref'ами (без слипания
// семей ребёнка); свадьбы живут на fam — точная привязка супругов;
// именованные дети без ДР получают оценку с учётом порядка CHIL;
// бездатные супруги вне CHIL могут остаться заглушками (birtD null).
// Возвращает краткий отчёт. Повторный импорт лечит любые старые данные
export async function importGedcom(chatId, g, journal, batched = false, writer) {
    g = mskGedcom(g, writer?.importYear);
    if (!writer) await clearChatTree(chatId, journal);
    const people = [], families = [], children = new Map(), links = [], keys = new Set();
    const insertPerson = async row => {
        if (writer) await writer.insert(indi, row);
        else if (!batched) return db.insert(indi).values(row).run();
        else people.push(row);
        if (row.birtD != null) keys.add(JSON.stringify([row.name, row.birtD]));
    };
    const unique = (name, date, yearly, xref) => batched || writer
        ? uniqueImportKey(name, date, yearly, xref, (n, d) => keys.has(JSON.stringify([n, d])))
        : uniqueKeyOf(chatId, name, date, false, yearly, xref);
    const byX = new Map(); // xref файла → xref в базе (совпавшие «Имя Д» — один)
    const datedKeys = new Map();
    const famRefs = new Set(); // xref'ы, упомянутые в семьях (супруги/дети)
    for (const f of g.fams) {
        if (f.husb) famRefs.add(f.husb);
        if (f.wife) famRefs.add(f.wife);
        for (const cx of f.chil) famRefs.add(cx);
    }
    let persons = 0;
    const dups = []; // разруленные коллизии ключа «Имя Д»
    const resolved = new Map(); // xref → итоговая дата дубля (наследование ДР супругой)
    const personInterval = Math.max(250, Math.ceil(g.indis.length / 8));
    if (!batched && !writer) await journal?.checkpoint?.(`import.apply.persons total=${g.indis.length}`);
    for (const ind of g.indis) {
        if (!ind.name || !(ind.birt && ind.birt.date)) continue;
        const u = await unique(ind.name, ind.birt.date, false, ind.__xref);
        // дубль не сдвигается — abt исходный (дата сохранена, суффикс «~xref»)
        const uabt = ind.birt.abt || 0;
        resolved.set(ind.__xref, u.birtD);
        if (u.name !== ind.name || u.birtD !== ind.birt.date)
            dups.push({ from: ind.name + " " + approxOut(ind.birt.date, ind.birt.abt),
                to: u.name + " " + approxOut(u.birtD, uabt) });
        await insertPerson({
            chatId, xref: ind.__xref, name: u.name, birtD: u.birtD,
            birtH: ind.birt.h ?? null, birtM: ind.birt.m ?? null,
            srcH: ind.birt.time ? Number(ind.birt.time.slice(0, 2)) : null,
            srcM: ind.birt.time ? Number(ind.birt.time.slice(3, 5)) : null,
            deatD: ind.deat?.date ?? null, deatH: ind.deat?.h ?? null, deatM: ind.deat?.m ?? null,
            dsrcH: ind.deat && ind.deat.time ? Number(ind.deat.time.slice(0, 2)) : null,
            dsrcM: ind.deat && ind.deat.time ? Number(ind.deat.time.slice(3, 5)) : null,
            sex: ind.sex ?? null,
            plac: ind.birt && ind.birt.plac ? ind.birt.plac : null,
            deatPlac: ind.deat && ind.deat.plac ? ind.deat.plac : null,
            note: ind.note ?? null,
            birtAbt: uabt, // дубль — суффикс «~xref», дата и abt исходные
            deatAbt: (ind.deat && ind.deat.abt) || 0,
        });
        byX.set(ind.__xref, ind.__xref);
        datedKeys.set(ind.__xref, u.name + ' ' + u.birtD);
        persons++;
        if (!batched && !writer && journal?.checkpoint && (persons === 25 || persons === 100 || persons % personInterval === 0))
            await journal.checkpoint(`import.apply.persons persons=${persons}`);
    }
    if (!batched && !writer) await journal?.checkpoint?.(`import.apply.estimated persons=${persons}`);
    const { dateOf, birthOrderErrors, childrenByFamily } = gedFictiveDates(g, famRefs, resolved);
    const dateProtectedRefs = new Set(g.fams.flatMap(f => [...f.chil, ...(f.chil.length ? [f.husb, f.wife] : [])]));
    // Второй проход: бездатным супругам и детям — EST с точностью опоры.
    for (const ind of g.indis) {
        if (!ind.name || (ind.birt && ind.birt.date)) continue;
        if (!famRefs.has(ind.__xref)) continue;
        if (!batched && !writer && journal?.checkpoint && persons && persons % personInterval === 0)
            await journal.checkpoint(`import.apply.estimated persons=${persons}`);
        const estimated = dateOf.get(ind.__xref);
        if (!estimated) {
            // имя заглушки — всегда «Имя ~xref»: уникальный ключ «Имя ~xref»
            // + null у всех заглушек, тёзки различимы, метка единообразна
            // в гедкоме и росписях. Метка снимается, если уже есть (round-trip:
            // повторный .ged-импорт не должен удваивать суффикс); xref —
            // стабильная идентичность round-trip'а
            const base = ind.name.replace(/ ~\S+$/, "");
            const sname = base + " ~" + gedText(ind.__xref);
            await insertPerson({
                chatId, xref: ind.__xref, name: sname, birtD: null,
                birtH: null, birtM: null, srcH: null, srcM: null,
                deatD: ind.deat?.date ?? null, deatH: ind.deat?.h ?? null, deatM: ind.deat?.m ?? null,
                dsrcH: ind.deat?.srcH ?? null, dsrcM: ind.deat?.srcM ?? null,
                sex: ind.sex ?? null,
                plac: ind.birt && ind.birt.plac ? ind.birt.plac : null,
                deatPlac: ind.deat && ind.deat.plac ? ind.deat.plac : null,
                note: ind.note ?? null,
                birtAbt: 0,
                deatAbt: (ind.deat && ind.deat.abt) || 0,
            });
            byX.set(ind.__xref, ind.__xref);
            persons++;
            continue;
        }
        const { date: full, precision } = estimated;
        const u = await unique(ind.name, full, !dateProtectedRefs.has(ind.__xref), ind.__xref);
        const uabt = 15 + precision;
        if (u.name !== ind.name || u.birtD !== full)
            dups.push({ from: ind.name, to: u.name + " " + approxOut(u.birtD, uabt) });
        await insertPerson({
            chatId, xref: ind.__xref, name: u.name, birtD: u.birtD,
            birtH: null, birtM: null, srcH: null, srcM: null,
            deatD: ind.deat?.date ?? null, deatH: ind.deat?.h ?? null, deatM: ind.deat?.m ?? null,
            dsrcH: ind.deat?.srcH ?? null, dsrcM: ind.deat?.srcM ?? null,
            sex: ind.sex ?? null,
            plac: ind.birt && ind.birt.plac ? ind.birt.plac : null,
            deatPlac: ind.deat && ind.deat.plac ? ind.deat.plac : null,
            note: ind.note ?? null,
            birtAbt: uabt,
            deatAbt: (ind.deat && ind.deat.abt) || 0,
        });
        byX.set(ind.__xref, ind.__xref);
        datedKeys.set(ind.__xref, u.name + ' ' + u.birtD);
        persons++;
    }
    let famCount = 0, childCount = 0;
    const importedEdges = new Set();
    const familyInterval = Math.max(250, Math.ceil(g.fams.length / 8));
    if (!batched && !writer) await journal?.checkpoint?.(`import.apply.families persons=${persons} total=${g.fams.length}`);
    const familyRefs = new Set();
    for (const f of g.fams) {
        const h = f.husb && byX.get(f.husb), w = f.wife && byX.get(f.wife);
        const hasMarr = f.marr && f.marr.date;
        const family = {
            chatId, xref: f.__xref, adhoc: false, husb: h ?? null, wife: w ?? null,
            marrD: hasMarr ? f.marr.date : null,
            marrAbt: hasMarr && f.marr.abt || 0,
            marrPlac: f.marr?.plac ?? null,
            note: f.note ?? null,
            divD: f.div && f.div.date ? f.div.date : null,
            divAbt: f.div?.date ? f.div.abt ?? 0 : f.div?.yes ? DIV_Y_ABT : 0,
            divPlac: f.div && f.div.plac ? f.div.plac : null,
        };
        if (writer) { await writer.insert(fam, family); familyRefs.add(family.xref); }
        else if (batched) families.push(family);
        else await db.insert(fam).values(family).run();
        famCount++;
        for (const cx of childrenByFamily.get(f)) {
            const c = byX.get(cx);
            if (!c) continue;
            try {
                const row = { chatId, fam: f.__xref, indi: c, adopted: f.adopted.includes(cx) };
                if (writer) {
                    const key = JSON.stringify([f.__xref, c]);
                    const duplicate = children.has(key);
                    await writer.insert(chil, row, duplicate);
                    if (!duplicate) { children.set(key, row); childCount++; }
                } else if (batched) {
                    const key = JSON.stringify([f.__xref, c]);
                    if (!children.has(key)) { children.set(key, row); childCount++; }
                } else { await db.insert(chil).values(row).run(); childCount++; }
            } catch (error) {
                if (writer) throw error;
                if (journal && !/UNIQUE constraint failed|SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY)/i.test(error?.code + ' ' + error?.message)) {
                    journal.error('import.children.write', error);
                }
            }
            for (const p of [h, w]) {
                if (!p || p === c) continue;
                const pk = datedKeys.get(p), ck = datedKeys.get(c);
                if (!pk || !ck) continue;
                const edge = JSON.stringify([pk, ck]);
                if (importedEdges.has(edge)) continue;
                const row = { chatId, parent: pk, child: ck, who: 'c', famXref: f.__xref };
                if (writer) await writer.insert(edges, row);
                else if (batched) links.push(row);
                else await db.insert(edges).values(row).run();
                importedEdges.add(edge);
            }
        }
        if (!batched && !writer && journal?.checkpoint && famCount % familyInterval === 0 && famCount < g.fams.length)
            await journal.checkpoint(`import.apply.families families=${famCount}/${g.fams.length} children=${childCount}`);
    }
    // ADOP + FAMC у персоны: усыновление в указанной семье (PEDI мог не быть)
    if (!batched && !writer) await journal?.checkpoint?.(`import.apply.adoptions families=${famCount} children=${childCount}`);
    for (const ind of g.indis) {
        if (!ind.adopFams || !ind.adopFams.length) continue;
        const c = byX.get(ind.__xref);
        if (!c) continue;
        for (const fx of ind.adopFams) {
            if (writer) {
                if (!familyRefs.has(fx)) continue;
                const child = children.get(JSON.stringify([fx, c]));
                await writer.update(chil, child ?? { chatId, fam: fx, indi: c }, { adopted: true }, !child);
                if (child) child.adopted = true;
                continue;
            }
            if (batched) {
                const child = children.get(JSON.stringify([fx, c]));
                if (child) child.adopted = true;
                continue;
            }
            if (!(await getFam(chatId, fx))) continue;
            await db.update(chil).set({ adopted: true })
                .where(and(eq(chil.chatId, chatId), eq(chil.fam, fx), eq(chil.indi, c))).run();
        }
    }
    if (batched) {
        await writeImportRows(indi, people, journal, 'persons');
        await writeImportRows(fam, families, journal, 'families');
        await writeImportRows(chil, [...children.values()], journal, 'children');
        await writeImportRows(edges, links, journal, 'edges');
    }
    return { persons, fams: famCount, links: childCount, errors: [], dups, birthOrderErrors,
        chartWarnings: writer ? undefined : await importChartWarnings(chatId, journal) };
}

// резерв прежнего древа чата файлом (фолбэк — текстом);
// true — выложен (или чат пуст), false — не смогли (замена отменяется)
export async function sendTreeBackup(chatId, documentOnly = false, measure = (_stage, run) => run(), publish, journal, deliver) {
    if (!(await measure('backup_check', () => db.select({ id: indi.id }).from(indi).where(eq(indi.chatId, chatId)).get()))) {
        await journal?.checkpoint?.('import.backup.empty');
        return true;
    }
    const asFile = g => new InputFile(new TextEncoder().encode(g), GEDCOM_BACKUP_NAME, { type: 'text/plain' });
    if (publish) return measure('backup_panel', () => publish(chatId, async build => asFile(await measure('backup_build', async () =>
        build(await getSettings(chatId)))), '🧬 Резерв прежнего древа', measure), result => result === true);
    const g = await measure('backup_build', () => gedcomText(chatId, undefined, null, undefined,
        journal?.checkpoint ? stage => journal.checkpoint('import.backup.gedcom.' + stage) : undefined));
    const document = asFile(g);
    await journal?.checkpoint?.('import.backup.built');
    try {
        const sent = await measure('backup_upload_publish', () => deliver ? deliver(document) : api.sendDocument({
            chat_id: chatId,
            document,
            caption: "🧬 Резерв прежнего древа",
        }), result => !documentOnly || Number.isSafeInteger(result?.message_id) && result.message_id > 0);
        if (!documentOnly || Number.isSafeInteger(sent?.message_id) && sent.message_id > 0) {
            await journal?.checkpoint?.('import.backup.sent');
            return true;
        }
        await journal?.checkpoint?.('import.backup.unconfirmed');
    } catch (e) {
        journal?.error('import.backup.upload', e);
        console.error("backup upload:", e.message);
    }
    if (documentOnly) return false;
    try {
        for (const text of splitText("🧬 Резерв прежнего древа (текстом):\n" + g))
            await api.sendMessage({ chat_id: chatId, text });
        return true;
    } catch (e) {
        journal?.error('import.backup.text', e);
        console.error("backup text:", e.message);
        return false;
    }
}

// замена древа чата гедкомом; backup=true — сначала выложить прежнее
// древо файлом (не смогли — замена отменяется, старые данные целы).
// Возвращает {ok, head} для ответа в чат; древо всегда очищается и заливается
export async function replaceWithGedcom(chatId, g, backup, replaceTree, measure = (_stage, run) => run(), publish, journal,
    { documentOnly = Boolean(replaceTree), batched = false } = {}) {
    const saved = backup ? await measure('backup_total', () => sendTreeBackup(chatId, documentOnly, measure, publish, journal), result => result === true) : true;
    if (saved !== true) return { ok: false, head: saved === 'cancelled' ? 'Замена отменена, прежнее древо цело'
        : '💥 Не удалось выложить резерв — замена отменена, прежнее древо цело' };
    if (backup) await journal?.checkpoint?.('import.backup.ready');
    const apply = async () => ({ ok: true, head: treeReport(await importGedcom(chatId, g, journal, batched)) });
    return measure('transaction', () => replaceTree ? replaceTree(apply) : apply());
}

// По умолчанию отправляем обычный текст; юбилей явно включает HTML со спойлерами.
// Длинный текст уходит целиком одним .txt-файлом (без HTML-разметки).
export async function sendLong(chatId, text, replyMarkup, name, replyTo = 0, html = false, journal,
    { threadId, send = (method, params) => api[method](params), fallback } = {}) {
    const target = { chat_id: chatId, ...(threadId > 0 ? { message_thread_id: threadId } : {}) };
    const reply = replyTo
        ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {};
    const parts = splitText(text);
    if (parts.length === 1) {
        // возвращаем Message: отправщику нужен message_id (например, чтобы
        // вставить строку focus_view под кнопки)
        return send('sendMessage', { ...target, text, parse_mode: html ? 'HTML' : undefined, reply_markup: replyMarkup, ...reply });
    }
    // BOM — чтобы Windows-редакторы (Блокнот) открывали как UTF-8, а не ANSI
    const base = fileBaseOf(name || "Ответ") + ".txt";
    try {
        const enc = new TextEncoder();
        return await send('sendDocument', {
            ...target,
            document: new InputFile(enc.encode("\uFEFF" + (html ? stripHtml(text) : text)), base, { type: "text/plain" }),
            reply_markup: replyMarkup, ...reply,
        });
    } catch (e) {
        if (fallback && !fallback(e)) throw e;
        journal?.error('reply.document', e);
        if (!fallback) console.error("tail document:", e.message);
        return send('sendMessage', { ...target, text: "💥 Не удалось выложить файл " + base });
    }
}

export function sendFlatDocument(chatId, key, head, message, local, journal, fileExport, output, radius = 1) {
    const format = output === 'xlsx' ? 'xlsx' : output === 'csv' ? 'ged.csv' : 'ged.txt';
    const file = fileExport?.file ?? ((...args) => new InputFile(...args));
    const makeFile = ({ bytes, content, name, type }) => file(bytes ?? new TextEncoder().encode(content), local || fileExport ? name : flatExportFilename(name), { type });
    const prefix = head ? head + '\n' : '';
    const empty = key === null ? 'связей пока нет' : prefix + 'ветвь пуста';
    return sendWorkDocument(chatId, message, format, async (signal, progress) => {
        if (key === null && fileExport?.buildFlatDocument) return fileExport.buildFlatDocument(format, empty);
        const heroKey = key?.heroKey ?? (typeof key === 'string' ? key : null);
        const heroXref = key?.xref ?? key?.familyXref;
        if (output === 'xlsx' || output === 'csv') {
            const settings = await getSettings(chatId);
            const build = output === 'xlsx' ? local?.buildXlsx : local?.buildCsv;
            if (!fileExport && build) {
                let artifact;
                try { artifact = await build(chatId, key, head, settings, signal, progress, radius); }
                catch (error) {
                    if (output !== 'xlsx' || !error.message?.startsWith('XLSX: лимит ')) throw error;
                    return [null, null, prefix + error.message];
                }
                return artifact ? [key === null ? undefined : artifact.title, makeFile(artifact)] : [null, null, empty];
            }
            const source = await fileExport?.readFlat(key !== null);
            const snapshot = source ? flatRowsFrom(source) : await flatRows(chatId);
            const privacy = settings.hide ? exportPrivacy(snapshot) : null;
            const xref = key?.xref ?? snapshot[0].find(p => p.name + ' ' + (p.d ?? '') === key)?.key;
            const pack = key === null ? await chatFlatText(chatId, null, snapshot, privacy) : xref == null && key?.familyXref == null ? ''
                : await branchFlatText(chatId, { xref, familyXref: key?.familyXref, snapshot, privacy,
                    ...(source && { kids: await edgeKids(chatId, source.people, source.edges) }) });
            if (!pack.trim() || pack.trim() === NOT_FOR_GRAFT) return [null, null, empty];
            const title = privacy ? privacy.head(head, typeof key === 'string' ? key : key?.heroKey, key?.xref ?? key?.familyXref) : head;
            return [title || undefined, makeFile({ name: epubBase(privacy?.key(heroKey, heroXref) ?? heroKey, radius) + '.ged.csv',
                type: 'text/csv', content: '\uFEFF' + packToCsv(pack) })];
        }
        let exportSnapshot;
        const pack = fileExport?.buildFlat ? await fileExport.buildFlat(chatId, key, snapshot => { exportSnapshot = snapshot; })
            : local?.buildFlat ? await local.buildFlat(chatId, key, key !== null, false, signal, progress)
                : key === null ? await chatFlatText(chatId) : await branchFlatText(chatId, key);
        if (!pack.trim() || pack.trim() === NOT_FOR_GRAFT) return [null, null, empty];
        if (key === null) return [undefined, makeFile(chatFlatArtifacts(pack).txt)];
        if (prefix.length + pack.length <= 4000) return [null, null, prefix + pack];
        const mark = pack.trimStart().toLowerCase().startsWith(NOT_FOR_GRAFT.toLowerCase()) ? '' : NOT_FOR_GRAFT + '\n';
        const preview = cutLines(pack, 1024, prefix.length + mark.length + '\n✂️'.length, false);
        const privacy = (await getSettings(chatId)).hide ? exportPrivacy(exportSnapshot ?? key?.snapshot ?? await flatRows(chatId)) : null;
        return [prefix + mark + preview + '\n✂️', makeFile({ content: '\uFEFF' + pack,
            name: epubBase(privacy?.key(heroKey, heroXref) ?? heroKey, radius) + '.ged.txt', type: 'text/plain' })];
    }, journal, undefined, fileExport);
}

// Older cards keep the register preview on the source card.
export async function sendFlatPack(chatId, key, head, message, origin, local, journal, fileExport) {
    const prefix = head ? head + "\n" : "";
    const loading = prefix + exportProgress('links');
    const work = origin?.edit ? null : await (fileExport?.startWork ?? startWork)(chatId, message, loading);
    const holdId = origin?.edit?.message_id ?? work.message_id;
    const edit = text => work ? work.finish(text) : editWorkText(chatId, holdId, text, origin.edit.markup);
    if (!work && !(await edit(loading))) return;
    const reply_parameters = { message_id: holdId, allow_sending_without_reply: false };
    const sendFile = async (format, make) => {
        const document = async (signal, progress) => {
            const artifact = await make(signal, progress);
            if (!artifact) return null;
            const { content, name, type } = artifact;
            if (fileExport) return fileExport.file(new TextEncoder().encode(content), name, { type });
            return new InputFile(new TextEncoder().encode(content), local ? name : flatExportFilename(name), { type });
        };
        const publish = fileExport?.publishAttachment ?? local?.publishAttachment;
        if (publish) return publish(chatId, reply_parameters, format, async (signal, progress) => [await document(signal, progress)]);
        const file = await document();
        if (file) return api.sendDocument({ chat_id: chatId, reply_parameters, document: file,
            ...(message?.message_thread_id > 0 ? { message_thread_id: message.message_thread_id } : {}) });
    };
    try {
    if (key === null && fileExport?.buildFlatDocument) {
        let empty = false;
        await fileExport.publishAttachment(chatId, reply_parameters, 'ged.txt', async () => {
            const [, document] = await fileExport.buildFlatDocument('ged.txt');
            empty = !document;
            return [document];
        });
        await edit(empty ? 'связей пока нет' : label);
        return;
    }
    const pack = fileExport?.buildFlat ? await fileExport.buildFlat(chatId, key)
        : local?.buildFlat ? await local.buildFlat(chatId, key, key !== null)
        : key === null ? await chatFlatText(chatId) : await branchFlatText(chatId, key);
    if (!pack) { await edit(prefix + (key === null ? "связей пока нет" : "ветвь пуста")); return; }
    if (key === null) {
        const artifacts = chatFlatArtifacts(pack);
        const base = artifacts.txt.name;
        try {
            await sendFile('ged.txt', () => artifacts.txt);
            await edit(label);
        } catch (e) {
            if (missingWorkMessage(e)) return;
            journal?.error('export.flat.upload', e);
            console.error("flat pack doc:", e.message);
            await edit(label + "\n💥 Не удалось выложить файл " + base);
        }
        return;
    }
    // метка «не для прививки»: у росписи радиуса (древо чата) она уже есть —
    // первой строкой росписи; влезающая ветвь — как ответ на 🔗, БЕЗ метки
    // (прививка ей дозволена); в переливе метка есть всегда (текст усечён).
    // Порядок строк: голова/герой, метка, роспись (правило — коммент у
    // NOT_FOR_GRAFT выше)
    const marked = pack.trimStart().toLowerCase().startsWith(NOT_FOR_GRAFT.toLowerCase());
    const mark = marked ? "" : NOT_FOR_GRAFT + "\n";
    if (prefix.length + pack.length <= 4000) {
        await edit(prefix + pack);
        return;
    }
    let base = fileBaseOf(origin?.name || head || "Древо чата") + ".ged.txt";
    try {
        if (origin?.heroKey) {
            const snapshot = (await getSettings(chatId)).hide ? key?.snapshot ??
                (fileExport?.readFlat ? flatRowsFrom(await fileExport.readFlat()) : await flatRows(chatId)) : null;
            const publicKey = snapshot ? exportPrivacy(snapshot).key(origin.heroKey, origin.heroXref) : origin.heroKey;
            base = epubBase(publicKey, origin.radius) + '.ged.txt';
        }
        // не влезает: голова + метка + ✂️⏳ первым сообщением (порядок строк —
        // герой/голова, метка; полное — в файле; у ромба метка и так первая
        // строка росписи в файле), файл — ответом на него же, потом ⏳ снят
        // (✂️ остаётся)
        const inner = cutLines(pack, 4000, prefix.length + mark.length + "\n✂️⏳".length, false);
        const finalText = prefix + mark + inner + "\n✂️";
        const visible = work ? await editWorkText(chatId, holdId, finalText + "⏳", work.markup) : await edit(finalText + "⏳");
        if (!visible) return;
        // BOM — чтобы Windows-редакторы открывали как UTF-8
        await sendFile('ged.txt', () => ({ content: "\uFEFF" + pack, name: base, type: 'text/plain' }));
        await edit(finalText);
    } catch (e) {
        if (missingWorkMessage(e)) return;
        journal?.error('export.flat.upload', e);
        console.error("tail document:", e.message);
        await edit(prefix + "💥 Не удалось выложить файл " + base);
    }
    } catch (e) {
        if (missingWorkMessage(e)) return;
        journal?.error('export.flat', e);
        console.error("flat pack:", e);
        await edit(prefix + "💥 Не удалось подготовить роспись: " + e.message);
    }
}

// снять разметку HTML/ТГ для .txt-файла (теги — прочь, сущности — в символы,
// переносы строк сохраняются)
export function stripHtml(t) {
    return t.replace(/<[^>]+>/g, "")
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
        .replace(/ +/g, " ")
        .split("\n").map(l => l.replace(/^ +| +$/g, "")).join("\n").trim();
}

//
