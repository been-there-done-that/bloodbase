// Project Settings > Log Drains: list, add, edit, pause, delete with confirmation, and send a
// test entry. Header values and tokens are never exposed by the server, only their names or
// whether one is set.
import { api, post } from '../api.js';
import { el, button, iconButton, field, textInput, select, sheet, dialog, toast, useStyle } from '../ui.js';
import { listPage, actions, toggle, check, failure } from './database/common.js';

const timeText = (ms) => {
  if (!ms) return 'never';
  const dt = new Date(ms);
  return Number.isNaN(dt.getTime()) ? String(ms) : dt.toLocaleString();
};

const kindLabel = (kind) => ({ http: 'HTTP endpoint', loki: 'Loki', datadog: 'Datadog' }[kind] || kind);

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

async function drainSheet(ctx, row, canCreate, onSaved) {
  const info = await api('/api/log-drains');
  const regions = info.regions || ['us1'];
  const cur = row || null;
  const name = textInput({ value: cur?.name || '', placeholder: 'My log drain', 'aria-label': 'Name', autocomplete: 'off' });
  const kind = select([
    { value: 'http', label: 'HTTP endpoint' },
    { value: 'loki', label: 'Grafana Loki' },
    { value: 'datadog', label: 'Datadog' }
  ], { 'aria-label': 'Destination' });
  kind.value = cur?.kind || 'http';
  const url = textInput({ value: cur?.url || '', placeholder: 'https://example.com/logs', 'aria-label': 'Address', autocomplete: 'off' });
  const site = select(regions.map((r) => ({ value: r, label: r })), { 'aria-label': 'Datadog site' });
  site.value = regions.includes(cur?.site) ? cur.site : regions[0];
  const username = textInput({ value: cur?.username || '', placeholder: 'Loki username (optional)', 'aria-label': 'Loki username', autocomplete: 'off' });
  const token = textInput({ value: '', type: 'password', placeholder: cur?.has_token ? 'Unchanged' : 'Secret token or API key', 'aria-label': 'Secret', autocomplete: 'off' });
  const gzip = check('Gzip the payload', cur?.gzip ?? kind.value !== 'http');
  const headers = pairRows('Add header', 'Header name', cur?.has_headers ? 'Unchanged' : 'Header value',
    cur ? (cur.header_names || []).map((n) => ({ name: n, value: '' })) : [{}]);
  const paused = check('Pause this drain', !!cur?.paused);

  const ddFields = el('div', { class: 'stack' },
    field('Datadog site', site, 'The documented intake host for your Datadog site is used when no address override is entered.'));
  const lokiFields = el('div', { class: 'stack' }, field('Loki username', username, 'Used with the secret for Basic authentication, when your Loki instance requires it.'));
  const sync = () => {
    ddFields.hidden = kind.value !== 'datadog';
    lokiFields.hidden = kind.value !== 'loki';
    url.placeholder = kind.value === 'loki' ? 'https://logs.example.com/loki/api/v1/push'
      : kind.value === 'datadog' ? 'https://http-intake.logs.datadoghq.com/api/v2/logs (optional)'
        : 'https://example.com/logs';
    url.readOnly = false;
  };
  kind.addEventListener('change', () => { if (!cur) gzip.input.checked = kind.value !== 'http'; sync(); });
  sync();

  const payload = () => ({
    id: cur?.id || '',
    name: name.value.trim(),
    kind: kind.value,
    url: url.value.trim(),
    site: site.value,
    username: username.value.trim(),
    gzip: gzip.input.checked,
    paused: paused.input.checked,
    headers: headers.values(),
    token: token.value
  });
  const before = JSON.stringify(payload());
  sheet({
    title: cur ? `Edit ${cur.name || 'drain'}` : 'Add a log drain',
    width: 640,
    saveLabel: cur ? 'Save drain' : 'Add drain',
    dirty: () => JSON.stringify(payload()) !== before,
    body: el('div', { class: 'stack' },
      field('Destination', kind),
      field('Name', name, 'Shown in this list; optional.'),
      field('Address', url, 'Only http:// and https:// addresses are called; redirects are not followed.'),
      ddFields,
      lokiFields,
      el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Secret' }), token,
        el('span', { class: 'field-hint', text: cur?.has_token ? 'Already set. Leave blank to keep it unless the address host changes; the browser never receives its value.' : 'Bearer token for HTTP, password for Loki, or DD-API-KEY for Datadog.' })),
      el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'HTTP Headers' }), headers.node,
        el('span', { class: 'field-hint', text: cur?.has_headers ? 'Leave a value blank to keep the stored secret for that header name unless the address host changes.' : 'Header values are secrets: the list shows only their names.' })),
      gzip.node,
      paused.node),
    onSave: async () => {
      const ask = payload();
      if (ask.kind !== 'datadog' && !/^https?:\/\/\S+/.test(ask.url)) throw new Error('Enter an http:// or https:// address');
      if (ask.kind === 'datadog' && !ask.url && !ask.site) throw new Error('Choose a Datadog site or enter an address');
      if (ask.kind === 'datadog' && !cur && !ask.token) throw new Error('Enter the Datadog API key');
      for (const h of ask.headers) {
        if (!h.name) throw new Error('Every header needs a name');
        if (/[\r\n\0]/.test(h.name) || /[\r\n\0]/.test(h.value)) throw new Error('Header names and values cannot contain line breaks.');
      }
      await post('/api/log-drains/save', ask);
      toast(cur ? `Updated drain ${ask.name || cur.name}` : `Added drain ${ask.name || ask.kind}`, 'ok');
      onSaved();
      return true;
    }
  });
}

