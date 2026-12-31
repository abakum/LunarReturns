import { treeReadPageRows } from './tree-read-page.js';

export const viewerWriteBytes = 480 * 1024;
export const viewerReadBytes = 512 * 1024;
export const viewerPartSize = 32768;
export const viewerPageRows = rows => Number.isSafeInteger(rows) && rows > 0 ? Math.min(treeReadPageRows, rows) : 512;
export const viewerSize = value => new TextEncoder().encode(JSON.stringify(value)).length;
export const viewerSizeError = error => /SQLITE_TOOBIG|too (?:big|large)|(?:size|length) limit/i.test(`${error?.code} ${error?.message}`);
export const viewerReadLimit = (message, cause) => {
    const error = new RangeError(message, { cause });
    error.code = 'VIEWER_DB_READ';
    return error;
};

export async function writeViewerBlocks(storage, { key, kind, seq, blocks, check, owner, maxBytes = viewerWriteBytes }) {
    if (!blocks.length) return;
    await check();
    const gate = owner();
    const args = { ...gate.args, ':partKey': key, ':partKind': kind, ':partSeq': seq,
        ':expires': Date.now() + 3600000, ':blocks': JSON.stringify(blocks) };
    const bytes = viewerSize(args);
    if (bytes > maxBytes) {
        if (blocks.length === 1) {
            const error = new RangeError('Блок выгрузки превышает предел записи в базу.');
            error.code = 'VIEWER_DB_WRITE';
            error.detail = `bytes=${bytes} limit=${maxBytes}`;
            throw error;
        }
        const mid = blocks.length >> 1;
        await writeViewerBlocks(storage, { key, kind, seq, blocks: blocks.slice(0, mid), check, owner, maxBytes });
        await writeViewerBlocks(storage, { key, kind, seq: seq + mid, blocks: blocks.slice(mid), check, owner, maxBytes });
        return;
    }
    const result = await storage.run(`INSERT INTO ged_export_part (job_key,kind,seq,content,expires)
        SELECT :partKey,:partKind,:partSeq+CAST(b.key AS INTEGER),b.value,:expires
        FROM json_each(:blocks) b WHERE (${gate.sql})
        ON CONFLICT(job_key,kind,seq) DO UPDATE SET content=excluded.content,expires=excluded.expires`, args);
    if (result.rowsAffected !== blocks.length) throw new Error('Viewer export superseded');
}

export async function readViewerPage(storage, sql, args, size, check) {
    for (;; size >>= 1) {
        await check?.();
        try {
            const rows = await storage.all(sql, { ...args, ':size': size });
            if (viewerSize(rows) > viewerReadBytes) throw new Error('SQLite response size limit');
            return { rows, size };
        } catch (error) {
            if (!viewerSizeError(error)) throw error;
            if (size === 1) throw viewerReadLimit('Блок выгрузки превышает предел чтения базы.', error);
        }
    }
}

export async function* viewerParts(storage, key, kind, count, check, start = 0, more = () => true) {
    let page = 4;
    for (let from = start; from < count && more();) {
        const { rows, size } = await readViewerPage(storage, `SELECT seq,content FROM ged_export_part WHERE job_key=:key AND kind=:kind
            AND seq>=:from AND seq<:to ORDER BY seq LIMIT :size`, { ':key': key, ':kind': kind, ':from': from, ':to': count },
        Math.min(page, count - from), check);
        page = size;
        if (rows.length !== size || rows.some((row, i) => row.seq !== from + i)) throw new Error('Incomplete export buffer');
        for (const row of rows) yield row.content;
        from += size;
    }
}

export async function viewerOutput(storage, key, size, check) {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for await (const content of viewerParts(storage, key, 'bytes', Math.ceil(size / viewerPartSize), check)) {
        const length = Math.min(viewerPartSize, size - offset);
        if (content.length !== 2 * length || /[^a-f0-9]/.test(content)) throw new Error('Incomplete export buffer');
        for (let i = 0; i < length; i++) bytes[offset + i] = parseInt(content.slice(i * 2, i * 2 + 2), 16);
        offset += length;
    }
    await check();
    return bytes;
}
