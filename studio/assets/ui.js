// The component kit. Text is always assigned with textContent; never parsed as markup.
import { icon } from './icons.js';
import { select as pickerSelect } from './picker.js';
export { icon };
/// A custom combobox/listbox select; see picker.js.
export const select = pickerSelect;

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = String(value);
    else if (key === 'title') node.title = value;
    else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
  return node;
}

export function button(label, onClick, props = {}) {
  const extra = props.class ? ` ${props.class}` : '';
  const { icon: leading, ...rest } = props;
  return el('button', { type: 'button', ...rest, class: `btn${extra}`, onClick },
    leading ? icon(leading) : null, label ? el('span', { text: label }) : null);
}

export function field(labelText, control, hintText) {
  if (control && control.classList?.contains('bb-select') && !control.trigger.hasAttribute('aria-label')) {
    control.trigger.setAttribute('aria-label', labelText);
  }
  return el('label', { class: 'field' },
    el('span', { class: 'field-label', text: labelText }),
    control,
    hintText ? el('span', { class: 'field-hint', text: hintText }) : null
  );
}

export function textInput(props = {}) {
  return el('input', { class: 'input', type: 'text', ...props });
}

export function toast(message, kind = 'info', ms = 5200) {
  const area = document.getElementById('toasts');
  if (!area) return;
  const node = el('div', { class: `toast ${kind}` },
    el('span', { class: 'toast-msg', text: message }),
    button('×', () => node.remove(), { class: 'ghost sm', 'aria-label': 'Dismiss notification' })
  );
  area.append(node);
  // In the top layer, so that a message shows above an open sheet and outlives it.
  if (area.showPopover) {
    area.popover = 'manual';
    if (area.matches(':popover-open')) area.hidePopover();
    area.showPopover();
  }
  if (ms > 0) setTimeout(() => node.remove(), ms);
}

export function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

/// The saved choice: 'system', 'dark' or 'light'.
export function themeChoice() {
  try { const v = localStorage.getItem('bb-theme'); return v === 'dark' || v === 'light' ? v : 'system'; } catch (_) { return 'system'; }
}

export function setTheme(theme) {
  try {
    if (theme === 'system') localStorage.removeItem('bb-theme');
    else localStorage.setItem('bb-theme', theme);
  } catch (_) { /* storage disabled */ }
  const dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = theme === 'system' ? (dark ? 'dark' : 'light') : theme;
}

/// Command sign on macOS, Ctrl K everywhere else.
export function shortcutLabel() {
  const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || '';
  return /mac|iphone|ipad|ipod/i.test(platform) ? '⌘K' : 'Ctrl K';
}

export function themeToggle(onChange) {
  const label = () => currentTheme() === 'dark' ? 'Light theme' : 'Dark theme';
  const btn = button(label(), () => {
    setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
    btn.textContent = label();
    btn.setAttribute('aria-label', label());
    if (onChange) onChange(currentTheme());
  }, { 'aria-label': label() });
  return btn;
}

export function dialog({ title, body, actions = [], onClose }) {
  const root = document.getElementById('overlay-root');
  const opener = document.activeElement;
  const d = el('dialog', { class: 'modal', 'aria-label': title },
    el('div', { class: 'dialog-head' },
      el('h2', { class: 'dialog-title', text: title }),
      button('Close', () => d.close(), { class: 'ghost sm', 'aria-label': 'Close dialog' })
    ),
    el('div', { class: 'dialog-body' }, body),
    el('div', { class: 'dialog-foot' }, ...actions)
  );
  d.addEventListener('close', () => {
    d.remove();
    if (opener && document.contains(opener)) opener.focus();
    if (onClose) onClose();
  });
  root.append(d);
  d.showModal();
  return d;
}

let activePanelClose = null;

