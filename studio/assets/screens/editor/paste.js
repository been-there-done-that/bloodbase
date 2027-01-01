// Pasting spreadsheet or CSV cells into the grid: parsing, column mapping, preview and
// insertion through the Table Editor's own /api/editor/insert (one transaction, all or none).
import { post } from '../../api.js';
import { el, button, sheet, select } from '../../ui.js';
import { jsonObject } from './common.js';
import { parsePaste, looksLikeHeader, pasteValue, isValidJsonCell, MAX_ROWS, MAX_BYTES } from './paste-parse.js';
export { parsePaste, looksLikeHeader, pasteValue, isValidJsonCell, MAX_ROWS, MAX_BYTES };

const PREVIEW_ROWS = 8;
const PREVIEW_COLS = 12;
const sizeText = (bytes) => bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;

/// Opens the paste preview sheet and inserts the rows when confirmed.
export function pasteSheet({ schema, table, meta, text, startColumn = 0, onSaved }) {
  const parsed = parsePaste(text);
  let header = parsed.rows ? looksLikeHeader(parsed.rows[0], meta.columns) : false;
  let textNull = false;
  let mapping = [];
  let mappingKey = '';
  let skipped = [];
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

  // Generated columns and ALWAYS identity columns are filled by the database.
  const editable = () => meta.columns.filter((c) => !c.generated && c.identity !== 'a');

  function targets() {
    const data = parsed.rows ?? [];
    const first = data[0] ?? [];
    const from = header ? data.slice(1) : data;
    const count = Math.max(0, ...from.map((r) => r.length), header ? first.length : 0);
    return { first, from, count };
  }

  const chosenCols = () => mapping.map((name) => (name ? meta.columns.find((c) => c.name === name) : null));
  const duplicate = (cols) => {
    const names = cols.filter(Boolean).map((c) => c.name);
    return names.length !== new Set(names).size ? names.find((n, i) => names.indexOf(n) !== i) : '';
  };
  const badJson = (cols, from) => {
    for (let ri = 0; ri < from.length; ri++) {
      for (let ci = 0; ci < cols.length; ci++) {
        const c = cols[ci];
        if (c && !isValidJsonCell(pasteValue(from[ri][ci] ?? null, c, textNull), c)) return { ri, ci, name: c.name };
      }
    }
    return null;
  };
  // `n` is the 1-based row number of the rows sent to the server; report the paste's line.
  const rowLine = (n) => parsed.lines?.[(header ? 1 : 0) + n - 1] ?? n;

  function drawMapping() {
    const { first, count } = targets();
    const key = header ? `h:${JSON.stringify(first)}` : `p:${startColumn}`;
    if (mappingKey !== key) { mapping = []; mappingKey = key; }
    mapping.length = count;
    const options = [{ value: '', label: '— skip —' }, ...editable().map((c) => ({ value: c.name, label: c.name }))];
    const before = meta.columns.slice(0, startColumn).filter((c) => !c.generated && c.identity !== 'a').length;
    skipped = [];
    mapBox.replaceChildren();
    for (let k = 0; k < count; k++) {
      const pick = select(options, { 'aria-label': `Column ${k + 1} target` });
      let note = '';
      if (header) {
        const name = (first[k] ?? '').trim().toLowerCase();
        const all = meta.columns.find((c) => c.name.toLowerCase() === name);
        if (all && (all.generated || all.identity === 'a')) {
          skipped.push(all.name);
          note = 'Skip (generated)';
        } else {
          const match = editable().find((c) => c.name.toLowerCase() === name);
          pick.value = match ? match.name : '';
        }
      } else {
        const auto = editable()[before + k];
        pick.value = auto ? auto.name : '';
      }
      pick.addEventListener('change', () => { mapping[k] = pick.value; drawPreview(); });
      mapping[k] = pick.value;
      mapBox.append(el('div', { class: 'paste-map-item' },
        el('span', { class: 'field-label', text: `Column ${k + 1}` }),
        el('span', { class: 'muted truncate', text: header ? first[k] ?? '' : '' }),
        note ? el('span', { class: 'field-hint', text: note }) : null,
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
    const cols = chosenCols();
    const chosen = cols.filter(Boolean);
    const dup = duplicate(cols);
    const bad = badJson(cols, from);
    if (skipped.length) {
      status.append(el('div', { class: 'field-hint', text: `Skipped ${skipped.length === 1 ? 'a generated column' : 'generated columns'}: ${skipped.join(', ')}.` }));
    }
    if (dup) {
      status.append(el('div', { class: 'error-box', role: 'alert', text: `Two pasted columns cannot target the same column ("${dup}").` }));
    } else if (bad) {
      status.append(el('div', { class: 'error-box', role: 'alert', text: `Row ${bad.ri + 1} (line ${rowLine(bad.ri + 1)} of the pasted text): "${bad.name}" is not valid JSON.` }));
    } else if (!chosen.length) {
      status.append(el('div', { class: 'error-box', role: 'alert', text: 'Choose at least one target column.' }));
    }
    if (chosen.length && !dup) {
      status.append(el('div', { class: 'faint', text: `${from.length.toLocaleString()} row${from.length === 1 ? '' : 's'} · ${chosen.length} column${chosen.length === 1 ? '' : 's'} · ${sizeText(parsed.bytes)}` }),
        el('div', { class: 'preview-wrap' }, el('table', { class: 'preview' },
          el('thead', {}, el('tr', {}, ...cols.slice(0, PREVIEW_COLS).map((c) => el('th', {}, el('div', { text: c ? c.name : '— skipped —' }),
            c ? el('div', { class: 'field-hint', text: c.type }) : null)))),
          el('tbody', {}, ...from.slice(0, PREVIEW_ROWS).map((r) => el('tr', {}, ...cols.slice(0, PREVIEW_COLS).map((c, k) => {
            const v = c ? pasteValue(r[k] ?? null, c, textNull) : null;
            const bad = c && !isValidJsonCell(v, c);
            return el('td', {
              class: `${v === null ? 'faint' : ''}${bad ? ' bad' : ''}`.trim(),
              title: bad ? 'Not valid JSON' : '',
              style: bad ? { background: 'var(--danger-soft)', color: 'var(--danger)' } : {},
              text: v === null ? 'NULL' : String(v).slice(0, 80)
            });
          })))))),
        ...(from.length > PREVIEW_ROWS ? [el('div', { class: 'field-hint', text: `Showing the first ${PREVIEW_ROWS} of ${from.length.toLocaleString()} rows.` })] : []));
    }
    summary.textContent = `Nothing is sent until you choose Insert rows. Up to ${MAX_ROWS.toLocaleString()} rows or 5 MB.`;
  }

  headerToggle.addEventListener('change', () => { header = headerToggle.checked; drawMapping(); drawPreview(); });
  textNullToggle.addEventListener('change', () => { textNull = textNullToggle.checked; drawPreview(); });
  pasteBox.addEventListener('input', () => {
    const next = parsePaste(pasteBox.value);
    parsed.rows = next.rows;
    parsed.lines = next.lines ?? [];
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
    body,
    saveLabel: 'Insert rows',
    width: 760,
    dirty: () => false,
    onSave: async () => {
      if (parsed.error) return false;
      const { from } = targets();
      const cols = chosenCols();
      const chosen = cols.filter(Boolean);
      if (!chosen.length || !from.length || duplicate(cols) || badJson(cols, from)) { drawPreview(); return false; }
      const object = (r) => jsonObject(cols.map((c, k) => {
        if (!c) return null;
        return [c, pasteValue(r[k] ?? null, c, textNull)];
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
        const text = err.status === 413 ? 'At most 5,000 rows or 5 MB can be pasted at once.' : String(err.message || 'The rows could not be inserted.');
        const m = /^Row (\d+): /.exec(text);
        const shown = m ? `Row ${m[1]} (line ${rowLine(Number(m[1]))} of the pasted text): ${text.slice(m[0].length)}` : text;
        status.replaceChildren(el('div', { class: 'error-box', role: 'alert', text: shown }));
        summary.textContent = 'Nothing was added. Fix the cells or cancel.';
        return false;
      }
    }
  });
}
