// Database > Functions: list, create, edit, duplicate and delete. The body is sent as a value; the
// server writes the statement.
import { api, post, qs } from '../../api.js';
import { el, button, iconButton, field, textInput, select, sheet, confirmDialog, toast, useStyle } from '../../ui.js';
import { listPage, actions, check, failure } from './common.js';

const PSEUDO = ['void', 'record', 'trigger', 'event_trigger'];
const typeLabel = (t) => (t.schema === 'pg_catalog' || t.schema === 'public' ? t.name : `${t.schema}.${t.name}`);
const typeOptions = (types) => types.map((t) => ({ value: JSON.stringify([t.schema, t.name]), label: typeLabel(t) }));

/// Rows of inputs that can be added and removed.
export function rows(addLabel, make, initial = []) {
  const list = el('div', { class: 'db-list' });
  const items = [];
  const add = (value) => {
    const part = make(value);
    const line = el('div', { class: 'db-line' }, ...part.nodes, iconButton('x', 'Remove', () => { items.splice(items.indexOf(part), 1); line.remove(); box.dispatchEvent(new Event('input', { bubbles: true })); }));
    items.push(part);
    list.append(line);
    return line;
  };
  const box = el('div', { class: 'db-list' }, list, el('div', {}, button(addLabel, () => add().querySelector('input, .picker-btn').focus(), { class: 'sm' })));
  initial.forEach(add);
  return { node: box, values: () => items.map((p) => p.value()) };
}

