// Database > Tables: the tables of a schema, and the columns of one table. Creating, editing and
// deleting use the Table Editor's own forms.
import { post } from '../../api.js';
import { loadMeta } from '../editor/common.js';
import { tableSheet, columnSheet, duplicateSheet, dropTable, dropColumn } from '../editor/forms.js';
import { el, button, icon, iconButton, menu, dialog, confirmDialog, toast, emptyState, skeleton, useStyle } from '../../ui.js';
import { listPage, actions, named, failure } from './common.js';

const KINDS = { r: 'Table', v: 'View', m: 'Materialized View', f: 'Foreign Table', p: 'Partitioned Table' };
const ALL_KINDS = Object.keys(KINDS);
const RLS_TRIGGER = 'bloodbase_enable_rls_on_new_tables';
const RLS_SQL = `create or replace function public.${RLS_TRIGGER}()
returns event_trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  cmd record;
  tbl record;
begin
  if current_setting('bloodbase.rls_event_trigger', true) = 'on' then return; end if;
  perform set_config('bloodbase.rls_event_trigger', 'on', true);
  for cmd in
    select objid from pg_event_trigger_ddl_commands()
    where command_tag = 'CREATE TABLE' and object_type = 'table'
      and schema_name not in ('pg_catalog', 'information_schema', 'auth', 'storage', 'realtime', 'extensions', 'bloodbase')
  loop
    select n.nspname, c.relname into tbl
      from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.oid = cmd.objid;
    execute format('alter table %I.%I enable row level security', tbl.nspname, tbl.relname);
  end loop;
end $$;

drop event trigger if exists ${RLS_TRIGGER};
create event trigger ${RLS_TRIGGER}
  on ddl_command_end when tag in ('CREATE TABLE')
  execute function public.${RLS_TRIGGER}();`;
const dismissed = () => { try { return localStorage.getItem('bb-rls-notice') === '1'; } catch (_) { return false; } };
const dismiss = () => { try { localStorage.setItem('bb-rls-notice', '1'); } catch (_) { /* storage disabled */ } };
const editorPath = (schema, name) => `editor/${encodeURIComponent(schema)}/${encodeURIComponent(name)}`;

function rlsNotice() {
  const box = el('div', { class: 'db-notice' },
    el('span', { class: 'db-notice-icon' }, icon('shield')),
    el('div', { class: 'db-notice-text' },
      el('div', { class: 'state-title', text: 'Automatically enable Row Level Security (RLS) on new tables' }),
      el('div', { class: 'muted', text: 'Protect future tables by automatically enabling RLS whenever a table is created.' })),
    button('Set up trigger', () => setup(), { class: 'sm' }),
    iconButton('x', 'Dismiss RLS notice', () => { dismiss(); box.remove(); }));
  async function setup() {
    const ok = await confirmDialog({
      title: 'Enable RLS on new tables',
      text: 'This installs an event trigger that runs the SQL below. New tables outside service schemas will have row level security enabled as they are created. Existing tables are not changed.',
      checkbox: { label: 'I have reviewed the SQL', hint: 'The SQL is shown below and is also available to copy.' },
      confirmLabel: 'Run SQL'
    });
    if (!ok) return;
    const d = dialog({
      title: 'SQL for the RLS event trigger',
      body: el('div', { class: 'stack' },
        el('p', { class: 'muted', text: 'Review the statements before installing them.' }),
        el('pre', { class: 'db-pre mono', text: RLS_SQL })),
      actions: [button('Cancel', () => d.close()), button('Copy SQL', () => navigator.clipboard?.writeText(RLS_SQL).then(() => toast('SQL copied', 'ok', 2000)).catch(() => toast('Copy was not allowed.', 'error'))),
        button('Install trigger', async () => {
          try {
            const answer = await post('/api/sql/run', { sql: RLS_SQL, limit: 1, role: 'postgres' });
            if (answer.failed) throw new Error(answer.failed.message || 'The statement failed.');
            toast('Event trigger installed', 'ok');
            d.close();
            box.remove();
          } catch (err) { failure(err); }
        }, { class: 'primary' })]
    });
  }
  if (dismissed()) { box.remove(); return box; }
  post('/api/sql/run', { sql: `select count(*)::text as installed from pg_event_trigger where evtname = '${RLS_TRIGGER}'`, limit: 1, role: 'postgres' })
    .then((answer) => { if (answer.results?.[0]?.rows?.[0]?.[0] !== '0') box.remove(); })
    .catch(() => box.remove());
  return box;
}

