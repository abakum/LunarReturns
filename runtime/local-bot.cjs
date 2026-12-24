'use strict';

const validOffset = n => Number.isSafeInteger(n) && n >= 0;

async function runRuntime({ start, run, stop }) {
    try {
        if (start) await start();
        return await run();
    } finally { await stop?.(); }
}

async function runReceiver(receive, { signal, onError } = {}) {
    let errors = 0;
    while (!signal?.aborted) {
        try {
            await receive();
            errors = 0;
        } catch (err) {
            if (!onError || signal?.aborted) throw err;
            if (await onError(err, ++errors)) errors = 0;
        }
    }
}

function validateUpdates(updates, invalidResponse) {
    if (!Array.isArray(updates) || updates.some(update => !validOffset(update?.update_id) || !validOffset(update.update_id + 1)))
        throw new Error(invalidResponse);
    return updates;
}

function startProcess(run, { stop = () => {}, onError, immediateExit = false } = {}) {
    const controller = new AbortController();
    const signals = ['SIGINT', 'SIGTERM'];
    const onSignal = () => {
        if (immediateExit) { stop(); process.exit(0); }
        controller.abort();
    };
    for (const signal of signals) process.once(signal, onSignal);
    return runRuntime({ run: () => run(controller.signal), stop }).catch(onError).finally(() => {
        for (const signal of signals) process.removeListener(signal, onSignal);
    });
}

module.exports = { runRuntime, runReceiver, validateUpdates, startProcess };
