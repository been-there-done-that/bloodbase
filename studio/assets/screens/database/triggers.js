// Database > Triggers: data triggers of a schema and event triggers of the database.
import { api, post, qs } from '../../api.js';
import { el, button, field, textInput, select, sheet, confirmDialog, toast, useStyle, copyText } from '../../ui.js';
import { listPage, actions, toggle, check, failure } from './common.js';

const EVENTS = ['ddl_command_start', 'ddl_command_end', 'sql_drop', 'table_rewrite'];
const pair = (x) => JSON.stringify([x.schema, x.name]);
const pairs = (list) => list.map((x) => ({ value: pair(x), label: `${x.schema}.${x.name}` }));

function tabs(ctx, current) {
  const bar = el('div', { class: 'db-tabs', role: 'tablist' }, ...[['data', 'Data'], ['event', 'Event']].map(([id, label]) =>
    el('button', { type: 'button', role: 'tab', 'aria-selected': String(current === id), text: label, onClick: () => { if (id !== current) ctx.go('database/triggers', id === 'event' ? { tab: 'event' } : {}); } })));
  return el('div', { class: 'db-tabs-row' }, bar,
    el('a', { class: 'btn sm', href: ctx.href('integrations/database_webhooks'), text: 'Database Webhooks' }));
}

const nameField = (value) => textInput({ value: value || '', autocomplete: 'off', maxlength: '63' });

async function showDefinition(path, title) {
  try {
    const out = await api(path);
    sheet({
      title: `Definition: ${title}`, width: 680,
      body: el('div', { class: 'stack' }, el('pre', { class: 'db-pre mono', text: out.definition }),
        el('div', { class: 'row' }, button('Copy SQL', () => copyText(out.definition, 'SQL copied'), { class: 'sm' })))
    });
  } catch (err) { failure(err); }
}

async function triggerSheet({ schema, row, onSaved }) {
  const [choices, current] = await Promise.all([api('/api/database/triggers/choices'),
    row ? api(`/api/database/triggers/one${qs({ id: row.id })}`) : null]);
  const functions = choices.functions.filter((f) => !f.event);
  const tables = [...choices.tables].sort((a, b) => (a.schema !== schema) - (b.schema !== schema));
  const name = nameField(current?.name);
  const table = select([{ value: '', label: 'Choose a table' }, ...pairs(tables)], { 'aria-label': 'Table' });
  if (current) table.value = pair({ schema: current.schema, name: current.table });
  const events = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'].map((e) => ({ e, ...check(e[0] + e.slice(1).toLowerCase(), current?.events.includes(e)) }));
  const activation = select([{ value: 'BEFORE', label: 'Before the event' }, { value: 'AFTER', label: 'After the event' }, { value: 'INSTEAD OF', label: 'Instead of the event (views)' }], { 'aria-label': 'Trigger type' });
  activation.value = current?.activation || 'AFTER';
  const orientation = select([{ value: 'ROW', label: 'Row' }, { value: 'STATEMENT', label: 'Statement' }], { 'aria-label': 'Orientation' });
  orientation.value = current?.orientation || 'ROW';
  const fn = select([{ value: '', label: 'Choose a function to trigger' }, ...pairs(functions)], { 'aria-label': 'Function to trigger' });
  if (current) fn.value = pair({ schema: current.function_schema, name: current.function_name });
  const request = () => {
    const [ts, tn] = table.value ? JSON.parse(table.value) : ['', ''];
    const [fs, fname] = fn.value ? JSON.parse(fn.value) : ['', ''];
    return { name: name.value.trim(), schema: ts, table: tn, function_schema: fs, function_name: fname, activation: activation.value, orientation: orientation.value,
      events: events.filter((x) => x.input.checked).map((x) => x.e), condition: current?.condition || '', function_args: current?.function_args || [] };
  };
  const before = JSON.stringify(request());
  sheet({
    title: row ? `Edit trigger ${row.name}` : 'Create a new database trigger', width: 600, saveLabel: row ? 'Save trigger' : 'Create trigger',
    dirty: () => JSON.stringify(request()) !== before,
    body: el('div', { class: 'stack' }, field('Name of trigger', name, 'Do not use spaces.'), field('Table', table, 'The trigger watches for changes on this table'),
      el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Events' }), el('div', { class: 'db-checks', role: 'group', 'aria-label': 'Events' }, ...events.map((x) => x.node))),
      field('Trigger type', activation), field('Orientation', orientation, 'Row fires once for each changed row, Statement once for each statement.'),
      field('Function to trigger', fn, functions.length ? 'Functions that take no arguments and return trigger' : 'No function returns trigger yet. Create one under Functions.'),
      current?.condition ? el('div', { class: 'info-box' }, 'Fires only when ', el('code', { class: 'mono', text: current.condition }), '. The condition is kept.') : null),
    onSave: async () => {
      const ask = request();
      if (!ask.name) throw new Error('Please provide a name for the trigger');
      if (!ask.table) throw new Error('Choose a table');
      if (!ask.events.length) throw new Error('Choose at least one event');
      if (!ask.function_name) throw new Error('Choose a function to trigger');
      await post(`/api/database/triggers/save${qs({ id: row?.id })}`, ask);
      toast(row ? `Updated trigger ${ask.name}` : `Created trigger ${ask.name}`, 'ok');
      onSaved();
      return true;
    }
  });
}

