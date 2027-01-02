const { viewerHtml } = require('./viewer.cjs');
const { deflateSync } = require('./epub-deflate.cjs');
const { CHART_LIMIT_MESSAGE, chartSvg, fileBaseOf, rangeLevel } = require('./chart.cjs');
const { parseGedcom } = require('./parse.cjs');

const EPUB_TYPE = 'application/epub+zip';
const EPUB_MAX = 10000;
function checkEpubLimit(gedcom, format = 'EPUB') {
    const count = (gedcom.match(/^0 @[^\r\n]+@ INDI\r?$/gm) || []).length;
    if (count > EPUB_MAX) throw new RangeError(`${format}: лимит ${EPUB_MAX} персон, в выгрузке ${count}. Выберите меньший фрагмент.`);
}
const encoder = new TextEncoder();
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
    return n;
});
function zipCrc(data, crc = 0xffffffff) {
    for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
    return crc >>> 0;
}

// EPUB requires a ZIP container with mimetype first and stored without extra fields.
function zipEntry([path, text], check) {
    check?.();
    const name = encoder.encode(path), data = encoder.encode(text);
    check?.(data.length);
    const crc = zipCrc(data) ^ 0xffffffff;
    const method = path === 'mimetype' ? 0 : 8;
    const compressed = method ? deflateSync(data) : data;
    check?.();
    return { name, data: compressed, packed: compressed.length, size: data.length, method, crc };
}

// Entries may describe already staged compressed bytes without holding those bytes in memory.
function zipLayout(entries, modified) {
    const date = modified ? ((modified.getFullYear() - 1980) << 9) | ((modified.getMonth() + 1) << 5) | modified.getDate() : 33;
    const time = modified ? (modified.getHours() << 11) | (modified.getMinutes() << 5) | (modified.getSeconds() >> 1) : 0;
    const stamp = (date << 16) | time;
    const start = entries.reduce((n, { name, packed }) => n + 30 + name.length + packed, 0);
    const end = entries.reduce((n, { name }) => n + 46 + name.length, 0);
    const directory = new Uint8Array(end + 22), view = new DataView(directory.buffer);
    let local = 0, central = 0;
    const headers = entries.map(({ name, packed, size, method, crc }) => {
        const version = method ? 20 : 10;
        const flags = name.some(byte => byte > 127) ? 0x0800 : 0;
        const header = new Uint8Array(30 + name.length), h = new DataView(header.buffer);
        h.setUint32(0, 0x04034b50, true); h.setUint16(4, version, true); h.setUint16(6, flags, true); h.setUint16(8, method, true);
        h.setUint32(10, stamp, true); h.setUint32(14, crc, true); h.setUint32(18, packed, true); h.setUint32(22, size, true);
        h.setUint16(26, name.length, true); header.set(name, 30);
        view.setUint32(central, 0x02014b50, true); view.setUint16(central + 4, version, true);
        directory.set(header.subarray(4, 28), central + 6);
        view.setUint32(central + 42, local, true); directory.set(name, central + 46);
        local += header.length + packed;
        central += 46 + name.length;
        return header;
    });
    view.setUint32(end, 0x06054b50, true); view.setUint16(end + 8, entries.length, true); view.setUint16(end + 10, entries.length, true);
    view.setUint32(end + 12, end, true); view.setUint32(end + 16, start, true);
    return { headers, directory, size: start + directory.length };
}

function zipFiles(files, modified, check) {
    const entries = files.map(file => zipEntry(file, check));
    const { headers, directory, size } = zipLayout(entries, modified);
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const [i, header] of headers.entries()) {
        bytes.set(header, offset); offset += header.length;
        bytes.set(entries[i].data, offset); offset += entries[i].packed;
    }
    bytes.set(directory, offset);
    return bytes;
}

function epubBase(heroKey, radius = 1) {
    if (!heroKey) return 'Древо чата';
    const prefix = radius === 0 ? '' : radius + ' ';
    const space = / \d{4}(?:-(?:\d{2}-\d{2})?)?$/.exec(heroKey)?.index ?? heroKey.length;
    const date = heroKey.slice(space);
    const name = fileBaseOf(heroKey.slice(0, space).replace(/[\x00-\x1f\x7f]/g, ' '));
    return prefix + [...name].slice(0, 64 - prefix.length - date.length).join('').trimEnd() + date;
}

async function epubChart(prepare) {
    try { return await prepare(); }
    catch (error) {
        if (error.message === CHART_LIMIT_MESSAGE) return { error };
        if (error.message === 'chart: персоны пусты') return { error, notice: 'Нет персон с датами для графика.' };
        console.error('epub chart:', error.message);
        return { error, notice: 'Не удалось построить график.' };
    }
}

const chartBarXrefs = model => model?.annotationRegions.filter(({ r, h, bar }) => r.xref && h > 0 && bar).map(({ r }) => r.xref) ?? [];

function viewerWithChart(gedcom, title, heroXref, annotations, { chart, snapshot, privacy, inputs, split } = {}) {
    let svg, notice = chart?.notice;
    if (chart?.model) {
        try { svg = chartSvg(chart.model); }
        catch (error) {
            console.error('viewer SVG:', error.message);
            notice = 'Не удалось построить график.';
        }
    }
    const barXrefs = svg ? chartBarXrefs(chart.model) : [];
    return viewerHtml(gedcom, title, heroXref, annotations, { svg, notice, snapshot, barXrefs, privacy, inputs, split });
}

