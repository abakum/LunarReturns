'use strict';

const { REL_DEFS } = require('./religion.cjs');
const { isHelpText } = require('./text.cjs');

const icons = Object.freeze({ gedcom: '🧬', links: '🔗', csv: '🧾', html: '🌐', epub: '📖', pdf: '🖨️', bell: '🔔' });
const exportFormats = Object.freeze(Object.keys(icons));
const exportNames = Object.freeze({ gedcom: 'древа', links: 'родословной росписи', csv: 'таблицы родословной росписи',
    html: 'интерактивного древа', epub: 'электронной книги древа', pdf: 'диаграммы родства', bell: 'списка событий' });
const exportAction = /^(?:foc:)?export:(gedcom|links|csv|html|epub|pdf|bell)$/;
function exportToast(format, action) {
    const key = format ?? (/bell(?::help)?$/.test(action) ? 'bell' : /flat$/.test(action) ? 'links' : 'gedcom');
    return 'Экспорт ' + exportNames[key];
}

const detailToast = expand => expand ? 'События подробно' : 'Сводка событий';
const calendarToast = key => {
    const { icon, name } = REL_DEFS[key];
    return `${icon} ${name.slice(0, -1)}й календарь`;
};

const exportProgress = format => {
    const key = { 'ged.txt': 'links', 'ged.csv': 'csv', xlsx: 'csv' }[format] ?? format;
    const icon = Object.hasOwn(icons, key) ? icons[key] : null;
    return icon ? icon + '⏳.' : format + '⏳';
};

function actionEmoji(action) {
    const data = typeof action === 'string' ? action : '';
    const format = exportAction.exec(data)?.[1];
    if (format) return icons[format];
    if (/^(?:close$|dateless:close$|work:cancel(?::|$)|backup:cancel:|gedexport:stop(?::|$)|(?:import|job):stop:|xf:|voice:cancel$)/.test(data)) return '❌';
    if (/^(?:del1(?::|$)|dateless:delete$|voice:delete$)/.test(data)) return '👎';
    if (/^(?:foc:)?det(?::|$)/.test(data)) return '👀';
    if (/^(?:foc:)?mon(?::|$)/.test(data)) return '🌙';
    if (/^(?:bell(?::help)?|foc:?bell|dateless:bell)$/.test(data)) return icons.bell;
    if (/^(?:tree|foc:?tree|dateless:tree)$/.test(data)) return icons.gedcom;
    if (/^(?:flat|foc:?flat|dateless:flat|dateless:branch)$/.test(data)) return icons.links;
    if (data === 'tree:delete') return '🗑️';
    if (data === 'menu:calendar') return '📅';
    if (data === 'menu:main') return '↩️';
    if (data === 'voice:original') return '🎧';
    if (data === 'voice:play') return '▶️';
    const religion = /^rel:([a-z]+)(?::shown)?$/.exec(data)?.[1];
    if (religion && Object.hasOwn(REL_DEFS, religion)) return REL_DEFS[religion].icon;
}

function formatToast(text, emoji, limit = 200) {
    const body = text?.trim() || 'Готово';
    // Opening a calendar names the calendar, not the state of its subscription.
    const religionIcon = /^(.*)[🔔🔕]$/u.exec(emoji ?? '')?.[1];
    const result = !emoji || body.startsWith(emoji) || religionIcon && body.startsWith(religionIcon + ' ')
        ? body : `${emoji} ${body}`;
    return result.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
}

function callbackToast(query, text, action = query?.data) {
    const button = query?.message?.reply_markup?.inline_keyboard?.flat().find(item => item.callback_data === query.data);
    const emoji = button ? button.text?.match(/\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*/gu)?.join('')
        : actionEmoji(action);
    return formatToast(text, emoji);
}
const fileButton = (format, focus = false) => [icons[format], (focus ? 'foc:' : '') + 'export:' + format];
const close = ['❌', 'close'];
const trash = ['🗑️', 'tree:delete'];
function mainLayout(role, settings = {}, shown, vk = false, calendar = false) {
    const [gedcom, links, csv, html, epub, pdf, bell] = exportFormats.map(format => fileButton(format));
    if (role !== 'private') return [[...(role === 'owner' ? [trash] : []), gedcom, links, csv, html], [epub, pdf, bell, close]];
    const rel = key => [REL_DEFS[key].icon + (settings[key] ? '🔔' : '🔕'), 'rel:' + key + (shown === key ? ':shown' : '')];
    if (vk) return calendar ? [[['↩️', 'menu:main']], ['orth', 'islam', 'bud'].map(rel), [...['cath', 'jud'].map(rel), close]]
        : [[trash, gedcom, links, csv, html], [epub, pdf, bell, ['📅', 'menu:calendar'], close]];
    return [
        [trash, gedcom, links, csv], [html, epub, pdf, bell],
        ['orth', 'islam', 'bud'].map(rel),
        [...['cath', 'jud'].map(rel), close],
    ];
}

function focusLayout(radius, depth = 5, xref, detail = false, vk = false) {
    const [gedcom, links, csv, html, epub, pdf, bell] = exportFormats.map(format => fileButton(format, true));
    const digits = [1, 2, 3, 4, 5].filter(n => n !== radius && n <= depth).map(n => [String(n), 'foc' + n]);
    // VK allows at most ten inline buttons. Other formats remain available by command.
    if (vk) return [[links, ...digits], [gedcom, html, pdf, bell, close]];
    const toggle = xref ? [[detail ? '🌙' : '👀', `${detail ? 'foc:mon' : 'foc:det'}:${xref}`]] : [];
    const dislike = xref ? [['👎', 'del1:' + xref]] : [];
    const radiusRows = digits.length ? [digits] : [];
    return [[...toggle, links, csv, ...dislike], ...radiusRows, [gedcom, html], [epub, pdf, bell, close]];
}

function focusMarkupState(markup) {
    const buttons = (markup?.inline_keyboard ?? []).flat();
    return { focus: buttons.some(button => button.callback_data?.startsWith('foc:export:')),
        detail: buttons.some(button => button.callback_data?.startsWith('foc:mon:')) };
}

function isSlashMenu(markup, text) {
    const buttons = (markup?.inline_keyboard ?? []).flat();
    return buttons.some(button => /^export:(?:gedcom|links|csv|html|epub|pdf|bell)$/.test(button.callback_data ?? '')) || isHelpText(text);
}

module.exports = { exportFormats, exportIcons: icons, exportProgress, exportToast, detailToast, calendarToast,
    actionEmoji, formatToast, callbackToast, mainLayout, focusLayout, focusMarkupState, isSlashMenu };
