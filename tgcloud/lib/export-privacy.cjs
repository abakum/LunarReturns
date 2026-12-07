const { LIFESPAN_YEARS, localRecord, DEAT_Y_ABT } = require('./event-time.cjs');
const { dateYearAbt, hideEventNotes, parseEventNote } = require('./parse.cjs');

const yearOnly = d => d == null ? d : d.slice(0, 4) + '-01-01';
const deathTags = new Set(['DEAT', 'BURI', 'CAUS']);

function exportPrivacy([people, families], currentYear = new Date().getFullYear()) {
    const protectedPeople = new Set(people.filter(p => {
        if (p.dd || p.dp || p.dabt === DEAT_Y_ABT) return false;
        if (p.d && (p.abt ?? 0) < 15 && Number(p.d.slice(0, 4)) + LIFESPAN_YEARS <= currentYear) return false;
        return !(p.note || '').split('^').some(part => {
            const tag = parseEventNote(part)?.tag;
            return deathTags.has(tag);
        });
    }).map(p => p.key));
    const protectedFamilies = new Set(families.filter(f => protectedPeople.has(f.hKey) || protectedPeople.has(f.wKey)).map(f => f.xref));
    const hiddenMarriageYears = new Set(families.filter(f => protectedFamilies.has(f.xref)
        && f.marr?.d && (f.marr.abt ?? 0) % 3 !== 2).map(f => f.xref));
    const byXref = new Map(people.map(p => [p.key, p]));
    const byKey = new Map(people.filter(p => p.d).map(p => [p.name + ' ' + p.d, p]));
    const localYears = new Map();
    const localYear = p => {
        if (!localYears.has(p.key)) localYears.set(p.key, yearOnly(localRecord(p).d));
        return localYears.get(p.key);
    };
    const hiddenBirth = p => p?.d && protectedPeople.has(p.key) && (p.abt ?? 0) % 3 !== 2
        ? localYear(p).slice(0, 4) + '-' : undefined;
    const who = (heroKey, heroXref) => byXref.get(heroXref) ?? byKey.get(heroKey);
    const key = (heroKey, heroXref) => {
        if (protectedFamilies.has(heroXref)) return heroKey?.replace(/ (\d{4})-\d{2}-\d{2}$/, ' $1');
        const p = who(heroKey, heroXref);
        if (!protectedPeople.has(p?.key)) return heroKey;
        return p.name + (p.d ? ' ' + (hiddenBirth(p) ?? localYear(p).slice(0, 4)) : '');
    };
    const event = e => e && { ...e, d: yearOnly(e.d), abt: dateYearAbt(e.abt) };
    return {
        person: xref => protectedPeople.has(xref),
        family: xref => protectedFamilies.has(xref),
        hiddenBirth: xref => hiddenBirth(byXref.get(xref)),
        hiddenMarriage: xref => hiddenMarriageYears.has(xref),
        key,
        head(head, heroKey, heroXref) {
            const p = who(heroKey, heroXref);
            if (!protectedPeople.has(p?.key) && !protectedFamilies.has(heroXref)) return head;
            const prefix = /^\d\s+/.exec(head)?.[0] ?? '';
            return prefix + key(heroKey, heroXref);
        },
        row(r) {
            return protectedPeople.has(r.xref)
                ? { ...r, hideDate: true, displayBirth: localYear(byXref.get(r.xref)),
                    hiddenBirth: hiddenBirth(byXref.get(r.xref)), abt: dateYearAbt(r.abt), h: undefined, m: undefined }
                : r;
        },
        rows([persons, fams]) {
            return [persons.map(p => {
                if (!protectedPeople.has(p.key)) return p;
                return { ...p, d: localYear(p), abt: dateYearAbt(p.abt), hiddenBirth: hiddenBirth(p),
                    h: undefined, m: undefined, srcH: undefined, srcM: undefined,
                    note: hideEventNotes(p.note) };
            }), fams.map(f => protectedFamilies.has(f.xref) ? { ...f, marr: event(f.marr), div: event(f.div),
                note: hideEventNotes(f.note), eventNote: hideEventNotes(f.eventNote) } : f)];
        },
    };
}

// Work on canonical GEDCOM, after scope selection and local time conversion.
function redactGedcom(gedcom, privacy) {
    if (!privacy) return gedcom;
    let hide = false, omit = Infinity;
    return gedcom.split('\n').flatMap(line => {
        const level = Number(line[0]);
        if (level <= omit) omit = Infinity;
        if (level === 0) {
            const ref = /^0 @([^@]+)@ (INDI|FAM)$/.exec(line);
            hide = !!ref && (ref[2] === 'INDI' ? privacy.person(ref[1]) : privacy.family(ref[1]));
        }
        if (!hide) return [line];
        if (level > omit) return [];
        if (/^[12] NOTE(?: |$)|^3 TIME(?: |$)/.test(line)) {
            omit = level;
            return [];
        }
        if (line.startsWith('2 DATE ')) {
            return [line.replace(/\b(?:\d{1,2} )?(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC) (\d{1,4})\b/g,
                (_, year) => year.padStart(4, '0'))];
        }
        return [line];
    }).join('\n');
}

module.exports = { exportPrivacy, redactGedcom };
