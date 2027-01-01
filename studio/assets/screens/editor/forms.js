// Creating, editing, duplicating and deleting tables and columns.
import { el, button, field, iconButton, popover, sheet, toast, confirmDialog, textInput, select } from '../../ui.js';
import { loadMeta, loadTypes, loadTables, ddl } from './common.js';

const ACTIONS = [['a', 'No action', 'The change is refused while rows still refer to the record.'], ['c', 'Cascade', 'Referring rows are changed or deleted too.'],
  ['r', 'Restrict', 'The change is refused at once.'], ['d', 'Set default', 'Referring columns get their default.'], ['n', 'Set NULL', 'Referring columns become NULL.']];

const DEFAULTS = [['none', 'No default'], ['literal', 'Value…'], ['now', 'now()'], ['now_utc', "(now() at time zone 'utc')"], ['today', 'current_date'], ['uuid', 'gen_random_uuid()'], ['auth_uid', 'auth.uid()']];

const check = (label, value, hint) => {
  const input = el('input', { type: 'checkbox' });
  input.checked = value;
  return { input, node: el('label', { class: 'check' }, input, el('span', {}, el('span', { text: label }), hint ? el('span', { class: 'field-hint', text: hint }) : null)) };
};
const choose = (options, value, label) => {
  const s = select(options.map(([v, t]) => ({ value: v, label: t })), { 'aria-label': label });
  s.value = value;
  return s;
};

/// One column being edited; `before` is the catalog's column when it already exists.
function columnState(before, preset = {}) {
  const state = before ? {
    old_name: before.name, name: before.name, type_schema: before.typschema, type_name: before.typname, array: before.array,
    default_kind: before.default && !before.identity ? 'keep' : 'none', default_value: '', nullable: before.nullable,
    unique: !!before.unique, primary: before.pk > 0, identity: !!before.identity, comment: before.comment || ''
  } : { old_name: '', name: '', type_schema: 'pg_catalog', type_name: '', array: false, default_kind: 'none', default_value: '', nullable: true, unique: false, primary: false, identity: false, comment: '', ...preset };
  state.shown = before?.default || '';
  state.was = JSON.stringify(state);
  return state;
}
const spec = (s) => { const { shown, was, ...out } = s; return out; };
const isChanged = (s) => JSON.stringify({ ...s, was: undefined }) !== JSON.stringify({ ...JSON.parse(s.was), was: undefined });

function typeSelect(types, state) {
  const value = (s, n) => JSON.stringify([s, n]);
  const own = types.some((t) => t.schema === state.type_schema && t.name === state.type_name);
  const option = (t) => ({ value: value(t.schema, t.name), label: t.schema === 'pg_catalog' || t.schema === 'public' ? t.name : `${t.schema}.${t.name}` });
  const node = select([
    { value: '', label: 'Choose a column type...' },
    { heading: true, label: 'PostgreSQL data types' },
    ...types.filter((t) => t.schema === 'pg_catalog').map(option),
    { heading: true, label: 'Other types' },
    ...types.filter((t) => t.schema !== 'pg_catalog').map(option),
    ...(!own && state.type_name ? [option({ schema: state.type_schema, name: state.type_name })] : [])
  ], { 'aria-label': 'Type' });
  node.value = state.type_name ? value(state.type_schema, state.type_name) : '';
  node.addEventListener('change', () => {
    [state.type_schema, state.type_name] = node.value ? JSON.parse(node.value) : ['pg_catalog', ''];
  });
  return node;
}

function defaultControl(state) {
  const options = state.shown ? [['keep', `Keep: ${state.shown}`], ...DEFAULTS] : DEFAULTS;
  const kind = choose(options, state.default_kind, 'Default value');
  const value = textInput({ placeholder: 'NULL', 'aria-label': 'Default text', value: state.default_value });
  const sync = () => { value.hidden = kind.value !== 'literal'; kind.disabled = value.disabled = state.identity; };
  kind.addEventListener('change', () => { state.default_kind = kind.value; sync(); });
  value.addEventListener('input', () => { state.default_value = value.value; });
  sync();
  return { node: el('div', { class: 'default-control' }, kind, value), sync };
}