/// Rename only, for a trigger the form cannot describe in full.
function renameSheet({ row, onSaved }) {
  const name = nameField(row.name);
  sheet({
    title: `Rename trigger ${row.name}`, width: 480,
    body: el('div', { class: 'stack' }, el('div', { class: 'info-box', text: 'This trigger names columns or transition tables, so only its name can be changed here.' }), field('Name of trigger', name)),
    onSave: async () => {
      await post(`/api/database/triggers/change${qs({ id: row.id })}`, { name: name.value.trim() });
      toast('Trigger renamed', 'ok');
      onSaved();
      return true;
    }
  });
}

function dataTriggers(ctx) {
  let list;
  const create = () => triggerSheet({ schema: list.schema, onSaved: () => list.reload() }).catch(failure);
  const edit = (row) => (row.editable ? triggerSheet({ schema: list.schema, row, onSaved: () => list.reload() }).catch(failure) : renameSheet({ row, onSaved: () => list.reload() }));
  const remove = async (t) => {
    const ok = await confirmDialog({ title: `Delete trigger ${t.name}`, text: `The trigger ${t.name} on ${t.table} is deleted. This cannot be undone.`, confirmLabel: 'Delete', danger: true });
    if (!ok) return;
    try { await post(`/api/database/triggers/delete${qs({ id: t.id })}`, {}); toast(`Deleted trigger ${t.name}`, 'ok'); list.reload(); }
    catch (err) { failure(err); }
  };
  list = listPage(ctx, {
    path: 'database/triggers', title: 'Database Triggers', sub: 'Run a function automatically when rows change', head: tabs(ctx, 'data'), endpoint: '/api/database/triggers',
    schema: true, placeholder: 'Search for a trigger', noun: 'triggers',
    columns: [{ label: 'Name' }, { label: 'Table' }, { label: 'Function' }, { label: 'Events' }, { label: 'Orientation', class: 'tight' }, { label: 'Enabled', class: 'tight' }, { label: '', class: 'end' }],
    empty: ['Add your first trigger', 'A trigger runs a function when rows are added, changed or removed.'],
    emptyActions: () => [button('New trigger', create, { class: 'primary', icon: 'plus' })],
    tools: () => [button('New trigger', create, { class: 'primary', icon: 'plus' })],
    row: (t) => [
      el('button', { type: 'button', class: 'db-link mono', text: t.name, title: 'Edit trigger', onClick: () => edit(t) }),
      el('span', { class: 'mono', text: t.table }),
      el('span', { class: 'mono', text: `${t.function_schema}.${t.function_name}` }),
      el('div', { class: 'row' }, ...t.events.map((e) => el('span', { class: 'badge', text: `${t.activation} ${e}` }))),
      el('span', { text: t.orientation }),
      toggle(`Trigger ${t.name} enabled`, t.enabled, async (on) => {
        await post(`/api/database/triggers/change${qs({ id: t.id })}`, { enabled_mode: on ? 'ORIGIN' : 'DISABLED' });
        t.enabled = on;
        toast(`Trigger ${t.name} ${on ? 'enabled' : 'disabled'}`, 'ok');
      }),
      actions(t.name, () => [{ label: 'Edit trigger', run: () => edit(t) },
        { label: 'View definition', run: () => showDefinition(`/api/database/triggers/definition${qs({ id: t.id })}`, t.name) },
        { label: 'Delete trigger', danger: true, run: () => remove(t) }])
    ]
  });
  return list;
}

