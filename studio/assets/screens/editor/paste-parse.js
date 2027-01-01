// Pure parsing of spreadsheet/CSV paste text, shared by the grid sheet and the HTTP checks.

export const MAX_ROWS = 5000;
export const MAX_BYTES = 5 * 1024 * 1024;

/// Parse tab- or comma-separated values. Quoted cells may contain the separator, quotes and
/// line ends; text after a closing quote stays in the same cell as spreadsheets do. An empty
/// unquoted cell is null, `""` is the empty string. Entirely empty lines are dropped and
/// `lines[k]` keeps the 1-based line of the pasted text that row k came from.
export function parsePaste(text, { maxRows = MAX_ROWS, maxBytes = MAX_BYTES } = {}) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const bytes = new TextEncoder().encode(src).length;
  if (bytes > maxBytes) {
    return { error: `This paste is larger than 5 MB (${(bytes / 1024 / 1024).toFixed(1)} MB). Split it into smaller pastes.` };
  }
  const first = src.slice(0, src.indexOf('\n') + 1 || src.length);
  const sep = first.includes('\t') ? '\t' : ',';
  const rows = [];
  const lines = [];
  let row = [];
  let line = 1;
  let rowLine = 1;
  let i = 0;
  while (i < src.length) {
    let value;
    if (src[i] === '"') {
      const startLine = line;
      value = '';
      i++;
      for (;;) {
        const q = src.indexOf('"', i);
        if (q < 0) return { error: `A quoted cell starting at line ${startLine} never ends.` };
        for (let k = i; k < q; k++) if (src[k] === '\n') line++;
        value += src.slice(i, q);
        i = q + 1;
        if (src[i] === '"') { value += '"'; i++; continue; }
        // Whatever follows a closing quote up to the separator belongs to this cell.
        if (src[i] !== sep && src[i] !== '\r' && src[i] !== '\n' && i < src.length) {
          let end = i;
          while (end < src.length && src[end] !== sep && src[end] !== '\r' && src[end] !== '\n') {
            if (src[end] === '\n') line++;
            end++;
          }
          value += src.slice(i, end);
          i = end;
        }
        break;
      }
    } else {
      let end = i;
      while (end < src.length && src[end] !== sep && src[end] !== '\r' && src[end] !== '\n') end++;
      value = end === i ? null : src.slice(i, end);
      i = end;
    }
    row.push(value);
    if (src[i] === sep) { i++; if (i >= src.length) row.push(null); continue; }
    if (src[i] === '\r') { i++; if (src[i] !== '\n') line++; }
    if (src[i] === '\n') { i++; line++; }
    if (!row.every((v) => v === null)) { rows.push(row); lines.push(rowLine); }
    row = [];
    rowLine = line;
  }
  if (row.length && !row.every((v) => v === null)) { rows.push(row); lines.push(rowLine); }
  if (rows.length > maxRows) {
    return { error: `At most ${maxRows.toLocaleString()} rows can be pasted at once; this paste has ${rows.length.toLocaleString()}.` };
  }
  const width = rows.reduce((n, r) => Math.max(n, r.length), 0);
  if (!width) return { error: 'Nothing was pasted.' };
  return { rows: rows.map((r) => Array.from({ length: width }, (_, k) => r[k] ?? null)), lines, sep, bytes };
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

/// A json/jsonb cell must hold JSON text; array columns take PostgreSQL's `{a,b}` as it is.
export function isValidJsonCell(value, col) {
  if (col.kind !== 'json' || value === null) return true;
  try { JSON.parse(value); return true; } catch (_) { return false; }
}