export function sidePanel({ title, body, onClose }) {
  const root = document.getElementById('overlay-root');
  const opener = document.activeElement;
  if (activePanelClose) activePanelClose(false);
  let panel;
  const close = (restoreFocus = true) => {
    if (activePanelClose !== close) return;
    activePanelClose = null;
    panel.remove();
    document.removeEventListener('keydown', onKey);
    if (restoreFocus && opener && document.contains(opener)) opener.focus();
    if (onClose) onClose();
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  panel = el('aside', { class: 'side-panel', role: 'dialog', 'aria-modal': 'false', 'aria-label': title },
    el('div', { class: 'panel-head' },
      el('h2', { class: 'panel-title', text: title }),
      button('Close', close, { class: 'ghost sm', 'aria-label': 'Close side panel' })
    ),
    el('div', { class: 'panel-body' }, body)
  );
  activePanelClose = close;
  document.addEventListener('keydown', onKey);
  root.append(panel);
  panel.querySelector('.panel-head button').focus();
  return panel;
}

// Ctrl+K / Cmd+K jump-to box. Filter, arrow keys, Enter and Escape.
export function jumpTo(items, onPick) {
  const root = document.getElementById('overlay-root');
  let matches = items;
  let active = 0;
  const input = el('input', { class: 'jump-input', type: 'search', placeholder: 'Jump to a section or table…', 'aria-label': 'Jump to', autocomplete: 'off' });
  const list = el('div', { class: 'jump-list', role: 'listbox', 'aria-label': 'Jump targets' });
  const d = el('dialog', { class: 'modal', 'aria-label': 'Jump to' }, input, list);
  const render = () => {
    list.replaceChildren();
    matches.forEach((item, i) => {
      const row = el('button', {
        type: 'button', class: 'jump-item', role: 'option',
        'aria-selected': i === active ? 'true' : 'false',
        onClick: () => { d.close(); onPick(item); }
      },
        el('span', { text: item.label }),
        el('span', { class: 'jump-kind', text: item.kind })
      );
      list.append(row);
    });
    if (matches.length === 0) list.append(el('div', { class: 'state-block', text: 'No matching place. Try a section name or a table name.' }));
  };
  const move = (delta) => {
    if (matches.length === 0) return;
    active = (active + delta + matches.length) % matches.length;
    render();
    const row = list.children[active];
    if (row) row.scrollIntoView({ block: 'nearest' });
  };
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    matches = q ? items.filter(i => `${i.label} ${i.kind}`.toLowerCase().includes(q)) : items;
    active = 0;
    render();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Enter' && matches[active]) { e.preventDefault(); d.close(); onPick(matches[active]); }
  });
  d.addEventListener('close', () => d.remove());
  root.append(d);
  render();
  d.showModal();
  input.focus();
  return d;
}

// ---- overlays -------------------------------------------------------------

const overlayRoot = () => document.getElementById('overlay-root');

export function iconButton(name, label, onClick, props = {}) {
  const extra = props.class ? ` ${props.class}` : '';
  return el('button', { type: 'button', title: label, 'aria-label': label, ...props, class: `icon-btn${extra}`, onClick }, icon(name));
}

let openFloat = null;
export function closeFloat() { if (openFloat) openFloat(); }
document.addEventListener('bb:close-float', closeFloat);

/// A floating box next to an element or at a point. Closes on Escape or a click outside.
export function popover(anchor, content, { label = 'Options', cls = 'popover', onClose } = {}) {
  closeFloat();
  const opener = document.activeElement;
  const box = el('div', { class: cls, role: 'dialog', 'aria-label': label }, content);
  const host = (anchor instanceof Element && anchor.closest('dialog')) || overlayRoot();
  host.append(box);
  const rect = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  const width = box.offsetWidth;
  const height = box.offsetHeight;
  const left = rect.left + width > innerWidth - 8 ? Math.max(8, rect.right - width) : rect.left;
  const top = rect.bottom + height + 4 > innerHeight - 8 ? Math.max(8, Math.min(rect.top - height - 4, innerHeight - height - 8)) : rect.bottom + 4;
  box.style.left = `${Math.max(8, left)}px`;
  box.style.top = `${top}px`;
  const down = (e) => { if (e.target.closest?.('.picker-pop')) return; if (!box.contains(e.target) && !(anchor instanceof Element && anchor.contains(e.target))) close(false); };
  const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); } };
  function close(refocus) {
    if (openFloat !== close) return;
    openFloat = null;
    box.remove();
    document.removeEventListener('pointerdown', down, true);
    document.removeEventListener('keydown', key, true);
    if (refocus !== false && opener && document.contains(opener)) opener.focus();
    if (onClose) onClose();
  }
  openFloat = close;
  document.addEventListener('pointerdown', down, true);
  document.addEventListener('keydown', key, true);
  return { box, close };
}

