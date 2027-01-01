// One custom select for the whole dashboard: a combobox button with a dim label, a bright
// value, and a chevron; a listbox popup with a check mark, optional search, and full keyboard use.
// The wrapper exposes `.value`, `.setOptions`, `.options`, `.disabled` and `change` like a select.
import { el, icon } from './ui.js';

let openPicker = null;
let seq = 0;

const itemsOf = (options) => options.map((o) => {
  if (o && o.tagName === 'OPTGROUP') return [{ heading: true, label: o.label }, ...itemsOf([...o.children])];
  if (o && o.tagName === 'OPTION') return { value: o.value, label: o.textContent, disabled: o.disabled };
  if (typeof o === 'string') return { value: o, label: o };
  if (o && o.heading) return { heading: true, label: o.label, disabled: true };
  return { value: o.value === undefined || o.value === null ? '' : String(o.value), label: o.label === undefined ? String(o.value ?? '') : String(o.label), disabled: !!o.disabled };
}).flat();

export function select(options = [], props = {}) {
  const {
    'aria-label': ariaLabel, 'aria-labelledby': ariaLabelledBy,
    label: prefix = '', onChange,
    ...rest
  } = props;
  let items = itemsOf(options);
  let value = items.find((o) => !o.disabled)?.value ?? '';
  let active = 0;
  let popup = null;
  let listNode = null;
  let searchNode = null;
  let typed = '';
  let typedTimer = 0;
  let pendingType = false;

  const labelSpan = prefix ? el('span', { class: 'picker-label', text: prefix }) : null;
  const valueSpan = el('span', { class: 'picker-value' });
  const chevron = icon('down');
  chevron.setAttribute('class', 'glyph picker-chevron');
  const trigger = el('button', {
    type: 'button', class: 'picker-btn', role: 'combobox',
    'aria-haspopup': 'listbox', 'aria-expanded': 'false',
    ...(ariaLabel ? { 'aria-label': ariaLabel } : {}),
    ...(ariaLabelledBy ? { 'aria-labelledby': ariaLabelledBy } : {})
  }, labelSpan, valueSpan, chevron);
  const wrapper = el('span', { class: 'select bb-select' }, trigger);
  const listId = `picker-list-${++seq}`;
  trigger.setAttribute('aria-controls', listId);

  const visible = () => {
    const q = searchNode ? searchNode.value.trim().toLowerCase() : '';
    return q ? items.filter((o) => o.label.toLowerCase().includes(q)) : items;
  };
  const show = () => { valueSpan.textContent = items.find((o) => o.value === value)?.label ?? ''; };
  const fire = () => {
    show();
    wrapper.dispatchEvent(new Event('change', { bubbles: true }));
    if (onChange) onChange(value);
  };

  function place() {
    if (!popup) return;
    const r = trigger.getBoundingClientRect();
    const w = Math.min(Math.max(r.width, 180), innerWidth - 16);
    const h = popup.offsetHeight;
    const left = Math.max(8, Math.min(r.left, innerWidth - w - 8));
    const below = r.bottom + 4;
    const top = below + h > innerHeight - 8 ? Math.max(8, Math.min(r.top - h - 4, innerHeight - h - 8)) : below;
    popup.style.width = `${Math.round(w)}px`;
    popup.style.left = `${Math.round(left)}px`;
    popup.style.top = `${Math.round(top)}px`;
    popup.style.maxHeight = `${Math.max(80, Math.min(280, innerHeight - 16))}px`;
  }

  function renderList() {
    if (!listNode) return;
    const shown = visible();
    if (!shown.length) {
      active = -1;
      listNode.replaceChildren(el('div', { class: 'picker-none', text: 'No matching option' }));
      listNode.removeAttribute('aria-activedescendant');
      return;
    }
    if (active < 0 || active >= shown.length || shown[active].disabled) active = shown.findIndex((o) => !o.disabled);
    const rows = shown.map((o, i) => {
      if (o.heading) return el('div', { class: 'picker-group', role: 'presentation', text: o.label });
      const chosen = o.value === value;
      return el('div', {
        id: `${listId}-${i}`, class: `picker-option${chosen ? ' chosen' : ''}${i === active ? ' active' : ''}${o.disabled ? ' disabled' : ''}`,
        role: 'option', 'aria-selected': String(chosen), 'data-value': o.value,
        'aria-disabled': o.disabled ? 'true' : null,
        onClick: (e) => { e.stopPropagation(); if (!o.disabled) pick(o.value); }
      },
        el('span', { class: 'picker-option-text truncate', text: o.label }),
        chosen ? el('span', { class: 'picker-check' }, icon('check')) : null);
    });
    listNode.replaceChildren(...rows);
    listNode.setAttribute('aria-activedescendant', rows[active]?.id || '');
    rows[active]?.scrollIntoView?.({ block: 'nearest' });
  }

  function move(delta) {
    const shown = visible();
    if (!shown.length) return;
    let i = active;
    for (let n = 0; n < shown.length; n++) {
      i = (i + delta + shown.length) % shown.length;
      if (!shown[i].disabled) { active = i; renderList(); return; }
    }
  }

  function pick(next) {
    const changed = next !== value;
    value = next;
    close();
    if (changed) fire();
    trigger.focus();
  }

  function find(label) {
    const shown = visible();
    if (!shown.length) return;
    const q = label.toLowerCase();
    const from = typed.length === 1 ? Math.max(0, active) : 0;
    for (let n = 0; n < shown.length; n++) {
      const i = (from + n) % shown.length;
      if (!shown[i].disabled && shown[i].label.toLowerCase().startsWith(q)) { active = i; renderList(); return; }
    }
  }

  function typeKey(e) {
    if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return false;
    clearTimeout(typedTimer);
    typed += e.key.toLowerCase();
    if (!popup) pendingType = true;
    typedTimer = setTimeout(() => { typed = ''; pendingType = false; }, 600);
    e.preventDefault();
    find(typed);
    return true;
  }

  function close(refocus = false) {
    if (openPicker !== close) return;
    openPicker = null;
    popup?.remove();
    popup = null;
    listNode = null;
    searchNode = null;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', place, true);
    if (refocus) trigger.focus();
  }

  function outside(e) {
    if (!popup?.contains(e.target) && !trigger.contains(e.target)) close();
  }

  function onKey(e) {
    if (!popup) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); return; }
    if (e.key === 'Tab') { close(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      if (e.target === searchNode && e.key === 'ArrowDown') listNode?.focus();
      if (e.key === 'ArrowDown') move(1);
      else if (e.key === 'ArrowUp') move(-1);
      else if (e.key === 'Home') { active = -1; move(1); }
      else { active = visible().length; move(-1); }
      return;
    }
    if (e.key === 'Enter' || (e.key === ' ' && e.target !== searchNode)) {
      e.preventDefault();
      const o = visible()[active];
      if (o && !o.disabled) pick(o.value);
      return;
    }
    if (e.target !== searchNode) typeKey(e);
  }

  function open() {
    if (trigger.disabled) return;
    if (openPicker && openPicker !== close) openPicker();
    const host = trigger.closest('dialog') || document.getElementById('overlay-root') || document.body;
    active = Math.max(0, visible().findIndex((o) => o.value === value));
    typed = '';
    if (items.length > 8) {
      searchNode = el('input', { class: 'input picker-search', type: 'search', placeholder: 'Search...', 'aria-label': 'Search options', autocomplete: 'off' });
      searchNode.addEventListener('input', () => { active = 0; renderList(); place(); });
    }
    listNode = el('div', { id: listId, class: 'picker-list', role: 'listbox', tabindex: '-1', 'aria-label': ariaLabel || 'Options' });
    popup = el('div', { class: 'popover picker-pop' }, searchNode, listNode);
    host.append(popup);
    trigger.setAttribute('aria-expanded', 'true');
    renderList();
    place();
    openPicker = close;
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    (searchNode || listNode).focus();
  }

  trigger.addEventListener('click', () => { if (popup) close(); else open(); });
  trigger.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && pendingType) {
      e.preventDefault();
      pendingType = false;
      typed = '';
      const shown = visible();
      if (shown[active] && !shown[active].disabled) pick(shown[active].value);
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const ok = items.filter((o) => !o.disabled);
      const next = e.key === 'Home' ? ok[0]?.value : ok[ok.length - 1]?.value;
      if (next !== undefined && next !== value) { value = next; fire(); }
    } else typeKey(e);
  });
  trigger.addEventListener('blur', () => { if (!popup) typed = ''; });

  for (const [k, v] of Object.entries(rest)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') wrapper.className = `select bb-select ${String(v).replace(/\bselect\b/g, '').trim()}`;
    else if (k === 'disabled') trigger.disabled = !!v;
    else if (k === 'style' && typeof v === 'object') Object.assign(wrapper.style, v);
    else if (k === 'dataset') Object.assign(wrapper.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') wrapper.addEventListener(k.slice(2).toLowerCase(), v);
    else wrapper.setAttribute(k, v === true ? '' : String(v));
  }
  if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel);
  show();

  Object.defineProperties(wrapper, {
    value: { get: () => value, set: (v) => { value = String(v ?? ''); active = Math.max(0, items.findIndex((o) => o.value === value)); show(); }, enumerable: true },
    disabled: { get: () => trigger.disabled, set: (v) => { trigger.disabled = !!v; }, enumerable: true },
    options: { get: () => items.map((o) => ({ value: o.value, label: o.label })), enumerable: true },
    trigger: { get: () => trigger, enumerable: true }
  });
  wrapper.setOptions = (next) => {
    items = itemsOf(next);
    if (!items.some((o) => o.value === value)) value = items.find((o) => !o.disabled)?.value ?? '';
    active = Math.max(0, items.findIndex((o) => o.value === value));
    show();
    if (popup) renderList();
  };
  wrapper.focus = () => trigger.focus();
  wrapper.setLabel = (text) => { if (labelSpan) labelSpan.textContent = text; };
  // Existing code sometimes fills a native select with <option> nodes.
  const nativeReplace = wrapper.replaceChildren;
  wrapper.replaceChildren = (...kids) => {
    if (kids.length && kids.every((k) => k && k.tagName === 'OPTION')) { wrapper.setOptions(kids); return; }
    nativeReplace.call(wrapper, ...kids);
  };
  return wrapper;
}