async function eventSheet({ row, onSaved }) {
  const functions = (await api('/api/database/triggers/choices')).functions.filter((f) => f.event);
  const name = nameField(row?.name);
  const event = select(EVENTS, { 'aria-label': 'Event' });
  event.value = row?.event || 'ddl_command_end';
  const fn = select([{ value: '', label: 'Choose a function to trigger' }, ...pairs(functions)], { 'aria-label': 'Function to trigger' });
  if (row) fn.value = pair({ schema: row.function_schema, name: row.function_name });
  const tags = textInput({ value: (row?.tags || []).join(', '), placeholder: 'CREATE TABLE, ALTER TABLE', autocomplete: 'off' });
  const request = () => {
    const [fs, fname] = fn.value ? JSON.parse(fn.value) : ['', ''];
    return { original: row?.name || '', name: name.value.trim(), event: event.value, function_schema: fs, function_name: fname, tags: tags.value.split(',').map((t) => t.trim()).filter(Boolean) };
  };
  const before = JSON.stringify(request());
  sheet({
    title: row ? `Edit event trigger ${row.name}` : 'Create a new event trigger', width: 600, saveLabel: row ? 'Save trigger' : 'Create trigger',
    dirty: () => JSON.stringify(request()) !== before,
    body: el('div', { class: 'stack' }, field('Name of trigger', name), field('Event', event),
      field('Function to trigger', fn, functions.length ? 'Functions that return event_trigger' : 'No function returns event_trigger yet. Create one under Functions.'),
      field('Only for these commands (optional)', tags, 'Command tags separated by commas; empty means every command.')),
    onSave: async () => {
      const ask = request();
      if (!ask.name) throw new Error('Please provide a name for the trigger');
      if (!ask.function_name) throw new Error('Choose a function to trigger');
      await post('/api/database/event-triggers/save', ask);
      toast(row ? `Updated event trigger ${ask.name}` : `Created event trigger ${ask.name}`, 'ok');
      onSaved();
      return true;
    }
  });
}

function eventTriggers(ctx) {
  let list;
  const open = (row) => eventSheet({ row, onSaved: () => list.reload() }).catch(failure);
  const remove = async (t) => {
    const ok = await confirmDialog({ title: `Delete event trigger ${t.name}`, text: 'The event trigger is deleted; its function stays. This cannot be undone.', confirmLabel: 'Delete', danger: true });
    if (!ok) return;
    try { await post('/api/database/event-triggers/delete', { name: t.name }); toast(`Deleted event trigger ${t.name}`, 'ok'); list.reload(); }
    catch (err) { failure(err); }
  };
  list = listPage(ctx, {
    path: 'database/triggers', title: 'Database Triggers', sub: 'Run a function when the structure of the database changes', head: tabs(ctx, 'event'), endpoint: '/api/database/event-triggers',
    placeholder: 'Search for a trigger', noun: 'event triggers', params: () => ({ tab: 'event' }),
    local: { rows: (d) => d.rows, match: (t, q) => t.name.toLowerCase().includes(q) },
    columns: [{ label: 'Name' }, { label: 'Event' }, { label: 'Function' }, { label: 'Tags' }, { label: 'Owner' }, { label: 'Enabled', class: 'tight' }, { label: '', class: 'end' }],
    empty: ['No event triggers yet', 'Event triggers run on database-wide events such as creating or dropping a table.'],
    emptyActions: () => [button('New trigger', () => open(null), { class: 'primary', icon: 'plus' })],
    tools: () => [button('New trigger', () => open(null), { class: 'primary', icon: 'plus' })],
    row: (t) => [
      el('button', { type: 'button', class: 'db-link mono', text: t.name, title: 'Edit event trigger', onClick: () => open(t) }),
      el('span', { class: 'mono', text: t.event }),
      el('span', { class: 'mono', text: `${t.function_schema}.${t.function_name}` }),
      el('span', { text: t.tags.join(', ') || 'all' }),
      el('span', { text: t.owner }),
      toggle(`Event trigger ${t.name} enabled`, t.enabled, async (on) => {
        await post('/api/database/event-triggers/switch', { name: t.name, enable: on });
        t.enabled = on;
        toast(`Event trigger ${t.name} ${on ? 'enabled' : 'disabled'}`, 'ok');
      }),
      actions(t.name, () => [{ label: 'Edit trigger', run: () => open(t) },
        { label: 'View definition', run: () => showDefinition(`/api/database/event-triggers/definition${qs({ name: t.name })}`, t.name) },
        { label: 'Delete trigger', danger: true, run: () => remove(t) }])
    ]
  });
  return list;
}

export default {
  id: 'database/triggers',
  css: '/assets/screens/database.css',
  mount(ctx) {
    useStyle('/assets/screens/editor.css');
    const build = (c) => (c.query.get('tab') === 'event' ? eventTriggers(c) : dataTriggers(c));
    let tab = ctx.query.get('tab') === 'event';
    let view = build(ctx);
    return {
      update(next) {
        const now = next.query.get('tab') === 'event';
        if (now === tab) { view.update(next); return; }
        view.destroy();
        next.main.replaceChildren();
        tab = now;
        view = build(next);
      },
      destroy() { view.destroy(); }
    };
  }
};
