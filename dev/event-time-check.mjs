import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { eventToMsk, localEvent, localRecord, mskGedcom, DEAT_Y_ABT, DIV_Y_ABT, undatedDeathBound } = require('../tgcloud/lib/event-time.cjs');
const { parseTrigger, parseTreeLine, parseGedcom } = require('../tgcloud/lib/parse.cjs');
const { flatTreeText } = require('../tgcloud/lib/flat.cjs');
const { jubileeText, resolveReplyRecord } = require('../tgcloud/lib/text.cjs');
let checks = 0;
function check(name, run) {
    run();
    checks++;
    console.log('OK ' + name);
}

check('jubilee shows a slash for death without a date and still resolves as a reply', () => {
    const person = { n: 'Имя', d: '1950-01-02', dd: undatedDeathBound('1950-01-02'), dabt: DEAT_Y_ABT };
    const card = jubileeText(person, '');
    assert.match(card, /^Имя 1950-01-02 \/(?=\s|$)/);
    assert.equal(resolveReplyRecord([person], card, true, null, true), person);
    assert.match(jubileeText({ ...person, dd: '2000-01-02', dabt: 0 }, ''), /^Имя 1950-01-02 2000-01-02\b/);
    assert.doesNotMatch(jubileeText({ n: person.n, d: person.d }, '').split('\n')[0], /\//);
});

check('Julian leap day survives timed conversion without a place', () => {
    assert.deepEqual(eventToMsk({ date: '1900-02-29', time: '12:00' }),
        { d: '1900-02-29', h: 12, m: 0, srcH: 12, srcM: 0 });
});

for (const [date, time, plac, expectedDate, h, m] of [
    ['1900-03-01', '00:30', 'UTC+5', '1900-02-29', 22, 30],
    ['1900-02-29', '00:30', 'UTC+5', '1900-02-28', 22, 30],
    ['1900-02-28', '23:30', 'UTC', '1900-02-29', 2, 30],
    ['1900-02-29', '23:30', 'UTC', '1900-03-01', 2, 30],
    ['1918-01-31', '23:30', 'UTC', '1918-02-14', 2, 30],
    ['1918-02-14', '00:30', 'UTC+5', '1918-01-31', 22, 30],
    ['2000-03-01', '00:30', 'UTC+5', '2000-02-29', 22, 30],
    ['2001-03-01', '00:30', 'UTC+5', '2001-02-28', 22, 30],
]) {
    check('calendar rollover and inverse: ' + date + ' ' + time + ' (' + plac + ')', () => {
        const rec = eventToMsk({ date, time, plac });
        assert.deepEqual([rec.d, rec.h, rec.m], [expectedDate, h, m]);
        const local = localEvent(rec.d, rec.h, rec.m, rec.srcH, rec.srcM, plac);
        assert.deepEqual([local.d, local.h, local.m], [date, ...time.split(':').map(Number)]);
    });
}

check('new-style trigger converts once, before zone arithmetic', () => {
    for (const [input, expected] of [
        ['1900_03_13 12:00', ['1900-02-29', 12]],
        ['1900_03_14 00:30 (UTC+5)', ['1900-02-29', 22]],
        ['1918_02_14 00:30 (UTC+5)', ['1918-01-31', 22]],
    ]) {
        const parsed = parseTrigger('Clock ' + input);
        assert.equal(parsed.error, undefined);
        assert.deepEqual([parsed.rec.d, parsed.rec.h], expected);
    }
});

check('GED birth and death preserve Julian nested times', () => {
    const ged = parseGedcom('0 HEAD\n1 GEDC\n2 VERS 5.5.1\n0 @I@ INDI\n1 NAME Clock\n1 BIRT\n2 DATE 29 FEB 1900\n3 TIME 12:00\n1 DEAT\n2 DATE 1 MAR 1900\n3 TIME 00:30\n2 PLAC UTC+5\n0 TRLR');
    const ind = mskGedcom(ged).indis[0];
    assert.deepEqual([ind.birt.date, ind.birt.h], ['1900-02-29', 12]);
    assert.deepEqual([ind.deat.date, ind.deat.h], ['1900-02-29', 22]);
});

check('DEAT Y uses the earlier end of the birth and import limits', () => {
    const ged = parseGedcom([
        '0 HEAD',
        '0 @OLD@ INDI', '1 NAME Old', '1 BIRT', '2 DATE 1 JAN 1900', '3 TIME 00:30', '2 PLAC UTC+5',
        '1 DEAT y', '2 PLAC Old Town', '2 CAUS fever',
        '0 @RECENT@ INDI', '1 NAME Recent', '1 BIRT', '2 DATE 1980', '1 DEAT Y',
        '0 @UNKNOWN@ INDI', '1 NAME Unknown', '1 DEAT Y',
        '0 @EST@ INDI', '1 NAME Estimated', '1 BIRT', '2 DATE EST 1900', '1 DEAT Y',
        '0 @FUTURE@ INDI', '1 NAME Future', '1 BIRT', '2 DATE 2027', '1 DEAT Y',
        '0 @F@ FAM', '1 HUSB @RECENT@', '1 WIFE @UNKNOWN@', '0 TRLR',
    ].join('\n'));
    assert.ok(ged.indis.every(ind => !ind.deat?.date), 'Parsing alone must not choose an import-year boundary');
    const [old, recent, unknown, estimated, future] = mskGedcom(ged, 2026).indis;
    assert.equal(old.birt.date, '1899-12-31');
    for (const [person, year] of [[old, 2000], [recent, 2027], [unknown, 2027], [estimated, 2027]]) {
        assert.deepEqual([person.deat.date, person.deat.abt], [`${year}-01-01`, DEAT_Y_ABT], person.name);
        assert.ok(['h', 'm', 'srcH', 'srcM', 'time'].every(k => person.deat[k] == null), person.name);
    }
    assert.equal(old.deat.plac, 'Old Town');
    assert.match(old.note, /fever/);
    assert.equal(future.birt.date, '2027-01-01');
    assert.ok(!future.deat?.date);
    assert.equal(future.deat.abt, DEAT_Y_ABT);
    assert.equal(mskGedcom(ged, 2025).indis[1].deat.date, '2026-01-01');
});

check('bare DEAT and DEAT Y have the same meaning even without a birth date', () => {
    const person = marker => parseGedcom(['0 HEAD', '0 @I5006@ INDI', '1 _UID 2ADETdgtH4',
        '1 NAME Anatoly /Mitets/', '2 GIVN Anatoly', '1 SEX M', marker, '1 FAMS @F900@', '0 TRLR'].join('\n'));
    const yes = person('1 DEAT Y');
    for (const marker of ['1 DEAT', '1 DEAT \t  ']) {
        assert.deepEqual(person(marker), yes);
        assert.equal(mskGedcom(person(marker), 2026).indis[0].deat.abt, DEAT_Y_ABT);
    }
    for (const marker of ['', '1 DEAT N']) {
        const death = mskGedcom(person(marker), 2026).indis[0].deat;
        assert.ok(!death?.yes && !death?.date && death?.abt !== DEAT_Y_ABT);
    }
});

check('explicit DEAT and derived BURI dates take precedence over undated death', () => {
    const ged = parseGedcom([
        '0 HEAD',
        '0 @EXPLICIT@ INDI', '1 NAME Explicit', '1 BIRT', '2 DATE 1900',
        '1 DEAT', '2 DATE 28 FEB 1950', '3 TIME 14:32', '1 BURI', '2 DATE 3 MAR 1950',
        '0 @BURI@ INDI', '1 NAME Buried', '1 BIRT', '2 DATE 1900',
        '1 DEAT', '2 DATE unknown', '1 BURI', '2 DATE ABT MAR 1950',
        '0 @NONE@ INDI', '1 NAME Unspecified', '1 BIRT', '2 DATE 1900', '1 DEAT', '2 PLAC Town',
        '0 @BOUND@ INDI', '1 NAME Prior import', '1 BIRT', '2 DATE 1980', '1 DEAT Y', '2 DATE BEF 2027', '0 TRLR',
    ].join('\n'));
    const [explicit, buried, none, bound] = mskGedcom(ged, 2040).indis;
    assert.deepEqual([explicit.deat.date, explicit.deat.srcH, explicit.deat.srcM], ['1950-02-28', 14, 32]);
    assert.deepEqual([buried.deat.date, buried.deat.abt], ['1950-03-01', 4]);
    assert.deepEqual([none.deat.date, none.deat.abt], ['2000-01-01', DEAT_Y_ABT]);
    assert.equal(none.deat.plac, 'Town');
    assert.deepEqual([bound.deat.date, bound.deat.abt], ['2027-01-01', 11]);
});

check('DEAT Y default import year changes at midnight Moscow time', () => {
    const ged = parseGedcom('0 HEAD\n0 @I@ INDI\n1 NAME Unknown\n1 DEAT Y\n0 TRLR');
    const realNow = Date.now;
    try {
        for (const [at, boundary] of [['2026-12-31T20:59:59Z', '2027-01-01'], ['2026-12-31T21:00:00Z', '2028-01-01']]) {
            Date.now = () => Date.parse(at);
            assert.equal(mskGedcom(ged).indis[0].deat.date, boundary);
        }
    } finally {
        Date.now = realNow;
    }
});

check('flat text preserves undated death and its place without printing the bound', () => {
    const row = { name: 'Person', key: 'P', sex: 'M', d: '1900-01-01', dd: '2000-01-01',
        dabt: DEAT_Y_ABT, dp: 'Town', note: 'Причина смерти: fever^' };
    for (const r of [row, { ...row, d: undefined, nameOnly: true }]) {
        const text = flatTreeText([r], []);
        assert.doesNotMatch(text, /2000/);
        assert.equal(text.trimEnd(), `-Person ${r.d ?? '*'} / (Town) ^${row.note}`);
        const shorthand = parseTreeLine(text);
        assert.deepEqual([shorthand.rec.d, shorthand.rec.dabt, shorthand.rec.plac2, shorthand.note],
            [r.d, DEAT_Y_ABT, 'Town', row.note]);
    }
    for (const marker of ['Умер:', 'Смерть:', 'Смерть: Y']) {
        const noteOnly = parseTreeLine(`-Имя ^${marker}`);
        assert.equal(noteOnly.rec.dabt, undefined);
        assert.equal(noteOnly.note, marker);
    }
    const text = flatTreeText([{ ...row, dabt: 11 }], []);
    assert.match(text, /2000< \(Town\)/);
    assert.equal(parseTreeLine(text).rec.dabt, 11);
});

check('flat shorthand marks undated death without inventing a birth date', () => {
    for (const line of ['-Имя * /', '=Имя * /', '-Имя * / ^ Семейная запись']) {
        const parsed = parseTreeLine(line);
        assert.equal(parsed.k, 'p');
        assert.equal(parsed.rec.n, 'Имя');
        assert.equal(parsed.rec.d, undefined);
        assert.equal(parsed.rec.dabt, DEAT_Y_ABT);
        assert.equal(parsed.rec.dh, undefined);
        assert.equal(parsed.note, line.includes('^') ? 'Семейная запись' : '');
        assert.equal(parsed.rec.dd, undatedDeathBound());
    }
    assert.equal(parseTreeLine('-Имя * 2000-01-02').rec.dd, '2000-01-02');
    const known = parseTreeLine('-Имя 1234-05-06 /');
    assert.equal(known.rec.d, '1234-05-06');
    assert.equal(known.rec.dabt, DEAT_Y_ABT);
    assert.equal(parseTreeLine('-Имя * +').k, 'err');
    assert.equal(parseTreeLine('-Имя 1234-05-06 +').rec.dabt, undefined);
});

check('flat family placeholders distinguish wedding and undated divorce', () => {
    assert.deepEqual(parseTreeLine('+* 1980').rec, { dd: '1980-01-01', dabt: 2 });
    assert.deepEqual(parseTreeLine('+1970 /').rec, { d: '1970-01-01', abt: 2, dabt: DIV_Y_ABT });
    assert.deepEqual(parseTreeLine('+* (Казань) / (Пермь) ~F2 ^Запись'), {
        k: 'wp', depth: 0, rec: { plac: 'Казань', dabt: DIV_Y_ABT, plac2: 'Пермь' }, note: 'Запись', xref: 'F2',
    });
    assert.equal(parseTreeLine('+ 1980').k, 'err');
    assert.equal(parseTrigger('/'), null);
    const ged = marker => parseGedcom(`0 HEAD\n0 @I1@ INDI\n1 NAME Person\n0 @F1@ FAM\n1 HUSB @I1@\n${marker}\n0 TRLR`).fams[0].div;
    assert.deepEqual(ged('1 DIV\n2 PLAC Town'), ged('1 DIV Y\n2 PLAC Town'));
    assert.deepEqual(ged('1 DIV Y\n2 PLAC Town'), { yes: true, plac: 'Town' });
    assert.equal(ged('1 DIV\n2 DATE 1 JAN 2000').date, '2000-01-01');
    assert.equal(ged(''), null);
});

check('flat birth placeholder keeps place separately from death', () => {
    for (const [suffix, date, abt] of [['', undefined, undefined], [' / (Пермь)', undefined, DEAT_Y_ABT], [' 2000-01-02 (Пермь)', '2000-01-02', undefined]]) {
        const line = `-Имя * (Казань)${suffix} ^Запись`;
        const p = parseTreeLine(line);
        assert.equal(p.rec.n, 'Имя');
        assert.equal(p.rec.d, undefined);
        assert.equal(p.rec.plac, 'Казань');
        assert.equal(p.rec.plac2, suffix ? 'Пермь' : undefined);
        assert.equal(p.rec.dabt, abt);
        if (!abt) assert.equal(p.rec.dd, date);
        assert.equal(flatTreeText([{ ...p.rec, name: p.rec.n, key: 'S1', sex: 'M', dp: p.rec.plac2, note: p.note }], []).trim(), line);
    }
});

check('assumed noon restores local date without becoming explicit birth/death time', () => {
    const rec = parseTrigger('Clock 2000-01-02 (UTC+23)').rec;
    assert.equal(rec.d, '2000-01-01');
    assert.equal(rec.srcH, undefined);
    const local = localRecord({ ...rec, dd: rec.d, dh: rec.h, dm: rec.m, dp: rec.plac,
        dsrcH: null, dsrcM: null });
    assert.deepEqual([local.d, local.dd], ['2000-01-02', '2000-01-02']);
    for (const key of ['h', 'm', 'srcH', 'srcM', 'dh', 'dm', 'dsrcH', 'dsrcM']) {
        assert.equal(local[key], undefined, key);
    }
    const text = flatTreeText([{ ...rec, name: rec.n, key: 'clock', sex: 'M' }], []);
    assert.match(text, /2000-01-02 \(UTC\+23\)/);
    assert.doesNotMatch(text, /12:00/);
    const again = parseTreeLine(text.trim());
    assert.equal(again.rec.srcH, undefined);
    assert.equal(again.rec.h, undefined);
});

check('explicit and legacy source times stay explicit, including midnight', () => {
    const rec = eventToMsk({ date: '1900-03-01', time: '00:30', plac: 'UTC+5' });
    const local = localRecord({ ...rec, plac: 'UTC+5', dd: rec.d, dh: rec.h, dm: rec.m,
        dsrcH: rec.srcH, dsrcM: rec.srcM, dp: 'UTC+5' });
    assert.deepEqual([local.d, local.srcH, local.srcM], ['1900-03-01', 0, 30]);
    assert.deepEqual([local.dd, local.dsrcH, local.dsrcM], ['1900-03-01', 0, 30]);
    const legacy = localRecord({ d: '1900-02-29', srcH: 0, srcM: 30, plac: 'UTC+5' });
    assert.deepEqual([legacy.d, legacy.srcH, legacy.srcM], ['1900-02-29', 0, 30]);
});

check('surname and name-only rows are not interpreted as unparenthesized zones', () => {
    assert.equal(parseTrigger('Иван Московский 2000-01-01').rec.n, 'Иван Московский');
    assert.equal(parseTrigger('Иван Московский'), null);
    for (const input of ['-Московский', 'Московский', '-Иван Московский']) {
        const line = parseTreeLine(input);
        assert.equal(line.nameOnly, true, input);
        assert.notEqual(line.k, 'err', input);
    }
});

check('zone validation still rejects unparenthesized birth/death suffixes', () => {
    for (const suffix of ['2000-01-01 UTC+5', '20000101 12:00 МСК+2',
        '2000-01-01 2020-01-01 12:00 GMT', '2000-01-01 Москва']) {
        assert.match(parseTrigger('Иван Московский ' + suffix).error, /в скобках/, suffix);
    }
    assert.equal(parseTrigger('Иван Московский 2000-01-01 12:00 (UTC+5)').error, undefined);
    assert.equal(parseTrigger('Иван 2000-01-01 ^ UTC+5').tail, 'UTC+5');
});

console.log('event-time-check: ' + checks + ' checks passed');
