import assert from 'node:assert/strict';
import test from 'node:test';
import cards from '../tgcloud/lib/card-buttons.cjs';

const base = { chat: -123, kind: 'person', hash: cards.fingerprint({ n: 'Анна', d: '2000-02-01' }), radius: 3, action: 'foc', target: 5 };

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
