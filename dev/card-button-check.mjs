import assert from 'node:assert/strict';
import test from 'node:test';
import cards from '../tgcloud/lib/card-buttons.cjs';
import { calendarToast, callbackToast, exportProgress, exportToast, focusLayout, focusMarkupState, mainLayout } from '../tgcloud/lib/menu-layout.cjs';
import { REL_DEFS } from '../tgcloud/lib/religion.cjs';

const base = { chat: -123, kind: 'person', hash: cards.fingerprint({ n: 'Анна', d: '2000-02-01' }), radius: 3, action: 'foc', target: 5 };
const formats = ['bell', 'csv', 'epub', 'gedcom', 'html', 'links', 'pdf'];
const labels = rows => rows.map(row => row.map(([text]) => text));
const actions = rows => rows.flat().map(([, action]) => action);
const markup = rows => ({ inline_keyboard: rows.map(row => row.map(([text, callback_data]) => ({ text, callback_data }))) });
const exportActions = (rows, prefix = 'export:') => actions(rows).filter(data => data.startsWith(prefix))
    .map(data => data.slice(prefix.length)).sort();

test('export labels have a first dot and toasts prefer the tapped button label', () => {
    assert.deepEqual(['html', 'pdf', 'epub', 'ged.txt', 'ged.csv'].map(exportProgress), ['🌐⏳.', '🖨️⏳.', '📖⏳.', '🔗⏳.', '🧾⏳.']);
    const tap = (data, rows) => ({ data, message: { reply_markup: markup(rows) } });
    assert.equal(callbackToast(tap('rel:orth', mainLayout('private', { orth: true })), 'Календарь'), `${REL_DEFS.orth.icon}🔔 Календарь`);
    assert.equal(callbackToast(tap('close', [[['Нет', 'close']]]), 'Отменено'), 'Отменено');
    assert.equal(callbackToast(tap('foc2', [[['🔔', 'focbell'], ['2', 'foc2']]]), '2: деды-внуки'), '2: деды-внуки');
    assert.equal(callbackToast({ data: 'tree:delete:no:legacy' }, 'Отменено'), 'Отменено');
    assert.equal(callbackToast({ data: 'close' }, ' '), '❌ Готово');
    assert.equal(callbackToast({ data: 'export:pdf' }, exportToast('pdf')), '🖨️ Экспорт диаграммы родства');
    assert.equal(callbackToast({ data: 'focbell' }, exportToast(null, 'focbell')), '🔔 Экспорт списка событий');
    assert.equal(callbackToast(tap('rel:orth', mainLayout('private')), calendarToast('orth')), '☦️ Православный календарь');
    const subscription = tap('rel:orth:shown', mainLayout('private', {}, 'orth'));
    assert.equal(callbackToast(subscription, 'Подписка включена'), '☦️🔕 Подписка включена');
    assert.equal(callbackToast({ data: 'export:html' }, '💥 Ошибка'), '🌐 💥 Ошибка');
    assert.equal(callbackToast({ data: 'close' }, 'a'.repeat(197) + '🌐').length, 199);
});

test('card callback packs xref and radii into 44 bytes without changing leading zeros', () => {
    for (const xref of ['I4703', 'I004703', 'I0', 'I000', 'F18446744073709551615', 'P' + '0'.repeat(254)]) {
        const payload = cards.encodeCard({ ...base, xref });
        assert.equal(Buffer.byteLength(payload), 44);
        assert.deepEqual(cards.decodeCard(payload), { ...base, xref });
    }
    for (const xref of ['I', 'I18446744073709551616', 'P' + '0'.repeat(255), 'Ч1', 'custom-id'])
        assert.equal(cards.encodeCard({ ...base, xref }), null);
    const payload = cards.encodeCard({ ...base, xref: 'I33' });
    const b = Buffer.from(payload.slice(1), 'base64url');
    b[23] = 2;
    assert.equal(cards.decodeCard('~' + b.toString('base64url')), null);
    assert.equal(cards.decodeCard(payload + '='), null);
    assert.equal(cards.encodeCard({ ...base, xref: 'I1', action: undefined }), null);
});

test('non-numeric xref produces no callbacks or visible metadata', () => {
    const target = { ...base, xref: 'Профиль в GEDCOM #' + 'А'.repeat(32) };
    assert.deepEqual(cards.pollingMarkup({ inline_keyboard: [[{ text: '👎', callback_data: 'del1:' + target.xref }]] }, target),
        { inline_keyboard: [] });
    const text = cards.replyHint(target, 'карточка');
    assert.match(text, /\/rm.*\/htmlN/);
    assert.doesNotMatch(text, /LR:|Профиль в GEDCOM/);
    assert.doesNotMatch(cards.replyHint(target, 'карточка', 60), /\/rm/);
});

test('slash menu rows preserve subscriptions, strict owner actions and direct exports', () => {
    const s = { orth: true, jud: true };
    const privateRows = mainLayout('private', s, 'orth');
    assert.deepEqual(labels(privateRows), [
        ['🗑️', '🧬', '🔗', '🧾'], ['🌐', '📖', '🖨️', '🔔'],
        [REL_DEFS.orth.icon + '🔔', REL_DEFS.islam.icon + '🔕', REL_DEFS.bud.icon + '🔕'],
        [REL_DEFS.cath.icon + '🔕', REL_DEFS.jud.icon + '🔔', '❌'],
    ]);
    assert.equal(privateRows[2][0][1], 'rel:orth:shown');
    assert.equal(privateRows.flat().length, 14);
    assert.deepEqual(labels(mainLayout('owner')), [['🗑️', '🧬', '🔗', '🧾', '🌐'], ['📖', '🖨️', '🔔', '❌']]);
    assert.deepEqual(labels(mainLayout('member')), [['🧬', '🔗', '🧾', '🌐'], ['📖', '🖨️', '🔔', '❌']]);
    for (const rows of [privateRows, mainLayout('owner'), mainLayout('member')]) {
        assert.deepEqual(exportActions(rows), formats);
        assert.ok(!actions(rows).some(data => data === 'bell' || data === 'bell:help'));
    }
    assert.equal(privateRows[0][0][1], 'tree:delete');
    assert.ok(!actions(mainLayout('member')).includes('tree:delete'));
});

