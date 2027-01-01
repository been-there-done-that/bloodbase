// Database > Publications: what each publication sends, and a page with a switch for each table.
// The Realtime service reads the publication supabase_realtime.
import { api, post, qs } from '../../api.js';
import { el, button, dialog, field, textInput, select, sheet, toast, useStyle } from '../../ui.js';
import { listPage, check, toggle, failure } from './common.js';

const REALTIME = 'supabase_realtime';
const FLAGS = [['publish_insert', 'Insert'], ['publish_update', 'Update'], ['publish_delete', 'Delete'], ['publish_truncate', 'Truncate']];

function createSheet({ schemas, onSaved }) {
  const name = textInput({ placeholder: 'publication_name', autocomplete: 'off', maxlength: '63', 'aria-label': 'Name' });
  const scope = el('div', { class: 'stack', hidden: true });
  const boxes = schemas.map((s) => ({ schema: s, ...check(s, false) }));
  scope.append(el('span', { class: 'field-hint', text: 'Every table in the chosen schemas is published.' }),
    ...boxes.map((b) => b.node));
  const scopeSelect = select([
    { value: 'none', label: 'Choose tables later' },
    { value: 'all', label: 'All tables' },
    { value: 'schemas', label: 'Tables in schemas' }
  ], { 'aria-label': 'Tables' });
  scopeSelect.value = 'none';
  scopeSelect.addEventListener('change', () => { scope.hidden = scopeSelect.value !== 'schemas'; });
  const flags = FLAGS.map(([key, label]) => check(label, key !== 'publish_truncate',
    `Send ${label.toLowerCase()} events to subscribers.`));
  sheet({
    title: 'Create new publication', width: 560, saveLabel: 'Create publication',
    body: el('div', { class: 'stack' }, field('Name', name),
      field('Tables', scopeSelect), scope,
      el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Publish changes' }),
        ...flags.map((f) => f.node))),
    onSave: async () => {
      if (!name.value.trim()) throw new Error('Please provide a name for the publication');
      await post('/api/database/publications/create', {
        name: name.value.trim(), scope: scopeSelect.value,
        schemas: scopeSelect.value === 'schemas' ? boxes.filter((b) => b.input.checked).map((b) => b.schema) : [],
        ...Object.fromEntries(FLAGS.map(([key], i) => [key, flags[i].input.checked]))
      });
      toast(`Created publication ${name.value.trim()}`, 'ok');
      onSaved();
      return true;
    }
  });
}

function deletePublication(p, reload) {
  const realtime = p.name === REALTIME;
  const typed = textInput({ autocomplete: 'off', 'aria-label': 'Publication name' });
  const go = button('Delete publication', async () => {
    go.disabled = true;
    try {
      await post('/api/database/publications/delete', { id: String(p.id), name: p.name });
      toast(`Deleted publication ${p.name}`, 'ok');
      d.close();
      reload();
    } catch (err) { toast(err.message, 'error', 9000); go.disabled = false; }
  }, { class: 'danger-solid', disabled: true });
  typed.addEventListener('input', () => { go.disabled = typed.value !== p.name; });
  typed.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !go.disabled) { e.preventDefault(); go.click(); } });
  const d = dialog({
    title: `Delete publication ${p.name}`,
    body: el('div', { class: 'stack' },
      realtime ? el('div', { class: 'info-box', role: 'alert', text: 'Live updates stop when supabase_realtime is dropped. Realtime clients will no longer receive database changes.' }) : null,
      el('p', { text: 'The publication is deleted. This cannot be undone.' }),
      field(`Type ${p.name} to confirm`, typed)),
    actions: [button('Cancel', () => d.close()), go]
  });
  typed.focus();
}