/// Toggles behind the gear of a column row.
function extraOptions(anchor, state, after) {
  const items = [['nullable', 'Is nullable'], ['unique', 'Is unique'], ['array', 'Define as array']];
  if (/^int[248]$/.test(state.type_name)) items.push(['identity', 'Is Identity']);
  const box = el('div', { class: 'stack pop-pad' }, ...items.map(([key, label]) => {
    const c = check(label, state[key]);
    c.input.addEventListener('change', () => { state[key] = c.input.checked; after(); });
    return c.node;
  }), field('Description', (() => {
    const input = textInput({ value: state.comment });
    input.addEventListener('input', () => { state.comment = input.value; });
    return input;
  })()));
  popover(anchor, box, { label: 'Extra options' });
}

/// The second sheet: which columns refer to which.
async function foreignKeySheet({ schema, columns, table, onAdd }) {
  const first = await loadTables(schema);
  const schemaSelect = choose(first.schemas.map((s) => [s, s]), schema, 'Referenced schema');
  const tableSelect = select([{ value: '', label: 'Choose a table' }], { 'aria-label': 'Referenced table' });
  const pairs = el('div', { class: 'stack' });
  const onUpdate = choose(ACTIONS.map(([v, t]) => [v, t]), 'a', 'On update');
  const onDelete = choose(ACTIONS.map(([v, t]) => [v, t]), 'a', 'On delete');
  let other = null;
  let rows = [];
  const fill = (data) => tableSelect.setOptions([{ value: '', label: 'Choose a table' }, ...data.tables.filter((t) => t.kind === 'r' || t.kind === 'p').map((t) => ({ value: t.name, label: t.name }))]);
  fill(first);
  const renderPairs = () => {
    if (!other) { pairs.replaceChildren(); return; }
    pairs.replaceChildren(...rows.map((pair, i) => {
      const mine = choose([['', 'Column'], ...columns.map((c) => [c, c])], pair.from, 'Column of this table');
      const theirs = choose([['', 'Column'], ...other.columns.map((c) => [c.name, `${c.name} ${c.typname}`])], pair.to, 'Referenced column');
      mine.addEventListener('change', () => { pair.from = mine.value; });
      theirs.addEventListener('change', () => { pair.to = theirs.value; });
      return el('div', { class: 'row nowrap' }, mine, el('span', { text: '→' }), theirs, rows.length > 1 ? iconButton('x', 'Remove this pair', () => { rows.splice(i, 1); renderPairs(); }) : null);
    }), button('Add another column', () => { rows.push({ from: '', to: '' }); renderPairs(); }, { class: 'sm' }));
  };
  schemaSelect.addEventListener('change', async () => { other = null; renderPairs(); fill(await loadTables(schemaSelect.value)); });
  tableSelect.addEventListener('change', async () => {
    other = tableSelect.value ? await loadMeta(schemaSelect.value, tableSelect.value) : null;
    const key = other?.columns.find((c) => c.pk === 1);
    rows = [{ from: '', to: key?.name || '' }];
    renderPairs();
  });
  sheet({
    title: `Add foreign key relationship to ${table || 'the new table'}`, width: 560, saveLabel: 'Add relation',
    body: el('div', { class: 'stack' }, field('Select a schema', schemaSelect), field('Select a table to reference to', tableSelect), pairs,
      field('Action if referenced row is updated', onUpdate), field('Action if referenced row is removed', onDelete),
      el('div', { class: 'field-hint' }, ...ACTIONS.map(([, name, text]) => el('div', { text: `${name}: ${text}` })))),
    onSave: async () => {
      if (!other || rows.some((p) => !p.from || !p.to)) throw new Error('Choose a table and a column on both sides.');
      onAdd({ columns: rows.map((p) => p.from), ref_schema: schemaSelect.value, ref_table: tableSelect.value, ref_columns: rows.map((p) => p.to), on_update: onUpdate.value, on_delete: onDelete.value });
      return true;
    }
  });
}

