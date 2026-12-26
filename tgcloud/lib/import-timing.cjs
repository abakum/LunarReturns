'use strict';

function logFields({ platform, chat, ...fields }) {
    return platform === 'wb' ? `chat:${chat} ${JSON.stringify(fields)}` : JSON.stringify({ platform, chat, ...fields });
}

function createTiming(label, context) {
    const now = () => globalThis.performance?.now() ?? Date.now();
    const entered = now();
    const log = (stage, status, start = entered, fields) => console.log(`${label} timing:`, logFields({
        ...context, ...fields, stage, status, ms: Math.round(now() - start),
    }));
    log('total', 'start');
    return {
        async measure(stage, run, confirmed = () => true, fields) {
            const start = now();
            let status = 'error';
            try {
                const result = await run();
                status = confirmed(result) ? 'ok' : 'not_confirmed';
                return result;
            } finally { log(stage, status, start, fields); }
        },
        mark: (stage, fields) => log(stage, 'ok', entered, fields),
        finish: status => log('total', status),
    };
}

const createImportTiming = context => createTiming('import', context);
const createExportTiming = context => createTiming('DNA export', context);
function workDots(limit, now = () => performance.now()) {
    let dots = 0, last = -Infinity;
    return retry => {
        const at = now();
        if (dots >= limit() || (retry !== true && at - last < 5000)) return 0;
        last = at;
        return ++dots;
    };
}
module.exports = { createImportTiming, createExportTiming, logFields, workDots };
