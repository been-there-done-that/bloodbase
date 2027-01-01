// The filter bar (column, operator, value become a chip) and the Sort popover.
import { el, button, icon, iconButton, popover, closeFloat, select } from '../../ui.js';

export const OPERATORS = [
  { group: 'Comparison', op: '=', label: 'Equals', sign: '=' }, { group: 'Comparison', op: '<>', label: 'Not equal', sign: '<>' },
  { group: 'Comparison', op: '>', label: 'Greater than', sign: '>' }, { group: 'Comparison', op: '<', label: 'Less than', sign: '<' },
  { group: 'Comparison', op: '>=', label: 'Greater or equal', sign: '>=' }, { group: 'Comparison', op: '<=', label: 'Less or equal', sign: '<=' },
  { group: 'Pattern matching', op: 'like', label: 'Like', sign: '~~' }, { group: 'Pattern matching', op: 'ilike', label: 'iLike', sign: '~~*' },
  { group: 'Set & null checks', op: 'in', label: 'In list', sign: 'in' }, { group: 'Set & null checks', op: 'is', label: 'Is', sign: 'is' }
];

// A colon separates the parts in the address, so one inside a column name is written %3A.
const hide = (s) => s.replaceAll('%', '%25').replaceAll(':', '%3A');
const show = (s) => s.replaceAll('%3A', ':').replaceAll('%25', '%');

export const sortParam = (s) => `${hide(s.column)}:${s.ascending ? 'asc' : 'desc'}`;
export const filterParam = (f) => `${hide(f.column)}:${f.op}:${f.value}`;

export function readQuery(query) {
  const sorts = query.getAll('sort').map((t) => {
    const at = t.lastIndexOf(':');
    return { column: show(t.slice(0, at)), ascending: t.slice(at + 1) !== 'desc' };
  }).filter((s) => s.column);
  const filters = query.getAll('filter').map((t) => {
    const [column, op, ...rest] = t.split(':');
    return { column: show(column), op: op || '=', value: rest.join(':') };
  }).filter((f) => f.column && OPERATORS.some((o) => o.op === f.op));
  return { sorts, filters };
}

export function filterBar(columns, filters, apply) {
  let draft = null;
  let options = [];
  let active = 0;
  let float = null;
  const chips = el('div', { class: 'chips' });
  const input = el('input', { class: 'filter-input', type: 'text', autocomplete: 'off', 'aria-label': 'Filter rows' });
  const bar = el('div', { class: 'filter-bar' }, icon('search'), chips, input);

  function renderChips() {
    chips.replaceChildren(...filters.map((f, i) => el('span', { class: 'chip' },
      el('span', { class: 'truncate', text: `${f.column} ${OPERATORS.find((o) => o.op === f.op).sign} ${f.value}` }),
      iconButton('x', `Remove filter on ${f.column}`, () => apply(filters.filter((_, j) => j !== i))))),
      ...(draft ? [el('span', { class: 'chip draft', text: `${draft.column}${draft.op ? ` ${OPERATORS.find((o) => o.op === draft.op).sign}` : ''}` })] : []));
    input.placeholder = !draft ? (filters.length ? 'Add more filters...' : `Filter by ${columns.slice(0, 3).map((c) => c.name).join(', ')}...`)
      : !draft.op ? 'Choose an operator' : draft.op === 'is' ? 'null, not null, true or false' : draft.op === 'in' ? 'values separated by commas' : 'Type a value, then Enter';
  }

  function choices() {
    if (!draft) return columns.map((c) => ({ label: c.name, hint: c.typname || c.type, pick: () => { draft = { column: c.name }; } }));
    if (!draft.op) return OPERATORS.map((o) => ({ group: o.group, label: o.label, hint: o.sign, pick: () => { draft.op = o.op; } }));
    if (draft.op === 'is') return ['null', 'not null', 'true', 'false'].map((v) => ({ label: v.toUpperCase(), pick: () => done(v) }));
    const col = columns.find((c) => c.name === draft.column);
    const values = col.kind === 'bool' ? ['true', 'false'] : col.kind === 'enum' ? col.values : [];
    return values.map((v) => ({ label: v, pick: () => done(v) }));
  }

  function done(value) {
    const next = [...filters, { column: draft.column, op: draft.op, value }];
    draft = null;
    input.value = '';
    closeFloat();
    apply(next);
  }

  function choose(option) {
    option.pick();
    if (!draft) return;
    input.value = '';
    renderChips();
    open();
    input.focus();
  }

  function open() {
    const q = input.value.trim().toLowerCase();
    const all = choices();
    const typedValue = draft?.op && draft.op !== 'is';
    options = typedValue ? all : all.filter((o) => !q || `${o.label} ${o.hint || ''}`.toLowerCase().includes(q));
    active = Math.min(active, Math.max(0, options.length - 1));
    if (!options.length) { closeFloat(); return; }
    let group = '';
    const list = el('div', { class: 'menu-list', role: 'listbox' });
    options.forEach((o, i) => {
      if (o.group && o.group !== group) { group = o.group; list.append(el('div', { class: 'menu-heading', text: group })); }
      list.append(el('button', { type: 'button', class: 'menu-item', role: 'option', 'aria-selected': String(i === active), tabindex: '-1', onMousedown: (e) => e.preventDefault(), onClick: () => choose(o) },
        el('span', { class: 'menu-text', text: o.label }), o.hint ? el('span', { class: 'menu-hint', text: o.hint }) : null));
    });
    float = popover(bar, list, { label: 'Filter choices', cls: 'popover menu filter-pop' });
    list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }

  bar.addEventListener('click', (e) => { if (!e.target.closest('button')) { input.focus(); open(); } });
  input.addEventListener('input', () => { active = 0; open(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!document.querySelector('.filter-pop')) { open(); return; }
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
      open();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (draft?.op && draft.op !== 'is' && input.value !== '') done(input.value);
      else if (options[active] && document.querySelector('.filter-pop')) choose(options[active]);
      else open();
    } else if (e.key === 'Backspace' && input.value === '') {
      if (draft?.op) delete draft.op;
      else if (draft) draft = null;
      else if (filters.length) { apply(filters.slice(0, -1)); return; }
      renderChips();
      closeFloat();
    } else if (e.key === 'Escape') { draft = null; input.value = ''; renderChips(); closeFloat(); }
    else if (e.key === 'Tab') closeFloat();
  });
  renderChips();
  return bar;
}

