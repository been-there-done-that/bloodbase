// CSV import (upload or paste) and the exports of rows and whole tables.
import { post } from '../../api.js';
import { el, button, sheet, toast, download, exportCsvChoice } from '../../ui.js';
export { exportCsvChoice };
import { toCsv, toSql, toJson, jsonObject } from './common.js';

const MAX_IMPORT = 6 * 1024 * 1024;
const MAX_EXPORT = 100000;

/// RFC 4180: quoted fields may hold commas, quotes and line ends. An empty unquoted field is
/// NULL, `""` is the empty string. A tab in the first line makes it tab separated.
export function parseCsv(text) {
  const src = text.replace(/^\uFEFF/, '');
  const firstLine = src.slice(0, src.indexOf('\n') + 1 || src.length);
  const sep = firstLine.includes('\t') ? '\t' : ',';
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
        if (q < 0) throw new Error('A quoted field never ends.');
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
  return rows.filter((r) => !(r.length === 1 && r[0] === null));
}

/// A coarse type guess from the first rows of a CSV column, shown before importing.
function inferType(values) {
  const samples = values.filter((v) => v !== null && v !== '').slice(0, 50);
  if (!samples.length) return 'empty';
  if (samples.every((v) => /^-?(0|[1-9]\d*)$/.test(v))) return 'integer';
  if (samples.every((v) => /^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(v))) return 'number';
  if (samples.every((v) => v === 'true' || v === 'false' || v === 't' || v === 'f')) return 'boolean';
  if (samples.every((v) => /^[{[]/.test(v.trim()))) return 'json';
  if (samples.every((v) => /^\d{4}-\d\d-\d\d([ T]\d\d:\d\d(:\d\d(\.\d+)?)?)?/.test(v))) return 'timestamp';
  return 'text';
}

export function importSheet({ schema, table, meta, file, onSaved }) {
  let parsed = null;
  const status = el('div', { class: 'stack' });
  const fileInput = el('input', { type: 'file', accept: '.csv,.tsv,text/csv,text/tab-separated-values', 'aria-label': 'CSV file' });
  const paste = el('textarea', { class: 'textarea mono', rows: '8', placeholder: 'id,name\n1,Alice', 'aria-label': 'Paste CSV text', spellcheck: 'false' });
  const drop = el('label', { class: 'dropzone' }, el('span', { text: 'Drag and drop, or browse your files' }), fileInput);
  const upload = el('div', { class: 'stack' }, drop);
  const pasteBox = el('div', { hidden: 'true' }, paste);
  const tab = (label, on) => {
    const b = button(label, () => {
      for (const other of tabs.children) other.setAttribute('aria-selected', String(other === b));
      upload.hidden = !on;
      pasteBox.hidden = on;
    }, { class: 'seg', role: 'tab', 'aria-selected': String(on) });
    return b;
  };
  const tabs = el('div', { class: 'segmented', role: 'tablist' });
  tabs.append(tab('Upload CSV', true), tab('Paste text', false));

  function read(text) {
    parsed = null;
    status.replaceChildren();
    if (!text.trim()) return;
    try {
      if (text.length > MAX_IMPORT) throw new Error('This file is larger than 6 MB; import it with psql \\copy.');
      const [header, ...rows] = parseCsv(text);
      const names = header.map((h) => (h ?? '').trim());
      const cols = names.map((n) => meta.columns.find((c) => c.name === n));
      const unknown = names.filter((_, i) => !cols[i]);
      if (unknown.length) throw new Error(`The table has no column called ${unknown.map((n) => `"${n}"`).join(', ')}.`);
      const bad = rows.findIndex((r) => r.length !== names.length);
      if (bad >= 0) throw new Error(`Line ${bad + 2} has ${rows[bad].length} fields, the header has ${names.length}.`);
      parsed = { cols, rows };
      const guessed = names.map((_, i) => inferType(rows.slice(0, 50).map((r) => r[i])));
      status.append(el('b', { text: 'Preview data to be imported' }),
        el('div', { class: 'faint', text: `A total of ${rows.length} rows will be added to the table "${table}". Types are guessed from the preview; PostgreSQL converts each value to the column's type.` }),
        el('div', { class: 'preview-wrap' }, el('table', { class: 'preview' },
          el('thead', {}, el('tr', {}, ...names.slice(0, 20).map((n, i) => el('th', {}, el('div', { text: n }),
            el('div', { class: 'field-hint', text: `${guessed[i]} → ${cols[i].type}` }))))),
          el('tbody', {}, ...rows.slice(0, 20).map((r) => el('tr', {}, ...r.slice(0, 20).map((v) => el('td', { class: v === null ? 'faint' : '', text: v === null ? 'NULL' : v.slice(0, 80) }))))))));
    } catch (err) {
      status.append(el('div', { class: 'error-box', role: 'alert', text: err.message }));
    }
  }
  const take = async (f) => {
    if (!f) return;
    if (f.size > MAX_IMPORT) { read(' '.repeat(MAX_IMPORT) + 'x'); return; }
    drop.firstChild.textContent = f.name;
    read(await f.text());
  };
  fileInput.addEventListener('change', () => take(fileInput.files[0]));
  drop.addEventListener('dragover', (e) => e.preventDefault());
  drop.addEventListener('drop', (e) => { e.preventDefault(); take(e.dataTransfer.files[0]); });
  paste.addEventListener('input', () => read(paste.value));

  sheet({
    title: `Add data to ${table}`, saveLabel: 'Import data', dirty: () => !!parsed,
    body: el('div', { class: 'stack' }, tabs,
      el('p', { class: 'muted', text: 'The first row must hold column names of the table. Dates as YYYY-MM-DD HH:mm:ss. An empty field is NULL; "" is an empty string.' }),
      upload, pasteBox, status),
    onSave: async () => {
      if (!parsed?.rows.length) throw new Error('Choose a file or paste text with at least one row.');
      // A JSON or array field that is not written as JSON is sent as text for PostgreSQL to read.
      const object = (r) => jsonObject(r.map((v, i) => {
        const col = parsed.cols[i];
        if (v !== null && (col.kind === 'json' || col.kind === 'array')) {
          try { JSON.parse(v); } catch (_) { return [{ name: col.name, kind: 'text' }, v]; }
        }
        return [col, v];
      }));
      try {
        const out = await post('/api/editor/insert', { schema, table, columns: parsed.cols.map((c) => c.name), rows: `[${parsed.rows.map(object).join(',')}]` });
        toast(`Imported ${out.inserted} rows`, 'ok');
      } catch (err) { throw new Error(`Failed to import data: ${err.message}`); }
      onSaved();
      return true;
    }
  });
  if (file) take(file);
}

export function exportRows(format, schema, table, columns, rows, { safe = false } = {}) {
  if (format === 'csv') download(`${table}.csv`, 'text/csv', toCsv(columns, rows, { safe }));
  else if (format === 'sql') download(`${table}.sql`, 'application/sql', toSql(schema, table, columns, rows));
  else download(`${table}.json`, 'application/json', toJson(columns, rows));
}

/// Every row the filters match, fetched page by page, up to 100,000.
export async function exportTable(format, schema, table, meta, { filters = [], sorts = [], role = '', user = '', aal = 'aal1', extra_claims = '', safe = false } = {}) {
  const rows = [];
  let limit = 100;
  toast('Preparing the export…', 'info', 2500);
  try {
    while (rows.length < MAX_EXPORT) {
      let data;
      try { data = await post('/api/editor/rows', { schema, table, full: true, limit, offset: rows.length, filters, sorts, role, user, aal, extra_claims }); }
      catch (err) {
        if (err.code === 'page_too_large' && limit > 1) { limit = Math.floor(limit / 4) || 1; continue; }
        throw err;
      }
      rows.push(...data.rows);
      if (data.rows.length < limit) break;
    }
    if (rows.length >= MAX_EXPORT) toast(`Only the first ${MAX_EXPORT.toLocaleString()} rows were exported; use psql for more.`, 'error', 9000);
    exportRows(format, schema, table, meta.columns, rows, { safe });
  } catch (err) { toast(err.message, 'error'); }
}
