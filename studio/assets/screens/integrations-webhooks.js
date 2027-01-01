// Integrations > Database Webhooks: list webhooks, add and edit them in a side panel, and show
// the last 100 call results. Header values are sent only when one webhook is opened for editing.
import { api, post, qs } from '../api.js';
import { el, button, iconButton, field, textInput, select, sheet, dialog, toast, useStyle } from '../ui.js';
import { listPage, actions, toggle, check, failure } from './database/common.js';

const baseOf = (ctx) => (ctx.meta.public_url || location.origin).replace(/\/+$/, '');
const functionUrl = (ctx, name) => `${baseOf(ctx)}/functions/v1/${encodeURIComponent(name)}`;
const pair = (x) => JSON.stringify([x.schema, x.name]);

function pairRows(addLabel, nameLabel, valueLabel, initial = []) {
  const list = el('div', { class: 'db-list' });
  const items = [];
  const add = (value = {}) => {
    const name = textInput({ value: value.name || '', placeholder: nameLabel, 'aria-label': nameLabel, autocomplete: 'off' });
    const val = textInput({ value: value.value || '', placeholder: valueLabel, 'aria-label': valueLabel, autocomplete: 'off' });
    const item = { name, val };
    const line = el('div', { class: 'db-line webhook-pair' }, name, val,
      iconButton('x', `Remove ${nameLabel.toLowerCase()}`, () => {
        items.splice(items.indexOf(item), 1);
        line.remove();
        box.dispatchEvent(new Event('input', { bubbles: true }));
      }));
    items.push(item);
    list.append(line);
    return line;
  };
  const addButton = button(addLabel, () => add().querySelector('input').focus(), { class: 'sm' });
  const box = el('div', { class: 'db-list' }, list, el('div', {}, addButton));
  initial.forEach(add);
  return { node: box, values: () => items.map((x) => ({ name: x.name.value, value: x.val.value })).filter((x) => x.name !== '' || x.value !== '') };
}

function readOnlySheet(current) {
  sheet({
    title: `Webhook ${current.name}`, width: 520,
    body: el('div', { class: 'stack' },
      el('div', { class: 'info-box', text: `This webhook cannot be changed in the form: ${current.editable_reason || 'it has settings the form does not manage'}. Edit it in the SQL Editor.` }),
      el('dl', { class: 'db-facts' },
        el('dt', { text: 'Table' }), el('dd', { class: 'mono', text: `${current.schema}.${current.table}` }),
        el('dt', { text: 'Events' }), el('dd', { text: (current.events || []).join(', ') }),
        el('dt', { text: 'Method' }), el('dd', { class: 'mono', text: current.method }),
        el('dt', { text: 'Address' }), el('dd', { class: 'mono webhook-address', text: current.address })))
  });
}