function tableList(ctx) {
  let list;
  const kinds = new Set(ALL_KINDS);
  const entityBtn = button('Entity Type', () => menu(entityBtn, [
    { heading: 'Show entity types' },
    ...ALL_KINDS.map((k) => ({ label: KINDS[k], checked: kinds.has(k), run: () => {
      if (kinds.has(k)) kinds.delete(k); else kinds.add(k);
      const all = kinds.size === ALL_KINDS.length;
      entityBtn.textContent = all ? 'Entity Type' : `Entity Type (${kinds.size})`;
      if (list) list.draw();
    } }))
  ]), { 'aria-haspopup': 'menu' });
  const open = (name) => ctx.go(editorPath(list.schema, name));
  const columnsOf = (name) => ctx.go(`database/tables/${encodeURIComponent(list.schema)}/${encodeURIComponent(name)}`);
  const withMeta = (name, run) => () => loadMeta(list.schema, name).then(run).catch(failure);
  const create = () => tableSheet({ schema: list.schema, onSaved: () => list.reload() }).catch(failure);
  list = listPage(ctx, {
    path: 'database/tables', title: 'Database Tables', sub: 'The tables and views of a schema', endpoint: '/api/database/tables',
    schema: true, placeholder: 'Search for a table', noun: 'tables',
    head: rlsNotice(),
    filters: [entityBtn],
    filterLocal: (t) => kinds.has(t.kind),
    columns: [{ label: 'Name' }, { label: 'Columns', class: 'tight' }, { label: 'Rows (estimated)', class: 'num' }, { label: 'Size (estimated)', class: 'num' }, { label: 'Realtime', class: 'tight' }, { label: '', class: 'end' }],
    empty: ['No tables', 'This schema has no tables or views.'],
    emptyActions: () => [button('New table', create, { class: 'primary', icon: 'plus' })],
    tools: () => [button('New table', create, { class: 'primary', icon: 'plus' })],
    row: (t) => {
      const table = t.kind === 'r' || t.kind === 'p';
      return [
        el('div', { class: 'db-name' },
          el('div', { class: 'row nowrap' },
            el('span', { class: 'db-kind', title: KINDS[t.kind] || 'Table' }, icon(t.kind === 'v' || t.kind === 'm' ? 'view' : 'editor')),
            el('button', { type: 'button', class: 'db-link', text: t.name, title: 'Show columns', onClick: () => columnsOf(t.name) }),
            KINDS[t.kind] && KINDS[t.kind] !== 'Table' ? el('span', { class: 'badge', text: KINDS[t.kind] }) : null),
          t.comment ? el('span', { class: 'field-hint', text: t.comment }) : null),
        el('span', { text: String(t.columns) }),
        el('span', { text: t.estimate === null || t.estimate < 0 ? '–' : t.estimate.toLocaleString('en-US'), title: t.estimate < 0 ? 'The table has not been analyzed yet' : null }),
        el('span', { text: t.size ?? '–' }),
        el('span', { class: `db-realtime${t.realtime ? ' on' : ''}` }, icon(t.realtime ? 'realtime' : 'x'), el('span', { text: t.realtime ? 'Enabled' : 'Disabled' })),
        el('div', { class: 'row nowrap' },
          iconButton('editor', `${t.columns} ${t.columns === 1 ? 'column' : 'columns'}`, () => columnsOf(t.name)),
          actions(t.name, () => [
            { label: 'View in Table Editor', run: () => open(t.name) },
            { label: 'View columns', run: () => columnsOf(t.name) },
            table && { label: 'Edit table', run: withMeta(t.name, (meta) => tableSheet({ schema: list.schema, meta, onSaved: () => list.reload() })) },
            table && { label: 'Duplicate table', run: withMeta(t.name, (meta) => duplicateSheet({ schema: list.schema, meta, onSaved: () => list.reload() })) },
            table && { label: 'Delete table', danger: true, run: () => dropTable(list.schema, t.name, () => list.reload()) }
          ]))
      ];
    }
  });
  return list;
}