function publicationList(ctx) {
  let list;
  const open = (name) => ctx.go(`database/publications/${encodeURIComponent(name)}`);
  const createRealtime = async () => {
    try {
      await post('/api/database/publications/create', { name: REALTIME, publish_insert: true, publish_update: true, publish_delete: true, publish_truncate: true, tables: [] });
      toast(`Created ${REALTIME}`, 'ok');
      list.reload();
    } catch (err) { failure(err); }
  };
  const create = () => createSheet({ schemas: list.data.schemas || [], onSaved: () => list.reload() });
  const missing = (d) => !d.publications.some((p) => p.name === REALTIME);
  list = listPage(ctx, {
    path: 'database/publications', title: 'Database Publications', sub: 'Which changes of which tables are sent to subscribers. Realtime listens to supabase_realtime.',
    endpoint: '/api/database/publications', placeholder: 'Search for a publication', noun: 'publications',
    local: { rows: (d) => d.publications, match: (p, q) => p.name.toLowerCase().includes(q) },
    columns: [{ label: 'Name' }, ...FLAGS.map(([, label]) => ({ label, class: 'tight' })), { label: 'Tables', class: 'end' }],
    empty: ['No publications', 'Realtime needs the publication supabase_realtime.'],
    emptyActions: () => [button(`Create ${REALTIME}`, createRealtime, { class: 'primary' })],
    tools: (d) => [
      ...(missing(d) && d.publications.length ? [button(`Create ${REALTIME}`, createRealtime)] : []),
      button('Create publication', create, { class: 'primary' })
    ],
    row: (p) => {
      const names = (p.tables || []).map((t) => `${t.schema}.${t.name}`);
      const label = p.all_tables ? 'All tables' : p.schemas.length ? p.schemas.join(', ') : `${names.length} ${names.length === 1 ? 'table' : 'tables'}`;
      const note = p.all_tables ? 'Every table in the database' : p.schemas.length ? 'Published by schema' : names.slice(0, 12).join(', ') + (names.length > 12 ? ` and ${names.length - 12} more` : '');
      return [
        el('div', { class: 'db-name' }, el('button', { type: 'button', class: 'db-link mono', text: p.name, onClick: () => open(p.name) }),
          el('span', { class: 'field-hint', text: p.owner ? `Owner: ${p.owner}` : '' }),
          // Beside the switches there is no room for names.
          note ? el('span', { class: 'field-hint', text: note }) : ''),
        ...FLAGS.map(([key, label]) => toggle(`${label} of ${p.name}`, p[key], async (on) => {
          await post(`/api/database/publications/update${qs({ id: p.id })}`, { [key]: on });
          p[key] = on;
          toast(`${p.name}: ${label.toLowerCase()} is ${on ? 'sent' : 'not sent'}`, 'ok');
        })),
        el('div', { class: 'row nowrap' }, el('button', { type: 'button', class: 'db-link mono', text: label, 'aria-label': `Tables of ${p.name}: ${label}`, onClick: () => open(p.name) }),
          button('Delete', () => deletePublication(p, list.reload), { class: 'sm danger', 'aria-label': `Delete publication ${p.name}` }))
      ];
    }
  });
  return list;
}

function publicationTables(ctx) {
  const publication = ctx.rest[0];
  let list;
  list = listPage(ctx, {
    path: `database/publications/${encodeURIComponent(publication)}`, title: publication, sub: 'Switch on the tables whose changes this publication sends',
    head: el('div', { class: 'row' }, button('All publications', () => ctx.go('database/publications'), { class: 'sm' })),
    endpoint: '/api/database/publications/tables', params: () => ({ publication }),
    schema: true, placeholder: 'Search for a table', noun: 'tables',
    columns: [{ label: 'Name' }, { label: 'Description' }, { label: 'Published', class: 'end' }],
    empty: ['No tables', 'This schema has no tables.'],
    notes: (d) => !d.exists ? [el('div', { class: 'info-box', text: `There is no publication called ${publication}.` })]
      : d.all_tables ? [el('div', { class: 'info-box', text: 'This publication sends every table of the database, so single tables cannot be switched off.' })] : [],
    row: (t, d) => [
      el('span', { class: 'mono', text: t.name }),
      el('span', { text: t.comment || '' }),
      toggle(`Publish ${t.name}`, d.all_tables || t.published || t.by_schema, async (on) => {
        await post('/api/database/publications/table', { publication, schema: list.schema, table: t.name, add: on });
        t.published = on;
        toast(`${t.name} is ${on ? 'added to' : 'removed from'} ${publication}`, 'ok');
      }, !d.exists || d.all_tables || t.by_schema ? { disabled: true } : {})
    ]
  });
  return list;
}

export default {
  id: 'database/publications',
  css: '/assets/screens/database.css',
  mount(ctx) {
    useStyle('/assets/screens/editor.css');
    const build = (c) => (c.rest.length ? publicationTables(c) : publicationList(c));
    let at = ctx.rest.join('/');
    let view = build(ctx);
    return {
      update(next) {
        const now = next.rest.join('/');
        if (now === at) { view.update(next); return; }
        view.destroy();
        next.main.replaceChildren();
        at = now;
        view = build(next);
      },
      destroy() { view.destroy(); }
    };
  }
};
