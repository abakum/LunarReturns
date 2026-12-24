import assert from 'node:assert/strict';
import test from 'node:test';
import { createDispatcher, createMemoryQueue } from '../runtime/dispatcher.cjs';
import { createEventRouter, pollingEvent } from '../runtime/event-router.cjs';
import { runReceiver, runRuntime } from '../runtime/local-bot.cjs';
import { downloadDocument } from '../runtime/download-document.cjs';

test('memory queue lets urgent work run but waits for both tails before starting the next chat task', async () => {
    const dispatch = createMemoryQueue();
    const before = Promise.withResolvers(), urgent = Promise.withResolvers(), order = [];
    const first = dispatch(11, async () => { await before.promise; order.push('before'); throw new Error('test failure'); });
    const rejected = assert.rejects(first, /test failure/);
    const cancel = dispatch(11, async () => { order.push('urgent'); await urgent.promise; order.push('cancelled'); }, true);
    const next = dispatch(11, () => order.push('same chat'));
    await dispatch(22, () => order.push('other chat'));
    before.resolve();
    await rejected;
    assert.deepEqual(order, ['urgent', 'other chat', 'before']);
    urgent.resolve();
    await Promise.all([cancel, next]);
    assert.deepEqual(order, ['urgent', 'other chat', 'before', 'cancelled', 'same chat']);
});

test('dispatcher frees a rejected task and does not use an ordinary slot for urgent work', async () => {
    const executor = createDispatcher({ concurrency: 1 });
    const release = Promise.withResolvers();
    const failure = executor.launch(11, async () => { await release.promise; throw new Error('test failure'); }, { id: 7 });
    const rejected = assert.rejects(failure, /test failure/);
    assert.equal(executor.launch(22, () => {}), null);
    assert.equal(executor.hasUpdate(7), true);
    await executor.launch(11, () => release.resolve(), { urgent: true });
    await rejected;
    await executor.drain();
    assert.equal(executor.size, 0);
    assert.equal(await executor.launch(11, () => 'available'), 'available');
});

test('router preserves handler payload and context and ignores unknown events', async () => {
    const update = { update_id: 9, callback_query: { message: { chat: { id: 5 } } } };
    const event = pollingEvent(update), context = { update, local: {} };
    const router = createEventRouter({ callback_query: (payload, ctx) => [payload, ctx] });
    assert.equal(event.chatId, 5);
    assert.deepEqual(await router.invoke(event, context), [update.callback_query, context]);
    assert.equal(router.invoke(pollingEvent({ update_id: 10, inline_query: {} }), context), undefined);
});

test('runtime preserves startup and cleanup order and resets successive receive errors', async () => {
    const stop = new AbortController(), phases = [], errors = [];
    let reads = 0;
    await runRuntime({ start: () => phases.push('start'), stop: () => phases.push('stop'),
        run: () => runReceiver(() => {
            phases.push('receive');
            if (++reads === 4) stop.abort();
            else if (reads !== 2) throw new Error('test failure');
        }, { signal: stop.signal, onError: (_err, count) => { errors.push(count); } }),
    });
    assert.deepEqual(errors, [1, 1]);
    assert.deepEqual(phases, ['start', 'receive', 'receive', 'receive', 'receive', 'stop']);
});

test('local downloads start without a delay and retry only transient failures', async () => {
    const url = 'https://example.invalid/file', steps = [];
    const responses = [new Response(null, { status: 502 }), new Response(null, { status: 429, headers: { 'retry-after': '3' } }),
        new Response('tree')];
    const bytes = await downloadDocument(url, {
        fetchApi: async (address, options) => {
            assert.equal(address, url);
            assert.equal(options.redirect, 'follow');
            assert.ok(options.signal instanceof AbortSignal);
            steps.push('download');
            return responses.shift();
        }, wait: async ms => steps.push(ms), redirect: 'follow',
    });
    assert.equal(new TextDecoder().decode(bytes), 'tree');
    assert.deepEqual(steps, ['download', 1000, 'download', 3000, 'download']);
    await assert.rejects(downloadDocument(url, {
        fetchApi: async () => new Response(null, { status: 403 }),
        wait: () => assert.fail('Permanent error must not retry'),
    }), /403/);
    let attempts = 0;
    await assert.rejects(downloadDocument(url, {
        fetchApi: async () => { attempts++; throw new Error(`Network failure for ${url}`); }, wait: async () => {},
    }), { message: 'File download failed (network error)' });
    assert.equal(attempts, 3);
    const stop = new AbortController();
    await assert.rejects(downloadDocument(url, {
        signal: stop.signal, fetchApi: async () => { stop.abort(); throw stop.signal.reason; },
        wait: () => assert.fail('Cancelled download must not retry'),
    }), { name: 'AbortError' });
});