function columnPage(ctx) {
  let alive = true;
  const root = el('div', { class: 'page db-page' });
  ctx.main.append(root);
  async function load() {
    const [schema, name] = ctx.rest;
    if (!root.firstChild) root.append(skeleton(6));
    let meta;
    try { meta = await loadMeta(schema, name); }
    catch (err) {
      if (alive) root.replaceChildren(emptyState('The table could not be loaded', err.message, button('All tables', () => ctx.go('database/tables', { schema }))));
      return;
    }
    if (!alive) return;
    const table = meta.kind === 'r' || meta.kind === 'p';
    const add = () => columnSheet({ schema, meta, onSaved: load }).catch(failure);
    const search = el('input', { class: 'input', type: 'search', placeholder: 'Filter columns', 'aria-label': 'Filter columns' });
    const rows = el('tbody');
    const draw = () => {
      const want = search.value.trim().toLowerCase();
      rows.replaceChildren(...meta.columns.filter((c) => c.name.toLowerCase().includes(want)).map((c) => el('tr', {},
        el('td', {}, named(c.name, c.comment)),
        el('td', { 'data-label': 'Data type' }, el('code', { class: 'mono', text: c.type })),
        el('td', { 'data-label': 'Default' }, el('code', { class: 'mono', text: c.identity ? 'identity' : c.default ?? '–' })),
        el('td', { 'data-label': 'Constraints' }, el('div', { class: 'row' }, c.pk ? el('span', { class: 'badge ok', text: 'primary key' }) : null,
          c.unique ? el('span', { class: 'badge', text: 'unique' }) : null, el('span', { class: 'badge', text: c.nullable ? 'nullable' : 'not null' }))),
        el('td', { class: 'end' }, table ? actions(c.name, () => [
          { label: 'Edit column', run: () => columnSheet({ schema, meta, column: c, onSaved: load }).catch(failure) },
          { label: 'Delete column', danger: true, run: () => dropColumn(schema, name, c.name, load) }
        ]) : null))));
    };
    search.addEventListener('input', draw);
    draw();
    root.replaceChildren(
      el('div', { class: 'row' }, button('All tables', () => ctx.go('database/tables', { schema }), { class: 'sm' })),
      el('h1', { class: 'page-title mono', text: `${schema}.${name}` }),
      el('p', { class: 'page-sub', text: meta.comment || `${meta.columns.length} columns` }),
      el('div', { class: 'row db-tools' }, search, el('div', { class: 'row db-tools-end' },
        button('View in Table Editor', () => ctx.go(editorPath(schema, name))),
        table ? button('New column', add, { class: 'primary', icon: 'plus' }) : null)),
      el('div', { class: 'db-card' }, el('table', { class: 'db-table' },
        el('thead', {}, el('tr', {}, ...['Name', 'Data type', 'Default', 'Constraints', ''].map((t) => el('th', { scope: 'col', text: t, 'aria-label': t || 'Actions' })))), rows)));
  }
  load();
  return { update: () => { root.replaceChildren(); load(); }, destroy() { alive = false; } };
}

export default {
  id: 'database/tables',
  css: '/assets/screens/database.css',
  mount(ctx) {
    useStyle('/assets/screens/editor.css');
    let page = ctx.rest.length === 2 ? 'columns' : 'list';
    let view = page === 'columns' ? columnPage(ctx) : tableList(ctx);
    return {
      update(next) {
        const now = next.rest.length === 2 ? 'columns' : 'list';
        if (now === page) { view.update(next); return; }
        view.destroy();
        next.main.replaceChildren();
        page = now;
        view = page === 'columns' ? columnPage(next) : tableList(next);
      },
      destroy() { view.destroy(); }
    };
  }
};
