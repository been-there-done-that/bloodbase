// API page: address, publishable keys, revealable secret keys, and copy-ready examples per endpoint.
import { api, post } from '../api.js';
import { el, button, emptyState, skeleton, toast, copyText } from '../ui.js';
import { examplesFor, clientSetup } from './api-examples.js';

function mountApi(ctx, title) {
  let alive = true;
  let data = null;
  let secrets = null;
  let revealing = false;
  let selectedKey = '';
  let language = 'curl';

  const root = el('div', { class: 'page api-page' });
  ctx.main.append(root);
  load();

  async function load() {
    root.replaceChildren(skeleton(10));
    try {
      const found = await api('/api/api-page');
      if (!alive) return;
      data = found;
      draw();
    } catch (err) {
      if (alive) root.replaceChildren(emptyState('API details not loaded', err.message, button('Try again', load, { class: 'sm' })));
    }
  }

  function copyButton(text, label, what) {
    return button(label, () => copyText(text, what), { class: 'sm', 'aria-label': what });
  }

  function keyBlock(label, env, value) {
    return el('div', { class: 'api-key' },
      el('div', { class: 'row' }, el('b', { text: label }), el('span', { class: 'field-hint mono', text: env }),
        el('span', { class: 'spacer' }), copyButton(value, 'Copy', `${label} copied`)),
      el('pre', { class: 'api-code', text: value }));
  }

  function drawKeys() {
    const card = el('section', { class: 'card api-card' },
      el('h2', { class: 'section-title first', text: 'Address and keys' }),
      el('div', { class: 'api-address' },
        el('div', { class: 'api-kv' }, el('span', { class: 'field-label', text: 'Project URL' }),
          el('code', { class: 'mono', text: data.url }), copyButton(data.url, 'Copy URL', 'URL copied')),
        el('div', { class: 'api-kv' }, el('span', { class: 'field-label', text: 'Data API URL' }),
          el('code', { class: 'mono', text: data.rest_url }), copyButton(data.rest_url, 'Copy API URL', 'API URL copied'))));
    const pub = el('div', { class: 'api-keys' });
    const entries = data.publishable_keys || [];
    pub.append(el('h3', { class: 'api-sub', text: 'Publishable keys' }));
    if (entries.length) {
      pub.append(el('p', { class: 'field-hint', text: 'Safe to use in browser and mobile clients; row level security still decides what they can reach.' }));
      for (const k of entries) pub.append(keyBlock(k.name, k.env, k.value));
    } else {
      pub.append(el('div', { class: 'info-box', text: 'No publishable key is set in the server environment. Set SUPABASE_PUBLISHABLE_KEY or ANON_KEY before sharing clients with your app.' }));
    }
    pub.append(el('h3', { class: 'api-sub', text: 'Secret keys' }));
    const secretBox = el('div', { class: 'api-secrets' });
    if (!data.has_secrets) {
      secretBox.append(el('p', { class: 'field-hint', text: 'No secret key is set in the server environment.' }));
    } else if (secrets) {
      secretBox.append(el('p', { class: 'field-hint', text: 'Secret keys bypass row level security. Keep them on a server you control; never put them in browser code.' }));
      for (const k of secrets) secretBox.append(keyBlock(k.name, k.env, k.value));
      secretBox.append(el('div', { class: 'row' }, button('Hide secret keys', () => { secrets = null; draw(); }, { class: 'sm' })));
    } else {
      secretBox.append(el('p', { class: 'field-hint', text: 'Hidden until you ask for them. They are never written to the request log.' }));
      const reveal = button(revealing ? 'Loading...' : 'Reveal secret keys', async () => {
        if (revealing) return;
        revealing = true;
        draw();
        try {
          const found = await post('/api/api-page/secret', {});
          if (!alive) return;
          secrets = found.secrets || [];
        } catch (err) {
          if (alive) toast(err.message || 'The secret keys could not be read.', 'error');
        } finally {
          revealing = false;
          if (alive) draw();
        }
      }, { class: 'sm' });
      reveal.disabled = revealing;
      secretBox.append(reveal);
    }
    pub.append(secretBox);
    card.append(pub);
    return card;
  }

  function allItems() {
    const items = [];
    for (const schema of data.schemas || []) {
      for (const rel of schema.relations || []) items.push({ ...rel, schema: schema.schema, category: 'relation' });
      for (const fn of schema.functions || []) items.push({ ...fn, schema: schema.schema, category: 'function', kind: 'function' });
    }
    return items;
  }

  function drawExamples() {
    const items = allItems();
    const card = el('section', { class: 'card api-card' },
      el('div', { class: 'page-head' }, el('div', {}, el('h2', { class: 'section-title first', text: 'Tables, views and functions' }),
        el('p', { class: 'field-hint', text: 'Examples use the publishable key above. Values are examples; replace them with your own data.' }))));
    if (!items.length) {
      card.append(emptyState('Nothing is exposed', 'No table, view or function exists in the schemas exposed by the Data API. Create one in the Table Editor or SQL Editor and reload this page.'));
      return card;
    }
    if (!selectedKey || !items.some((x) => keyOf(x) === selectedKey)) selectedKey = keyOf(items[0]);
    const chosen = items.find((x) => keyOf(x) === selectedKey);
    const list = el('div', { class: 'api-list', role: 'listbox', 'aria-label': 'Exposed tables, views and functions' });
    let category = '';
    for (const item of items) {
      const key = keyOf(item);
      if (item.category !== category) {
        category = item.category;
        list.append(el('div', { class: 'side-group', text: category === 'function' ? 'Functions' : 'Tables & Views' }));
      }
      const label = `${item.schema}.${item.name}`;
      list.append(el('button', {
        type: 'button', class: `side-item api-item${key === selectedKey ? ' on' : ''}`, role: 'option',
        'aria-selected': String(key === selectedKey), title: label, onClick: () => { selectedKey = key; draw(); }
      }, el('span', { class: 'truncate', text: label }), el('span', { class: 'badge', text: item.kind })));
    }
    const detail = el('div', { class: 'api-detail' });
    detail.append(el('div', { class: 'row api-detail-head' },
      el('h3', { class: 'api-name mono', text: `${chosen.schema}.${chosen.name}` }),
      el('span', { class: 'badge accent', text: chosen.kind }),
      el('span', { class: 'spacer' }),
      el('div', { class: 'obs-tabs api-lang', role: 'tablist', 'aria-label': 'Example language' },
        ['curl', 'supabase-js'].map((lang) => el('button', {
          type: 'button', role: 'tab', class: `obs-tab${language === lang ? ' on' : ''}`, 'aria-selected': String(language === lang),
          onClick: () => { language = lang; draw(); }
        }, lang)))));
    if (chosen.category === 'relation') {
      const colRows = (chosen.columns || []).map((c) => {
        const notes = [c.pk > 0 ? `primary key ${c.pk}` : '', c.nullable ? 'nullable' : 'not null', c.has_default ? 'has default' : ''].filter(Boolean).join(' · ');
        return el('tr', {}, el('td', { class: 'mono', text: c.name }), el('td', { class: 'mono', text: c.type }), el('td', { text: notes }));
      });
      const table = el('table', { class: 'obs-table api-columns' },
        el('thead', {}, el('tr', {}, el('th', { text: 'Column' }), el('th', { text: 'Type' }), el('th', { text: 'Notes' }))),
        el('tbody', {}, ...colRows));
      detail.append(el('div', { class: 'api-columns-wrap' }, table));
      if (chosen.kind === 'view') detail.append(el('div', { class: 'info-box', text: 'A view is read through the same API. Writes depend on whether PostgreSQL considers this view updatable or a trigger handles them.' }));
    } else {
      detail.append(el('dl', { class: 'api-fn' },
        el('dt', { text: 'Arguments' }), el('dd', { class: 'mono', text: chosen.arguments || '(none)' }),
        el('dt', { text: 'Returns' }), el('dd', { class: 'mono', text: chosen.result || '' }),
        chosen.description ? el('dt', { text: 'Description' }) : null,
        chosen.description ? el('dd', { text: chosen.description }) : null));
    }
    if (language === 'supabase-js') {
      detail.append(el('div', { class: 'api-op' },
        el('div', { class: 'row between' }, el('h4', { class: 'api-op-title', text: 'Client setup' }),
          copyButton(clientSetup(data), 'Copy', 'Client setup copied')),
        el('pre', { class: 'api-code', text: clientSetup(data) })));
    }
    const ops = examplesFor(chosen, data);
    for (const op of ops) {
      const code = language === 'curl' ? op.curl : op.js;
      detail.append(el('div', { class: 'api-op' },
        el('div', { class: 'row between' }, el('div', {}, el('h4', { class: 'api-op-title', text: op.label }),
          el('span', { class: 'field-hint', text: op.description })),
          copyButton(code, 'Copy', `${op.label} copied`)),
        el('pre', { class: 'api-code', text: code })));
    }
    if (chosen.category === 'relation' && chosen.kind !== 'table') {
      detail.append(el('p', { class: 'field-hint', text: 'Insert, update and delete examples are shown for tables; views only promise read access here.' }));
    }
    card.append(el('div', { class: 'api-layout' }, list, detail));
    return card;
  }

  function keyOf(item) {
    return `${item.category}:${item.schema}:${item.name}:${item.arguments || ''}`;
  }

  function draw() {
    root.replaceChildren(
      el('div', { class: 'page-head' },
        el('div', {}, el('h1', { class: 'page-title', text: title }),
          el('p', { class: 'page-sub', text: 'Use the Data API from curl or supabase-js. The address, keys and examples are read from this server.' }))),
      drawKeys(), drawExamples());
  }

  return {
    update() {},
    destroy() { alive = false; secrets = null; }
  };
}

function makeScreen(id, title) {
  return { id, css: '/assets/screens/api-docs.css', mount(ctx) { return mountApi(ctx, title); } };
}

export const apiDocs = makeScreen('integrations/data_api', 'API');
export const apiKeys = makeScreen('settings/api-keys', 'API keys');
