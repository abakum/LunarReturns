const { OLD_STYLE_END } = require('./religion.cjs');

// Stored Julian dates need the same calendar conversion as the visible event.
const anniversaryFilter = column => ` AND (${column}<=:oldStyleEnd OR substr(${column},6,5)=:mmdd)`;
const anniversaryParams = mmdd => ({ ':oldStyleEnd': OLD_STYLE_END, ':mmdd': mmdd });

function weddingEvent(f, hn, wn) {
    if (f.marrD == null || !hn && !wn) return null;
    const o = { n: (hn || 'Муж') + '+' + (wn || 'Жена'), d: f.marrD };
    if (f.marrAbt) o.mabt = f.marrAbt;
    if (f.marrPlac) o.plac = f.marrPlac;
    if (f.note) o.note = f.note;
    if (f.divD) { o.dd = f.divD; if (f.divAbt) o.dabt = f.divAbt; if (f.divPlac) o.plac2 = f.divPlac; }
    o.fx = f.xref;
    return o;
}

module.exports = { anniversaryFilter, anniversaryParams, weddingEvent };