/// A menu. Items: { label, run, icon, danger, disabled, checked, hint } or '-' or { heading }.
export function menu(anchor, items, { label = 'Menu' } = {}) {
  const list = el('div', { class: 'menu-list', role: 'menu' });
  const float = popover(anchor, list, { label, cls: 'popover menu' });
  for (const item of items.filter(Boolean)) {
    if (item === '-') { list.append(el('div', { class: 'menu-sep', role: 'separator' })); continue; }
    if (item.heading) { list.append(el('div', { class: 'menu-heading', text: item.heading })); continue; }
    list.append(el('button', {
      type: 'button', role: item.checked === undefined ? 'menuitem' : 'menuitemradio',
      'aria-checked': item.checked === undefined ? null : String(!!item.checked),
      class: `menu-item${item.danger ? ' danger' : ''}`, disabled: item.disabled ? true : null,
      onClick: () => {
        const back = anchor instanceof Element && document.contains(anchor) ? anchor : null;
        float.close(false);
        back?.focus();
        item.run();
      }
    }, item.icon ? icon(item.icon) : null, el('span', { class: 'menu-text', text: item.label }),
      item.hint ? el('span', { class: 'menu-hint', text: item.hint }) : null,
      item.checked ? el('span', { class: 'menu-hint', text: '\u2713' }) : null));
  }
  float.box.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const all = [...list.querySelectorAll('button:not(:disabled)')];
    const next = (all.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length;
    all[next].focus();
  });
  list.querySelector('button:not(:disabled)')?.focus();
  // The box was placed while empty; place it again with its real size.
  const rect = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  const w = float.box.offsetWidth;
  const h = float.box.offsetHeight;
  float.box.style.left = `${Math.max(8, rect.left + w > innerWidth - 8 ? rect.right - w : rect.left)}px`;
  float.box.style.top = `${rect.bottom + h + 4 > innerHeight - 8 ? Math.max(8, Math.min(rect.top - h - 4, innerHeight - h - 8)) : rect.bottom + 4}px`;
  return float;
}

/// A sheet from the right with a fixed header and footer. Sheets stack. `dirty()` asks before
/// throwing edits away; `onSave` runs on Ctrl+Enter and on the primary button.
export function sheet({ title, body, width = 672, saveLabel = 'Save', onSave, dirty, footerStart, onClose }) {
  closeFloat();
  const opener = document.activeElement;
  const d = el('dialog', { class: 'sheet', 'aria-label': title });
  d.style.width = `min(${width}px, 100vw)`;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    closeFloat();
    d.close();
    d.remove();
    if (opener && document.contains(opener)) opener.focus();
    if (onClose) onClose();
  };
  const ask = async () => {
    if (dirty && dirty()) {
      const ok = await confirmDialog({ title: 'Unsaved changes', text: 'You have unsaved changes. Are you sure you want to discard them?', cancelLabel: 'Keep editing', confirmLabel: 'Discard changes', danger: true });
      if (!ok) return;
    }
    close();
  };
  let saving = false;
  const save = onSave ? button(saveLabel, async () => {
    if (saving) return;
    saving = true;
    save.disabled = true;
    try { if (await onSave() !== false) close(); }
    catch (err) { toast(err.message || 'The request failed.', 'error', 9000); }
    finally { saving = false; save.disabled = false; }
  }, { class: 'primary' }) : null;
  if (save) save.append(el('span', { class: 'kbd', text: 'Ctrl \u21b5' }));
  d.append(
    el('div', { class: 'sheet-head' }, iconButton('x', 'Close', ask), el('h2', { class: 'panel-title', text: title })),
    el('div', { class: 'sheet-body' }, body),
    el('div', { class: 'sheet-foot' }, el('div', { class: 'sheet-foot-start' }, footerStart || null), button('Cancel', ask), save)
  );
  d.addEventListener('cancel', (e) => { e.preventDefault(); ask(); });
  d.addEventListener('keydown', (e) => {
    if (save && (e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); save.click(); }
  });
  overlayRoot().append(d);
  d.showModal();
  d.querySelector('.sheet-body input:not([type=checkbox]):not(:disabled), .sheet-body textarea, .sheet-body .picker-btn:not(:disabled)')?.focus();
  return { element: d, close };
}