async function webhookSheet(ctx, row, canCreate, onSaved) {
  const [choices, current] = await Promise.all([
    api('/api/database/webhooks/choices'),
    row ? api(`/api/database/webhooks/one${qs({ id: row.id })}`) : Promise.resolve(null)
  ]);
  if (current && !current.editable) { readOnlySheet(current); return; }
  if (current && !canCreate) {
    sheet({
      title: `Webhook ${current.name}`, width: 520,
      body: el('div', { class: 'stack' },
        el('div', { class: 'info-box', text: 'New and changed webhooks cannot be saved here right now: database webhooks are turned off on this server.' }),
        el('dl', { class: 'db-facts' },
          el('dt', { text: 'Table' }), el('dd', { class: 'mono', text: `${current.schema}.${current.table}` }),
          el('dt', { text: 'Address' }), el('dd', { class: 'mono webhook-address', text: current.address })))
    });
    return;
  }

  const functions = choices.functions || [];
  const edgeName = current ? functions.find((n) => current.address === functionUrl(ctx, n)) : null;
  const name = textInput({ value: current?.name || '', autocomplete: 'off', maxlength: '63', 'aria-label': 'Name' });
  const table = select([{ value: '', label: 'Choose a table' }, ...(choices.tables || []).map((t) => ({ value: pair(t), label: `${t.schema}.${t.name}` }))], { 'aria-label': 'Table' });
  if (current) table.value = pair({ schema: current.schema, name: current.table });
  const events = ['INSERT', 'UPDATE', 'DELETE'].map((e) => ({ e, ...check(e[0] + e.slice(1).toLowerCase(), current?.events.includes(e)) }));
  const typeOptions = [{ value: 'http', label: 'HTTP Request' }];
  if (functions.length) typeOptions.push({ value: 'edge', label: 'Edge Function' });
  const kind = select(typeOptions, { 'aria-label': 'Type of webhook' });
  kind.value = edgeName ? 'edge' : 'http';
  const fn = select([{ value: '', label: 'Choose a function' }, ...functions.map((n) => ({ value: n, label: n }))], { 'aria-label': 'Edge Function' });
  if (edgeName) fn.value = edgeName;
  const authHeader = select([{ value: '', label: 'Do not add' }, { value: 'secret', label: 'Add secret key' }], { 'aria-label': 'Authorization header' });
  const existingAuth = (current?.headers || []).some((h) => h.name.toLowerCase() === 'authorization');
  authHeader.value = kind.value === 'edge' ? (existingAuth ? '' : 'secret') : '';
  const method = select(['POST', 'GET'], { 'aria-label': 'Method' });
  method.value = current?.method === 'GET' ? 'GET' : 'POST';
  const address = textInput({ value: current?.address || '', placeholder: 'https://example.com/webhook', autocomplete: 'off', 'aria-label': 'Address' });
  const timeout = textInput({ type: 'number', min: '1000', max: '10000', step: '100', value: String(current?.timeout || 2000), 'aria-label': 'Timeout (ms)' });
  const headers = pairRows('Add header', 'Header name', 'Header value',
    current ? current.headers.map((h) => ({ name: h.name, value: h.value })) : [{}]);
  const params = pairRows('Add parameter', 'Parameter name', 'Parameter value',
    current ? current.params.map((p) => ({ name: p.name, value: p.value })) : [{}]);
  const edgeFields = el('div', { class: 'stack' },
    field('Edge Function', fn, 'The address is filled from the function and calls go through /functions/v1.'),
    field('Authorization header', authHeader, 'Add secret key stores Authorization: Bearer with the server secret key in the trigger.'));
  const addressField = field('Address', address, 'Only http:// and https:// addresses are called; redirects are not followed.');

  const syncEdge = () => {
    const edge = kind.value === 'edge';
    edgeFields.hidden = !edge;
    address.readOnly = edge;
    if (edge) {
      if (fn.value) address.value = functionUrl(ctx, fn.value);
      method.value = 'POST';
    }
  };
  kind.addEventListener('change', () => {
    if (kind.value === 'edge' && !fn.value && functions.length) {
      fn.value = functions[0];
      authHeader.value = 'secret';
    }
    syncEdge();
  });
  fn.addEventListener('change', () => {
    if (kind.value === 'edge' && fn.value) address.value = functionUrl(ctx, fn.value);
  });
  syncEdge();

  const tablePair = () => table.value ? JSON.parse(table.value) : ['', ''];
  const state = () => JSON.stringify({
    name: name.value.trim(), table: table.value, events: events.filter((x) => x.input.checked).map((x) => x.e),
    kind: kind.value, function_name: fn.value, method: method.value, address: address.value.trim(), timeout: timeout.value,
    auth: authHeader.value, headers: headers.values(), params: params.values()
  });
  const before = state();
  const payload = () => {
    const [schema, tableName] = tablePair();
    return {
      id: current?.id || '', name: name.value.trim(), schema, table: tableName,
      events: events.filter((x) => x.input.checked).map((x) => x.e.toLowerCase()),
      kind: kind.value, function_name: fn.value, method: method.value, address: address.value.trim(),
      timeout: Number(timeout.value), headers: headers.values(), params: params.values(),
      add_secret_key: kind.value === 'edge' && authHeader.value === 'secret'
    };
  };
  sheet({
    title: current ? `Edit webhook ${current.name}` : 'Create a webhook', width: 640,
    saveLabel: current ? 'Save webhook' : 'Create webhook', dirty: () => state() !== before,
    body: el('div', { class: 'stack' },
      field('Name', name, 'Shown in this list and used as the trigger name.'),
      field('Table', table, 'The webhook fires after row changes on this table.'),
      el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Events' }),
        el('div', { class: 'db-checks', role: 'group', 'aria-label': 'Events' }, ...events.map((x) => x.node))),
      field('Type of webhook', kind, functions.length ? 'HTTP Request calls an address; Edge Function calls one of your functions.' : 'Edge Functions are not configured on this server.'),
      edgeFields, field('Method', method), addressField,
      field('Timeout (ms)', timeout, 'Between 1,000 and 10,000 milliseconds.'),
      el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'HTTP Headers' }), headers.node,
        el('span', { class: 'field-hint', text: 'Header values are secrets: the list shows only their names.' })),
      el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'URL Query Parameters' }), params.node,
        el('span', { class: 'field-hint', text: 'Appended to the address for GET or POST.' }))),
    onSave: async () => {
      const ask = payload();
      if (!ask.name) throw new Error('Please provide a name for the webhook');
      if (!ask.schema || !ask.table) throw new Error('Choose a table');
      if (!ask.events.length) throw new Error('Choose at least one event');
      if (ask.kind === 'edge' && !ask.function_name) throw new Error('Choose an Edge Function');
      if (!/^https?:\/\/\S+/.test(ask.address)) throw new Error('Enter an http:// or https:// address');
      if (!Number.isInteger(ask.timeout) || ask.timeout < 1000 || ask.timeout > 10000) throw new Error('Timeout must be between 1000 and 10000 ms');
      for (const h of ask.headers) {
        if (!h.name) throw new Error('Every header needs a name');
        if (/[\r\n\0]/.test(h.name) || /[\r\n\0]/.test(h.value)) throw new Error('Header names and values cannot contain line breaks.');
      }
      for (const p of ask.params) if (!p.name) throw new Error('Every query parameter needs a name');
      await post('/api/database/webhooks/save', ask);
      toast(current ? `Updated webhook ${ask.name}` : `Created webhook ${ask.name}`, 'ok');
      onSaved();
      return true;
    }
  });
}