/// The table's CHECK constraints, with add and remove. A failure from PostgreSQL stays in the panel.
function checkSection(meta, onChanged) {
  const box = el('div', { class: 'stack' });
  // Stays the same element, so that the keyboard focus can return to it after an addition.
  const addButton = button('Add check constraint', () => add(), { class: 'sm' });
  const list = el('div', { class: 'stack' });
  box.append(list, addButton);
  async function refresh() {
    const fresh = await loadMeta(meta.schema, meta.name);
    meta.checks = fresh.checks;
    render();
    onChanged();
  }
  function add() {
    const name = textInput({ placeholder: 'constraint_name', autocomplete: 'off', maxlength: '63', 'aria-label': 'Check name' });
    const expression = el('textarea', { class: 'textarea db-code', rows: '4', spellcheck: 'false', 'aria-label': 'Check expression' });
    const error = el('div', { class: 'error-box', role: 'alert', hidden: true });
    sheet({
      title: 'Add check constraint', width: 560, saveLabel: 'Add constraint',
      body: el('div', { class: 'stack' },
        field('Name', name),
        field('Expression', expression, 'A boolean expression over the columns of the table.'), error),
      onSave: async () => {
        error.hidden = true;
        if (!name.value.trim()) throw new Error('Give the constraint a name');
        if (!expression.value.trim()) throw new Error('Write an expression');
        try {
          await ddl({ op: 'add_check', schema: meta.schema, table: meta.name,
            check: { name: name.value.trim(), expression: expression.value.trim() } });
          toast(`Added check constraint ${name.value.trim()}`, 'ok');
          await refresh();
          return true;
        } catch (err) {
          error.textContent = err.message || 'The constraint could not be added.';
          error.hidden = false;
          expression.focus();
          return false;
        }
      }
    });
  }
  async function remove(c) {
    const ok = await confirmDialog({ title: `Remove check constraint ${c.name}`,
      text: `The constraint "${c.name}" is removed from ${meta.name}.`, confirmLabel: 'Remove', danger: true });
    if (!ok) return;
    try {
      await ddl({ op: 'drop_check', schema: meta.schema, table: meta.name, drop_check: c.name });
      toast(`Removed check constraint ${c.name}`, 'ok');
      await refresh();
    } catch (err) { toast(err.message, 'error', 9000); }
  }
  function render() {
    const checks = meta.checks || [];
    list.replaceChildren(...checks.map((c) => el('div', { class: 'fk-card' },
      el('span', { class: 'mono truncate', text: c.name, title: c.expression }),
      el('span', { class: 'field-hint truncate', text: c.expression }),
      el('span', { class: 'spacer' }),
      button('Remove', () => remove(c), { class: 'sm', 'aria-label': `Remove check ${c.name}` }))),
      checks.length ? '' : el('span', { class: 'field-hint', text: 'No check constraints.' }));
  }
  render();
  return box;
}

