// The data grid: virtual rows of 35px, a focused cell moved by the arrow keys, row selection,
// column widths, frozen columns, the cell editor and the column and cell menus.
import { el, button, icon, iconButton, menu, popover, copyText, closeFloat, select } from '../../ui.js';
import { display, formatJson, toCsv, toJson, toSql, copyCell } from './common.js';

const ROW_H = 35;
const CHECK_W = 66;
const LONG_CELL = 80;
const LAYOUT = 'bb-grid:';

const readLayout = (key) => {
  try {
    const v = JSON.parse(localStorage.getItem(LAYOUT + key));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch (_) { return {}; }
};
const writeLayout = (key, value) => { try { localStorage.setItem(LAYOUT + key, JSON.stringify(value)); } catch (_) { /* storage disabled */ } };

/// actions: sort(col, ascending), editColumn(col), dropColumn(col), addColumn(), filterBy(col, value),
/// openRow(i), duplicateRow(i), deleteRows([i]), save(i, col, text), full(i), fullCell(i, col),
/// reference(i, col, anchor), selection(set), pick(i), interact(), onPaste(text, startColumn)
export function createGrid({ key, columns, rows, preview = 2000, editable = false, selectable = true, schema = '', table = '', actions = {} }) {
  const saved = readLayout(key);
  const widths = saved.widths && typeof saved.widths === 'object' && !Array.isArray(saved.widths) ? saved.widths : {};
  const typeName = (col) => (col.array ? `${col.typname}[]` : col.typname || col.type);
  // Narrow columns still show their whole name and type in the header.
  const widthOf = (col) => {
    const savedWidth = Number(widths[col.name]);
    if (savedWidth >= 70 && savedWidth <= 900) return savedWidth;
    return col.kind === 'bool' || col.kind === 'number' ? Math.min(250, Math.max(130, col.name.length * 9 + typeName(col).length * 7 + 70)) : 250;
  };
  const frozen = new Set(Array.isArray(saved.frozen) ? saved.frozen.filter((n) => typeof n === 'string') : []);
  const selected = new Set();
  let focus = { r: 0, c: 0 };
  let anchor = 0;
  let editor = null;

  const head = el('div', { class: 'grid-head', role: 'row' });
  const body = el('div', { class: 'grid-body' });
  const root = el('div', { class: 'grid', role: 'grid', tabindex: '0', 'aria-label': 'Rows', 'aria-rowcount': String(rows.length) }, head, body);
  const order = (names = []) => [...columns.keys()].sort((a, b) => {
    const fa = frozen.has(columns[a].name) ? 1 : 0
    const fb = frozen.has(columns[b].name) ? 1 : 0
    if (fa !== fb) return fb - fa
    const ia = names.indexOf(columns[a].name)
    const ib = names.indexOf(columns[b].name)
    return (ia < 0 ? columns.length + ia : ia) - (ib < 0 ? columns.length + ib : ib)
  });
  const saveLayout = () => writeLayout(key, { widths, frozen: [...frozen], order: shown.map((i) => columns[i].name) });
  let shown = order(Array.isArray(saved.order) ? saved.order.filter((n) => typeof n === 'string') : []);

  function place(node, i) {
    const col = columns[i];
    node.style.width = `${widthOf(col)}px`;
    if (!frozen.has(col.name)) return;
    let left = selectable ? CHECK_W : 0;
    for (const j of shown) { if (j === i) break; left += widthOf(columns[j]); }
    node.style.left = `${left}px`;
    node.classList.add('frozen');
  }

  function renderHead() {
    head.replaceChildren();
    if (selectable) {
      const all = el('input', { type: 'checkbox', 'aria-label': 'Select All', disabled: rows.length ? null : true });
      all.checked = rows.length > 0 && selected.size === rows.length;
      all.indeterminate = selected.size > 0 && selected.size < rows.length;
      all.addEventListener('change', () => {
        selected.clear();
        if (all.checked) rows.forEach((_, i) => selected.add(i));
        changed();
      });
      head.append(el('div', { class: 'grid-check', role: 'columnheader' }, all));
    }
    for (const i of shown) {
      const col = columns[i];
      const marks = [];
      if (col.pk > 0) marks.push(el('span', { class: 'mark pk', title: 'Primary key' }, icon('key')));
      if (col.fk) marks.push(el('span', { class: 'mark fk', title: `Foreign key to ${col.fk.schema}.${col.fk.table}` }, icon('link')));
      const more = iconButton('down', `Column ${col.name} actions`, () => columnMenu(more, col), { class: 'grid-col-menu' });
      const handle = el('span', { class: 'col-resize', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': `Resize column ${col.name}`, tabindex: '-1' });
      handle.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);
        const start = e.clientX;
        const was = widthOf(col);
        const move = (ev) => { widths[col.name] = Math.max(70, Math.min(900, Math.round(was + ev.clientX - start))); renderHead(); render(); };
        const up = () => { saveLayout(); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
      });
      const cell = el('div', { class: 'grid-col', role: 'columnheader', title: `${col.name} ${col.type}${col.comment ? ` — ${col.comment}` : ''}`, dataset: { name: col.name } },
        ...marks, el('span', { class: 'grid-col-name truncate', text: col.name }), el('span', { class: 'grid-col-type truncate', text: typeName(col) }),
        el('span', { class: 'spacer' }), more, handle);
      cell.addEventListener('contextmenu', (e) => { e.preventDefault(); columnMenu({ x: e.clientX, y: e.clientY }, col); });
      place(cell, i);
      head.append(cell);
    }
    if (actions.addColumn) head.append(el('div', { class: 'grid-add' }, iconButton('plus', 'Insert column', actions.addColumn)));
  }

  function moveColumn(col, by) {
    const at = shown.findIndex((i) => columns[i].name === col.name)
    if (at < 0) return
    const frozenCount = shown.filter((j) => frozen.has(columns[j].name)).length
    const first = frozen.has(col.name) ? 0 : frozenCount
    const last = frozen.has(col.name) ? frozenCount - 1 : shown.length - 1
    const next = at + by
    if (next < first || next > last) return
    const copy = [...shown]
    const tmp = copy[at]
    copy[at] = copy[next]
    copy[next] = tmp
    shown = copy
    saveLayout()
    renderHead()
    render()
  }

  function columnMenu(at, col) {
    const frozenCount = shown.filter((j) => frozen.has(columns[j].name)).length
    const atIndex = shown.findIndex((i) => columns[i].name === col.name)
    const isFrozen = frozen.has(col.name)
    menu(at, [
      actions.sort && { label: 'Sort Ascending', icon: 'sort', run: () => actions.sort(col.name, true) },
      actions.sort && { label: 'Sort Descending', icon: 'sort', run: () => actions.sort(col.name, false) },
      { label: 'Copy name', run: () => copyText(col.name) },
      actions.editColumn && '-',
      actions.editColumn && { label: 'Edit column', run: () => actions.editColumn(col) },
      { label: frozen.has(col.name) ? 'Unfreeze column' : 'Freeze column', run: () => {
        if (!frozen.delete(col.name)) frozen.add(col.name);
        shown = order(shown.map((i) => columns[i].name));
        saveLayout();
        renderHead();
        render();
      } },
      { label: 'Move column left', disabled: atIndex <= (isFrozen ? 0 : frozenCount), run: () => moveColumn(col, -1) },
      { label: 'Move column right', disabled: atIndex < 0 || atIndex >= (isFrozen ? frozenCount - 1 : shown.length - 1), run: () => moveColumn(col, 1) },
      { label: 'Reset column layout', run: () => {
        for (const name of Object.keys(widths)) delete widths[name];
        frozen.clear();
        shown = order();
        saveLayout();
        renderHead();
        render();
      } },
      actions.dropColumn && '-',
      actions.dropColumn && { label: 'Delete column', danger: true, run: () => actions.dropColumn(col) }
    ], { label: `Column ${col.name}` });
  }

  const textOf = (v, col) => { const s = display(v, col); return s.length > 300 ? `${s.slice(0, 300)}…` : s; };

  function rowNode(r) {
    const row = rows[r];
    const node = el('div', { class: 'grid-row', role: 'row', 'aria-selected': String(selected.has(r)), 'aria-rowindex': String(r + 1) });
    node.style.top = `${r * ROW_H}px`;
    if (selectable) {
      const box = el('input', { type: 'checkbox', 'aria-label': `Select row ${r + 1}`, tabindex: '-1' });
      box.checked = selected.has(r);
      box.addEventListener('click', (e) => { selectRow(r, box.checked, e.shiftKey); });
      node.append(el('div', { class: 'grid-check' }, box,
        actions.openRow ? iconButton('expand', `Open row ${r + 1}`, () => actions.openRow(r), { class: 'grid-expand', tabindex: '-1' }) : null));
    }
    for (const i of shown) {
      const col = columns[i];
      const value = row[i];
      const isFocus = focus.r === r && focus.c === i;
      const cell = el('div', { class: `grid-cell${value === null ? ' null' : ''}${isFocus ? ' focus' : ''}`, role: 'gridcell', id: isFocus ? `${root.id || 'grid'}-focus` : null, dataset: { r: String(r), c: String(i) } },
        el('span', { class: 'truncate', text: textOf(value, col) }),
        col.fk && value !== null && actions.reference ? iconButton('arrow', `Referenced record for ${col.name}`, (e) => { e.stopPropagation(); actions.reference(r, col, e.currentTarget); }, { class: 'grid-ref', tabindex: '-1' }) : null);
      place(cell, i);
      node.append(cell);
    }
    return node;
  }

  function render() {
    body.style.height = `${rows.length * ROW_H}px`;
    const start = Math.max(0, Math.floor(root.scrollTop / ROW_H) - 6);
    const end = Math.min(rows.length, Math.ceil((root.scrollTop + (root.clientHeight || 600)) / ROW_H) + 6);
    const nodes = [];
    for (let r = start; r < end; r++) nodes.push(rowNode(r));
    body.replaceChildren(...nodes);
    const total = (selectable ? CHECK_W : 0) + columns.reduce((n, c) => n + widthOf(c), 0) + (actions.addColumn ? 48 : 0);
    head.style.width = body.style.width = `${total}px`;
    head.style.minWidth = body.style.minWidth = '100%';
    if (rows.length) root.setAttribute('aria-activedescendant', `${root.id || 'grid'}-focus`);
  }

  function selectRow(r, on, range) {
    const [from, to] = range ? [Math.min(anchor, r), Math.max(anchor, r)] : [r, r];
    for (let i = from; i <= to; i++) { if (on) selected.add(i); else selected.delete(i); }
    anchor = r;
    changed();
  }
  function changed() {
    renderHead();
    render();
    actions.selection?.(selected);
  }

  function reveal() {
    const top = focus.r * ROW_H;
    const headH = head.offsetHeight || ROW_H;
    if (top < root.scrollTop) root.scrollTop = top;
    else if (top + ROW_H > root.scrollTop + root.clientHeight - headH) root.scrollTop = top + ROW_H - root.clientHeight + headH + 12;
    let left = selectable ? CHECK_W : 0;
    for (const j of shown) { if (j === focus.c) break; left += widthOf(columns[j]); }
    const w = widthOf(columns[focus.c]);
    if (!frozen.has(columns[focus.c].name)) {
      const fixed = (selectable ? CHECK_W : 0) + shown.filter((j) => frozen.has(columns[j].name)).reduce((n, j) => n + widthOf(columns[j]), 0);
      if (left - fixed < root.scrollLeft) root.scrollLeft = left - fixed;
      else if (left + w > root.scrollLeft + root.clientWidth) root.scrollLeft = Math.min(left - fixed, left + w - root.clientWidth);
    }
  }
  function moveTo(r, c) {
    focus = { r: Math.max(0, Math.min(rows.length - 1, r)), c };
    reveal();
    render();
  }

  const cellAt = (r, c) => body.querySelector(`.grid-cell[data-r="${r}"][data-c="${c}"]`);

  /// The editor floating over a cell. `direct` skips the side panel (from its Edit cell button).
  /// Enter saves, Escape leaves the cell as it was.
  async function edit(r, c, direct = false) {
    const col = columns[c];
    actions.interact?.();
    moveTo(r, c);
    let value = rows[r][c];
    if (!direct && value !== null && actions.fullCell && (value.length > LONG_CELL || col.kind === 'json' || col.kind === 'array')) {
      actions.fullCell(r, c);
      return;
    }
    if (value !== null && value.length > preview && actions.full) {
      const whole = await actions.full(r);
      if (!whole) return;
      value = whole[c];
    }
    const cell = cellAt(r, c);
    if (!cell) return;
    const can = editable && !col.generated && col.identity !== 'a' && actions.save;
    const cut = typeof value === 'string' && value.length > preview ? value.length : 0;
    let control;
    if (can && (col.kind === 'bool' || col.kind === 'enum')) {
      const values = col.kind === 'bool' ? ['true', 'false'] : col.values || [];
      control = select([
        ...(col.nullable ? [{ value: '\u0000', label: 'NULL' }] : []),
        ...values.map((v) => ({ value: v, label: col.kind === 'bool' ? v.toUpperCase() : v }))
      ], { 'aria-label': col.name });
      control.value = value === null ? '\u0000' : value;
      if (control.value === '') control.selectedIndex = 0;
    } else {
      control = el('textarea', { class: 'textarea mono', 'aria-label': col.name, rows: '6', spellcheck: 'false', readonly: can ? null : true });
      let text = value ?? '';
      if ((col.kind === 'json' || col.kind === 'array') && value !== null) text = formatJson(text);
      control.value = text;
    }
    const initial = control.value;
    const finish = (refocus = true) => { editor?.close(false); if (refocus) root.focus(); };
    const commit = async (next) => {
      if (next === value) { finish(); return; }
      if (await actions.save(r, c, next, value) !== false) finish();
    };
    const save = () => {
      if (control.value === initial) { finish(); return; }
      commit(control.value === '\u0000' ? null : control.value);
    };
    const box = el('div', { class: 'cell-editor' }, control,
      el('div', { class: 'cell-editor-foot' },
        can ? button('Save', save, { class: 'sm primary' }) : null,
        button(can ? 'Cancel' : 'Close', () => finish(), { class: 'sm' }),
        el('span', { class: 'spacer' }),
        can && col.nullable ? button('Set NULL', () => commit(null), { class: 'sm' }) : null,
        !can ? button('Copy', () => copyText(value ?? 'NULL', cut ? `Copied a cut value (cut at ${cut} characters)` : 'Copied'), { class: 'sm' }) : null),
      el('div', { class: 'field-hint', text: cut ? `Only a cut preview is available: cut at ${cut} characters.` : can ? `Enter saves, Esc cancels, Shift Enter new line. ${col.type}${col.kind === 'array' ? ', as a JSON array' : ''}` : col.type }));
    control.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && can) { e.preventDefault(); save(); }
    });
    editor = popover(cell, box, { label: `${can ? 'Edit' : 'View'} ${col.name}`, cls: 'popover cell-pop', onClose: () => { editor = null; } });
    const rect = cell.getBoundingClientRect();
    editor.box.style.top = `${Math.max(56, Math.min(rect.top, innerHeight - editor.box.offsetHeight - 8))}px`;
    editor.box.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - editor.box.offsetWidth - 8))}px`;
    control.focus();
  }

  function cellMenu(at, r, c) {
    const col = columns[c];
    const value = rows[r][c];
    const pos = at instanceof Element ? { x: at.getBoundingClientRect().left, y: at.getBoundingClientRect().bottom + 4 } : at;
    // A value longer than the server's preview is only a prefix when no whole row can be fetched.
    const cut = typeof value === 'string' && value.length > preview ? value.length : 0;
    const cutHint = cut ? `cut at ${cut} characters` : '';
    const copied = (text) => copyText(text, cutHint ? `Copied a cut value (${cutHint})` : 'Copied');
    const formats = (title, run) => ({
      label: title, hint: cutHint, run: () => menu(pos, ['csv', 'json', 'sql'].map((f) => ({ label: `As ${f.toUpperCase()}`, hint: cutHint, run: () => run(f) })), { label: title })
    });
    menu(pos, [
      { label: 'Copy cell', hint: cutHint || 'Ctrl C', run: () => copied(value ?? 'NULL') },
      { label: 'Copy row', hint: cutHint, run: () => copied(toCsv(columns, [rows[r]])) },
      formats('Copy cell as…', (f) => copied(copyCell(col, value, f))),
      formats('Copy row as…', (f) => copied(f === 'csv' ? toCsv(columns, [rows[r]]) : f === 'json' ? toJson(columns, [rows[r]]).trim() : toSql(schema, table, columns, [rows[r]]).trim())),
      actions.fullCell && { label: 'View full value', icon: 'expand', hint: cutHint, run: () => actions.fullCell(r, c) },
      col.fk && value !== null && actions.reference && { label: 'View referenced row', icon: 'link', run: () => actions.reference(r, col, pos) },
      actions.filterBy && { label: 'Filter by value', icon: 'filter', run: () => actions.filterBy(col.name, value) },
      actions.openRow && '-',
      actions.openRow && { label: editable ? 'Edit row' : 'View row', icon: 'expand', run: () => actions.openRow(r) },
      actions.duplicateRow && { label: 'Duplicate row', run: () => actions.duplicateRow(r) },
      actions.deleteRows && '-',
      actions.deleteRows && { label: 'Delete row', danger: true, run: () => actions.deleteRows([r]) }
    ], { label: 'Cell' });
  }

  body.addEventListener('mousedown', (e) => {
    const cell = e.target.closest('.grid-cell');
    if (!cell || e.target.closest('button')) return;
    focus = { r: Number(cell.dataset.r), c: Number(cell.dataset.c) };
    for (const old of body.querySelectorAll('.grid-cell.focus')) { old.classList.remove('focus'); old.removeAttribute('id'); }
    cell.classList.add('focus');
    cell.id = `${root.id || 'grid'}-focus`;
    actions.interact?.();
  });
  body.addEventListener('click', (e) => {
    const cell = e.target.closest('.grid-cell');
    if (cell && actions.pick && !e.target.closest('button')) actions.pick(Number(cell.dataset.r));
  });
  body.addEventListener('dblclick', (e) => {
    const cell = e.target.closest('.grid-cell');
    if (cell && !actions.pick) edit(Number(cell.dataset.r), Number(cell.dataset.c));
  });
  body.addEventListener('contextmenu', (e) => {
    const cell = e.target.closest('.grid-cell');
    if (!cell || actions.pick) return;
    e.preventDefault();
    moveTo(Number(cell.dataset.r), Number(cell.dataset.c));
    cellMenu({ x: e.clientX, y: e.clientY }, focus.r, focus.c);
  });
  root.addEventListener('keydown', (e) => {
    if (e.target !== root || !rows.length) return;
    const at = shown.indexOf(focus.c);
    const page = Math.max(1, Math.floor(root.clientHeight / ROW_H) - 2);
    const moves = {
      ArrowDown: () => moveTo(focus.r + 1, focus.c), ArrowUp: () => moveTo(focus.r - 1, focus.c),
      ArrowRight: () => moveTo(focus.r, shown[Math.min(shown.length - 1, at + 1)]), ArrowLeft: () => moveTo(focus.r, shown[Math.max(0, at - 1)]),
      PageDown: () => moveTo(focus.r + page, focus.c), PageUp: () => moveTo(focus.r - page, focus.c),
      Home: () => moveTo(e.ctrlKey ? 0 : focus.r, shown[0]), End: () => moveTo(e.ctrlKey ? rows.length - 1 : focus.r, shown[shown.length - 1])
    };
    if (moves[e.key]) { e.preventDefault(); moves[e.key](); return; }
    if (e.key === 'Enter' && e.shiftKey && actions.openRow) { e.preventDefault(); actions.openRow(focus.r); }
    else if (e.key === 'Enter') { e.preventDefault(); if (actions.pick) actions.pick(focus.r); else edit(focus.r, focus.c); }
    else if (e.key === ' ' && selectable) { e.preventDefault(); selectRow(focus.r, !selected.has(focus.r), e.shiftKey); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && !String(getSelection())) {
      e.preventDefault();
      const v = rows[focus.r][focus.c];
      const cut = typeof v === 'string' && v.length > preview ? v.length : 0;
      copyText(v ?? 'NULL', cut ? `Copied a cut value (cut at ${cut} characters)` : 'Copied');
    }
    else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const box = cellAt(focus.r, focus.c)?.getBoundingClientRect();
      if (box) cellMenu({ x: box.left, y: box.bottom }, focus.r, focus.c);
    }
  });
  root.addEventListener('paste', (e) => {
    const text = e.clipboardData?.getData('text/plain');
    if (!text || !actions.onPaste) return;
    e.preventDefault();
    actions.onPaste(text, focus.c);
  });
  let frame = 0;
  root.addEventListener('scroll', () => {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; render(); });
  }, { passive: true });
  const resize = new ResizeObserver(() => render());
  resize.observe(root);
  renderHead();
  render();

  return {
    element: root,
    selected,
    editCell: (r, c, direct = false) => edit(r, c, direct),
    clearSelection() { selected.clear(); changed(); },
    destroy() { closeFloat(); resize.disconnect(); }
  };
}