export function sortButton(columns, sorts, apply) {
  const btn = button(sorts.length ? `Sorted by ${sorts.length} rule${sorts.length > 1 ? 's' : ''}` : 'Sort', () => {
    const rules = sorts.map((s) => ({ ...s }));
    const box = el('div', { class: 'sort-box' });
    let float = null;
    const render = () => {
      const free = columns.filter((c) => !rules.some((r) => r.column === c.name));
      const pick = select([{ value: '', label: 'Pick a column to sort by' },
        ...free.map((c) => ({ value: c.name, label: `${c.name}  ${c.typname || c.type}` }))], { 'aria-label': 'Pick a column to sort by' });
      pick.addEventListener('change', () => { if (pick.value) { rules.push({ column: pick.value, ascending: true }); render(); } });
      box.replaceChildren(
        ...(rules.length ? rules.map((r, i) => {
          const asc = el('input', { type: 'checkbox' });
          asc.checked = r.ascending;
          asc.addEventListener('change', () => { r.ascending = asc.checked; });
          return el('div', { class: 'row nowrap' },
            el('span', { class: 'truncate sort-name', text: `${i ? 'then by' : 'sort by'} ${r.column}` }),
            el('label', { class: 'check' }, asc, el('span', { text: 'ascending' })),
            i ? iconButton('sort', `Move ${r.column} up`, () => { rules.splice(i - 1, 0, ...rules.splice(i, 1)); render(); }) : null,
            iconButton('x', `Remove sort on ${r.column}`, () => { rules.splice(i, 1); render(); }));
        }) : [el('div', {}, el('div', { class: 'state-title', text: 'No sorts applied to this view' }), el('div', { class: 'field-hint', text: 'Add a column below to sort the view' }))]),
        pick,
        el('div', { class: 'row between' }, el('span', { class: 'spacer' }), button('Apply sorting', () => { float.close(); apply(rules); }, { class: 'sm primary' })));
    };
    render();
    float = popover(btn, box, { label: 'Sort' });
    box.querySelector('.picker-btn')?.focus();
  }, { class: `sm${sorts.length ? ' on' : ''}` });
  btn.prepend(icon('sort'));
  return btn;
}