/// Create a table, or edit one when `meta` is given.
export async function tableSheet({ schema, meta, onSaved }) {
  const { types } = await loadTypes();
  const name = textInput({ value: meta?.name || '', autocomplete: 'off', 'aria-label': 'Name' });
  const comment = textInput({ value: meta?.comment || '', placeholder: 'Optional' });
  const rls = check('Enable Row Level Security (RLS)', meta ? meta.rls : true, 'Restrict access to your table by enabling RLS and writing Postgres policies.');
  rls.input.addEventListener('change', async () => {
    if (rls.input.checked) return;
    const ok = await confirmDialog({ title: 'Disable Row Level Security', text: 'This table will become publicly readable and writable. Anyone can view, add, update, or delete data in this table, and existing RLS policies will no longer apply.', confirmLabel: 'Disable RLS', danger: true });
    if (!ok) rls.input.checked = true;
  });
  const columns = meta ? meta.columns.map((c) => columnState(c)) : [
    columnState(null, { name: 'id', type_name: 'int8', identity: true, primary: true, nullable: false }),
    columnState(null, { name: 'created_at', type_name: 'timestamptz', default_kind: 'now', nullable: false })
  ];
  const dropped = [];
  const droppedKeys = [];
  const newKeys = [];
  const list = el('div', { class: 'column-list' });
  const keyList = el('div', { class: 'stack' });
  let touched = false;

  function renderColumns() {
    list.replaceChildren(el('div', { class: 'column-row head' }, el('span', { text: 'Name' }), el('span', { text: 'Type' }), el('span', { text: 'Default value' }), el('span', { text: 'Primary' }), el('span')),
      ...columns.map((state, i) => {
        const input = textInput({ value: state.name, placeholder: 'column_name', 'aria-label': 'Column name' });
        input.addEventListener('input', () => { state.name = input.value; });
        const dflt = defaultControl(state);
        const primary = el('input', { type: 'checkbox', 'aria-label': 'Primary key' });
        primary.checked = state.primary;
        primary.addEventListener('change', () => { state.primary = primary.checked; if (primary.checked) state.nullable = false; });
        const gear = iconButton('settings', 'Extra options', () => extraOptions(gear, state, dflt.sync));
        return el('div', { class: 'column-row' }, input, typeSelect(types, state), dflt.node, el('span', { class: 'center' }, primary),
          el('span', { class: 'row nowrap' }, gear, iconButton('x', `Remove column ${state.name}`, async () => {
            if (state.old_name) {
              const ok = await confirmDialog({ title: `Remove column "${state.old_name}"`, text: 'The column and its data are deleted when you save the table.', confirmLabel: 'Remove', danger: true });
              if (!ok) return;
              dropped.push(state.old_name);
            }
            columns.splice(i, 1);
            touched = true;
            renderColumns();
          })));
      }));
  }
  function renderKeys() {
    const card = (tag, text, actionLabel, action) => el('div', { class: 'fk-card' }, el('span', { class: `badge ${tag === 'ADD' ? 'ok' : ''}`, text: tag }), el('span', { class: 'mono truncate', text }), el('span', { class: 'spacer' }), button(actionLabel, action, { class: 'sm' }));
    keyList.replaceChildren(
      ...(meta?.foreign_keys || []).filter((k) => !droppedKeys.includes(k.name)).map((k) => card('KEY', `${k.columns.join(', ')} → ${k.schema}.${k.table}.${k.ref_columns.join(', ')}`, 'Remove', () => { droppedKeys.push(k.name); renderKeys(); })),
      ...newKeys.map((k, i) => card('ADD', `${k.columns.join(', ')} → ${k.ref_schema}.${k.ref_table}.${k.ref_columns.join(', ')}`, 'Remove', () => { newKeys.splice(i, 1); renderKeys(); })),
      button('Add foreign key relation', () => foreignKeySheet({ schema, table: name.value, columns: columns.map((c) => c.name).filter(Boolean), onAdd: (fk) => {
        newKeys.push(fk);
        // The referring column takes the type of what it refers to.
        loadMeta(fk.ref_schema, fk.ref_table).then((other) => {
          fk.columns.forEach((col, i) => {
            const state = columns.find((c) => c.name === col && !c.old_name);
            const target = other.columns.find((c) => c.name === fk.ref_columns[i]);
            if (state && target) Object.assign(state, { type_schema: target.typschema, type_name: target.typname, array: target.array });
          });
          renderColumns();
        });
        renderKeys();
      } }).catch((err) => toast(err.message, 'error')), { class: 'sm' }));
  }
  renderColumns();
  renderKeys();

  const body = el('div', { class: 'stack' }, field('Name', name), field('Description', comment), rls.node,
    el('div', { class: 'info-box', text: 'With RLS on, policies are required before API clients can query data.' }),
    el('h3', { class: 'section-title', text: 'Columns' }), list,
    button('Add column', () => { columns.push(columnState(null)); renderColumns(); list.lastChild.querySelector('input').focus(); }, { class: 'sm' }),
    el('h3', { class: 'section-title', text: 'Foreign keys' }), keyList,
    meta ? el('h3', { class: 'section-title', text: 'Check constraints' }) : null,
    meta ? checkSection(meta, () => onSaved(meta.name)) : null);
  body.addEventListener('input', () => { touched = true; });
  body.addEventListener('change', () => { touched = true; });

  sheet({
    title: meta ? `Update table ${meta.name}` : `Create a new table under ${schema}`, width: 768, body,
    dirty: () => touched || newKeys.length > 0 || droppedKeys.length > 0,
    onSave: async () => {
      if (!name.value.trim()) throw new Error('Please assign a name for your table');
      const blank = columns.find((c) => !c.name || !c.type_name);
      if (blank) throw new Error(blank.name ? `Choose a type for the column "${blank.name}"` : 'Every column needs a name');
      if (meta) {
        await ddl({ op: 'update_table', schema, table: meta.name, new_name: name.value, comment: comment.value !== (meta.comment || '') ? comment.value : null,
          rls: rls.input.checked !== meta.rls ? rls.input.checked : null,
          columns: columns.filter((c) => !c.old_name).map(spec), alter: columns.filter((c) => c.old_name && isChanged(c)).map(spec),
          drop_columns: dropped, foreign_keys: newKeys, drop_constraints: droppedKeys });
        toast(`Updated table ${name.value}`, 'ok');
      } else {
        await ddl({ op: 'create_table', schema, table: name.value, comment: comment.value, rls: rls.input.checked, columns: columns.map(spec), foreign_keys: newKeys });
        toast(`Table ${name.value} is good to go!`, 'ok');
      }
      onSaved(name.value);
      return true;
    }
  });
}