function deleteWebhook(w, reload) {
  const typed = textInput({ autocomplete: 'off', 'aria-label': 'Webhook name' });
  const go = button('Delete webhook', async () => {
    go.disabled = true;
    try {
      await post('/api/database/webhooks/delete', { id: w.id, name: w.name });
      toast(`Deleted webhook ${w.name}`, 'ok');
      d.close();
      reload();
    } catch (err) { toast(err.message, 'error', 9000); go.disabled = false; }
  }, { class: 'danger-solid', disabled: true });
  typed.addEventListener('input', () => { go.disabled = typed.value !== w.name; });
  typed.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !go.disabled) { e.preventDefault(); go.click(); } });
  const d = dialog({
    title: `Delete webhook ${w.name}`,
    body: el('div', { class: 'stack' },
      el('p', { text: `The webhook and its trigger on ${w.schema}.${w.table} are deleted. This cannot be undone.` }),
      field(`Type ${w.name} to confirm`, typed)),
    actions: [button('Cancel', () => d.close()), go]
  });
  typed.focus();
}

function noticeFor(d) {
  if (d.function_state === 'foreign') {
    const text = d.enabled
      ? "This database uses Supabase's pg_net http_request() function, so webhooks run through pg_net and its calls are recorded in pg_net's own net schema rather than here."
      : "BLOODBASE_WEBHOOKS is off on this server, but this database uses Supabase's pg_net http_request() function, so webhooks still run through pg_net and new ones can be added; calls are recorded in pg_net's net schema rather than here.";
    return [el('div', { class: 'info-box', role: 'status', text })]
  }
  if (!d.enabled) {
    return [el('div', { class: 'info-box', role: 'status', text: 'BLOODBASE_WEBHOOKS is off on this server, so webhooks are not sent and new ones cannot be added; existing webhooks are still shown.' })]
  }
  if (d.function_state !== 'ours') {
    return [el('div', { class: 'info-box', role: 'status', text: 'The webhook trigger function is not ready on this database, so new webhooks cannot be added until the server has prepared it.' })]
  }
  return [];
}