test('focus shows available radii independently of expanded details', () => {
    const first = focusLayout(1, 9, 'I1');
    assert.deepEqual(labels(first), [['👀', '🔗', '🧾', '👎'], ['2', '3', '4', '5'], ['🧬', '🌐'], ['📖', '🖨️', '🔔', '❌']]);
    assert.equal(first.flat().length, 14);
    assert.deepEqual(actions(first).filter(data => /^foc\d$/.test(data)), ['foc2', 'foc3', 'foc4', 'foc5']);
    const second = focusLayout(2, 9, 'I1', true);
    assert.deepEqual(labels(second), [['🌙', '🔗', '🧾', '👎'], ['1', '3', '4', '5'], ['🧬', '🌐'], ['📖', '🖨️', '🔔', '❌']]);
    assert.deepEqual(labels(focusLayout(5, 9, 'I1'))[1], ['1', '2', '3', '4']);
    assert.deepEqual(labels(focusLayout(1, 1, 'I1')), [['👀', '🔗', '🧾', '👎'], ['🧬', '🌐'], ['📖', '🖨️', '🔔', '❌']]);
    assert.deepEqual(focusMarkupState(markup(first)), { focus: true, detail: false });
    assert.deepEqual(focusMarkupState(markup(second)), { focus: true, detail: true });
    assert.deepEqual(focusMarkupState(markup(mainLayout('member'))), { focus: false, detail: false });
    assert.deepEqual(exportActions(first, 'foc:export:'), formats);
});

test('VK main, calendar and focus layouts fit the inline limit', () => {
    const privateMain = mainLayout('private', {}, undefined, true), privateCalendar = mainLayout('private', { orth: true }, 'orth', true, true);
    const deep = focusLayout(2, 9, 'I1', true, true);
    const shallow = focusLayout(1, 1, 'I1', false, true);
    for (const rows of [privateMain, privateCalendar, deep, shallow, mainLayout('owner'), mainLayout('member')]) {
        assert.ok(rows.flat().length <= 10);
        assert.ok(rows.every(row => row.length > 0 && row.length <= 5));
    }
    assert.deepEqual(labels(privateMain), [['🗑️', '🧬', '🔗', '🧾', '🌐'], ['📖', '🖨️', '🔔', '📅', '❌']]);
    assert.deepEqual(exportActions(privateMain), formats);
    assert.deepEqual(actions(privateCalendar), ['menu:main', 'rel:orth:shown', 'rel:islam', 'rel:bud', 'rel:cath', 'rel:jud', 'close']);
    assert.deepEqual(privateCalendar.map(row => row.length), [1, 3, 3]);
    assert.equal(privateCalendar[1][0][0], REL_DEFS.orth.icon + '🔔');
    assert.deepEqual(labels(deep), [['🔗', '1', '3', '4', '5'], ['🧬', '🌐', '🖨️', '🔔', '❌']]);
    assert.deepEqual(labels(shallow), [['🔗'], ['🧬', '🌐', '🖨️', '🔔', '❌']]);
    assert.deepEqual(exportActions(deep, 'foc:export:'), ['bell', 'gedcom', 'html', 'links', 'pdf']);
    assert.deepEqual(labels(mainLayout('owner', {}, undefined, true)), [['🗑️', '🧬', '🔗', '🧾', '🌐'], ['📖', '🖨️', '🔔', '❌']]);
    assert.ok(!actions(mainLayout('member', {}, undefined, true)).includes('tree:delete'));
});

test('packed focused callbacks round trip action, current radius, next radius and detail', () => {
    const card = cards.cardRecord(-123, { n: 'Анна', d: '2000-02-01', xref: 'I0001' }, 2);
    const raw = markup(focusLayout(2, 9, card.xref, true));
    const packed = cards.pollingMarkup(raw, card);
    const decoded = packed.inline_keyboard.flat().map(({ callback_data }) => {
        assert.equal(Buffer.byteLength(callback_data), 44);
        return cards.decodeCard(callback_data);
    });
    assert.deepEqual(decoded.map(cards.pollingAction), raw.inline_keyboard.flat().map(button => button.callback_data));
    assert.ok(decoded.every(({ chat, xref, focus, detail, formats, radius }) =>
        chat === -123 && xref === 'I0001' && focus && detail && !formats && radius === 2));
    assert.equal(decoded.find(button => button.action === 'foc' && button.target === 5).radius, 2);
    for (const action of ['foc:formats', 'foc:main', ...formats.map(format => 'foc:export:' + format)]) {
        const data = { ...card, focus: true, detail: false, formats: action !== 'foc:formats', action, target: 0 };
        assert.deepEqual(cards.decodeCard(cards.encodeCard(data)), data);
        assert.equal(cards.encodeCard({ ...data, focus: false }), null);
    }
    assert.equal(cards.encodeCard({ ...card, focus: true, detail: true, action: 'foc:export:invalid' }), null);
    const regular = cards.pollingMarkup({ inline_keyboard: [[{ text: '🌙', callback_data: 'mon:I0001' }]] }, card);
    const regularCard = cards.decodeCard(regular.inline_keyboard[0][0].callback_data);
    assert.equal(regularCard.focus, undefined);
    assert.equal(cards.pollingAction(regularCard), 'mon:I0001');
});