/// Add a column, or edit `column` of the table.
export async function columnSheet({ schema, meta, column, onSaved }) {
  const { types } = await loadTypes();
  const state = columnState(column || null);
  const name = textInput({ value: state.name, placeholder: 'column_name', autocomplete: 'off' });
  name.addEventListener('input', () => { state.name = name.value; });
  const comment = textInput({ value: state.comment, placeholder: 'Optional' });
  comment.addEventListener('input', () => { state.comment = comment.value; });
  const dflt = defaultControl(state);
  const toggle = (key, label, hint) => {
    const c = check(label, state[key], hint);
    c.input.addEventListener('change', () => { state[key] = c.input.checked; dflt.sync(); });
    return c.node;
  };
  const newKeys = [];
  const droppedKeys = [];
  const keys = el('div', { class: 'stack' });
  function renderKeys() {
    const own = (meta.foreign_keys || []).filter((k) => column && k.columns.includes(column.name) && !droppedKeys.includes(k.name));
    keys.replaceChildren(
      ...own.map((k) => el('div', { class: 'fk-card' }, el('span', { class: 'mono truncate', text: `${k.columns.join(', ')} → ${k.schema}.${k.table}.${k.ref_columns.join(', ')}` }), el('span', { class: 'spacer' }), button('Remove', () => { droppedKeys.push(k.name); renderKeys(); }, { class: 'sm' }))),
      ...newKeys.map((k, i) => el('div', { class: 'fk-card' }, el('span', { class: 'badge ok', text: 'ADD' }), el('span', { class: 'mono truncate', text: `→ ${k.ref_schema}.${k.ref_table}.${k.ref_columns.join(', ')}` }), el('span', { class: 'spacer' }), button('Remove', () => { newKeys.splice(i, 1); renderKeys(); }, { class: 'sm' }))),
      button('Add foreign key', () => {
        if (!state.name) { toast('Name the column first.', 'error'); return; }
        foreignKeySheet({ schema, table: meta.name, columns: [state.name], onAdd: (fk) => { newKeys.push(fk); renderKeys(); } }).catch((err) => toast(err.message, 'error'));
      }, { class: 'sm' }));
  }
  renderKeys();
  sheet({
    title: column ? `Update column ${column.name} from ${meta.name}` : `Add new column to ${meta.name}`, body: el('div', { class: 'stack' },
      el('h3', { class: 'section-title first', text: 'General' }), field('Name', name, 'Use lowercase and underscores, for example column_name'), field('Description', comment),
      el('h3', { class: 'section-title', text: 'Data Type' }), field('Type', typeSelect(types, state)), toggle('array', 'Define as array'), field('Default Value', dflt.node, 'A value, or one of the listed expressions'),
      el('h3', { class: 'section-title', text: 'Foreign Keys' }), keys,
      el('h3', { class: 'section-title', text: 'Constraints' }), toggle('primary', 'Is Primary Key'), toggle('nullable', 'Allow Nullable'), toggle('unique', 'Is unique'), toggle('identity', 'Is Identity', 'int2, int4 and int8 only'),
      el('h3', { class: 'section-title', text: 'Check constraints' }), checkSection(meta, onSaved)),
    dirty: () => isChanged(state) || newKeys.length > 0 || droppedKeys.length > 0,
    onSave: async () => {
      if (!state.name || !state.type_name) throw new Error('A column needs a name and a type');
      const change = column ? { alter: isChanged(state) ? [spec(state)] : [] } : { columns: [spec(state)] };
      await ddl({ op: 'update_table', schema, table: meta.name, ...change, foreign_keys: newKeys, drop_constraints: droppedKeys });
      toast(column ? `Updated column ${state.name}` : `Added column ${state.name}`, 'ok');
      onSaved();
      return true;
    }
  });
}

