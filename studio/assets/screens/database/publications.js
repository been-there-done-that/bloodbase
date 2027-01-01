// Database > Publications: what each publication sends, and a page with a switch for each table.
// The Realtime service reads the publication supabase_realtime.
import { post, qs } from '../../api.js';
import { el, button, toast, useStyle } from '../../ui.js';
import { listPage, toggle, failure } from './common.js';

const REALTIME = 'supabase_realtime';
const FLAGS = [['publish_insert', 'Insert'], ['publish_update', 'Update'], ['publish_delete', 'Delete'], ['publish_truncate', 'Truncate']];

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
  const missing = (d) => !d.publications.some((p) => p.name === REALTIME);
  list = listPage(ctx, {
    path: 'database/publications', title: 'Database Publications', sub: 'Which changes of which tables are sent to subscribers. Realtime listens to supabase_realtime.',
    endpoint: '/api/database/publications', placeholder: 'Search for a publication', noun: 'publications',
    local: { rows: (d) => d.publications, match: (p, q) => p.name.toLowerCase().includes(q) },
    columns: [{ label: 'Name' }, { label: 'System ID', class: 'tight' }, ...FLAGS.map(([, label]) => ({ label, class: 'tight' })), { label: 'Tables', class: 'end' }],
    empty: ['No publications', 'Realtime needs the publication supabase_realtime.'],
    emptyActions: () => [button(`Create ${REALTIME}`, createRealtime, { class: 'primary' })],
    tools: (d) => (missing(d) && d.publications.length ? [button(`Create ${REALTIME}`, createRealtime, { class: 'primary' })] : []),
    row: (p) => [
      el('button', { type: 'button', class: 'db-link mono', text: p.name, onClick: () => open(p.name) }),
      el('span', { class: 'mono', text: p.id }),
      ...FLAGS.map(([key, label]) => toggle(`${label} of ${p.name}`, p[key], async (on) => {
        await post(`/api/database/publications/update${qs({ id: p.id })}`, { [key]: on });
        p[key] = on;
        toast(`${p.name}: ${label.toLowerCase()} is ${on ? 'sent' : 'not sent'}`, 'ok');
      })),
      button(p.tables === null ? 'All tables' : `${p.tables.length} ${p.tables.length === 1 ? 'table' : 'tables'}`, () => open(p.name), { class: 'sm' })
    ]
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
    notes: (d) => (!d.exists ? [el('div', { class: 'info-box', text: `There is no publication called ${publication}.` })]
      : d.all_tables ? [el('div', { class: 'info-box', text: 'This publication sends every table of the database, so single tables cannot be switched off.' })] : []),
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
