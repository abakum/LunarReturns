'use strict';

const { zipFiles } = require('./epub.cjs');

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const xml = '<?xml version="1.0" encoding="UTF-8"?>';
const sheetNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const pkgNs = 'http://schemas.openxmlformats.org/package/2006';
const relNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

function sheetText(value) {
    // Protect literal OOXML escapes as well as characters XML cannot round-trip.
    return value.replace(/[&<>\x00-\x08\x0b-\x1f\uD800-\uDFFF\uFFFE\uFFFF]|_(?=x[\da-f]{4}_)/giu,
        ch => entities[ch] ?? `_x${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`);
}

function tableXlsx(rows, progress) {
    const sheet = [`${xml}<worksheet xmlns="${sheetNs}"><sheetData>`];
    const columns = [];
    const columnName = i => {
        if (!columns[i]) {
            let name = '';
            for (let n = i + 1; n; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
            columns[i] = name;
        }
        return columns[i];
    };
    let row = 0, width = 0;
    for (const cells of rows) {
        if (++row > 1048576) throw new RangeError('XLSX: лимит строк (1048576).');
        if (cells.length > 16384) throw new RangeError('XLSX: лимит столбцов (16384).');
        width = Math.max(width, cells.length);
        const items = [`<row r="${row}">`];
        for (const [i, cell] of cells.entries()) {
            if (!cell) continue;
            if (cell.length > 32767) throw new RangeError('XLSX: лимит длины ячейки (32767 символов).');
            items.push(`<c r="${columnName(i)}${row}" t="inlineStr"><is><t xml:space="preserve">${sheetText(cell)}</t></is></c>`);
        }
        items.push('</row>');
        sheet.push(items.join(''));
        if ((row & 255) === 0) progress?.('xlsx_rows', row);
    }
    if (!row) return null;
    const lastColumn = columnName(Math.max(0, width - 1));
    sheet.push('</sheetData>', `<autoFilter ref="A1:${lastColumn}${row}"/>`, '</worksheet>');
    const worksheet = sheet.join('');
    progress?.('xlsx_pack', row);
    return zipFiles([
        ['[Content_Types].xml', `${xml}<Types xmlns="${pkgNs}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`],
        ['_rels/.rels', `${xml}<Relationships xmlns="${pkgNs}/relationships"><Relationship Id="rId1" Type="${relNs}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
        ['xl/workbook.xml', `${xml}<workbook xmlns="${sheetNs}" xmlns:r="${relNs}"><sheets><sheet name="Древо" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'Древо'!$A$1:$${lastColumn}$${row}</definedName></definedNames></workbook>`],
        ['xl/_rels/workbook.xml.rels', `${xml}<Relationships xmlns="${pkgNs}/relationships"><Relationship Id="rId1" Type="${relNs}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`],
        ['xl/worksheets/sheet1.xml', worksheet],
    ]);
}

module.exports = { XLSX_TYPE, tableXlsx };
