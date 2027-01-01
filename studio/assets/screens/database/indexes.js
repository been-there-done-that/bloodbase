// Database > Indexes: list with definitions, create and delete.
import { api, post, qs } from '../../api.js';
import { el, button, field, textInput, select, sheet, confirmDialog, toast, useStyle, copyText } from '../../ui.js';
import { listPage, check, failure } from './common.js';

const METHODS = ['btree', 'hash', 'gist', 'gin', 'spgist', 'brin'];

async function createSheet({ schema, schemas, onSaved }) {
  const schemaSelect = select(schemas, { 'aria-label': 'Schema' });
  schemaSelect.value = schema;
  const table = select([''], { 'aria-label': 'Table' });
  const columns = el('div', { class: 'db-checks', role: 'group', 'aria-label': 'Columns' });
  const chosen = [];
  const order = el('span', { class: 'field-hint' });
  const method = select(METHODS, { 'aria-label': 'Index type' });
  const name = textInput({ placeholder: 'Chosen by PostgreSQL', autocomplete: 'off', maxlength: '63' });
  const unique = check('Unique', false, 'No two rows may hold the same values (btree only).');
  const concurrently = check('Create concurrently', true, 'Writes to the table go on while the index is built. It takes longer.');
  const preview = el('span', { class: 'field-hint' });
  const syncOrder = () => { order.textContent = chosen.length ? `Order in the index: ${chosen.join(', ')}` : 'Columns are indexed in the order you tick them.'; };
  const choices = (t) => api(`/api/database/indexes/choices${qs({ schema: schemaSelect.value, table: t })}`);
  let seq = 0;
  async function pick() {
    const mine = ++seq;
    const found = await choices(table.value);
    if (mine !== seq) return;
    chosen.length = 0;
    syncOrder();
    columns.replaceChildren(...found.columns.map((c) => {
      const box = check(`${c.name} (${c.type})`, false);
      box.input.addEventListener('change', () => { if (box.input.checked) chosen.push(c.name); else chosen.splice(chosen.indexOf(c.name), 1); syncOrder(); });
      return box.node;
    }));
    if (!found.columns.length) columns.replaceChildren(el('span', { class: 'field-hint', text: 'Choose a table first.' }));
  }
  async function tables() {
    const found = await choices('');
    table.replaceChildren(el('option', { value: '', text: 'Choose a table' }), ...found.tables.map((t) => el('option', { value: t, text: t })));
    await pick();
  }
  schemaSelect.addEventListener('change', () => tables().catch(failure));
  table.addEventListener('change', () => pick().catch(failure));
  await tables();
  sheet({
    title: 'Create new index', width: 560, saveLabel: 'Create index', dirty: () => chosen.length > 0 || !!name.value,
    body: el('div', { class: 'stack' }, field('Schema', schemaSelect), field('Table', table),
      el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Columns' }), columns, order),
      field('Index type', method), field('Name (optional)', name), unique.node, concurrently.node, preview),
    onSave: async () => {
      if (!table.value) throw new Error('Choose a table');
      if (!chosen.length) throw new Error('Choose at least one column');
      await post('/api/database/indexes/create', { schema: schemaSelect.value, table: table.value, name: name.value.trim(), columns: chosen, method: method.value, unique: unique.input.checked, concurrently: concurrently.input.checked });
      toast('Index created', 'ok');
      onSaved();
      return true;
    }
  });
}

function definition(index) {
  sheet({
    title: `Index: ${index.name}`, width: 640,
    body: el('div', { class: 'stack' }, el('pre', { class: 'db-pre', text: `${index.definition};` }),
      el('div', {}, button('Copy', () => copyText(`${index.definition};`, 'SQL copied'), { class: 'sm' })))
  });
}

export default {
  id: 'database/indexes',
  css: '/assets/screens/database.css',
  mount(ctx) {
    useStyle('/assets/screens/editor.css');
    let list;
    const create = () => createSheet({ schema: list.schema, schemas: list.data.schemas, onSaved: () => list.reload() }).catch(failure);
    const remove = async (i) => {
      const answer = await confirmDialog({ title: `Delete index ${i.name}`, text: 'Queries that used this index become slower. This cannot be undone.',
        checkbox: { label: 'Delete concurrently', hint: 'Does not block writes to the table while the index is removed' }, confirmLabel: 'Delete', danger: true });
      if (!answer) return;
      try {
        await post('/api/database/indexes/delete', { schema: list.schema, name: i.name, concurrently: answer.checked });
        toast(`Deleted index ${i.name}`, 'ok');
        list.reload();
      } catch (err) { failure(err); }
    };
    list = listPage(ctx, {
      path: 'database/indexes', title: 'Database Indexes', sub: 'Improve query performance against your database', endpoint: '/api/database/indexes',
      schema: true, placeholder: 'Search by index or table', noun: 'indexes',
      columns: [{ label: 'Table' }, { label: 'Columns' }, { label: 'Name' }, { label: 'Type', class: 'tight' }, { label: 'Size', class: 'num' }, { label: '', class: 'end' }],
      empty: ['No indexes yet', 'An index makes searching a column faster.'],
      emptyActions: () => [button('Create index', create, { class: 'primary', icon: 'plus' })],
      tools: () => [button('Create index', create, { class: 'primary', icon: 'plus' })],
      row: (i) => [
        el('span', { class: 'mono', text: i.table }),
        el('span', { class: 'mono', text: i.columns.join(', ') }),
        el('div', { class: 'row' }, el('span', { class: 'mono', text: i.name }),
          i.unique ? el('span', { class: 'badge', text: 'unique' }) : null,
          i.valid ? null : el('span', { class: 'badge danger', text: 'invalid', title: 'A concurrent build failed. Delete the index and create it again.' })),
        el('span', { text: i.method }),
        el('span', { text: i.size }),
        el('div', { class: 'row nowrap' }, button('View definition', () => definition(i), { class: 'sm' }),
          button('Delete', () => remove(i), { class: 'sm danger', 'aria-label': `Delete index ${i.name}`, disabled: i.constraint ? true : null, title: i.constraint ? 'This index belongs to a constraint of the table' : null }))
      ]
    });
    return list;
  }
};