function deleteDrain(d, reload) {
  const typed = textInput({ autocomplete: 'off', 'aria-label': 'Drain name' });
  const go = button('Delete drain', async () => {
    go.disabled = true;
    try {
      await post('/api/log-drains/delete', { id: d.id, name: d.name });
      toast(`Deleted drain ${d.name || d.id}`, 'ok');
      box.close();
      reload();
    } catch (err) { toast(err.message, 'error', 9000); go.disabled = false; }
  }, { class: 'danger-solid', disabled: true });
  typed.addEventListener('input', () => { go.disabled = typed.value !== (d.name || d.id); });
  typed.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !go.disabled) { e.preventDefault(); go.click(); } });
  const box = dialog({
    title: `Delete drain ${d.name || d.id}`,
    body: el('div', { class: 'stack' },
      el('p', { text: 'The drain and all of its delivery counters are deleted. This cannot be undone.' }),
      field(`Type ${d.name || d.id} to confirm`, typed)),
    actions: [button('Cancel', () => box.close()), go]
  });
  typed.focus();
}

async function testDrain(d) {
  const r = await post('/api/log-drains/test', { id: d.id });
  if (!r.ok) throw new Error(`The test entry failed${r.status ? ` (${r.status})` : ''}: ${r.error || 'no answer'}`);
  toast(`Sent a test entry to ${d.name || d.id}`, 'ok');
}

function notices(data) {
  const out = [];
  if (!data.table_ready) {
    out.push(el('div', { class: 'info-box', role: 'status', text: 'The server could not create its log drains table, so drains cannot be saved here. The environment drain (if set) still sends; see the server log for the reason.' }));
  }
  if (data.env) {
    const f = [data.env.kind];
    if (data.env.url_set) f.push('address set');
    if (data.env.token_set) f.push('secret set');
    out.push(el('div', { class: 'info-box', role: 'status', text: `One drain is configured from the environment (${f.join(', ')}). Secrets are never shown here; set BLOODBASE_LOG_DRAIN_TYPE, _URL, _HEADERS and _TOKEN on the server.` }));
  }
  return out;
}