export function duplicateSheet({ schema, meta, onSaved }) {
  const name = textInput({ value: `${meta.name}_duplicate` });
  const comment = textInput({ value: meta.comment || '', placeholder: 'Optional' });
  const rls = check('Enable Row Level Security (RLS)', meta.rls, 'Policies are not copied.');
  const data = check('Duplicate table entries', false, 'This will copy all the data in the table into the new table');
  sheet({
    title: `Duplicate table ${meta.name}`, width: 560,
    body: el('div', { class: 'stack' }, field('Name', name), field('Description', comment), rls.node, data.node),
    onSave: async () => {
      await ddl({ op: 'duplicate_table', schema, table: meta.name, new_name: name.value, comment: comment.value, rls: rls.input.checked, data: data.input.checked });
      toast(`Duplicated into ${name.value}`, 'ok');
      onSaved(name.value);
      return true;
    }
  });
}

export async function dropTable(schema, table, onDone) {
  const answer = await confirmDialog({ title: `Confirm deletion of table "${table}"`, text: 'Are you sure you want to delete the selected table? This action cannot be undone.',
    checkbox: { label: 'Drop table with cascade?', hint: 'Deletes the table and its dependent objects' }, confirmLabel: 'Delete', danger: true });
  if (!answer) return;
  try { await ddl({ op: 'drop_table', schema, table, cascade: answer.checked }); toast(`Deleted table ${table}`, 'ok'); onDone(); }
  catch (err) { toast(err.message, 'error', 9000); }
}

export async function dropColumn(schema, table, column, onDone) {
  const answer = await confirmDialog({ title: `Confirm deletion of column "${column}"`, text: 'Are you sure you want to delete the selected column? This action cannot be undone.',
    checkbox: { label: 'Drop column with cascade?', hint: 'Deletes the column and its dependent objects' }, confirmLabel: 'Delete', danger: true });
  if (!answer) return;
  try { await ddl({ op: 'drop_column', schema, table, column, cascade: answer.checked }); toast(`Deleted column ${column}`, 'ok'); onDone(); }
  catch (err) { toast(err.message, 'error', 9000); }
}
