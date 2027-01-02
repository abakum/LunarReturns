// text.cjs — общий канон примерных дат и поиска показанного ключа для ВК и ТГ (план
// .kilo/plans/20261107-shared-modules-plan.md): ВК require-ит из
// lunarreturns.js, ТГ импортирует через ESM-шим tgcloud/lib/text.js;
// юбилейные тексты (jubileeText) платформенные и остаются в копиях
// (ТГ: tg-spoiler/htmlEsc, ВК: plain). Правки — только здесь.

const { newStyleDate } = require('./religion.cjs');
const { la, ageSuffix } = require('./astro.cjs');
const { DEAT_Y_ABT } = require('./event-time.cjs');

const REPLY_TARGET_ERROR = "Не удалось найти цитируемую запись в древе этого чата. Ответьте на актуальное событие пользователя, расчёт, фокус или экспорт ветви самого бота с однозначным героем. Для всего чата отправьте команду без ответа.";

const DAILY_HELP = 'Блок «Сейчас» приходит ежедневно, если включён колокольчик или хотя бы один религиозный календарь.\n';
const CLOUD_DAILY_HELP = 'В 09:00 МСК бот присылает сводку, если есть события по действующим подпискам.\n';
const GEDCOM_BACKUP_NAME = 'Прежнее древо чата.ged';
const HELP = "Отправьте событие, покажу лунно-солнечные юбилеи:\n"
    + "Иван 1950-01-02 12:30 (Пермь)\n"
    + "Без времени — полдень, без зоны — МСК. Можно указать дату смерти.\n\n"
    + "Часовой пояс только в скобках: (UTC+5), (МСК-2), (GMT).\n\n"
    + "Кнопки под ответом: 👎 — удалить событие, 👀/🌙 — подробно/сжато.\n"
    + "🔔 — список событий, 🧬 — GEDCOM, 🔗 — роспись, 🧾 — таблица CSV.\n"
    + "🌐 — HTML, 📖 — EPUB, 🖨️ — PDF. 🗑️ — статистика и удаление древа.\n"
    + "Цифры меняют радиус выгрузок и списка событий; 🔗 и 🧾 показывают всю ветвь потомков.\n\n"
    + "/today — «Сейчас» по МСК и события по подписке. Можно вызвать повторно.\n"
    + "/bell — список событий, /gedcom — древо: в ответ на событие — родня героя, без ответа — весь чат. /bell2 и /gedcom2 — радиус 2.\n"
    + "/bell0 и /bell1 без ответа выключают и включают ежедневные оповещения о годовщинах, не затрагивая религиозные дни и список 🔔.\n"
    + DAILY_HELP
    + "/epub, /pdf и /html — древо одним файлом. В ответ на запись или фокус у /bell, /gedcom, /epub, /pdf и /html суффикс 1–9 задаёт радиус (например, /html9). Без суффикса экспорты берут радиус из заголовка, иначе 1; /bell берёт 1. Без ответа суффиксы 2–9 не ограничивают выдачу по чату.\n"
    + "/links — родословная роспись: в ответ — ветвь героя, без ответа — весь чат.\n"
    + "/csv — та же роспись одним файлом .csv.\n"
    + "/fynny0 — обычные названия родства, /fynny1 — цепочки (fynny=0).\n"
    + "/trim1 — импорт .ged/.gedcom: инициалы, без мест и примечаний; /trim0 — полные данные (trim=0).\n"
     + `/hide1 — в .ged, .html, .pdf, .epub и .csv оставлять только годы событий живых и убирать их свободные примечания; /hide0 — полные данные (hide=0). Роспись 🔗 и резерв «${GEDCOM_BACKUP_NAME}» остаются полными. Защищённые файлы не подходят для точного восстановления.\n`
    + "/текст — поиск по началу строки (/Иван или /Иван Петров или /Иван Петров 1991).\n"
    + "/ текст — поиск по подстроке. Справочник поиска: https://github.com/abakum/LunarReturns/blob/main/SEARCH.md\n\n"
    + "Родословная роспись обычным сообщением добавляет данные; в ответ на событие ЗАМЕНЯЕТ ветвь героя.\n"
    + "Одна строка события без маркера в ответ — правка записи с сохранением связей.\n"
    + "Замена всего древа из .ged (GEDCOM) или .gedcom (роспись) требует подтверждения (Нет / Да). При «Да» бот сначала выгружает резерв, если древо не пустое. Если резерв не удалось выгрузить, замена отменяется.\n\n"
    + "Формат росписи: https://github.com/abakum/LunarReturns/blob/main/-%2B%3D.md";

const GEDCOM0_HELP = '/gedcom0 в ответ на карточку или /gedcom0 Имя ДР — родня без ограничения радиуса.\n';
const HTML0_HELP = '/html0 в ответ на карточку или /html0 Имя ДР — та же родня, GEDCOM заменяется на HTML.\n';

