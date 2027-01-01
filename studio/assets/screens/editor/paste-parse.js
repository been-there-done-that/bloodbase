// Pure parsing of spreadsheet/CSV paste text, shared by the grid sheet and the HTTP checks.

export const MAX_ROWS = 5000;
export const MAX_BYTES = 5 * 1024 * 1024;

/// Parse tab- or comma-separated values. Quoted cells may contain the separator, quotes and
/// line ends. An empty unquoted cell is null; `""` is the empty string.
export function parsePaste(text, { maxRows = MAX_ROWS, maxBytes = MAX_BYTES } = {}) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const bytes = new TextEncoder().encode(src).length;
  if (bytes > maxBytes) {
    return { error: `This paste is larger than 5 MB (${(bytes / 1024 / 1024).toFixed(1)} MB). Split it into smaller pastes.` };
  }
  const first = src.slice(0, src.indexOf('\n') + 1 || src.length);
  const sep = first.includes('\t') ? '\t' : ',';
  const rows = [];
  let row = [];
  let i = 0;
  while (i < src.length) {
    let value;
    if (src[i] === '"') {
      value = '';
      i++;
      for (;;) {
        const q = src.indexOf('"', i);
        if (q < 0) return { error: 'A quoted cell never ends.' };
        value += src.slice(i, q);
        i = q + 1;
        if (src[i] !== '"') break;
        value += '"';
        i++;
      }
    } else {
      let end = i;
      while (end < src.length && src[end] !== sep && src[end] !== '\n' && src[end] !== '\r') end++;
      value = end === i ? null : src.slice(i, end);
      i = end;
    }
    row.push(value);
    if (src[i] === sep) { i++; if (i >= src.length) row.push(null); continue; }
    if (src[i] === '\r') i++;
    if (src[i] === '\n') i++;
    rows.push(row);
    row = [];
  }
  if (row.length) rows.push(row);
  while (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === null) rows.pop();
  if (rows.length > maxRows) {
    return { error: `At most ${maxRows.toLocaleString()} rows can be pasted at once; this paste has ${rows.length.toLocaleString()}.` };
  }
  const width = rows.reduce((n, r) => Math.max(n, r.length), 0);
  if (!width) return { error: 'Nothing was pasted.' };
  return { rows: rows.map((r) => Array.from({ length: width }, (_, k) => r[k] ?? null)), sep, bytes };
}

/// Whether the first row names columns of this table.
export function looksLikeHeader(firstRow, columns) {
  if (!firstRow || firstRow.length < 2) return false;
  const names = new Set(columns.map((c) => c.name.toLowerCase()));
  const cells = firstRow.filter((v) => v !== null).map((v) => v.trim().toLowerCase());
  return cells.length === firstRow.length && cells.length >= 2 && cells.every((v) => names.has(v)) && new Set(cells).size === cells.length;
}

/// What an empty pasted cell becomes: NULL for every column except text, where it is ""
/// unless `textNull` is set.
export function pasteValue(value, col, textNull) {
  if (col.kind !== 'text' && value === '') return null;
  if (value === null) return col.kind === 'text' && !textNull ? '' : null;
  if (col.kind === 'text' && textNull && value === '') return null;
  return value;
}
