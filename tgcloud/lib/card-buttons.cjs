'use strict';

const { createHash } = require('node:crypto');
const actions = ['', 'del1', 'det', 'mon', 'foc', 'foc:bell', 'foc:tree', 'foc:flat', 'close',
    'dateless:delete', 'dateless:radius', 'dateless:bell', 'dateless:tree', 'dateless:branch', 'dateless:close'];
const kinds = ['person', 'family', 'dateless'];
const prefixes = 'IPFS'; // S is the local schema's generated xref for dateless spouses.
const MAX = 0xffffffffffffffffn;
const STALE = 'Карточка устарела';
const fingerprint = rec => createHash('sha256').update(rec.n + ' ' + (rec.d ?? '\0')).digest('hex').slice(0, 24);

function validAction(action, kind, radius, target) {
    if (typeof action !== 'string') return false;
    const dateless = action.startsWith('dateless:');
    return actions.indexOf(action) > 0 && kinds.includes(kind) && dateless === (kind === 'dateless')
        && Number.isInteger(radius) && radius >= 1 && radius <= 5
        && (action === 'foc' || action === 'dateless:radius'
            ? Number.isInteger(target) && target >= 1 && target <= 5 : target === 0);
}

function encodeCard({ chat, kind, xref, hash, radius, action, target = 0 }) {
    const match = /^([IPF])(\d+)$/.exec(xref);
    if (!match || xref.length > 255 || !Number.isSafeInteger(chat) || !chat || !/^[0-9a-f]{24}$/.test(hash)
        || !validAction(action, kind, radius, target)) return null;
    const number = BigInt(match[2]);
    if (number > MAX) return null;
    const b = Buffer.alloc(32);
    b[0] = 0x10 | actions.indexOf(action);
    b[1] = radius << 4 | target;
    b[2] = kinds.indexOf(kind) << 2 | prefixes.indexOf(match[1]);
    b.writeBigInt64BE(BigInt(chat), 3);
    b.write(hash, 11, 12, 'hex');
    b[23] = xref.length;
    b.writeBigUInt64BE(number, 24);
    return '~' + b.toString('base64url');
}

function decodeCard(text) {
    if (typeof text !== 'string' || !/^~[\w-]{43}$/.test(text)) return null;
    const b = Buffer.from(text.slice(1), 'base64url');
    if (b.length !== 32 || '~' + b.toString('base64url') !== text || b[0] >> 4 !== 1) return null;
    const action = actions[b[0] & 15], kind = kinds[b[2] >> 2], prefix = prefixes[b[2] & 3];
    const radius = b[1] >> 4, target = b[1] & 15;
    const chat = Number(b.readBigInt64BE(3)), digits = b.readBigUInt64BE(24).toString();
    if (!action || !prefix || !validAction(action, kind, radius, target) || !Number.isSafeInteger(chat) || !chat
        || digits.length > b[23] - 1) return null;
    return { chat, kind, xref: prefix + digits.padStart(b[23] - 1, '0'), hash: b.toString('hex', 11, 23), radius, action, target };
}

function cardRecord(chat, rec, radius) {
    return { chat, radius, kind: rec.fx ? 'family' : rec.d == null ? 'dateless' : 'person',
        xref: rec.fx ?? rec.xref, hash: fingerprint(rec) };
}

function mapCardButtons(rows, card, actionOf, replace) {
    return rows.map(row => row.map(button => {
        const { action, target = 0 } = actionOf(button);
        const data = encodeCard({ ...card, action, target });
        return data ? replace(button, data) : null;
    }).filter(Boolean)).filter(row => row.length);
}

function pollingMarkup(markup, card) {
    return { inline_keyboard: mapCardButtons(markup?.inline_keyboard ?? [], card, button => {
        const data = button.callback_data;
        if (/^foc[1-5]$/.test(data)) return { action: 'foc', target: Number(data.slice(3)) };
        if (/^dateless:[1-5]$/.test(data)) return { action: 'dateless:radius', target: Number(data.at(-1)) };
        const action = ({ focbell: 'foc:bell', foctree: 'foc:tree', focflat: 'foc:flat', 'dateless:flat': 'dateless:branch' })[data]
            ?? (data?.startsWith('dateless:') ? data : data?.split(':')[0]);
        return { action };
    }, (button, callback_data) => ({ ...button, callback_data })) };
}

function pollingAction(card) {
    if (card.action === 'foc') return 'foc' + card.target;
    if (card.action === 'dateless:radius') return 'dateless:' + card.target;
    if (card.action === 'dateless:branch') return 'dateless:flat';
    if (['det', 'mon', 'del1'].includes(card.action)) return `${card.action}:${card.xref}`;
    return ({ 'foc:bell': 'focbell', 'foc:tree': 'foctree', 'foc:flat': 'focflat' })[card.action] ?? card.action;
}

function replyHint(card, text, max = 4000) {
    const hint = card.kind === 'dateless' ? 'Ответьте на карточку командой /rm.' : 'Ответьте на карточку: /rm для удаления, /htmlN, /epubN, /gedcomN или /pdfN для выгрузки.';
    const result = `${text}\n${hint}`;
    return result.length <= max ? result : text + (text.length + 40 <= max ? '\nКоманды для этой записи недоступны.' : '');
}

function isCardClose(card, chat) {
    return Boolean(card && card.chat === chat && ['close', 'dateless:close'].includes(card.action));
}

module.exports = { STALE, fingerprint, encodeCard, decodeCard, cardRecord, mapCardButtons,
    pollingMarkup, pollingAction, replyHint, isCardClose };