async function functionSheet({ schema, schemas, source, copy, onSaved }) {
  const [{ types }, { languages }] = await Promise.all([api('/api/editor/types'), api('/api/database/functions/languages')]);
  const schemaSelect = select(schemas, { 'aria-label': 'Schema' });
  schemaSelect.value = source?.schema || schema;
  const name = textInput({ value: source ? (copy ? `${source.name}_duplicate` : source.name) : '', autocomplete: 'off', maxlength: '63' });
  const language = select(languages, { 'aria-label': 'Language' });
  language.value = source?.language || 'plpgsql';
  const behavior = select(['volatile', 'stable', 'immutable'], { 'aria-label': 'Behavior' });
  behavior.value = source ? source.behavior.toLowerCase() : 'volatile';
  const definition = el('textarea', { class: 'textarea db-code', rows: '12', spellcheck: 'false', 'aria-label': 'Definition' });
  definition.value = source ? source.definition : 'begin\n\nend;';
  const hint = el('span', { class: 'field-hint' });
  const syncHint = () => { hint.textContent = `The text between the function's begin and end quotes, written in ${language.value}. Change the language under the advanced settings.`; };
  language.addEventListener('change', syncHint);
  syncHint();
  const security = el('div', { class: 'stack', role: 'radiogroup', 'aria-label': 'Type of security' });
  const radios = [['invoker', 'SECURITY INVOKER', 'The function runs with the rights of the user who calls it.'], ['definer', 'SECURITY DEFINER', 'The function runs with the rights of the user who created it.']].map(([value, label, text]) => {
    const input = el('input', { type: 'radio', name: 'fn-security', value });
    input.checked = (value === 'definer') === !!source?.security_definer;
    security.append(el('label', { class: 'check' }, input, el('span', {}, el('span', { text: label }), el('span', { class: 'field-hint', text }))));
    return input;
  });
  const config = rows('Add a new config', (value) => {
    const key = textInput({ value: value?.name || '', placeholder: 'search_path', 'aria-label': 'Parameter name' });
    const val = textInput({ value: value?.value || '', placeholder: 'value', 'aria-label': 'Parameter value' });
    return { nodes: [key, val], value: () => ({ name: key.value.trim(), value: val.value }) };
  }, Object.entries(source?.config_params || {}).map(([n, value]) => ({ name: n, value: value === '""' ? '' : value })));

  // A new function chooses its arguments and return type; an existing one keeps them.
  let signature;
  let returns;
  let args;
  if (!source) {
    const returnType = select([...PSEUDO.map((p) => ({ value: JSON.stringify(['', p]), label: p })), ...typeOptions(types)], { 'aria-label': 'Return type' });
    const array = check('Array', false);
    const setof = check('Returns a set of rows', false);
    const argList = rows('Add a new argument', () => {
      const argName = textInput({ placeholder: 'argument_name', 'aria-label': 'Argument name' });
      const argType = select(typeOptions(types), { 'aria-label': 'Argument type' });
      const argArray = check('Array', false);
      return { nodes: [argName, argType, argArray.node], value: () => { const [s, n] = JSON.parse(argType.value); return { name: argName.value.trim(), type_schema: s, type_name: n, array: argArray.input.checked }; } };
    });
    signature = () => { const [s, n] = JSON.parse(returnType.value); return { args: argList.values(), returns: { type_schema: s, type_name: n, array: !!s && array.input.checked, setof: setof.input.checked } }; };
    returns = [field('Return type', returnType), el('div', { class: 'row' }, array.node, setof.node)];
    args = el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Arguments' }), argList.node);
  } else {
    signature = () => ({});
    returns = [field('Return type', textInput({ value: source.return_type, disabled: true }))];
    args = field('Arguments', textInput({ value: source.argument_types || 'none', disabled: true }), 'Delete the function and create it again to change its arguments or return type.');
  }

  const advanced = el('div', { class: 'stack', hidden: true },
    field('Language', language), field('Behavior', behavior),
    el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Configuration parameters' }), config.node),
    el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Type of security' }), security));
  const more = check('Show advanced settings', false, 'Language, behavior, configuration parameters and security');
  more.input.addEventListener('change', () => { advanced.hidden = !more.input.checked; });

  const request = () => ({
    id: source ? String(source.id) : '', copy: !!copy, schema: schemaSelect.value, name: name.value.trim(), language: language.value,
    definition: definition.value, behavior: behavior.value, security_definer: radios[1].checked, config: config.values().filter((c) => c.name), ...signature()
  });
  const body = el('div', { class: 'stack' },
    field('Schema', schemaSelect), field('Name of function', name, 'Also the name the Data API calls it by'),
    ...returns, args,
    el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Definition' }), definition, hint),
    more.node, advanced,
    source ? null : el('p', { class: 'field-hint', text: 'Stored procedures are created in the SQL Editor.' }));
  const before = JSON.stringify(request());
  sheet({
    title: !source ? 'Add a new function' : copy ? `Duplicate function ${source.name}` : `Edit '${source.name}' function`,
    width: 720, body, saveLabel: !source || copy ? 'Create function' : 'Save function', dirty: () => JSON.stringify(request()) !== before,
    onSave: async () => {
      if (!name.value.trim()) throw new Error('Please provide a name for the function');
      await post('/api/database/functions/save', request());
      toast(!source || copy ? `Created function ${name.value.trim()}` : `Updated function ${name.value.trim()}`, 'ok');
      onSaved();
      return true;
    }
  });
}

export default {
  id: 'database/functions',
  css: '/assets/screens/database.css',
  mount(ctx) {
    useStyle('/assets/screens/editor.css');
    let list;
    const open = async (row, copy) => {
      const source = row ? await api(`/api/database/functions/one${qs({ id: row.id })}`) : null;
      await functionSheet({ schema: list.schema, schemas: list.data.schemas, source, copy, onSaved: () => list.reload() });
    };
    const edit = (row, copy) => open(row, copy).catch(failure);
    const remove = async (row) => {
      const ok = await confirmDialog({ title: `Delete function ${row.name}`, text: `The function ${row.name}(${row.args}) is deleted. This cannot be undone.`, confirmLabel: 'Delete', danger: true });
      if (!ok) return;
      try { await post(`/api/database/functions/delete${qs({ id: row.id })}`, {}); toast(`Deleted function ${row.name}`, 'ok'); list.reload(); }
      catch (err) { failure(err); }
    };
    const want = { returns: '', security: '' };
    const filterButton = (title, key, values) => {
      const btn = button(title, () => menu(btn, [
        { heading: title },
        { label: 'All', checked: !want[key], run: () => { want[key] = ''; btn.textContent = title; list.draw(); } },
        ...values.map((v) => ({ label: v, checked: want[key] === v, run: () => { want[key] = v; btn.textContent = `${title} ${v}`; list.draw(); } }))
      ]), { class: 'db-filter', 'aria-haspopup': 'menu' });
      return btn;
    };
    const returnsFilter = filterButton('Return Type', 'returns', ['void', 'numeric', 'text', 'integer', 'boolean', 'trigger', 'record']);
    const securityFilter = filterButton('Security', 'security', ['Invoker', 'Definer']);
    list = listPage(ctx, {
      path: 'database/functions', title: 'Database Functions', sub: 'Functions that run inside the database', endpoint: '/api/database/functions',
      schema: true, placeholder: 'Search for a function', noun: 'functions',
      filters: [returnsFilter, securityFilter],
      filterLocal: (f) => (!want.returns || f.returns === want.returns) && (!want.security || (f.definer ? 'Definer' : 'Invoker') === want.security),
      columns: [{ label: 'Name' }, { label: 'Type', class: 'tight' }, { label: 'Arguments' }, { label: 'Return type' }, { label: 'Security', class: 'tight' }, { label: '', class: 'end' }],
      empty: ['No functions yet', 'A function is a set of statements the database can run for you, also through the Data API.'],
      emptyActions: () => [button('New function', () => edit(null), { class: 'primary', icon: 'plus' })],
      tools: () => [button('New function', () => edit(null), { class: 'primary', icon: 'plus' })],
      row: (f) => [
        el('button', { type: 'button', class: 'db-link mono', text: f.name, title: 'Edit function', onClick: () => edit(f) }),
        el('span', { text: 'Function' }),
        el('span', { class: 'mono', text: f.args || '–' }),
        el('span', { class: 'mono', text: f.returns }),
        el('span', { class: `badge${f.definer ? ' warn' : ''}`, text: f.definer ? 'Definer' : 'Invoker' }),
        actions(f.name, () => [
          { label: 'Edit function', run: () => edit(f) },
          { label: 'Duplicate function', run: () => edit(f, true) },
          { label: 'Delete function', danger: true, run: () => remove(f) }
        ])
      ]
    });
    return list;
  }
};
