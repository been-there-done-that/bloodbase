// Virtual data table: 30px rows, resizable columns, sortable headers, keyboard rows, every state.
import { el, button } from './ui.js';

const ROW_H = 30;
const OVERSCAN = 8;
const MIN_W = 64;
const MAX_W = 640;

export function cellText(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'object' && typeof val.t === 'string') return val.t;
  return String(val);
}

export function isTruncated(val) {
  return !!(val && typeof val === 'object' && val.truncated);
}

export function createDataTable({ onSort, onSelectRow } = {}) {
  let columns = [];
  let rows = [];
  let widths = [];
  let sort = { name: '', dir: '' };
  let selected = -1;
  let mode = 'empty';
  let emptyContent = null;
  let errorContent = null;
  let loadingCount = 0;

  const head = el('div', { class: 'data-head', role: 'row' });
  const scroll = el('div', { class: 'data-scroll', tabindex: '0', 'aria-label': 'Table rows' });
  const body = el('div', { class: 'data-body' });
  scroll.append(body);
  const element = el('div', { class: 'data-surface' }, head, scroll);

  function applyWidths() {
    for (const cell of head.querySelectorAll('.data-col[data-idx]')) {
      const i = Number(cell.dataset.idx);
      if (widths[i] !== undefined) cell.style.width = `${widths[i]}px`;
    }
    for (const cell of body.querySelectorAll('.data-cell[data-idx]')) {
      const i = Number(cell.dataset.idx);
      if (i >= 0 && widths[i] !== undefined) cell.style.width = `${widths[i]}px`;
    }
  }

  function renderHead() {
    head.replaceChildren();
    head.append(el('div', { class: 'data-col', role: 'columnheader', style: { width: '52px' } }, '#'));
    columns.forEach((col, i) => {
      const marks = [];
      if (col.pk > 0) marks.push(el('span', { class: 'key-mark', text: 'PK', title: `Primary key ${col.pk}` }));
      if (col.fk) marks.push(el('span', { class: 'key-mark fk', text: 'FK', title: `References ${col.fk}` }));
      else if (col.unique && col.pk === 0) marks.push(el('span', { class: 'key-mark uq', text: 'UQ', title: 'Unique' }));
      const sortBtn = el('button', {
        type: 'button', class: 'data-sort', title: `Sort by ${col.name}`,
        'aria-label': `Sort by ${col.name}`,
        onClick: () => {
          const dir = sort.name === col.name ? (sort.dir === 'asc' ? 'desc' : '') : 'asc';
          sort = { name: dir ? col.name : '', dir };
          renderHead();
          if (onSort) onSort(sort.name, sort.dir);
        }
      },
        el('span', { class: 'truncate', text: col.name }),
        ...marks
      );
      const handle = el('span', {
        class: 'col-resize', role: 'separator', tabindex: '0',
        'aria-orientation': 'vertical', 'aria-label': `Resize column ${col.name}`,
        'aria-valuenow': String(widths[i]), 'aria-valuemin': String(MIN_W), 'aria-valuemax': String(MAX_W)
      });
      handle.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);
        const startX = e.clientX;
        const startW = widths[i];
        const onMove = (ev) => {
          widths[i] = Math.max(MIN_W, Math.min(MAX_W, Math.round(startW + ev.clientX - startX)));
          handle.setAttribute('aria-valuenow', String(widths[i]));
          applyWidths();
        };
        const onUp = () => {
          handle.removeEventListener('pointermove', onMove);
          handle.removeEventListener('pointerup', onUp);
        };
        handle.addEventListener('pointermove', onMove);
        handle.addEventListener('pointerup', onUp);
      });
      handle.addEventListener('keydown', (e) => {
        const delta = e.key === 'ArrowRight' ? 16 : e.key === 'ArrowLeft' ? -16 : 0;
        if (delta) {
          e.preventDefault();
          widths[i] = Math.max(MIN_W, Math.min(MAX_W, widths[i] + delta));
          handle.setAttribute('aria-valuenow', String(widths[i]));
          applyWidths();
        }
      });
      head.append(el('div', {
        class: 'data-col', role: 'columnheader', 'data-idx': String(i),
        'aria-sort': sort.name === col.name ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none',
        style: { width: `${widths[i]}px` }
      },
        sortBtn,
        col.type ? el('span', { class: 'type', title: col.type, text: col.type }) : null,
        handle
      ));
    });
  }

  function activate(tr, r) {
    selected = r;
    for (const sib of body.querySelectorAll('.data-row')) sib.setAttribute('aria-selected', 'false');
    tr.setAttribute('aria-selected', 'true');
    if (onSelectRow) onSelectRow(rows[r], r);
  }

  function moveFocus(delta) {
    const rendered = [...body.querySelectorAll('.data-row[data-r]')];
    if (rendered.length === 0) return;
    const current = rendered.findIndex((e) => e === document.activeElement);
    const next = current + delta;
    if (next >= 0 && next < rendered.length) {
      rendered[next].focus();
      return;
    }
    const targetTop = current === -1 ? 0 : Math.max(0, scroll.scrollTop + delta * ROW_H);
    scroll.scrollTop = targetTop;
    renderVirtual();
    const after = [...body.querySelectorAll('.data-row[data-r]')];
    if (after.length > 0) {
      const node = delta > 0 ? after[after.length - 1] : after[0];
      node.focus();
      node.scrollIntoView({ block: 'nearest' });
    }
  }

  function renderVirtual() {
    if (mode !== 'data') return;
    const active = document.activeElement;
    const focusR = active && active.classList && active.classList.contains('data-row') && active.dataset.r !== undefined ? active.dataset.r : null;
    const total = rows.length;
    const top = scroll.scrollTop;
    const view = scroll.clientHeight || 300;
    const start = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
    const end = Math.min(total, Math.ceil((top + view) / ROW_H) + OVERSCAN);
    const frag = document.createDocumentFragment();
    if (start > 0) frag.append(el('div', { class: 'data-spacer', style: { height: `${start * ROW_H}px` } }));
    for (let r = start; r < end; r++) {
      const row = rows[r];
      const tr = el('div', {
        class: 'data-row', role: 'row', tabindex: '0', 'data-r': String(r),
        'aria-label': `Row ${r + 1}`,
        'aria-selected': r === selected ? 'true' : 'false',
        onClick: () => activate(tr, r),
        onKeyDown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(tr, r); }
          else if (e.key === 'ArrowDown') { e.preventDefault(); moveFocus(1); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); moveFocus(-1); }
        }
      });
      const idx = el('div', { class: 'data-cell row-index', 'data-idx': '-1', style: { width: '52px' }, text: String(r + 1) });
      tr.append(idx);
      for (let c = 0; c < columns.length; c++) {
        const val = row[c];
        const isNull = val === null || val === undefined;
        const cut = isTruncated(val);
        const text = cellText(val);
        const cell = el('div', {
          class: `data-cell${isNull ? ' null' : ''}${cut ? ' truncated' : ''}`, role: 'cell',
          title: cut ? `${text}… (truncated — open the row to read the full value)` : text,
          'data-idx': String(c), style: { width: `${widths[c] || 180}px` },
          text
        });
        tr.append(cell);
      }
      frag.append(tr);
    }
    const bottomRows = Math.max(0, total - end);
    if (bottomRows > 0) frag.append(el('div', { class: 'data-spacer', style: { height: `${bottomRows * ROW_H}px` } }));
    body.replaceChildren(frag);
    if (focusR !== null) {
      const keep = body.querySelector(`.data-row[data-r="${focusR}"]`);
      if (keep) keep.focus();
    }
  }

  scroll.addEventListener('scroll', renderVirtual, { passive: true });
  window.addEventListener('resize', renderVirtual);

  function setData(data) {
    columns = data.columns || [];
    rows = data.rows || [];
    sort = { name: data.sort || '', dir: data.dir || '' };
    widths = columns.map((c) => c.width ? c.width : c.name.length > 18 ? 220 : c.type && c.type.includes('text') ? 240 : 160);
    mode = 'data';
    selected = -1;
    scroll.scrollTop = 0;
    renderHead();
    renderVirtual();
  }

  function setLoading(count = 8) {
    mode = 'loading';
    loadingCount = count;
    head.replaceChildren();
    const frag = document.createDocumentFragment();
    for (let i = 0; i < loadingCount; i++) {
      const tr = el('div', { class: 'data-row', role: 'row' });
      for (let c = 0; c < 6; c++) {
        tr.append(el('div', { class: 'data-cell', style: { width: `${130 + c * 35}px` } },
          el('div', { class: 'skeleton-bar', style: { width: `${55 + ((i * 13 + c * 19) % 40)}%` } })
        ));
      }
      frag.append(tr);
    }
    body.replaceChildren(frag);
  }

  function setEmpty(title, description, action) {
    mode = 'empty';
    emptyContent = el('div', { class: 'state-block' },
      el('div', { class: 'state-title', text: title }),
      el('div', { class: 'state-body', text: description }),
      action || null
    );
    head.replaceChildren();
    body.replaceChildren(emptyContent);
  }

  function setError(message, onRetry) {
    mode = 'error';
    errorContent = el('div', { class: 'state-block' },
      el('div', { class: 'error-box', text: message }),
      onRetry ? button('Try again', onRetry) : null
    );
    head.replaceChildren();
    body.replaceChildren(errorContent);
  }

  return {
    element,
    setData,
    setLoading,
    setEmpty,
    setError,
    destroy() { window.removeEventListener('resize', renderVirtual); },
    get rowCount() { return rows.length; },
    get mode() { return mode; }
  };
}
