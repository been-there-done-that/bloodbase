// The search dialog (Ctrl+K): commands and pages, plus tables and policies found by the server.
import { api, qs } from './api.js';
import { el, icon } from './ui.js';
import { allPages } from './menu.js';

const enc = encodeURIComponent;

export function openSearch(frame, initial = '') {
  if (document.querySelector('dialog.search')) return;
  const commands = [
    { group: 'Shortcuts', label: 'Show all keyboard shortcuts', hint: 'Shift ?', icon: 'help', run: () => frame.shortcuts() },
    { group: 'Queries', label: 'Run SQL', icon: 'sql', run: () => frame.go('sql') },
    { group: 'Queries', label: 'Search Database Tables...', icon: 'editor', keep: true, run: () => setScope('tables') },
    { group: 'Queries', label: 'Search RLS Policies...', icon: 'shield', keep: true, run: () => setScope('policies') },
    { group: 'Actions', label: 'Connect to your project', hint: 'O then C', icon: 'plug', run: () => frame.connect() },
    { group: 'Actions', label: 'Copy API URL', icon: 'link', run: () => frame.copyUrl() },
    { group: 'Table Editor', label: 'Create new table', icon: 'plus', run: () => frame.go('editor', { new: '1' }) },
    { group: 'Table Editor', label: 'View your tables', icon: 'editor', run: () => frame.go('editor') },
    ...allPages().map((p) => ({ group: 'Navigate', label: `Go to ${p.name}`, icon: p.section, run: () => frame.go(p.path) }))
  ];
  let scope = '';
  let found = { tables: [], policies: [] };
  let matches = [];
  let active = 0;
  let timer = 0;
  let seq = 0;
  const input = el('input', { class: 'search-input', type: 'search', placeholder: 'Run a command or search...', 'aria-label': 'Run a command or search', autocomplete: 'off', role: 'combobox', 'aria-expanded': 'true' });
  const list = el('div', { class: 'search-list', role: 'listbox', 'aria-label': 'Results' });
  const d = el('dialog', { class: 'modal search', 'aria-label': 'Search' }, input, list);

  function pick(item) {
    if (!item.keep) d.close();
    item.run();
  }
  function setScope(next) {
    scope = next;
    input.value = '';
    input.placeholder = next === 'tables' ? 'Search tables...' : 'Search policies...';
    refresh();
    input.focus();
  }
  function collect() {
    const q = input.value.trim().toLowerCase();
    const data = [];
    if (scope || q) {
      if (scope !== 'policies') for (const t of found.tables) {
        data.push({ group: 'Tables', label: `${t.schema}.${t.name}`, icon: t.kind === 'v' || t.kind === 'm' ? 'view' : 'editor',
          hint: `${t.policies} ${t.policies === 1 ? 'policy' : 'policies'} · RLS ${t.rls ? 'enabled' : 'disabled'}`,
          run: () => frame.go(`editor/${enc(t.schema)}/${enc(t.name)}`) });
      }
      if (scope !== 'tables') for (const p of found.policies) {
        data.push({ group: 'Policies', label: p.name, icon: 'shield', hint: `${p.command} on ${p.schema}.${p.table}`,
          run: () => frame.go('database/policies', { schema: p.schema, search: p.table }) });
      }
    }
    const own = scope ? [] : commands.filter((c) => !q || `${c.label} ${c.group}`.toLowerCase().includes(q));
    return [...data, ...own];
  }
  function render() {
    matches = collect();
    if (active >= matches.length) active = 0;
    list.replaceChildren();
    let group = '';
    matches.forEach((item, i) => {
      if (item.group !== group) { group = item.group; list.append(el('div', { class: 'search-group', text: group })); }
      list.append(el('button', { type: 'button', class: 'search-item', role: 'option', 'aria-selected': String(i === active), tabindex: '-1', onClick: () => pick(item) },
        icon(item.icon || 'arrow'), el('span', { class: 'truncate', text: item.label }),
        item.hint ? el('span', { class: 'search-hint', text: item.hint }) : null));
    });
    if (!matches.length) list.append(el('div', { class: 'empty' }, el('div', { class: 'state-body', text: 'No results found.' })));
  }
  function refresh() {
    active = 0;
    render();
    clearTimeout(timer);
    const q = input.value.trim();
    if (!q && !scope) return;
    const mine = ++seq;
    timer = setTimeout(async () => {
      try {
        const data = await api(`/api/search${qs({ q })}`);
        if (mine === seq) { found = data; render(); }
      } catch (_) { /* commands still work without the server's matches */ }
    }, 150);
  }
  input.addEventListener('input', refresh);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!matches.length) return;
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
      render();
      list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && matches[active]) { e.preventDefault(); pick(matches[active]); }
  });
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
  d.addEventListener('close', () => { clearTimeout(timer); d.remove(); });
  document.getElementById('overlay-root').append(d);
  input.value = initial;
  render();
  d.showModal();
  input.focus();
}
