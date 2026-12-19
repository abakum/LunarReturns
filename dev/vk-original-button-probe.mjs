import { randomInt, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const action = 'voice:original:probe';

export async function probe({ api, nextUpdates, group, peer, onSent }) {
    const poll = await api('groups.getLongPollServer', { group_id: group });
    const payload = JSON.stringify({ c: action, nonce: randomUUID() });
    const sent = await api('messages.send', {
        peer_ids: peer, random_id: randomInt(1, 2 ** 31), message: 'LunarReturns: test callback button (no files).',
        keyboard: JSON.stringify({ inline: true, buttons: [[{ color: 'secondary',
            action: { type: 'callback', label: 'Test', payload } }]] }),
    });
    const cmid = Array.isArray(sent) && sent.find(row => row.peer_id === peer && !row.error)?.conversation_message_id;
    if (!Number.isSafeInteger(cmid) || cmid <= 0) throw new Error('VK did not confirm the test message');
    onSent();
    let ts = poll.ts;
    let event;
    for (let i = 0; i < 5 && !event; i++) {
        const batch = await nextUpdates(poll, ts);
        if (batch.failed && batch.failed !== 1) throw new Error('VK Long Poll needs a new session');
        ts = batch.ts;
        event = batch.updates?.find(({ type, group_id, object }) => type === 'message_event' && group_id === group
            && object?.peer_id === peer && object.conversation_message_id === cmid)?.object;
    }
    if (!event) throw new Error('No matching button tap received');
    const result = await api('messages.getByConversationMessageId', {
        peer_id: event.peer_id, conversation_message_ids: event.conversation_message_id,
    });
    const message = result?.items?.find(row => row.peer_id === peer && row.conversation_message_id === cmid && !row.deleted);
    let keyboard = message?.keyboard;
    if (typeof keyboard === 'string') {
        try { keyboard = JSON.parse(keyboard); } catch { keyboard = null; }
    }
    const buttons = Array.isArray(keyboard?.buttons) ? keyboard.buttons.flat() : [];
    const expected = JSON.parse(payload);
    const matches = value => {
        if (typeof value === 'string') {
            try { value = JSON.parse(value); } catch { return false; }
        }
        return value?.c === expected.c && value.nonce === expected.nonce;
    };
    return { botAuthor: message?.from_id === -group, eventPayload: matches(event.payload),
        originalButton: buttons.filter(button => button?.action?.type === 'callback' && matches(button.action.payload)).length === 1 };
}

async function main() {
    const peerArg = process.argv[2];
    const token = process.env.VK_TEST_TOKEN || (peerArg && process.env.VK_TOKEN);
    const group = Number(process.env.VK_TEST_GROUP_ID || (peerArg && process.env.VK_GROUP_ID));
    const peer = Number(peerArg ?? process.env.VK_TEST_PEER_ID);
    if (!token || !Number.isSafeInteger(group) || group <= 0 || !Number.isSafeInteger(peer) || peer <= 0 || peer === 2000000000) {
        process.exitCode = 2;
        console.error('Pass the target VK peer ID with VK_TOKEN and VK_GROUP_ID in the environment, or set VK_TEST_TOKEN, VK_TEST_GROUP_ID and VK_TEST_PEER_ID.');
        return;
    }
    const api = async (method, params) => {
        const body = new URLSearchParams({ ...params, v: '5.199', access_token: token });
        const res = await fetch(`https://api.vk.com/method/${method}`, { method: 'POST', body, signal: AbortSignal.timeout(15000), redirect: 'error' });
        const data = await res.json();
        if (!res.ok || data.error || !('response' in data)) throw new Error(`${method}: VK error ${Number(data.error?.error_code) || res.status}`);
        return data.response;
    };
    const report = await probe({ api, group, peer, onSent: () => console.log('Tap Test in the selected VK chat (up to ~2 minutes).'),
        nextUpdates: async (poll, ts) => {
            const url = new URL(poll.server);
            if (url.protocol !== 'https:') throw new Error('Unexpected Long Poll URL protocol');
            url.search = new URLSearchParams({ act: 'a_check', key: poll.key, ts, wait: 20 });
            const res = await fetch(url, { signal: AbortSignal.timeout(25000), redirect: 'error' });
            if (!res.ok) throw new Error(`Long Poll: HTTP ${res.status}`);
            return res.json();
        } });
    console.log(peer > 2000000000 ? 'group chat' : 'private chat', JSON.stringify(report));
    if (!Object.values(report).every(Boolean)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(err => {
        console.error('Probe failed:', err.message);
        process.exitCode = 1;
    });
}
