'use strict';

const { setTimeout: delay } = require('node:timers/promises');

async function downloadDocument(url, { fetchApi = fetch, signal, wait = delay, redirect = 'error' } = {}) {
    for (let attempt = 1; ; attempt++) {
        const timeout = AbortSignal.timeout(30000);
        let response;
        try {
            signal?.throwIfAborted();
            response = await fetchApi(url, { redirect, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
            if (response.ok) return new Uint8Array(await response.arrayBuffer());
        } catch {
            signal?.throwIfAborted();
        }
        const status = response && !response.ok ? response.status : null;
        const retryAfter = response?.headers.get('retry-after');
        const ms = Math.max(attempt * 1000, /^\d+$/.test(retryAfter ?? '') ? Number(retryAfter) * 1000 : 0);
        if (attempt === 3 || ms > 15000 || status !== null && status < 500 && ![404, 408, 429].includes(status))
            throw new Error(`File download failed (${status ?? (timeout.aborted ? 'timeout' : 'network error')})`);
        await wait(ms, undefined, { signal });
    }
}

module.exports = { downloadDocument };
