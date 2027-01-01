// Database > Enumerated Types: list, create, add and rename values, delete. The Table Editor's
// column form offers these types.
import { post } from '../../api.js';
import { el, button, iconButton, field, textInput, sheet, confirmDialog, toast, useStyle } from '../../ui.js';
import { listPage, actions, failure } from './common.js';

function typeSheet({ schema, row, onSaved }) {
  const name = textInput({ value: row?.name || '', autocomplete: 'off', maxlength: '63' });
  const comment = textInput({ value: row?.comment || '', placeholder: 'Optional' });
  const list = el('div', { class: 'db-list' });
  const values = [];
  let number = 0;
  const add = (old, at = values.length) => {
    const input = textInput({ value: old, 'aria-label': `Value ${++number}`, maxlength: '63', autocomplete: 'off' });
    const item = { old, input };
    const line = el('div', { class: 'db-line' }, input,
      iconButton('plus', 'Add a value after this one', () => add('', values.indexOf(item) + 1).input.focus()),
      // PostgreSQL cannot remove a value, so only the new ones can be taken out again.
      old ? null : iconButton('x', 'Remove this value', () => { values.splice(values.indexOf(item), 1); line.remove(); }));
    list.insertBefore(line, list.children[at] || null);
    values.splice(at, 0, item);
    return item;
  };
  (row ? row.values : ['']).forEach((v) => add(row ? v : ''));
  const request = () => ({ original: row?.name || '', schema, name: name.value.trim(), comment: comment.value, values: values.map((v) => ({ old: v.old, name: v.input.value })) });
  const before = JSON.stringify(request());
  sheet({
    title: row ? `Update type "${row.name}"` : 'Create a new enumerated type', width: 560, saveLabel: row ? 'Update type' : 'Create type',
    dirty: () => JSON.stringify(request()) !== before,
    body: el('div', { class: 'stack' }, field('Name', name), field('Description', comment),
      el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Values' }),
        el('div', { class: 'info-box', text: row ? 'PostgreSQL cannot remove a value from an enumerated type. Existing values can be renamed, and new ones can be added before or after them, but values cannot be removed or reordered; to do that, delete the type and create it again.' : 'PostgreSQL cannot remove a value from an enumerated type after it is created.' }),
        list, el('div', { class: 'db-line' }, button('Add value', () => add('').input.focus(), { class: 'sm' }),
          button('Add value at the start', () => add('', 0).input.focus(), { class: 'sm' })))),
    onSave: async () => {
      const ask = request();
      if (!ask.name) throw new Error('Please provide a name for the type');
      if (!ask.values.length || ask.values.some((v) => !v.name)) throw new Error('Every value needs a text');
      await post('/api/database/types/save', ask);
      toast(row ? `Updated type ${ask.name}` : `Created type ${ask.name}`, 'ok');
      onSaved();
      return true;
    }
  });
}

export default {
  id: 'database/types',
  css: '/assets/screens/database.css',
  mount(ctx) {
    useStyle('/assets/screens/editor.css');
    let list;
    const open = (row) => typeSheet({ schema: list.schema, row, onSaved: () => list.reload() });
    const remove = async (t) => {
      const answer = await confirmDialog({ title: `Delete type ${t.name}`, text: 'The enumerated type is deleted. This cannot be undone.',
        checkbox: { label: 'Delete with cascade?', hint: 'Also deletes the columns and other objects that use the type' }, confirmLabel: 'Delete', danger: true });
      if (!answer) return;
      try { await post('/api/database/types/delete', { schema: t.schema, name: t.name, cascade: answer.checked }); toast(`Deleted type ${t.name}`, 'ok'); list.reload(); }
      catch (err) { failure(err); }
    };
    list = listPage(ctx, {
      path: 'database/types', title: 'Database Enumerated Types', sub: 'Custom data types for the columns of your tables and for functions', endpoint: '/api/database/types',
      schema: true, placeholder: 'Search for a type', noun: 'types',
      columns: [{ label: 'Schema', class: 'tight' }, { label: 'Name' }, { label: 'Values' }, { label: '', class: 'end' }],
      empty: ['No enumerated types', 'An enumerated type is a fixed list of values a column can hold.'],
      emptyActions: () => [button('Create type', () => open(null), { class: 'primary', icon: 'plus' })],
      tools: () => [button('Create type', () => open(null), { class: 'primary', icon: 'plus' })],
      row: (t) => [
        el('span', { class: 'mono', text: t.schema }),
        el('div', { class: 'db-name' }, el('button', { type: 'button', class: 'db-link mono', text: t.name, title: 'Update type', onClick: () => open(t) }), t.comment ? el('span', { class: 'field-hint', text: t.comment }) : null),
        el('span', { text: t.values.slice(0, 40).join(', ') + (t.values.length > 40 ? ` and ${t.values.length - 40} more` : '') }),
        actions(t.name, () => [{ label: 'Update type', run: () => open(t) }, { label: 'Delete type', danger: true, run: () => remove(t) }])
      ]
    });
    return list;
  }
};