const htmlRoot = '<html xmlns="http://www.w3.org/1999/xhtml" lang="ru" xml:lang="ru"';
const epubScript = text => text.replace(/(<script\b[^>]*>)([\s\S]*?)<\/script>/g,
    (_, tag, content) => tag + '<![CDATA[' + content.replaceAll(']]>', ']]]]><![CDATA[>') + ']]></script>');

function epubMarkup(html) {
    const markup = html.slice(0, html.indexOf('<script'));
    const escapedTitle = markup.match(/<title>(.*?)<\/title>/s)[1];
    const hasChart = markup.includes('<div id="life-view">');
    return markup
        .replace('<!doctype html><html lang="ru">', '<!DOCTYPE html>' + htmlRoot + '>')
        .replace(/<(meta|input)\b[^>]+>/g, tag => tag.slice(0, -1) + ' />')
        .replace(/<p id="status" role="status"><\/p><noscript>[^<]*<\/noscript>/,
            () => `<p id="status" role="status">${hasChart ? 'Древо и росписи требуют JavaScript. ' : 'Для просмотра древа нужен JavaScript. '}Android: <a href="https://github.com/readium/kotlin-toolkit/releases">Readium (APK в разделе Assets)</a>. Windows, macOS, Linux, iOS и iPadOS: <a href="https://www.thoriumreader.com/en/download/">Thorium Reader</a>. Если не удаётся открыть древо или роспись, распакуйте EPUB как ZIP и откройте <code>EPUB/${escapedTitle}.xhtml</code> в браузере.</p>`);
}

function epubViewerSections(before, after) {
    const first = before.indexOf('<script');
    const data = before.lastIndexOf('<script id="tree-data"');
    const end = after.indexOf('</script>') + '</script>'.length;
    return { before: epubMarkup(before) + epubScript(before.slice(first, data)) + before.slice(data) + '<![CDATA[',
        after: ']]></script>' + epubScript(after.slice(end)) };
}

function epubCreators(gedcom, heroXref) {
    if (!heroXref) return [];
    const tree = parseGedcom(gedcom);
    const parents = new Set(tree?.fams.filter(f => f.chil.includes(heroXref)).flatMap(f => [f.husb, f.wife]));
    const names = new Map(tree?.indis.map(p => [p.__xref, p.name]));
    return [...parents].filter(xref => xref !== heroXref && names.get(xref)).map(xref => names.get(xref));
}

function epubFiles(title, escapedTitle, { heroKey, radius = 1, creators = [], now = new Date(), id = Math.random().toString(36).slice(2) } = {}) {
    escapedTitle ??= title.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    let metadata = `<dc:title>${escapedTitle}</dc:title>`;
    if (heroKey) {
        const escapeText = s => s.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const date = heroKey.match(/ (\d{4}-\d{2}-\d{2})$/);
        metadata = `<dc:title>${escapeText(date ? heroKey.slice(0, date.index) : heroKey)}</dc:title>`;
        for (const name of creators) metadata += `\n<dc:creator>${escapeText(name)}</dc:creator>`;
        if (date) metadata += `\n<dc:date>${date[1]}</dc:date>`;
        metadata += `\n<dc:description>Радиус родства ${radius}: ${rangeLevel(radius)}.</dc:description>`;
    }
    const filename = title + '.xhtml';
    const href = encodeURIComponent(filename);
    return [
        ['mimetype', EPUB_TYPE],
        ['META-INF/container.xml', '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
        ['EPUB/package.opf', `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id" xml:lang="ru">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="pub-id">urn:lunarreturns:${now.getTime()}-${id}</dc:identifier>
${metadata}
<dc:language>ru</dc:language>
<meta property="dcterms:modified">${now.toISOString().replace(/\.\d+Z$/, 'Z')}</meta>
<meta property="rendition:flow">scrolled-doc</meta></metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="tree" href="${href}" media-type="application/xhtml+xml" properties="scripted svg"/></manifest>
<spine><itemref idref="tree"/></spine></package>`],
        ['EPUB/nav.xhtml', `<!DOCTYPE html>${htmlRoot} xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Оглавление</title></head>
<body><nav epub:type="toc"><h1>Оглавление</h1><ol><li><a href="${href}">${escapedTitle}</a></li></ol></nav></body></html>`],
    ];
}

function viewerEpub(gedcom, title, heroXref, annotations, { heroKey, radius = 1, chart, snapshot, html, check } = {}) {
    html ??= viewerWithChart(gedcom, title, heroXref, annotations, { chart, snapshot });
    const escapedTitle = html.match(/<title>(.*?)<\/title>/s)[1];
    const files = epubFiles(title, escapedTitle, { heroKey, radius, creators: heroKey ? epubCreators(gedcom, heroXref) : [] });
    return zipFiles([...files, ['EPUB/' + title + '.xhtml', epubMarkup(html) + epubScript(html.slice(html.indexOf('<script')))]], undefined, check);
}

module.exports = { viewerWithChart, viewerEpub, zipFiles, zipEntry, zipLayout, zipCrc, epubCreators, epubFiles, epubViewerSections,
    EPUB_TYPE, epubBase, checkEpubLimit, epubChart, chartBarXrefs };