/// A centred confirmation. Resolves false, true, or { checked } when `checkbox` is given.
export function confirmDialog({ title, text, checkbox, cancelLabel = 'Cancel', confirmLabel = 'Confirm', danger = false }) {
  closeFloat();
  const opener = document.activeElement;
  return new Promise((resolve) => {
    let result = false;
    const box = checkbox ? el('input', { type: 'checkbox' }) : null;
    const d = el('dialog', { class: 'modal confirm', 'aria-label': title });
    const cancel = button(cancelLabel, () => d.close(), { class: 'wide' });
    d.append(
      el('div', { class: 'dialog-head' }, el('h2', { class: 'dialog-title', text: title })),
      el('div', { class: 'dialog-body' }, el('p', { text }),
        checkbox ? el('label', { class: 'check' }, box, el('span', {}, el('b', { text: checkbox.label }), el('span', { class: 'field-hint', text: checkbox.hint || '' }))) : null),
      el('div', { class: 'dialog-foot' }, cancel,
        button(confirmLabel, () => { result = checkbox ? { checked: box.checked } : true; d.close(); }, { class: `wide ${danger ? 'danger-solid' : 'primary'}` }))
    );
    d.addEventListener('close', () => {
      d.remove();
      if (opener && document.contains(opener)) opener.focus();
      resolve(result);
    });
    overlayRoot().append(d);
    d.showModal();
    cancel.focus();
  });
}

/// Ask before a CSV file is written; resolves null when cancelled, else whether to prefix
/// cells that look like spreadsheet formulas. Copying never uses this.
export async function exportCsvChoice() {
  const answer = await confirmDialog({
    title: 'Export as CSV',
    text: 'Choose how cells that look like spreadsheet formulas are written.',
    checkbox: { label: "Prefix cells starting with = + - @ or tab with '", hint: "Stops spreadsheet viewers from running those cells as formulas." },
    confirmLabel: 'Export'
  });
  if (!answer) return null;
  return answer.checked === true;
}

export function emptyState(title, text, ...actions) {
  return el('div', { class: 'empty' }, el('div', { class: 'state-title', text: title }),
    text ? el('div', { class: 'state-body', text }) : null,
    actions.length ? el('div', { class: 'row' }, ...actions) : null);
}

export function skeleton(rows = 6) {
  const box = el('div', { class: 'skeleton', 'aria-busy': 'true', 'aria-label': 'Loading' });
  for (let i = 0; i < rows; i++) {
    const bar = el('div', { class: 'skeleton-bar' });
    bar.style.width = `${45 + ((i * 23) % 45)}%`;
    box.append(bar);
  }
  return box;
}

/// Load a screen's own stylesheet once.
export function useStyle(href) {
  if (document.querySelector(`link[href="${href}"]`)) return;
  document.head.append(el('link', { rel: 'stylesheet', href }));
}

export async function copyText(text, what = 'Copied') {
  try { await navigator.clipboard.writeText(text); toast(what, 'ok', 2500); }
  catch (_) { toast('The browser did not allow copying.', 'error'); }
}

export function download(name, type, text) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
