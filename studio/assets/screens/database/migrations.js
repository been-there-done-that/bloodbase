// Database > Migrations: what the CLI has recorded in supabase_migrations.schema_migrations.
import { api, qs } from '../../api.js';
import { el, button, sheet, copyText, useStyle } from '../../ui.js';
import { listPage, failure } from './common.js';

const STEPS = 'supabase migration new new-migration\nsupabase db push --db-url "postgresql://postgres:YOUR-PASSWORD@YOUR-HOST:5432/postgres"';

async function statements(row) {
  const found = await api(`/api/database/migrations/one${qs({ version: row.version })}`);
  sheet({
    title: `Migration ${row.version}`, width: 720,
    body: el('div', { class: 'stack' }, el('pre', { class: 'db-pre', text: found.statements || 'No statements were recorded.' }),
      el('div', {}, button('Copy', () => copyText(found.statements, 'SQL copied'), { class: 'sm' })))
  });
}

export default {
  id: 'database/migrations',
  css: '/assets/screens/database.css',
  mount(ctx) {
    useStyle('/assets/screens/editor.css');
    return listPage(ctx, {
      path: 'database/migrations', title: 'Database Migrations', sub: 'Track changes to your database over time', endpoint: '/api/database/migrations',
      placeholder: 'Search by version or name', noun: 'migrations',
      columns: [{ label: 'Version', class: 'tight' }, { label: 'Name' }, { label: '', class: 'end' }],
      empty: (d) => (d.exists ? ['No migrations yet', 'The history table is there and empty.'] : ['Run your first migration', 'No migration has been applied to this database.']),
      notes: (d) => (d.total ? [] : [el('div', { class: 'stack' },
        el('p', { class: 'muted', text: 'In the folder of your project, create a migration with the Supabase CLI, write its SQL into the new file, and apply it to this database:' }),
        el('pre', { class: 'db-pre', text: STEPS }), el('div', {}, button('Copy commands', () => copyText(STEPS, 'Commands copied'), { class: 'sm' })))]),
      row: (m) => [
        el('span', { class: 'mono', text: m.version }),
        el('span', { text: m.name || '–' }),
        button('View SQL', () => statements(m).catch(failure), { class: 'sm' })
      ]
    });
  }
};
