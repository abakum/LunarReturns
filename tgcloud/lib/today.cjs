const { nowText } = require('./astro.cjs');
const { religiousDigest } = require('./religion.cjs');

function todayCalendar(now, settings, summary = () => nowText(now)) {
    const digest = religiousDigest(settings, [now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate()]);
    return { digest, render: () => summary() + (digest ? '\n\n' + digest : '') };
}

module.exports = { todayCalendar };
