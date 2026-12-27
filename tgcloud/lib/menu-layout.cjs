'use strict';

const { REL_DEFS } = require('./religion.cjs');

const icons = Object.freeze({ gedcom: '🧬', links: '🔗', csv: '🧾', html: '🌐', epub: '📖', pdf: '🖨️', bell: '🔔' });
const exportFormats = Object.freeze(Object.keys(icons));
const fileButton = (format, focus = false) => [icons[format], (focus ? 'foc:' : '') + 'export:' + format];
const close = ['❌', 'close'];
const trash = ['🗑️', 'tree:delete'];
// VK API caps inline keyboards at ten buttons total, not ten rows.
const VK_INLINE_LIMIT = 10;

function mainLayout(role, settings = {}, shown, vk = false, formats = false) {
    const [gedcom, links, csv, html, epub, pdf, bell] = exportFormats.map(format => fileButton(format));
    if (role !== 'private') return [[...(role === 'owner' ? [trash] : []), gedcom, links, csv, html], [epub, pdf, bell, close]];
    if (vk && formats) return [[gedcom, links, csv, html], [epub, pdf, bell, ['↩️', 'menu:main'], close]];
    const rel = key => [REL_DEFS[key].icon + (settings[key] ? '🔔' : '🔕'), 'rel:' + key + (shown === key ? ':shown' : '')];
    return [
        ...(vk ? [[trash, ['📤', 'menu:exports']]] : [[trash, gedcom, links, csv], [html, epub, pdf, bell]]),
        ['orth', 'islam', 'bud'].map(rel),
        [...['cath', 'jud'].map(rel), close],
    ];
}

function focusLayout(radius, depth = 5, xref, detail = false, vk = false, formats = false) {
    const [gedcom, links, csv, html, epub, pdf, bell] = exportFormats.map(format => fileButton(format, true));
    const toggle = xref ? [[detail ? '🌙' : '👀', `${detail ? 'foc:mon' : 'foc:det'}:${xref}`]] : [];
    const dislike = xref ? [['👎', 'del1:' + xref]] : [];
    const digits = [1, 2, 3, 4, 5].filter(n => n !== radius && n <= depth).map(n => [String(n), 'foc' + n]);
    const radiusRows = digits.length ? [digits] : [];
    if (vk && formats) return [[links, csv, gedcom, html], [epub, pdf, bell, ['↩️', 'foc:main'], close]];
    const rows = [[...toggle, links, csv, ...dislike], ...radiusRows, [gedcom, html], [epub, pdf, bell, close]];
    if (vk && rows.flat().length > VK_INLINE_LIMIT)
        return [[...toggle, ...dislike, ['📤', 'foc:formats'], close], ...radiusRows];
    return rows;
}

function focusMarkupState(markup) {
    const buttons = (markup?.inline_keyboard ?? []).flat();
    return { focus: buttons.some(button => button.callback_data?.startsWith('foc:export:')),
        detail: buttons.some(button => button.callback_data?.startsWith('foc:mon:')) };
}

module.exports = { exportFormats, mainLayout, focusLayout, focusMarkupState };