function recentSection() {
  const root = el('section', { class: 'webhook-recent', 'aria-label': 'Recent calls' });
  const draw = (d) => {
    const head = el('h2', { class: 'section-title', text: 'Recent calls' });
    if (!d.results_available) {
      const text = d.function_state === 'foreign'
        ? "There are no results to show here: calls through pg_net are recorded in pg_net's net schema."
        : 'There are no results to show: this database has no webhook queue or result table yet.';
      root.replaceChildren(head, el('div', { class: 'info-box', text }));
      return;
    }
    const rows = d.recent || [];
    const summary = el('p', { class: 'field-hint', text: `Results are kept 6 hours. Waiting calls are ${d.waiting ?? 0}. The last 100 results for all webhooks are shown, newest first.` });
    if (!rows.length) {
      root.replaceChildren(head, summary, el('div', { class: 'db-card' },
        el('div', { class: 'empty' },
          el('div', { class: 'state-title', text: 'No calls yet' }),
          el('div', { class: 'state-body', text: 'A call appears here after a row changes and the receiver answers or the call fails.' }))));
      return;
    }
    const time = (value) => {
      const dt = new Date(value);
      return Number.isNaN(dt.getTime()) ? value : dt.toLocaleString();
    };
    root.replaceChildren(head, summary,
      el('div', { class: 'db-card' },
        el('table', { class: 'db-table webhook-calls' },
          el('thead', {}, el('tr', {},
            el('th', { scope: 'col', text: 'Time' }),
            el('th', { scope: 'col', text: 'Status or error' }),
            el('th', { scope: 'col', text: 'Answer' }))),
          el('tbody', {}, ...rows.map((r) => {
            const ok = typeof r.status === 'number' && r.status >= 200 && r.status < 300;
            const status = typeof r.status === 'number'
              ? el('span', { class: `badge ${ok ? 'ok' : 'warn'}`, text: String(r.status) })
              : el('span', { class: 'badge danger', text: 'Error' });
            return el('tr', {},
              el('td', { class: 'mono', 'data-label': 'Time', text: time(r.at) }),
              el('td', { 'data-label': 'Status or error' },
                status,
                r.error ? el('div', { class: 'field-hint', text: r.error }) : null),
              el('td', { 'data-label': 'Answer' },
                el('span', { class: 'mono webhook-answer', text: r.response || '–', title: r.response || null })));
          }))))); 
  };
  return { root, draw };
}

function webhookList(ctx) {
  let list;
  const recent = recentSection();
  const create = () => webhookSheet(ctx, null, true, () => list.reload()).catch(failure);
  const open = (w) => webhookSheet(ctx, w, list.data?.can_create !== false, () => list.reload()).catch(failure);
  const remove = (w) => deleteWebhook(w, () => list.reload());
  const newButton = (d) => button('New webhook', create, {
    class: 'primary', icon: 'plus', disabled: d?.can_create === false || null,
    title: d?.can_create === false ? 'Database webhooks cannot be added here right now' : null
  });
  list = listPage(ctx, {
    path: 'integrations/database_webhooks', title: 'Database Webhooks',
    sub: 'Call an HTTP address when rows in a table change',
    endpoint: '/api/database/webhooks', placeholder: 'Search for a webhook', noun: 'webhooks',
    local: {
      rows: (d) => d.webhooks || [],
      match: (w, q) => [w.name, w.schema, w.table, w.address, w.method, ...(w.events || []), ...(w.header_names || [])].join(' ').toLowerCase().includes(q)
    },
    columns: [{ label: 'Name' }, { label: 'Table' }, { label: 'Events' }, { label: 'Method', class: 'tight' }, { label: 'Address' }, { label: 'Enabled', class: 'tight' }, { label: '', class: 'end' }],
    empty: ['Add your first webhook', 'A database webhook calls an address when rows in a table change.'],
    emptyActions: (d) => [newButton(d)],
    tools: (d) => [newButton(d)],
    notes: (d) => {
      recent.draw(d);
      return noticeFor(d);
    },
    row: (w) => [
      el('button', { type: 'button', class: 'db-link mono', text: w.name, title: w.editable ? 'Edit webhook' : (w.editable_reason || 'Webhook'), onClick: () => open(w) }),
      el('span', { class: 'mono', text: `${w.schema}.${w.table}` }),
      el('div', { class: 'row' }, ...(w.events || []).map((e) => el('span', { class: 'badge', text: e }))),
      el('span', { class: 'mono', text: w.method }),
      el('div', { class: 'db-name webhook-address-cell' },
        el('span', { class: 'mono webhook-address', text: w.address, title: w.address }),
        (w.header_names || []).length ? el('span', { class: 'field-hint', text: `Headers: ${w.header_names.join(', ')}` }) : null),
      toggle(`Webhook ${w.name} enabled`, w.enabled, async (on) => {
        await post('/api/database/webhooks/switch', { id: w.id, enabled: on });
        w.enabled = on;
        toast(`Webhook ${w.name} ${on ? 'enabled' : 'disabled'}`, 'ok');
      }),
      actions(w.name, () => [
        { label: 'Edit webhook', run: () => open(w), disabled: list.data?.can_create === false },
        { label: 'Delete webhook', danger: true, run: () => remove(w) }
      ])
    ]
  });
  list.root.append(recent.root);
  return list;
}

export default {
  id: 'integrations/database_webhooks',
  css: '/assets/screens/webhooks.css',
  mount(ctx) {
    useStyle('/assets/screens/database.css');
    const list = webhookList(ctx);
    return {
      update(next) { list.update(next); },
      destroy() { list.destroy(); }
    };
  }
};
