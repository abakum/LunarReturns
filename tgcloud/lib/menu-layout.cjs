'use strict';

const { REL_DEFS } = require('./religion.cjs');
const { isHelpText } = require('./text.cjs');

const icons = Object.freeze({ gedcom: '🧬', links: '🔗', csv: '🧾', html: '🌐', epub: '📖', pdf: '🖨️', bell: '🔔' });
const exportFormats = Object.freeze(Object.keys(icons));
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

module.exports = { exportFormats, exportIcons: icons, mainLayout, focusLayout, focusMarkupState, isSlashMenu };
