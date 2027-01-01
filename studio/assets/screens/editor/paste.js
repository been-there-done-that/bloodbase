// Pasting spreadsheet or CSV cells into the grid: parsing, column mapping, preview and
// insertion through the Table Editor's own /api/editor/insert (one transaction, all or none).
import { post } from '../../api.js';
import { el, button, sheet, select } from '../../ui.js';
import { jsonObject } from './common.js';

export const MAX_ROWS = 5000;
export const MAX_BYTES = 5 * 1024 * 1024;
const PREVIEW_ROWS = 8;
const PREVIEW_COLS = 12;

/// Parse tab- or comma-separated values. Quoted cells may contain the separator, quotes and
/// line ends. An empty unquoted cell is null; `""` is the empty string.
/// Pure function, so the HTTP checks can exercise it without a browser.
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
  if (value !== null) return value;
  if (col.kind === 'text' && !textNull) return '';
  return null;
}

/// Opens the paste preview sheet and inserts the rows when confirmed.
export function pasteSheet({ schema, table, meta, text, startColumn = 0, onSaved }) {
  const parsed = parsePaste(text);
  let header = parsed.rows ? looksLikeHeader(parsed.rows[0], meta.columns) : false;
  let textNull = false;
  let mapping = [];
  const body = el('div', { class: 'stack' });
  const status = el('div', { class: 'stack' });
  const pasteBox = el('textarea', { class: 'textarea mono', rows: '6', 'aria-label': 'Pasted cells', spellcheck: 'false' });
  pasteBox.value = text;
  const headerToggle = el('input', { type: 'checkbox', class: 'check', 'aria-label': 'First row contains column names' });
  headerToggle.checked = header;
  const textNullToggle = el('input', { type: 'checkbox', class: 'check', 'aria-label': 'Make empty text cells NULL' });
  textNullToggle.checked = textNull;
  const mapBox = el('div', { class: 'paste-map' });
  const summary = el('div', { class: 'field-hint' });

  function targets() {
    const data = parsed.rows ?? [];
    const first = data[0] ?? [];
    const from = header ? data.slice(1) : data;
    const count = Math.max(0, ...from.map((r) => r.length), header ? first.length : 0);
    return { first, from, count };
  }

  function drawMapping() {
    const { first, count, used } = targets();
    const options = [{ value: '', label: '— skip —' }, ...meta.columns.map((c) => ({ value: c.name, label: c.name }))];
    mapBox.replaceChildren();
    for (let k = 0; k < count; k++) {
      const pick = select(options, { 'aria-label': `Column ${k + 1} target` });
      if (header) {
        const match = meta.columns.find((c) => c.name.toLowerCase() === (first[k] ?? '').trim().toLowerCase());
        pick.value = match ? match.name : '';
      } else {
        const auto = meta.columns[startColumn + k];
        pick.value = auto && !used.has(auto.name) ? auto.name : '';
      }
      pick.addEventListener('change', () => { mapping[k] = pick.value; drawPreview(); });
      mapping[k] = pick.value;
      mapBox.append(el('div', { class: 'paste-map-item' },
        el('span', { class: 'field-label', text: `Column ${k + 1}` }),
        el('span', { class: 'muted truncate', text: header ? first[k] ?? '' : '' }),
        pick));
    }
  }

  function drawPreview() {
    status.replaceChildren();
    if (parsed.error) {
      status.append(el('div', { class: 'error-box', role: 'alert', text: parsed.error }));
      summary.textContent = 'At most 5,000 rows or 5 MB can be pasted at once.';
      return;
    }
    const { from } = targets();
    const cols = mapping.map((name) => (name ? meta.columns.find((c) => c.name === name) : null));
    const chosen = cols.filter(Boolean);
    if (!chosen.length) {
      status.append(el('div', { class: 'error-box', role: 'alert', text: 'Choose at least one target column.' }));
    } else {
      status.append(el('div', { class: 'faint', text: `${from.length.toLocaleString()} row${from.length === 1 ? '' : 's'} · ${chosen.length} column${chosen.length === 1 ? '' : 's'} · ${(parsed.bytes / 1024).toFixed(1)} KB` }),
        el('div', { class: 'preview-wrap' }, el('table', { class: 'preview' },
          el('thead', {}, el('tr', {}, ...cols.slice(0, PREVIEW_COLS).map((c) => el('th', {}, el('div', { text: c ? c.name : '— skipped —' }),
            c ? el('div', { class: 'field-hint', text: c.type }) : null)))),
          el('tbody', {}, ...from.slice(0, PREVIEW_ROWS).map((r) => el('tr', {}, ...cols.slice(0, PREVIEW_COLS).map((c, k) => {
            const v = c ? pasteValue(r[k] ?? null, c, textNull) : null;
            return el('td', { class: v === null ? 'faint' : '', text: v === null ? 'NULL' : String(v).slice(0, 80) });
          })))))),
        from.length > PREVIEW_ROWS ? el('div', { class: 'field-hint', text: `Showing the first ${PREVIEW_ROWS} of ${from.length.toLocaleString()} rows.` }) : null);
    }
    summary.textContent = `Nothing is sent until you choose Insert rows. Up to ${MAX_ROWS.toLocaleString()} rows or 5 MB.`;
  }

  headerToggle.addEventListener('change', () => { header = headerToggle.checked; drawMapping(); drawPreview(); });
  textNullToggle.addEventListener('change', () => { textNull = textNullToggle.checked; drawPreview(); });
  pasteBox.addEventListener('input', () => {
    const next = parsePaste(pasteBox.value);
    parsed.rows = next.rows;
    parsed.error = next.error;
    parsed.bytes = next.bytes ?? 0;
    header = parsed.rows ? looksLikeHeader(parsed.rows[0], meta.columns) : false;
    headerToggle.checked = header;
    drawMapping();
    drawPreview();
  });

  body.append(
    el('p', { class: 'muted', text: 'Paste tab-separated cells from a spreadsheet, or comma-separated values. Quoted cells may hold line breaks.' }),
    pasteBox,
    el('div', { class: 'row wrap' },
      el('label', { class: 'check' }, headerToggle, el('span', { text: 'First row contains column names' })),
      el('label', { class: 'check' }, textNullToggle, el('span', { text: 'Empty text cells are NULL' }))),
    el('b', { text: 'Column mapping' }), mapBox,
    el('b', { text: 'Preview' }), status, summary);

  drawMapping();
  drawPreview();

  sheet({
    title: `Paste rows into ${table}`,
    saveLabel: 'Insert rows',
    width: 760,
    dirty: () => false,
    onSave: async () => {
      if (parsed.error) return false;
      const { from } = targets();
      const cols = mapping.map((name) => (name ? meta.columns.find((c) => c.name === name) : null));
      const chosen = cols.filter(Boolean);
      if (!chosen.length || !from.length) return false;
      const object = (r) => jsonObject(cols.map((c, k) => {
        if (!c) return null;
        const v = pasteValue(r[k] ?? null, c, textNull);
        if (v !== null && (c.kind === 'json' || c.kind === 'array')) {
          try { JSON.parse(v); } catch (_) { return [{ name: c.name, kind: 'text' }, v]; }
        }
        return [c, v];
      }).filter(Boolean));
      try {
        const payload = {
          schema, table,
          columns: chosen.map((c) => c.name),
          rows: `[${from.map(object).join(',')}]`,
          report_row: true
        };
        const out = await post('/api/editor/insert', payload);
        status.replaceChildren(el('div', { class: 'info-box', text: `Inserted ${out.inserted} row${out.inserted === 1 ? '' : 's'}.` }));
        onSaved?.();
        return true;
      } catch (err) {
        status.replaceChildren(el('div', { class: 'error-box', role: 'alert', text: err.message || 'The rows could not be inserted.' }));
        return false;
      }
    }
  });
}
