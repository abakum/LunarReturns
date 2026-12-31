#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseGedcom, parseTree, trimImport } from '../tgcloud/lib/parse.cjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const tmp = fs.mkdtempSync(path.join('/tmp/kilo', 'lr-cli-'));
const sentinel = path.join(tmp, 'do-not-touch.db');
fs.writeFileSync(sentinel, 'not a database');
const read = file => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
const registerPath = file => file.replace(/\.ged$/i, '.gedcom');
function run(mode, args, success = true) {
    const result = spawnSync(process.execPath, [path.join(root, 'bin', mode + '.cjs'), ...args], {
        cwd: tmp, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, LR_DB: sentinel, VK_TOKEN: '', LR_DEV_DB: sentinel },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, success ? 0 : 1, result.stdout + result.stderr);
    if (!success) assert.match(result.stderr, new RegExp(mode + ': '));
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'not a database');
    return result;
}
try {
    const fixtures = ['repeated-one-sided-families', 'divorce-without-wedding',
        'qualified-partial-dates-notes-places', 'multigeneration-shared-person',
        'dateless-child-fictive-birth', 'repeated-full-couple-marriages', 'hash-text-xrefs-dateless-notes',
        'fam-nodate', 'ged-child-birth-order'];
    for (const name of fixtures) {
        const source = fs.readFileSync(path.join(root, 'dev/fixtures', name + '.ged'), 'utf8');
        if (name === 'hash-text-xrefs-dateless-notes') {
            const parsed = parseGedcom(source);
            assert.equal(parsed.indis[0].__xref, 'I#1');
            assert.equal(parsed.fams[0].husb, 'I#1');
            assert.equal(parsed.fams[0].wife, 'I#2');
            assert.equal(parsed.fams[0].__xref, 'F#1');
            assert.equal(parsed.indis[0].name, 'Dateless №Father');
            assert.equal(parsed.indis[0].note, 'Father №1, continued №2^Next №3');
            assert.equal(parsed.indis[1].note, 'Титул: Mother №4^');
            assert.equal(parsed.indis[0].birt, null);
            assert.equal(parsed.fams[0].marr, null);
            assert.equal(parsed.fams[0].note, 'Family №5^Undated №6');
            assert.equal(parsed.indis[2].birt.plac, 'Birth №7');
            assert.equal(parsed.indis[2].deat.plac, 'Death №8');
            assert.equal(parsed.fams[1].marr.plac, 'Wedding №10');
            assert.equal(parsed.fams[1].div.plac, 'Divorce №11');
            assert.equal(parsed.indis[4].deat.plac, 'Burial №13');
        }
        const input = path.join(tmp, name + ' with spaces.GED');
        fs.writeFileSync(input, '\uFEFF' + source);
        const conversion = run('ged2txt', [input]);
        const register = registerPath(input);
        const txt = read(register);
        if (name === 'ged-child-birth-order') {
            const warnings = read(path.join(root, 'dev/fixtures', name + '.stderr.txt'));
            assert.equal(conversion.stdout, register + '\n');
            assert.equal(conversion.stderr, warnings);
            assert.doesNotMatch(txt, /Оценочные даты рождения|порядок старшинства|годовой интервал/);
            assert.match(txt, /Fallback Child ~C2 2000-01-01~/);
        }
        assert.equal(fs.readFileSync(register)[0], 0xef);
        assert.equal(parseTree(txt).errors.length, 0, txt);
        assert.ok(txt.length);
        run('ged2txt', [input], false);
        const output = register + '.ged';
        run('txt2ged', [register]);
        assert.equal(read(input), source);
        const converted = fs.readFileSync(output);
        assert.equal(converted[0], 0xef);
        run('txt2ged', [register], false);
        assert.deepEqual(fs.readFileSync(output), converted);
        const ged = parseGedcom(read(output));
        assert.ok(ged);
        if (name === 'hash-text-xrefs-dateless-notes') {
            assert.ok(txt.includes('Dateless №Father ~I№1 ^Father №1, continued №2^Next №3'), txt);
            assert.ok(txt.includes('Dateless №Mother ~I№2 ^Титул: Mother №4^'), txt);
            assert.ok(txt.includes('+ ^Family №5^Undated №6'), txt);
            assert.doesNotMatch(txt, /#/);
            assert.equal(ged.indis.find(i => i.name === 'Dateless №Father').birt, null);
            assert.equal(ged.indis.find(i => i.name === 'Dateless №Mother').note, 'Титул: Mother №4^');
            assert.ok(ged.fams.some(f => f.marr === null && f.note === 'Family №5^Undated №6'));
        }
        assert.equal(ged.indis.length, parseGedcom(source).indis.length);
        if (name === 'fam-nodate') {
            assert.equal(ged.fams.length, 3);
            const children = ged.indis.filter(i => i.name === 'ВиК');
            assert.equal(children.length, 2);
            assert.notEqual(children[0].__xref, children[1].__xref);
            const father = ged.indis.find(i => i.name === 'ВК');
            assert.equal(ged.fams.filter(f => f.husb === father.__xref).length, 2);
        }
        if (name === 'repeated-one-sided-families') {
            assert.equal(ged.fams.length, 3);
            assert.ok(ged.fams.some(f => !f.chil.length));
            assert.equal(txt.split('\n').filter(l => l === '+').length, 3);
        }
        if (name === 'divorce-without-wedding') {
            assert.match(txt, /\+\* 1980-02\? \(Kazan\) \^Separation/);
            assert.equal(ged.fams[0].div.plac, 'Kazan');
            assert.equal(ged.fams[0].marr, null);
        }
        if (name === 'qualified-partial-dates-notes-places') {
            for (const token of ['1950?', '1952-03=', '1980-04-03~', '2020-02-02<', '1970-06>',
                '(Perm)', '(Wedding Town)', '(Divorce Town)', '^First note^Second line']) assert.ok(txt.includes(token), txt);
            assert.equal(ged.fams.length, 1);
        }
        if (name === 'multigeneration-shared-person') {
            assert.equal(ged.fams.length, 3);
            assert.ok(ged.indis.some(i => i.name === 'Mother'));
            assert.match(txt, /===Child/);
        }
        if (name === 'dateless-child-fictive-birth') assert.match(txt, /DatelessChild .*~/);
        if (name === 'ged-child-birth-order') {
            const groups = ged.fams.map(f => f.chil.map(xref => {
                const p = ged.indis.find(i => i.__xref === xref);
                return [p.name, p.birt.date, p.birt.abt || 0];
            }));
            assert.deepEqual(groups, [
                [['Death Limited', '2004-06-01', 15], ['Death Sibling', '2005-06-01', 0]],
                [['Divorce Limited', '2004-06-01', 15], ['Divorce Sibling', '2005-06-01', 0]],
                [['Before Anchor', '2001-06-01', 15], ['Early Anchor', '2002-06-01', 0],
                    ['Middle Gap', '2004-06-01', 16], ['Late Anchor', '2005-06-01', 16], ['After Anchor', '2006-06-01', 16]],
                [['Short Gap Elder', '2008-01-01', 0], ['Short Gap Child', '2008-05-01', 15], ['Short Gap Younger', '2009-05-01', 0]],
                [['Fallback Child', '2000-01-01', 15], ['Fallback Child', '2000-01-01', 15]],
            ]);
        }
        if (name === 'repeated-full-couple-marriages') {
            assert.equal(ged.fams.length, 3);
            assert.match(txt, /\+1970 1980 ~F1/);
            assert.match(txt, /\+1990 ~F2/);
            assert.match(txt, /\+1982 1988/);
            for (const [date, child] of [['1970-01-01', 'FirstChild'], ['1982-01-01', 'MiddleChild'], ['1990-01-01', 'LastChild']]) {
                const f = ged.fams.find(f => f.marr.date === date);
                assert.deepEqual(f.chil.map(x => ged.indis.find(i => i.__xref === x).name), [child]);
            }
        }
        const reimport = run('ged2txt', [output]);
        if (name === 'ged-child-birth-order') assert.equal(reimport.stderr, '', 'input EST dates are not re-estimated');
        // TXT has no xref identity; a TXT->GED conversion allocates new IDs.
        const normalize = s => {
            if (name === 'hash-text-xrefs-dateless-notes') return s.replace(/ ~\S+(?= \^)/g, ' ~xref');
            if (name === 'ged-child-birth-order') return s.replace(/(Fallback Child) ~\S+(?= 2000-01-01~)/g, '$1 ~xref');
            if (name !== 'fam-nodate') return s;
            const xrefs = new Map();
            return s.replace(/ ~\S+$/gm, token => {
                if (!xrefs.has(token)) xrefs.set(token, ' ~xref' + (xrefs.size + 1));
                return xrefs.get(token);
            });
        };
        assert.equal(normalize(read(registerPath(output))), normalize(txt), name + ': normalized TXT must repeat');
        console.log(name + ': contents and round-trip OK');
    }
    for (const name of fixtures) {
        const source = fs.readFileSync(path.join(root, 'dev/fixtures', name + '.ged'), 'utf8');
        const input = path.join(tmp, name + ' private.GED');
        fs.writeFileSync(input, '\uFEFF' + source);
        const output = input.replace(/\.ged$/i, '.trim.ged');
        run('trim', [input]);
        const text = read(output), expected = trimImport(parseGedcom(source));
        const actual = parseGedcom(text);
        // BURI DATE is retained and the parser derives its public date label again.
        for (const p of actual.indis) if (p.note && /^Похоронен: [0-9~?=<>\[\]^-]+$/.test(p.note)) delete p.note;
        assert.deepEqual(actual, expected, name + ': same canonical trim without invented dates');
        const dates = s => s.split(/\r?\n/).filter(l => /^\d+ (?:DATE|TIME)\b/.test(l));
        assert.deepEqual(dates(text), dates(source), name + ': date/time lines unchanged');
        assert.equal(read(input), source, 'input unchanged');
        run('trim', [input], false);
        assert.equal(read(output), text, 'existing output unchanged');
    }
    const rawTrim = path.join(tmp, 'raw.ged');
    fs.writeFileSync(rawTrim, '0 HEAD\r\n0 @I@ INDI\r\n1 NAME Foo /Bar/\r\n2 GIVN Foo\r\n2 SURN Bar\r\n1 BIRT\r\n2 DATE BEF 29 FEB 1904\r\n3 TIME 12:34:56\r\n2 PLAC Private\r\n3 MAP\r\n4 LATI N12\r\n1 NOTE Secret\r\n2 CONT More secret\r\n0 TRLR\r\n');
    run('trim', [rawTrim]);
    assert.equal(read(path.join(tmp, 'raw.trim.ged')), '0 HEAD\r\n0 @I@ INDI\r\n1 NAME FB\r\n1 BIRT\r\n2 DATE BEF 29 FEB 1904\r\n3 TIME 12:34:56\r\n0 TRLR\r\n');
    const mediaInput = path.join(tmp, 'media.ged');
    fs.writeFileSync(mediaInput, '0 HEAD\n0 @I@ INDI\n1 NAME Foo /Bar/\n1 OBJE\n2 FILE foo\n3 FORM bar\n1 BIRT\n2 DATE 1900\n1 OBJE @O1@\n0 @O1@ OBJE\n1 FILE private.jpg\n2 FORM jpg\n0 TRLR\n');
    run('trim', [mediaInput]);
    assert.equal(read(path.join(tmp, 'media.trim.ged')), '0 HEAD\n0 @I@ INDI\n1 NAME FB\n1 BIRT\n2 DATE 1900\n0 TRLR\n');
    const whitelistInput = path.join(tmp, 'whitelist.ged');
    const whitelistSource = '0 HEAD\n1 SOUR PrivateApp\n1 GEDC\n2 VERS 5.5.1\n2 FORM LINEAGE-LINKED\n1 CHAR UTF-8\n0 @I@ INDI\n1 NAME Foo /Bar/\n1 EMAIL private@example.test\n1 _CUSTOM\n2 DATE 2000\n1 BIRT\n2 DATE EST 1900\n2 TIME 12:34:56\n1 ADOP\n2 FAMC @F@\n0 @F@ FAM\n1 HUSB @I@\n1 CHIL @I@\n2 PEDI adopted\n1 MARR\n2 DATE ABT 1920\n1 SOUR @S@\n0 @S@ SOUR\n1 TITL Private Source\n0 TRLR\n';
    fs.writeFileSync(whitelistInput, whitelistSource);
    run('trim', [whitelistInput]);
    const whitelistText = read(path.join(tmp, 'whitelist.trim.ged'));
    assert.doesNotMatch(whitelistText, /SOUR|Private|EMAIL|_CUSTOM|DATE 2000|CONC|CONT|NOTE|PLAC/);
    assert.doesNotMatch(whitelistText, /2 TIME/);
    const nestedInput = path.join(tmp, 'nested-time.ged');
    fs.writeFileSync(nestedInput, '0 HEAD\n1 GEDC\n2 VERS 5.5.1\n0 @I@ INDI\n1 NAME Clock\n1 BIRT\n2 DATE 2 JAN 2000\n3 TIME 0:05:59.123\n2 TIME 10:00\n2 PLAC Private\n3 TIME 11:00\n1 CHAN\n2 DATE 1 JAN 2001\n3 TIME 12:00\n1 FAMC @F@\n2 PEDI adopted\n2 STAT proven\n1 FAMS @F@\n1 ADOP\n2 FAMC @F@\n3 ADOP BOTH\n0 @F@ FAM\n1 WIFE @I@\n0 TRLR\n');
    run('trim', [nestedInput]);
    const nestedText = read(path.join(tmp, 'nested-time.trim.ged'));
    assert.match(nestedText, /2 DATE 2 JAN 2000\n3 TIME 0:05:59\.123/);
    assert.doesNotMatch(nestedText, /2 TIME|3 TIME (?:11|12):00|CHAN/);
    assert.match(nestedText, /1 FAMC @F@\n2 PEDI adopted\n2 STAT proven\n1 FAMS @F@/);
    assert.match(nestedText, /1 ADOP\n2 FAMC @F@\n3 ADOP BOTH/);
    const eventInput = path.join(tmp, 'event-times.ged');
    fs.writeFileSync(eventInput, '0 HEAD\n0 @I@ INDI\n1 NAME Clock\n1 BURI\n2 DATE 1 JAN 2000\n3 TIME 12:34:56\n0 @F@ FAM\n1 MARR\n2 DATE 1 JAN 1990\n3 TIME 01:02:03\n1 DIV\n2 DATE 1 JAN 1995\n3 TIME 04:05:06\n0 TRLR\n');
    run('trim', [eventInput]);
    const eventText = read(path.join(tmp, 'event-times.trim.ged'));
    for (const time of ['12:34:56', '01:02:03', '04:05:06']) assert.ok(eventText.includes('3 TIME ' + time));
    assert.deepEqual(parseGedcom(whitelistText), trimImport(parseGedcom(whitelistSource)), 'whitelist preserves imported adoption and date fields');
    const legacy = path.join(tmp, 'legacy.ged');
    const body = Buffer.concat([Buffer.from('0 @I@ INDI\n1 NAME '), Buffer.from([0xcf, 0xe5, 0xf2, 0xf0, 0xee, 0xe2]),
        Buffer.from('\n1 BIRT\n2 DATE 1 JAN 1940\n2 PLAC\n3 MAP\n4 LATI N48.466825\n4 LONG E33.821283\n1 DEAT\n2 CAUS fever\n0 TRLR\n')]);
    fs.writeFileSync(legacy, Buffer.concat([Buffer.from('0 HEAD\n1 CHAR ANSI\n'), body]));
    run('ged2txt', [legacy]);
    assert.match(read(registerPath(legacy)), /Петров 1940-01-01.*https:\/\/ya\.ru\/maps\/\?pt=33\.821283,48\.466825&z=13.*Причина смерти: fever/);
    run('txt2ged', [registerPath(legacy)]);
    const exported = read(path.join(tmp, 'legacy.gedcom.ged'));
    assert.match(exported, /1 CHAR UTF-8[\s\S]*1 NAME Петров\n(?:1 SEX M\n)?1 BIRT\n2 DATE 1 JAN 1940\n2 PLAC\n3 MAP\n4 LATI N48\.466825\n4 LONG E33\.821283\n1 DEAT Y\n2 CAUS fever/);
    run('trim', [legacy]);
    assert.match(read(path.join(tmp, 'legacy.trim.ged')), /1 CHAR UTF-8[\s\S]*1 NAME П\n/);
    const misplaced = path.join(tmp, 'misplaced.ged');
    fs.writeFileSync(misplaced, Buffer.concat([Buffer.from('0 HEAD\n'), body.subarray(0, -7), Buffer.from('1 CHAR ANSI\n0 TRLR\n')]));
    run('ged2txt', [misplaced], false);
    for (const mode of ['ged2txt', 'txt2ged', 'trim']) {
        run(mode, [], false);
        run(mode, ['a', 'b'], false);
        run(mode, ['wrong.extension'], false);
        run(mode, ['missing' + (mode === 'txt2ged' ? '.gedcom' : '.ged')], false);
    }
    for (const [mode, name, content] of [
        ['ged2txt', 'bad.ged', 'not GEDCOM'],
        ['txt2ged', 'bad-tree.gedcom', '-Father 1950\n===Orphan 1980'],
        ['txt2ged', 'empty.gedcom', ''],
        ['ged2txt', 'invalid-utf8.ged', Buffer.from([0xff, 0xfe])],
    ]) {
        const input = path.join(tmp, name);
        fs.writeFileSync(input, content);
        run(mode, [input], false);
        assert.ok(!fs.existsSync(mode === 'ged2txt' ? registerPath(input) : input + '.ged'));
    }
    const upper = path.join(tmp, 'Mixed.GeDcOm');
    fs.writeFileSync(upper, '\uFEFF-Father 1950\n+\n--Child 1980');
    run('txt2ged', [upper]);
    assert.ok(fs.existsSync(upper + '.ged'));
    assert.equal(read(upper), '-Father 1950\n+\n--Child 1980');
    for (const suffix of ['.ged.txt', ' ged.txt', '_ged.txt']) {
        const input = path.join(tmp, 'Obsolete' + suffix);
        fs.copyFileSync(upper, input);
        run('txt2ged', [input], false);
        assert.ok(!fs.existsSync(input + '.ged'));
        assert.ok(!fs.existsSync(path.join(tmp, 'Obsolete.txt.ged')));
    }
    const dotted = path.join(tmp, 'Stem.ged.part.gEDCOM');
    fs.writeFileSync(dotted, read(upper));
    run('txt2ged', [dotted]);
    assert.ok(fs.existsSync(dotted + '.ged'));
    for (const name of ['My.Tree.gedcom', 'My Tree.GEDCOM']) {
        const input = path.join(tmp, name);
        fs.copyFileSync(upper, input);
        run('txt2ged', [input]);
        assert.equal(read(input + '.ged'), read(upper + '.ged'));
        assert.equal(read(input), read(upper));
        run('txt2ged', [input], false);
        assert.equal(read(input + '.ged'), read(upper + '.ged'));
    }
    const actualGedcom = path.join(tmp, 'Actual.gedcom');
    fs.copyFileSync(upper + '.ged', actualGedcom);
    run('txt2ged', [actualGedcom], false);
    assert.ok(!fs.existsSync(actualGedcom + '.ged'));
    fs.mkdirSync(path.join(tmp, 'directory.ged'));
    run('ged2txt', [path.join(tmp, 'directory.ged')], false);
    const link = path.join(tmp, 'linked.ged');
    fs.writeFileSync(link, fs.readFileSync(path.join(root, 'dev/fixtures/divorce-without-wedding.ged')));
    fs.symlinkSync(link, registerPath(link));
    const before = fs.readFileSync(link);
    run('ged2txt', [link], false);
    assert.deepEqual(fs.readFileSync(link), before);
    fs.symlinkSync(link, path.join(tmp, 'linked.trim.ged'));
    run('trim', [link], false);
    run('trim', [path.join(tmp, 'directory.ged')], false);
    run('trim', [path.join(tmp, 'bad.ged')], false);
    run('trim', [path.join(tmp, 'invalid-utf8.ged')], false);
    assert.deepEqual(fs.readFileSync(link), before);
    const linkedTxt = path.join(tmp, 'linked-back.gedcom');
    fs.writeFileSync(linkedTxt, read(upper));
    fs.symlinkSync(linkedTxt, linkedTxt + '.ged');
    run('txt2ged', [linkedTxt], false);
    assert.equal(read(linkedTxt), read(upper));
    console.log('CLI errors, UTF-8/BOM, case, paths, existing outputs and DB isolation OK');
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