function helpText(settings = {}, scheduled = true, xlsx = false, gedcom0 = false) {
    const help = scheduled ? HELP : HELP.replace(DAILY_HELP, CLOUD_DAILY_HELP);
    const formats = xlsx ? help.replace('🧾 — таблица CSV.', '🧾 — таблица XLSX.')
        .replace('/csv — та же роспись одним файлом .csv.', '/xlsx — роспись одним файлом .xlsx; /csv — прежняя таблица .csv.')
        .replace('.epub и .csv оставлять', '.epub, .csv и .xlsx оставлять') : help;
    return (gedcom0 ? formats.replace(/(^\/gedcom[^\n]*\n)/m, '$1' + GEDCOM0_HELP + HTML0_HELP) : formats)
        .replace('(fynny=0)', '(fynny=' + Number(!!settings.fynny) + ')')
        .replace('(trim=0)', '(trim=' + Number(!!settings.trim) + ')')
        .replace('(hide=0)', '(hide=' + Number(!!settings.hide) + ')');
}

function isHelpText(text) {
    const normalized = text?.replace(GEDCOM0_HELP, '').replace(HTML0_HELP, '').replace(/\((fynny|trim|hide)=[01]\)/g, '($1=0)');
    return normalized === HELP || normalized === helpText({}, false) || normalized === helpText({}, true, true) || normalized === HELP.replace(DAILY_HELP, '');
}

// примерная дата текстом: гранулярность G — урезание («1234», «1234-05»),
// квалификатор Q — суффикс за датой: «?» ABT, «=» CAL, «<» BEF, «>» AFT,
// «~» EST (на любой гранулярности: «1234-05-06?», «1234-05?», «1234~»);
// точная дата — как есть (так же печатаются коллизии ключа в отчёте импорта)
const ABT_MARK = { 1: "?", 2: "=", 3: "<", 4: ">", 5: "~" };
function approxOut(d, abt) {
    const a = abt || 0, q = Math.floor(a / 3), g = a % 3;
    return d.slice(0, 10 - g * 3) + (ABT_MARK[q] || "");
}

// Mark converted full dates so copying a displayed event preserves its key.
function eventDate(d, abt = 0) {
    if (abt === DEAT_Y_ABT) return '/';
    const shown = newStyleDate(d), text = approxOut(shown, abt);
    return shown !== d && abt % 3 === 0 ? text.replace(/-/g, "_") : text;
}

// Exact-key lookup stays in the adapters, before this displayed-form fallback.
function findShownRecord(records, key) {
    const m = key.match(/^(.+?)\s+(\d{4}(?:[-._]\d{2}(?:[-._]\d{2})?)?)([?=<>~]?)\s*$/);
    if (!m) return null;
    return records.find(r => r.n === m[1] && (approxOut(newStyleDate(r.d), r.abt || r.mabt || 0) === m[2].replace(/[._]/g, "-") + m[3]
        || r.d === m[2].replace(/[._]/g, "-") + m[3])) || null;
}

const replyAnchor = prefix => new RegExp('^(?:' + prefix + ' )?([^\\n]+?)\\s+(\\d{4}(?:[-._]\\d{2}(?:[-._]\\d{2})?)?[?=<>~]?)(?=\\s|$)');
const botReplyAnchor = replyAnchor('[1-9]'), userReplyAnchor = replyAnchor('[1-5]');

