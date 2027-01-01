// One open table: toolbar, rows or definition, selection actions and the footer.
import { api, post, qs } from '../../api.js';
import { el, button, icon, iconButton, menu, popover, sheet, sidePanel, toast, confirmDialog, emptyState, skeleton, copyText, select } from '../../ui.js';
import { loadMeta, loadDefinition, ddl, isView, primaryKey, keyJson, keyFilters, jsonObject, formatJson, toCsv, toSql, toJson, display } from './common.js';
import { createGrid } from './grid.js';
import { filterBar, sortButton, readQuery, sortParam, filterParam } from './filter.js';
import { rowSheet, fullRow } from './row.js';
import { columnSheet, dropColumn } from './forms.js';
import { importSheet, exportCsvChoice, exportRows, exportTable } from './csv.js';
import { pasteSheet } from './paste.js';

// The role the rows are read as, kept while the page is open.
const view = { role: '', user: '', userLabel: '' };

/// host: { query() -> URLSearchParams, setQuery(params), changed(), interact(), openTable(schema, table) }
export function tableView(container, schema, table, host) {
  let meta = null;
  let grid = null;
  let data = null;
  let count = null;
  let seq = 0;
  let dead = false;
  const size = () => [100, 500, 1000].includes(Number(host.query().get('size'))) ? Number(host.query().get('size')) : 100;
  const page = () => Math.max(1, Math.floor(Number(host.query().get('page'))) || 1);
  const definition = () => host.query().get('view') === 'definition';

  const toolbar = el('div', { class: 'ed-toolbar' });
  const notice = el('div');
  const content = el('div', { class: 'ed-content' });
  const footer = el('div', { class: 'ed-footer' });
  container.replaceChildren(toolbar, notice, content, footer);

  function setQuery(changes) {
    const q = new URLSearchParams(host.query());
    for (const [key, value] of Object.entries(changes)) {
      q.delete(key);
      for (const v of Array.isArray(value) ? value : [value]) if (v !== '' && v !== null) q.append(key, v);
    }
    host.interact();
    host.setQuery(q);
  }
  const applySorts = (sorts) => setQuery({ sort: sorts.map(sortParam), page: '' });
  const applyFilters = (filters) => setQuery({ filter: filters.map(filterParam), page: '' });
  const editable = () => !!meta && !view.role && !isView(meta.kind) && primaryKey(meta).length > 0;
  const insertable = () => !!meta && !view.role && !isView(meta.kind);

  function columns() {
    return meta.columns.map((c) => {
      const key = meta.foreign_keys.find((k) => k.columns.length === 1 && k.columns[0] === c.name);
      return { ...c, fk: key ? { schema: key.schema, table: key.table, column: key.ref_columns[0] } : null };
    });
  }

  async function load({ keepMeta = false } = {}) {
    const mine = ++seq;
    if (!data) content.replaceChildren(skeleton(10));
    try {
      if (!meta || !keepMeta) meta = await loadMeta(schema, table);
      if (mine !== seq || dead) return;
      renderToolbar();
      if (definition()) { await showDefinition(mine); return; }
      const { sorts, filters } = readQuery(host.query());
      const request = { schema, table, sorts, filters, limit: size(), offset: (page() - 1) * size(), role: view.role, user: view.user };
      const next = await post('/api/editor/rows', request);
      if (mine !== seq || dead) return;
      data = next;
      count = null;
      showRows();
      renderFooter();
      // The count comes after the rows, so that a big table never waits for it.
      post('/api/editor/count', request).then((c) => { if (mine === seq && !dead) { count = c; renderFooter(); } }).catch(() => {});
    } catch (err) {
      if (mine !== seq || dead) return;
      data = null;
      grid?.destroy();
      grid = null;
      if (!meta) toolbar.replaceChildren();
      const { sorts, filters } = readQuery(host.query());
      content.replaceChildren(emptyState(err.code === 'unknown_table' ? 'This table does not exist' : 'The rows could not be read', err.message,
        button('Try again', () => load()), filters.length || sorts.length ? button('Remove all filters and sorts', () => setQuery({ filter: '', sort: '', page: '' })) : null));
      footer.replaceChildren();
    }
  }

  function showRows() {
    grid?.destroy();
    const cols = columns();
    const rows = data.rows;
    grid = createGrid({
      key: `${schema}.${table}`, schema, table, columns: cols, rows, preview: data.preview, editable: editable(), selectable: !view.role,
      actions: {
        interact: host.interact,
        sort: (column, ascending) => applySorts([{ column, ascending }]),
        filterBy: (column, value) => applyFilters([...readQuery(host.query()).filters, value === null ? { column, op: 'is', value: 'null' } : { column, op: '=', value }]),
        editColumn: insertable() ? (col) => columnSheet({ schema, meta, column: meta.columns.find((c) => c.name === col.name), onSaved: reload }).catch(fail) : null,
        dropColumn: insertable() ? (col) => dropColumn(schema, table, col.name, reload) : null,
        addColumn: insertable() ? () => insertColumn() : null,
        openRow: (i) => openRow(i),
        duplicateRow: insertable() ? (i) => whole(i).then((row) => row && rowSheet({ schema, table, meta: withKeys(), mode: 'insert', row, onSaved: reload })) : null,
        deleteRows: editable() ? (list) => deleteRows(list) : null,
        full: primaryKey(meta).length ? (i) => whole(i) : null,
        fullCell: (i, c) => fullCell(i, c),
        editCell: (i, c) => grid?.editCell(i, c),
        save: (i, c, value, shown) => saveCell(i, c, value, shown),
        reference: (i, col, anchor) => showReference(rows[i], col, anchor),
        onPaste: insertable() ? (text, startColumn) => pasteSheet({ schema, table, meta, text, startColumn, onSaved: reload }) : null,
        selection: () => renderToolbar()
      }
    });
    const filters = readQuery(host.query()).filters;
    content.replaceChildren(grid.element);
    if (!rows.length) {
      const block = filters.length ? emptyState('No rows match', 'The filters applied have returned no results from this table', button('Remove all filters', () => applyFilters([])))
        : page() > 1 ? emptyState('No rows on this page', '', button('Go to the first page', () => setQuery({ page: '' })))
        : view.role ? emptyState('No rows are visible', 'Row-level security or missing grants hide every row from this role.')
        : emptyState('This table is empty', insertable() ? 'Insert a row, or drag and drop a CSV file here' : '',
          insertable() ? button('Insert row', () => insertRow(), { class: 'primary' }) : null, insertable() ? button('Import data from CSV', () => importCsv()) : null);
      block.classList.add('grid-empty');
      if (insertable()) {
        content.addEventListener('dragover', dragOver);
        content.addEventListener('drop', dropFile);
      }
      content.append(block);
    }
    renderToolbar();
  }
  const dragOver = (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); };
  const dropFile = (e) => { if (e.dataTransfer?.files[0]) { e.preventDefault(); importCsv(e.dataTransfer.files[0]); } };

  const fail = (err) => toast(err.message, 'error', 9000);
  const reload = () => { load(); host.changed(); };
  const withKeys = () => ({ ...meta, columns: columns() });

  async function whole(i) {
    if (!primaryKey(meta).length || view.role) return data.rows[i];
    try { return await fullRow(schema, table, meta, data.rows[i]); } catch (err) { fail(err); return null; }
  }
  /// Long text and JSON get a side panel instead of a small floating editor.
  async function fullCell(i, c) {
    const col = meta.columns[c];
    let value = data.rows[i][c];
    if (value !== null && value.length > 300 && primaryKey(meta).length && !view.role) {
      const row = await whole(i);
      if (row) value = row[c];
    }
    const cut = typeof value === 'string' && value.length > data.preview ? value.length : 0;
    let pretty = value ?? '';
    if ((col.kind === 'json' || col.kind === 'array') && value !== null) pretty = formatJson(pretty);
    let panel = null;
    const body = el('div', { class: 'stack' },
      cut ? el('div', { class: 'info-box', text: `Only a cut preview is available here: cut at ${cut} characters, not the whole value.` }) : null,
      el('div', { class: 'row' },
        button(cut ? `Copy value (cut at ${cut} characters)` : 'Copy value', () => copyText(value ?? 'NULL', cut ? `Copied a cut value (cut at ${cut} characters)` : 'Copied'), { class: 'sm' }),
        (editable() && !col.generated && col.identity !== 'a') ? button('Edit cell', () => {
          panel?.querySelector('.panel-head button')?.click();
          grid?.editCell(i, c, true);
        }, { class: 'sm' }) : null,
        el('span', { class: 'spacer' }), el('span', { class: 'badge mono', text: col.type })),
      el('pre', { class: 'cell-full mono', text: pretty }));
    panel = sidePanel({ title: `${col.name} · row ${i + 1}`, body });
  }
  async function openRow(i) {
    const row = await whole(i);
    if (row) rowSheet({ schema, table, meta: withKeys(), mode: 'update', row, readOnly: !editable(), onSaved: reload });
  }
  function insertRow() { if (insertable()) rowSheet({ schema, table, meta: withKeys(), mode: 'insert', onSaved: reload }); }
  function insertColumn() { if (insertable()) columnSheet({ schema, meta, onSaved: reload }).catch(fail); }
  function importCsv(file) { if (insertable()) importSheet({ schema, table, meta, file, onSaved: reload }); }

  /// `old` is the whole value the editor showed, so a change made elsewhere is noticed.
  async function saveCell(i, c, value, old) {
    const col = meta.columns[c];
    const row = data.rows[i];
    try {
      await post('/api/editor/update', {
        schema, table, columns: [col.name], values: jsonObject([[col, value]]), key: keyJson(meta, row),
        old: [{ column: col.name, value: old }]
      });
      toast('Successfully updated row', 'ok', 2500);
      load({ keepMeta: true });
      return true;
    } catch (err) {
      fail(err);
      if (err.code === 'row_changed' || err.code === 'row_gone') { load({ keepMeta: true }); return true; }
      return false;
    }
  }

  async function deleteRows(list) {
    const n = list.length;
    const ok = await confirmDialog({ title: 'Confirm to delete the selected rows', text: `Are you sure you want to delete the selected ${n} row${n > 1 ? 's' : ''}? This action cannot be undone.`, confirmLabel: 'Delete', danger: true });
    if (!ok) return;
    try {
      const out = await post('/api/editor/delete', { schema, table, keys: `[${list.map((i) => keyJson(meta, data.rows[i])).join(',')}]` });
      toast(`Deleted ${out.deleted} row${out.deleted === 1 ? '' : 's'}`, 'ok');
      reload();
    } catch (err) { fail(err); }
  }
  async function deleteAll(filters) {
    const what = filters.length ? 'every row that matches the filters' : 'every row in this table';
    const ok = await confirmDialog({ title: 'Confirm to delete all rows', text: `Are you sure you want to delete ${what}${count ? ` (${count.exact ? '' : 'about '}${count.total.toLocaleString()} rows)` : ''}? This action cannot be undone.`, confirmLabel: 'Delete', danger: true });
    if (!ok) return;
    try {
      const out = await post('/api/editor/delete', { schema, table, all: true, filters });
      toast(`Deleted ${out.deleted} rows`, 'ok');
      reload();
    } catch (err) { fail(err); }
  }

  async function showReference(row, col, anchor) {
    const value = row[meta.columns.findIndex((c) => c.name === col.name)];
    const box = el('div', { class: 'ref-box' }, skeleton(2));
    const float = popover(anchor, box, { label: 'Referencing record' });
    try {
      const other = await loadMeta(col.fk.schema, col.fk.table);
      const found = await post('/api/editor/rows', { schema: col.fk.schema, table: col.fk.table, limit: 1, filters: [{ column: col.fk.column, op: '=', value }], role: view.role, user: view.user });
      const target = found.rows[0] || null;
      box.replaceChildren(el('div', { class: 'field-hint', text: `Referencing record from ${col.fk.schema}.${col.fk.table}:` }),
        target ? el('div', { class: 'preview-wrap' }, el('table', { class: 'preview' },
          el('thead', {}, el('tr', {}, ...other.columns.map((c) => el('th', { text: c.name })))),
          el('tbody', {}, el('tr', {}, ...other.columns.map((c, i) => el('td', { text: display(target[i], c).slice(0, 60) }))))))
          : el('div', { text: 'No such record is visible.' }),
        el('div', { class: 'row' },
          target ? button('Open row', () => {
            float.close();
            sidePanel({ title: `${col.fk.schema}.${col.fk.table}`, body: el('div', { class: 'stack' },
              ...other.columns.map((c, i) => el('div', { class: 'log-field' },
                el('span', { class: 'field-label', text: c.name }),
                el('pre', { class: 'log-value', text: display(target[i], c) }))),
              button('Open in table', () => host.openTable(col.fk.schema, col.fk.table, [filterParam({ column: col.fk.column, op: '=', value })]), { class: 'sm primary' })) });
          }, { class: 'sm' }) : null,
          button('Open table', () => { float.close(); host.openTable(col.fk.schema, col.fk.table, [filterParam({ column: col.fk.column, op: '=', value })]); }, { class: 'sm' })));
    } catch (err) { box.replaceChildren(el('div', { class: 'error-box', text: err.message })); }
  }

  function rlsButton() {
    if (meta.kind !== 'r' && meta.kind !== 'p') return null;
    const policies = () => host.policies(schema, table);
    if (meta.rls) {
      const label = meta.policies === 0 ? 'Add RLS policy' : `${meta.policies} RLS polic${meta.policies === 1 ? 'y' : 'ies'}`;
      const b = button(label, policies, { class: 'sm' });
      b.prepend(icon(meta.policies === 0 ? 'plus' : 'shield'));
      return b;
    }
    const b = button('RLS disabled', () => popover(b, el('div', { class: 'stack pop-pad rls-pop' },
      el('b', { text: 'Row Level Security (RLS)' }),
      el('p', { text: 'You can restrict and control who can read, write and update data in this table using Row Level Security.' }),
      el('p', { text: 'With RLS enabled, anonymous users will not be able to read/write data in the table.' }),
      button('Enable RLS for this table', async () => {
        try { await ddl({ op: 'update_table', schema, table, rls: true }); toast('Row Level Security is on', 'ok'); reload(); }
        catch (err) { fail(err); }
      }, { class: 'primary sm' })), { label: 'Row Level Security' }), { class: 'sm danger' });
    b.prepend(icon('shield'));
    return b;
  }

  function roleButton() {
    const names = { '': 'postgres', anon: 'anon', authenticated: view.userLabel || 'authenticated' };
    const b = button(`Role ${names[view.role]}`, () => {
      const users = el('div', { class: 'stack' });
      const search = el('input', { class: 'input', type: 'text', placeholder: 'Email, phone, or ID', 'aria-label': 'Find a user' });
      const found = el('div', { class: 'menu-list' });
      let timer = 0;
      const find = () => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          try {
            const out = await api(`/api/editor/users${qs({ q: search.value })}`);
            found.replaceChildren(...out.users.map((u) => button(u.email || u.phone || u.id, () => pick('authenticated', u.id, u.email || u.id), { class: 'ghost sm' })));
            if (!out.users.length) found.replaceChildren(el('div', { class: 'field-hint', text: 'No user matches.' }));
          } catch (err) { found.replaceChildren(el('div', { class: 'field-hint', text: `Users cannot be listed: ${err.message}` })); }
        }, 200);
      };
      search.addEventListener('input', find);
      const option = (role, label, hint) => el('button', { type: 'button', class: 'menu-item tall', role: 'menuitemradio', 'aria-checked': String(view.role === role), onClick: () => {
        if (role !== 'authenticated') { pick(role, '', ''); return; }
        view.role = role;
        view.user = '';
        view.userLabel = '';
        users.hidden = false;
        load({ keepMeta: true });
        find();
      } }, el('span', { class: 'menu-text' }, el('div', { text: label }), el('div', { class: 'field-hint', text: hint })), view.role === role ? el('span', { text: '✓' }) : null);
      users.append(el('div', { class: 'field-label', text: 'User' }), search, found);
      users.hidden = view.role !== 'authenticated';
      popover(b, el('div', { class: 'stack role-pop' },
        option('', 'Postgres - Superuser', 'Bypasses RLS and can return all rows'),
        option('anon', 'Anonymous - Not logged in', 'Rows are read as the anon role, read only'),
        option('authenticated', 'Authenticated - Logged-in user', 'Rows are read as a signed-in user, read only'), users), { label: 'Role' });
      if (view.role === 'authenticated') find();
    }, { class: `sm${view.role ? ' on' : ''}` });
    b.prepend(icon('user'));
    return b;
  }
  function pick(role, user, label) {
    view.role = role;
    view.user = user;
    view.userLabel = label;
    document.querySelector('.role-pop')?.closest('.popover')?.remove();
    setQuery({ page: '' });
  }

  function renderToolbar() {
    if (!meta) return;
    const { sorts, filters } = readQuery(host.query());
    const selected = grid?.selected;
    notice.replaceChildren();
    if (view.role) notice.append(el('div', { class: 'ed-notice', text: `Reading as ${view.role}${view.userLabel ? ` (${view.userLabel})` : ''}: read only.` }));
    else if (!definition() && !isView(meta.kind) && !primaryKey(meta).length) notice.append(el('div', { class: 'ed-notice', text: 'This table has no primary key, so its rows cannot be changed or deleted here. New rows can be inserted.' }));
    else if (!definition() && isView(meta.kind)) notice.append(el('div', { class: 'ed-notice', text: 'This is a view: it is read only here.' }));

    if (definition()) { toolbar.replaceChildren(el('b', { class: 'truncate', text: `SQL Definition of ${table} (Read only)` })); return; }

    if (selected?.size && data) {
      const rows = () => [...selected].sort((a, b) => a - b).map((i) => data.rows[i]);
      const cutHint = () => {
        const cut = rows().flat().some((v) => typeof v === 'string' && v.length > data.preview);
        return cut ? `cut at ${data.preview + 1} characters` : '';
      };
      const formats = (run) => (e) => {
        const hint = cutHint();
        menu(e.currentTarget, ['csv', 'sql', 'json'].map((f) => ({ label: `As ${f.toUpperCase()}`, hint, run: () => run(f) })));
      };
      const copy = { csv: () => toCsv(meta.columns, rows()), sql: () => toSql(schema, table, meta.columns, rows()), json: () => toJson(meta.columns, rows()) };
      toolbar.replaceChildren(...[
        iconButton('x', 'Clear selection', () => grid.clearSelection()),
        el('span', { class: 'nowrap', text: `${selected.size} row${selected.size > 1 ? 's' : ''} selected` }),
        button('Copy', formats((f) => copyText(copy[f](), cutHint() ? 'Copied a cut value, not the whole row' : 'Copied')), { class: 'sm' }),
        button('Export', formats(async (f) => {
          const safe = f === 'csv' ? await exportCsvChoice() : false;
          if (f === 'csv' && safe === null) return;
          exportRows(f, schema, table, meta.columns, rows(), { safe });
        }), { class: 'sm' }),
        editable() && selected.size === data.rows.length ? button('Delete all matching rows', () => deleteAll(filters), { class: 'sm' }) : null,
        el('span', { class: 'spacer' }),
        editable() ? button(`Delete ${selected.size} row${selected.size > 1 ? 's' : ''}`, () => deleteRows([...selected]), { class: 'sm danger-solid' }) : null].filter(Boolean));
      return;
    }

    const insert = insertable() ? button('Insert', () => menu(insert, [
      { label: 'Insert row', hint: 'I then R', run: insertRow },
      { label: 'Insert column', hint: 'I then C', run: insertColumn },
      { label: 'Import data from CSV', hint: 'I then U', run: () => importCsv() }
    ]), { class: 'sm primary' }) : null;
    insert?.append(icon('down'));
    const more = iconButton('dots', 'More table actions', () => menu(more, [
      { label: 'Copy table schema', run: () => loadDefinition(schema, table).then((d) => copyText(d.sql)).catch(fail) },
      filters.length ? { heading: `Export ${filters.length} filtered ${filters.length === 1 ? 'row condition' : 'row conditions'}` } : null,
      { label: 'Export as CSV', run: async () => {
        const safe = await exportCsvChoice();
        if (safe !== null) await exportTable('csv', schema, table, meta, { filters, sorts, role: view.role, user: view.user, safe });
      } },
      { label: 'Export as JSON', run: () => exportTable('json', schema, table, meta, { filters, sorts, role: view.role, user: view.user }) },
      { label: 'Export as SQL', run: () => exportTable('sql', schema, table, meta, { filters, sorts, role: view.role, user: view.user }) },
      { label: 'View API docs', run: () => apiDocs() }
    ]));
    // Keep the filter box and its focus when only the buttons around it change.
    const key = JSON.stringify([filters, meta.columns.map((c) => c.name)]);
    let bar = toolbar.querySelector('.filter-bar');
    if (!bar || bar.dataset.key !== key) {
      const refocus = bar?.contains(document.activeElement);
      bar = filterBar(meta.columns, filters, applyFilters);
      bar.dataset.key = key;
      if (refocus) queueMicrotask(() => bar.querySelector('input').focus());
    }
    toolbar.replaceChildren(bar, el('div', { class: 'ed-actions' },
      sortButton(meta.columns, sorts, applySorts), rlsButton(), roleButton(), more,
      iconButton('refresh', 'Refresh table data', () => load()), insert));
  }

  function apiDocs() {
    const url = `${host.meta.public_url || location.origin}/rest/v1/${encodeURIComponent(table)}`;
    const headers = `  -H 'apikey: <your publishable key>'${host.meta.exposed_schemas[0] === schema ? '' : ` \\\n  -H 'Accept-Profile: ${schema}'`}`;
    const key = primaryKey(meta)[0]?.name || meta.columns[0].name;
    const example = [['Read rows', `curl '${url}?select=*' \\\n${headers}`], ['Filtering', `curl '${url}?${encodeURIComponent(key)}=eq.1' \\\n${headers}`],
      ['Insert rows', `curl -X POST '${url}' \\\n${headers} \\\n  -H 'Content-Type: application/json' -d '{ }'`], ['Update rows', `curl -X PATCH '${url}?${encodeURIComponent(key)}=eq.1' \\\n${headers} \\\n  -H 'Content-Type: application/json' -d '{ }'`],
      ['Delete rows', `curl -X DELETE '${url}?${encodeURIComponent(key)}=eq.1' \\\n${headers}`]];
    sheet({ title: `API Docs: ${table}`, width: 760, body: el('div', { class: 'stack' },
      host.meta.exposed_schemas.includes(schema) ? null : el('div', { class: 'info-box', text: `The schema ${schema} is not exposed through the REST API.` }),
      el('div', { class: 'preview-wrap' }, el('table', { class: 'preview' }, el('thead', {}, el('tr', {}, ...['Name', 'Format', 'Description'].map((t) => el('th', { text: t })))),
        el('tbody', {}, ...meta.columns.map((c) => el('tr', {}, el('td', { text: c.name }), el('td', { text: c.type }), el('td', { text: c.comment || '' })))))),
      ...example.map(([title, code]) => el('div', { class: 'code-block' }, el('div', { class: 'row between' }, el('b', { text: title }), button('Copy', () => copyText(code), { class: 'sm' })), el('pre', { class: 'mono', text: code })))) });
  }

  async function showDefinition(mine) {
    grid?.destroy();
    grid = null;
    const out = await loadDefinition(schema, table);
    if (mine !== seq || dead) return;
    const words = /\b(create|table|view|materialized|as|select|from|where|join|left|on|and|or|not|null|default|constraint|primary|key|foreign|references|unique|check|index|using|alter|enable|row|level|security|generated|always|by|identity|stored|order|group|limit)\b/gi;
    const pre = el('pre', { class: 'definition mono' });
    let at = 0;
    for (const m of out.sql.matchAll(/'(?:[^']|'')*'|"(?:[^"]|"")*"|\b\w+\b/g)) {
      const t = m[0];
      const cls = t[0] === "'" ? 'tok-str' : words.test(t) && t[0] !== '"' ? 'tok-key' : '';
      words.lastIndex = 0;
      if (!cls) continue;
      pre.append(out.sql.slice(at, m.index), el('span', { class: cls, text: t }));
      at = m.index + t.length;
    }
    pre.append(out.sql.slice(at));
    content.replaceChildren(el('div', { class: 'definition-wrap' },
      el('div', { class: 'row definition-actions' }, button('Copy', () => copyText(out.sql), { class: 'sm' }), button('Open in SQL Editor', () => host.openSql(out.sql), { class: 'sm' })), pre));
    renderFooter();
  }

  function renderFooter() {
    const current = definition();
    const tab = (label, value) => button(label, () => setQuery({ view: value }), { class: 'seg', 'aria-selected': String(current === !!value), role: 'tab' });
    const views = el('div', { class: 'segmented', role: 'tablist' }, tab('Data', ''), tab('Definition', 'definition'));
    if (current || !data) { footer.replaceChildren(el('span', { class: 'spacer' }), views); return; }
    const pages = count ? Math.max(1, Math.ceil(count.total / size())) : null;
    const input = el('input', { class: 'input page-input', type: 'text', inputmode: 'numeric', value: String(page()), 'aria-label': 'Page' });
    input.addEventListener('change', () => setQuery({ page: String(Math.max(1, Math.floor(Number(input.value)) || 1)) }));
    const prev = iconButton('left', 'Previous page', () => setQuery({ page: page() === 2 ? '' : String(page() - 1) }), { disabled: page() === 1 ? true : null });
    const next = iconButton('right', 'Next page', () => setQuery({ page: String(page() + 1) }), { disabled: data.rows.length < size() || (count?.exact && page() >= pages) ? true : null });
    const sizes = select([100, 500, 1000].map((n) => ({ value: String(n), label: `${n} rows` })), { 'aria-label': 'Rows per page' });
    sizes.value = String(size());
    sizes.addEventListener('change', () => setQuery({ size: sizes.value === '100' ? '' : sizes.value, page: '' }));
    const records = !count ? 'counting…' : count.exact ? `${count.total.toLocaleString()} record${count.total === 1 ? '' : 's'}`
      : count.more ? `more than ${count.total.toLocaleString()} records` : `${count.total.toLocaleString()} records (estimated)`;
    footer.replaceChildren(prev, el('span', { class: 'page-of' }, el('span', { class: 'wide-only', text: 'Page' }), input, el('span', { class: 'nowrap', text: pages ? `of ${pages.toLocaleString()}` : '' })), next,
      sizes, el('span', { class: 'faint truncate records', text: records }), el('span', { class: 'spacer' }), views);
  }

  const onInsert = (e) => {
    if (!meta || definition()) return;
    if (e.detail === 'r') insertRow();
    else if (e.detail === 'c') insertColumn();
    else if (e.detail === 'u') importCsv();
  };
  window.addEventListener('bb:insert', onInsert);
  load();

  return {
    reload: () => load(),
    update() { load({ keepMeta: true }); },
    destroy() { dead = true; grid?.destroy(); window.removeEventListener('bb:insert', onInsert); content.removeEventListener('dragover', dragOver); content.removeEventListener('drop', dropFile); }
  };
}
