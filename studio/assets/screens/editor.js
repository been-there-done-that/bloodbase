// The Table Editor: the table list in the secondary menu, tabs with preview tabs, and one table.
import { el, button, icon, iconButton, menu, popover, toast, emptyState, skeleton, copyText, select } from '../ui.js';
import { loadTables, loadMeta, loadDefinition, isView } from './editor/common.js';
import { tableView } from './editor/view.js';
import { tableSheet, duplicateSheet, dropTable } from './editor/forms.js';
import { exportTable, exportCsvChoice } from './editor/csv.js';

const TABS = 'bb-tabs';
const RECENT = 'bb-recent';
const read = (store, key) => { try { return JSON.parse(store.getItem(key)) || []; } catch (_) { return []; } };
const write = (store, key, value) => { try { store.setItem(key, JSON.stringify(value)); } catch (_) { /* storage disabled */ } };

let schemaChoice = 'public';

export default {
  id: 'editor',
  css: '/assets/screens/editor.css',
  side: true,
  mount(ctx) {
    let tabs = read(sessionStorage, TABS);
    let active = null;
    let view = null;
    let tables = [];
    let listSeq = 0;
    let order = 'name';
    const kinds = new Set(['tables', 'views']);

    // ---- secondary menu ----
    const schemaSelect = select([], { label: 'schema', 'aria-label': 'Schema' });
    const newBtn = button('New table', () => createTable(), { icon: 'plus' });
    const search = el('input', { class: 'input', type: 'search', placeholder: 'Search tables...', 'aria-label': 'Search tables' });
    const sortBtn = iconButton('sort', 'Sort tables', () => menu(sortBtn, [['name', 'Sort by name'], ['rows', 'Sort by row estimate']].map(([v, label]) => ({ label, checked: order === v, run: () => { order = v; renderList(); } }))));
    const filterBtn = iconButton('filter', 'Filter table types', () => menu(filterBtn, ['tables', 'views'].map((k) => ({ label: k === 'tables' ? 'Tables' : 'Views', checked: kinds.has(k), run: () => { if (!kinds.delete(k)) kinds.add(k); renderList(); } }))));
    const list = el('div', { class: 'table-list', role: 'list' });
    ctx.side.append(el('div', { class: 'ed-side' }, el('label', { class: 'schema-pick' }, schemaSelect), newBtn,
      el('div', { class: 'row nowrap' }, search, sortBtn, filterBtn)), list);
    schemaSelect.addEventListener('change', () => { schemaChoice = schemaSelect.value; search.value = ''; loadList(); if (!active) show(); });
    search.addEventListener('input', () => renderList());
    search.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('button')?.focus(); } });
    list.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const items = [...list.querySelectorAll('.table-open')];
      const at = items.indexOf(document.activeElement);
      items[Math.max(0, Math.min(items.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus();
    });

    // ---- main area ----
    const collapse = iconButton('panel', 'Collapse sidebar', () => {
      const shell = ctx.main.closest('.shell');
      const hidden = shell.classList.toggle('side-collapsed');
      collapse.title = hidden ? 'Expand sidebar' : 'Collapse sidebar';
      collapse.setAttribute('aria-label', collapse.title);
      collapse.setAttribute('aria-expanded', String(!hidden));
    }, { class: 'wide-only', 'aria-expanded': 'true' });
    const listBtn = button('Tables', () => ctx.main.closest('.shell').classList.add('nav-side'), { class: 'sm narrow-only' });
    const strip = el('div', { class: 'tab-strip', role: 'tablist' });
    const body = el('div', { class: 'ed-body' });
    ctx.main.append(el('div', { class: 'editor' }, el('div', { class: 'tab-bar' }, collapse, listBtn, strip), body));

    async function loadList() {
      const seq = ++listSeq;
      if (!tables.length) list.replaceChildren(skeleton(8));
      try {
        const data = await loadTables(schemaChoice);
        if (seq !== listSeq) return;
        if (!data.schemas.includes(schemaChoice) && data.schemas.length) { schemaChoice = data.schemas[0]; return loadList(); }
        schemaSelect.setOptions(data.schemas.map((s) => ({ value: s, label: s })));
        schemaSelect.value = schemaChoice;
        tables = data.tables;
        renderList();
      } catch (err) {
        if (seq !== listSeq) return;
        list.replaceChildren(emptyState('Tables could not be listed', err.message, button('Try again', () => loadList(), { class: 'sm' })));
      }
    }

    function renderList() {
      const q = search.value.trim().toLowerCase();
      const shown = tables.filter((t) => t.name.toLowerCase().includes(q) && kinds.has(isView(t.kind) ? 'views' : 'tables'));
      if (order === 'rows') shown.sort((a, b) => b.estimate - a.estimate);
      const exposed = ctx.meta.exposed_schemas.includes(schemaChoice);
      list.replaceChildren(...shown.slice(0, 500).map((t) => {
        const selected = active?.schema === schemaChoice && active?.name === t.name;
        const more = iconButton('dots', `More options for ${t.name}`, () => tableMenu(more, schemaChoice, t), { class: 'table-more' });
        const view_ = isView(t.kind);
        const table = t.kind === 'r' || t.kind === 'p';
        const unrestricted = table && !t.rls;
        const marker = unrestricted
          ? el('span', { class: 'badge danger tiny', text: 'UNRESTRICTED', title: 'Row-level security is off' })
          : exposed ? el('span', { class: 'faint table-globe', title: view_ ? 'View exposed via Data API' : 'Table exposed via Data API' }, icon('globe')) : null;
        const item = el('div', { class: `table-item${selected ? ' selected' : ''}`, role: 'listitem' },
          el('button', { type: 'button', class: 'table-open', 'aria-current': selected ? 'true' : null, title: t.name, onClick: () => openTable(schemaChoice, t.name), onDblclick: () => interact() },
            icon(view_ ? 'view' : 'editor'), el('span', { class: 'truncate', text: t.name }), marker),
          more);
        item.addEventListener('contextmenu', (e) => { e.preventDefault(); tableMenu({ x: e.clientX, y: e.clientY }, schemaChoice, t); });
        return item;
      }));
      if (!shown.length) list.append(emptyState(tables.length ? 'No tables match' : 'No tables yet', tables.length ? '' : `The schema ${schemaChoice} has no tables or views.`));
      if (shown.length > 500) list.append(el('div', { class: 'field-hint pop-pad', text: `Showing 500 of ${shown.length}; search to find the others.` }));
    }

    function tableMenu(at, schema, t) {
      const view_ = isView(t.kind);
      const withMeta = (run) => () => loadMeta(schema, t.name).then(run).catch((err) => toast(err.message, 'error'));
      menu(at, [
        { label: 'Copy name', run: () => copyText(t.name) },
        { label: 'Copy table schema', run: () => loadDefinition(schema, t.name).then((d) => copyText(d.sql)).catch((err) => toast(err.message, 'error')) },
        !view_ && { label: 'Edit table', run: withMeta((meta) => tableSheet({ schema, meta, onSaved: (name) => renamed(schema, t.name, name) })) },
        !view_ && { label: 'Duplicate table', run: withMeta((meta) => duplicateSheet({ schema, meta, onSaved: (name) => { loadList(); openTable(schema, name, [], true); } })) },
        !view_ && { label: 'View policies', run: () => policies(schema, t.name) },
        '-',
        { label: 'Export data as CSV', run: withMeta(async (meta) => {
          const safe = await exportCsvChoice();
          if (safe !== null) await exportTable('csv', schema, t.name, meta, { safe });
        }) },
        { label: 'Export data as SQL', run: withMeta((meta) => exportTable('sql', schema, t.name, meta)) },
        !view_ && '-',
        !view_ && { label: 'Delete table', danger: true, run: () => dropTable(schema, t.name, () => { closeTab(schema, t.name); loadList(); }) }
      ]);
    }

    const policies = (schema, table) => ctx.go('database/policies', { schema, search: table });
    const save = () => write(sessionStorage, TABS, tabs);
    const same = (t, schema, name) => t && t.schema === schema && t.name === name;
    const address = (tab) => ctx.href(`editor/${encodeURIComponent(tab.schema)}/${encodeURIComponent(tab.name)}`) + (tab.query ? `?${tab.query}` : '');

    function openTable(schema, name, filters = [], permanent = false) {
      ctx.closeNav();
      let tab = tabs.find((t) => same(t, schema, name));
      if (!tab) tab = { schema, name, query: '', preview: !permanent, fresh: true };
      if (filters.length) tab.query = new URLSearchParams(filters.map((f) => ['filter', f])).toString();
      if (!tabs.includes(tab)) {
        const at = tabs.findIndex((t) => t.preview);
        if (at >= 0) tabs[at] = tab; else tabs.push(tab);
      }
      save();
      const next = address(tab);
      if (location.hash === next) show(); else location.hash = next;
    }
    function interact() {
      if (active?.preview) { active.preview = false; save(); renderTabs(); }
    }
    function closeTab(schema, name) {
      const at = tabs.findIndex((t) => same(t, schema, name));
      if (at < 0) return;
      tabs.splice(at, 1);
      save();
      if (same(active, schema, name)) {
        const next = tabs[at] || tabs[at - 1];
        if (next) location.hash = address(next); else ctx.go('editor');
      } else renderTabs();
    }
    function renamed(schema, old, name) {
      const tab = tabs.find((t) => same(t, schema, old));
      if (tab) { tab.name = name; tab.query = ''; save(); }
      loadList();
      if (old !== name && same(active, schema, name)) { view?.destroy(); view = null; location.hash = address(tab); } else view?.reload();
    }
    function createTable() {
      ctx.closeNav();
      tableSheet({ schema: schemaChoice, onSaved: (name) => { loadList(); openTable(schemaChoice, name, [], true); } }).catch((err) => toast(err.message, 'error'));
    }

    function renderTabs() {
      strip.replaceChildren(...tabs.map((tab) => {
        const current = tab === active;
        const node = el('div', { class: `tab${current ? ' active' : ''}${tab.preview ? ' preview' : ''}` },
          el('button', { type: 'button', role: 'tab', 'aria-selected': String(current), class: 'tab-open', title: `${tab.schema}.${tab.name}`, onClick: () => { location.hash = address(tab); }, onDblclick: () => { tab.preview = false; save(); renderTabs(); } },
            icon('editor'), el('span', { class: 'truncate', text: tab.name })),
          iconButton('x', `Close ${tab.name}`, () => closeTab(tab.schema, tab.name), { class: 'tab-close' }));
        node.addEventListener('auxclick', (e) => { if (e.button === 1) closeTab(tab.schema, tab.name); });
        return node;
      }), iconButton('plus', 'New tab', () => ctx.go('editor')));
      strip.querySelector('.tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    function recentCard() {
      const recent = read(localStorage, RECENT);
      return el('div', { class: 'page narrow' },
        el('button', { type: 'button', class: 'card create-card', onClick: () => createTable() },
          el('span', { class: 'create-icon' }, icon('editor')),
          el('span', {}, el('b', { text: 'Create a table' }), el('span', { class: 'field-hint', text: 'Design and create a new database table' }))),
        el('h2', { class: 'section-title', text: 'Recent items' }),
        recent.length ? el('div', {}, ...recent.map((r) => el('button', { type: 'button', class: 'side-item', onClick: () => openTable(r.schema, r.name, [], true) },
          icon('editor'), el('span', { class: 'truncate', text: `${r.schema}.${r.name}` }), el('span', { class: 'spacer' }), el('span', { class: 'faint', text: ago(r.at) }))))
          : el('div', { class: 'recent-box' },
            el('div', { class: 'empty recent-empty' }, icon('editor'),
              el('div', { class: 'state-title', text: 'No recent items yet' }),
              el('div', { class: 'state-body', text: 'Items will appear here as you browse through your project' }))));
    }
    const ago = (at) => {
      const s = Math.max(1, Math.round((Date.now() - at) / 1000));
      return s < 60 ? 'a few seconds ago' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
    };

    /// Show what the address names.
    function show() {
      const [schema, name] = ctx.rest;
      view?.destroy();
      view = null;
      if (!schema || !name) {
        active = null;
        renderTabs();
        body.replaceChildren(recentCard());
        renderList();
        if (ctx.query.has('new')) { ctx.replace('editor'); createTable(); }
        return;
      }
      let tab = tabs.find((t) => same(t, schema, name));
      if (!tab) {
        tab = { schema, name, preview: true, query: '' };
        const at = tabs.findIndex((t) => t.preview);
        if (at >= 0) tabs[at] = tab; else tabs.push(tab);
      }
      tab.query = ctx.query.toString();
      delete tab.fresh;
      active = tab;
      save();
      write(localStorage, RECENT, [{ schema, name, at: Date.now() }, ...read(localStorage, RECENT).filter((r) => !(r.schema === schema && r.name === name))].slice(0, 6));
      if (schema !== schemaChoice) { schemaChoice = schema; loadList(); } else renderList();
      renderTabs();
      body.replaceChildren();
      const holder = el('div', { class: 'ed-table' });
      body.append(holder);
      view = tableView(holder, schema, name, {
        meta: ctx.meta,
        query: () => ctx.query,
        setQuery(q) {
          tab.query = q.toString();
          save();
          ctx.query = q;
          history.replaceState(null, '', address(tab));
          view.update();
        },
        changed: () => loadList(),
        interact,
        openTable,
        policies,
        openSql: (sql) => ctx.go('sql', { sql })
      });
    }

    loadList();
    show();
    return {
      update() {
        // A link to the same table with another sort or filter arrives here too.
        show();
      },
      destroy() {
        view?.destroy();
        ctx.main.closest('.shell')?.classList.remove('side-collapsed');
      }
    };
  }
};