// Only the first line is an anchor, never a person inside a list or document.
function replyHeader(text, bot = false) {
    const lines = String(text || "").split(/\r?\n/);
    const focus = /^[1-9] /.test(lines[0]);
    if (bot && !focus && !lines.some((line, i) => i > 0 && /^#\d{4}г\s/.test(line))) return null;
    const m = lines[0].match(bot ? botReplyAnchor : userReplyAnchor);
    return m && m[1].trim() + " " + m[2];
}

function resolveReplyRecord(records, text, bot = false, context = null, strict = false) {
    const key = replyHeader(text, bot);
    if (!key) return null;
    const m = key.match(/^(.+) (\d{4}(?:[-._]\d{2}(?:[-._]\d{2})?)?)([?=<>~]?)$/);
    if (!m) return null;
    const date = m[2].replace(/[._]/g, "-") + m[3];
    const full = m[2] + m[3];
    const hits = records.filter(r => r.d && r.n === m[1] && (strict
        ? eventDate(r.d, r.abt || r.mabt || 0) === full || (/^[1-5] /.test(text) && r.d === full)
        : r.n + " " + r.d === key || approxOut(newStyleDate(r.d), r.abt || r.mabt || 0) === date));
    if (hits.length !== 1) return null;
    const rec = hits[0];
    if (context && (context.pkey !== rec.n + " " + rec.d
        || context.ts < Date.now() - 7 * 24 * 3600000)) return null;
    return rec;
}

const TREE_EXPORT_COMMAND = /^\/(gedcom|epub|pdf|html)([1-9])?(?:@\S+)?$/i;
const UNLIMITED_EXPORT_COMMAND = /^\/(gedcom|html)0(?:@(\w+))?(?:[ \t]+([^\r\n\u2028\u2029]+))?$/i;
const BELL_COMMAND = /^\/bell([1-9])?(?:@\S+)?$/i;
const CHAT_SWITCH_COMMAND = /^\/(bell)([01])(?:@[a-z0-9_]+)?$/i;
const CHAT_SWITCH_REPLY_ERROR = 'Отправьте переключатель без ответа на сообщение.';

function telegramCaption(text) {
    if (text.length <= 1024) return text;
    return text.slice(0, 1023).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function addressedExport(text) {
    const m = /^\/(?:(bell|gedcom|html|epub|pdf)([1-9])?|(links|csv))(?:@(\w+))?[ \t]+([^\r\n\u2028\u2029]+)$/i.exec(text);
    return m && { format: (m[1] ?? m[3]).toLowerCase(), radius: Number(m[2] ?? 1), bot: m[4], target: m[5].trim() };
}

function chatPersonKey(name, date, abt) {
    if (!name || name !== name.trim() || /^[\/+\-=]/.test(name) || /[#\x00-\x1f\x7f\u2028\u2029]/.test(name)) return null;
    const query = '/' + name + (date != null ? ' ' + approxOut(date, abt) : '');
    if (TREE_EXPORT_COMMAND.test(query) || UNLIMITED_EXPORT_COMMAND.test(query) || BELL_COMMAND.test(query) || CHAT_SWITCH_COMMAND.test(query)
        || /^\/(?:start|today|links|csv|trim[01]|fynny[01]|hide[01])(?:@\S+)?$/i.test(query)) return null;
    return query;
}

function weddingSearchKey(text, parsed) {
    const condition = parsed.conditions[0];
    return condition && !condition.sub && !condition.mark && condition.comment === null
        && /^\/([^+\r\n\u2028\u2029]+\+[^+\r\n\u2028\u2029]+) (\d{4}(?:-\d{2}-\d{2}|_\d{2}_\d{2}))$/.exec(text);
}

function findWeddingSearch(rows, [, name, date]) {
    const matches = rows.filter(r => r.n === name && (date.includes('_') ? eventDate(r.d, r.mabt) === date : r.d === date));
    return matches.length === 1 ? matches[0] : null;
}

function findPersonSearch(rows, parsed, ambiguousRows) {
    const { lines, conditions } = parsed;
    if (lines.length !== 1 || conditions.length !== 1) return null;
    const { sub, mark, comment } = conditions[0];
    if (sub || mark || comment !== null) return null;
    const query = lines[0].trim();
    const folded = query.toLowerCase();
    const exact = [], insensitive = [];
    for (const p of rows) {
        if (p.d == null && !/ ~\S+$/.test(p.name)) continue;
        const key = chatPersonKey(p.name, p.d, p.abt);
        if (key === query) exact.push(p);
        else if (key?.toLowerCase() === folded) insensitive.push(p);
    }
    const matches = exact.length ? exact : insensitive;
    if (matches.length > 1) ambiguousRows?.push(...matches);
    return matches.length > 1 ? false : matches[0] ?? null;
}

function chatSwitchText(enabled) {
    return 'Ежедневные оповещения о годовщинах ' + (enabled ? 'включены.' : 'выключены.');
}

function exportReplyRadius(suffix, botReplyText) {
    return Number(suffix || /^([1-9]) /.exec(botReplyText ?? '')?.[1] || 1);
}

function jubileeText(rec, note, detail = false, year) {
    const hasTime = rec.h !== undefined && rec.m !== undefined;
    // eventDate marks displayed old-style conversions with underscores for round trips.
    const sd = newStyleDate(rec.d), sdd = rec.dd ? newStyleDate(rec.dd) : rec.dd;
    const [y, mo, d] = sd.split('-').map(Number);
    const t = new Date(Date.UTC(y, mo - 1, d, rec.h === undefined ? 12 : rec.h, rec.m === undefined ? 0 : rec.m, 0));
    const head = rec.n + ' ' + eventDate(rec.d, rec.abt || rec.mabt || 0)
        + (hasTime ? ' ' + String(rec.h).padStart(2, '0') + ':' + String(rec.m).padStart(2, '0') : '')
        + (sdd ? ' ' + eventDate(rec.dd, rec.dabt || 0) : '')
        + ageSuffix(rec.n, sd, sdd, year) + (note ? '\n' + note : '');
    return head + '\n' + la(t, detail, year).join('\n');
}

module.exports = { REPLY_TARGET_ERROR, GEDCOM_BACKUP_NAME, HELP, helpText, isHelpText, approxOut, eventDate, jubileeText, findShownRecord, replyHeader, resolveReplyRecord,
    TREE_EXPORT_COMMAND, UNLIMITED_EXPORT_COMMAND, BELL_COMMAND, exportReplyRadius, CHAT_SWITCH_COMMAND, CHAT_SWITCH_REPLY_ERROR, chatSwitchText,
    chatPersonKey, findPersonSearch, weddingSearchKey, findWeddingSearch, addressedExport, telegramCaption };