export default {
  id: 'settings/log-drains',
  css: '/assets/screens/webhooks.css',
  mount(ctx) {
    useStyle('/assets/screens/database.css');
    let list;
    const create = () => drainSheet(ctx, null, list?.data?.can_create !== false, () => list.reload()).catch(failure);
    const open = (d) => drainSheet(ctx, d, true, () => list.reload()).catch(failure);
    const full = (d) => (list.data?.limit ?? 5) <= (list.data?.drains?.length ?? 0);
    const newButton = (d) => button('Add destination', create, {
      class: 'primary', icon: 'plus', disabled: d?.table_ready === false || full(d) || null,
      title: d?.table_ready === false ? 'The drain table is not ready' : full(d) ? 'At most 5 drains are allowed' : null
    });
    const runTest = (d) => testDrain(d).catch(failure);
    list = listPage(ctx, {
      path: 'settings/log-drains', title: 'Log Drains',
      sub: 'Send the request log to an HTTP endpoint, Grafana Loki or Datadog',
      endpoint: '/api/log-drains', placeholder: 'Search for a drain', noun: 'drains',
      local: {
        rows: (d) => d.drains || [],
        match: (d, q) => [d.name, d.kind, d.url, d.site, ...(d.header_names || [])].join(' ').toLowerCase().includes(q)
      },
      columns: [
        { label: 'Destination' }, { label: 'Kind', class: 'tight' }, { label: 'Address' },
        { label: 'State' }, { label: 'Paused', class: 'tight' }, { label: '', class: 'end' }
      ],
      empty: ['No log drains yet', 'Add an HTTP endpoint, Loki or Datadog destination, or set BLOODBASE_LOG_DRAIN_TYPE in the server environment.'],
      emptyActions: (d) => [newButton(d)],
      tools: (d) => [newButton(d)],
      notes: (d) => notices(d),
      row: (d) => {
        const label = d.name || (d.env ? 'Environment drain' : d.id);
        const state = el('div', { class: 'stack' },
          el('div', { class: 'row' },
            el('span', { class: 'badge ok', text: `${d.sent || 0} sent` }),
            el('span', { class: `badge ${d.dropped ? 'danger' : ''}`, text: `${d.dropped || 0} dropped` })),
          el('span', { class: 'field-hint', text: `${d.failed || 0} failed batches, ${d.overwritten || 0} overwritten` }),
          d.last_error ? el('span', { class: 'field-hint', text: `Last error: ${d.last_error} (${d.last_status || 'no answer'}) at ${timeText(d.last_error_ms)}` }) : null,
          el('span', { class: 'field-hint', text: `Last success: ${timeText(d.last_success_ms)}` }));
        const editable = !d.env && list.data?.table_ready !== false;
        return [
          el('button', { type: 'button', class: 'db-link', text: label, title: editable ? 'Edit drain' : label, onClick: () => editable ? open(d) : null }),
          el('span', { class: 'badge', text: kindLabel(d.kind) }),
          el('div', { class: 'db-name webhook-address-cell' },
            el('span', { class: 'mono webhook-address', text: d.url || (d.site ? `Datadog ${d.site}` : ''), title: d.url || '' }),
            el('span', { class: 'field-hint', text: [
              d.has_token ? 'secret set' : '',
              (d.header_names || []).length ? `${d.header_names.length} header(s)` : '',
              d.gzip ? 'gzip' : ''
            ].filter(Boolean).join(' · ') || 'no secrets' })),
          state,
          d.env ? el('span', { class: 'muted', text: '–' }) : toggle(`Drain ${label} paused`, !!d.paused, async (on) => {
            await post('/api/log-drains/switch', { id: d.id, paused: on });
            d.paused = on;
            toast(`Drain ${label} ${on ? 'paused' : 'resumed'}`, 'ok');
          }, { disabled: !editable }),
          actions(label, () => [
            { label: 'Edit drain', run: () => open(d), disabled: !editable },
            { label: 'Send a test entry', run: () => runTest(d) },
            { label: d.paused ? 'Resume drain' : 'Pause drain', run: () => post('/api/log-drains/switch', { id: d.id, paused: !d.paused }).then(() => list.reload()), disabled: !editable },
            { label: 'Delete drain', danger: true, run: () => deleteDrain(d, () => list.reload()), disabled: !editable }
          ])
        ];
      }
    });
    return {
      update(next) { list.update(next); },
      destroy() { list.destroy(); }
    };
  }
};
