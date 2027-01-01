// Edge Functions > Functions and Secrets: the folders found by the server, a runtime status,
// a copyable address, an invoker that goes through the gateway, and secret names only.
import { api, post } from '../api.js';
import { el, button, field, select, textInput, sheet, toast, emptyState, skeleton, copyText, useStyle } from '../ui.js';
import { rolePicker } from './role-picker.js';

const RESERVED_NOTES = {
  SUPABASE_URL: 'The API gateway address of this project.',
  SUPABASE_DB_URL: 'Connection string for the project database; keep it on the server.',
  SUPABASE_PUBLISHABLE_KEYS: 'JSON map of publishable keys, safe in a browser with RLS.',
  SUPABASE_SECRET_KEYS: 'JSON map of secret keys; never expose them to a browser.',
  SUPABASE_ANON_KEY: 'Legacy anonymous key (deprecated).',
  SUPABASE_SERVICE_ROLE_KEY: 'Legacy service role key (deprecated).',
  SUPABASE_JWKS: 'JSON Web Key Set of the auth server.'
};

const failure = (err) => toast(err.message || 'The request failed.', 'error', 9000);

function runtimeBox(runtime) {
  if (!runtime.configured) {
    return el('div', { class: 'fn-note warn' }, el('span', { class: 'badge warn', text: 'Runtime not configured' }),
      el('span', { text: 'FUNCTIONS_URL is not set, so invocations will answer 503.' }));
  }
  if (!runtime.answers) {
    return el('div', { class: 'fn-note warn' }, el('span', { class: 'badge warn', text: 'Runtime does not answer' }),
      el('span', { text: 'The functions runtime at FUNCTIONS_URL did not answer. Check that it is running.' }));
  }
  return el('div', { class: 'fn-note ok' }, el('span', { class: 'badge ok', text: 'Runtime answers' }),
    el('span', { text: 'The functions runtime answered the last check.' }));
}

function parseHeaders(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const at = trimmed.indexOf(':');
    if (at <= 0) throw new Error('Header lines use Name: value.');
    const name = trimmed.slice(0, at).trim();
    const value = trimmed.slice(at + 1).trim();
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new Error(`"${name}" is not a valid header name.`);
    if (name.toLowerCase() === 'authorization' || name.toLowerCase() === 'apikey') {
      throw new Error('Authorization and apikey are set by the dashboard; remove them from the headers.');
    }
    out.push([name, value]);
  }
  return out;
}

function invokeSheet(name) {
  useStyle('/assets/screens/role.css');
  const method = select(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'], { 'aria-label': 'Method' });
  method.value = 'GET';
  const headers = el('textarea', { class: 'textarea mono', rows: '3', spellcheck: 'false', 'aria-label': 'Request headers', placeholder: 'Content-Type: application/json' });
  const body = el('textarea', { class: 'textarea mono', rows: '6', spellcheck: 'false', 'aria-label': 'Request body', placeholder: '{ "name": "Ada" }' });
  let roleState = { role: 'anon', userId: '', label: '' };
  const role = rolePicker({ initialRole: 'anon', onChange: (v) => { roleState = v; } });
  const responseStatus = el('div', { class: 'field-hint', role: 'status', text: 'No response yet.' });
  const responseHeaders = el('pre', { class: 'fn-response-headers mono' });
  const responseBody = el('pre', { class: 'fn-response-body mono' });
  responseHeaders.hidden = true;
  responseBody.hidden = true;
  const syncBody = () => { const off = method.value === 'GET' || method.value === 'HEAD'; body.disabled = off; body.placeholder = off ? 'GET and HEAD requests have no body.' : '{ "name": "Ada" }'; };
  method.addEventListener('change', syncBody);
  syncBody();

  async function invoke() {
    responseHeaders.hidden = true;
    responseBody.hidden = true;
    let extra;
    try { extra = parseHeaders(headers.value); } catch (err) { responseStatus.textContent = err.message; return; }
    responseStatus.textContent = 'Sending…';
    let token;
    try {
      const minted = await post('/api/functions/token', { role: roleState.role, user_id: roleState.userId });
      token = minted.token;
    } catch (err) {
      responseStatus.textContent = `The token could not be made: ${err.message}`;
      return;
    }
    const h = new Headers();
    h.set('Authorization', `Bearer ${token}`);
    for (const [k, v] of extra) h.append(k, v);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const off = method.value === 'GET' || method.value === 'HEAD';
      const res = await fetch(`/functions/v1/${encodeURIComponent(name)}`, {
        method: method.value, headers: h, credentials: 'same-origin',
        body: off || !body.value ? undefined : body.value, signal: controller.signal
      });
      const text = await res.text();
      const lines = [];
      res.headers.forEach((v, k) => lines.push(`${k}: ${v}`));
      responseStatus.replaceChildren(el('span', { class: `badge ${res.ok ? 'ok' : 'danger'}`, text: `HTTP ${res.status}` }),
        el('span', { text: ` ${res.statusText || ''} · ${text.length} bytes` }));
      responseHeaders.textContent = lines.join('\n');
      responseHeaders.hidden = !lines.length;
      const cut = text.length > 200000;
      responseBody.textContent = (cut ? `${text.slice(0, 200000)}\n… (truncated at 200,000 characters)` : text) || '(empty body)';
      responseBody.hidden = false;
    } catch (err) {
      responseStatus.textContent = err.name === 'AbortError' ? 'The function did not answer within 30 seconds.' : `The request failed: ${err.message}`;
    } finally { clearTimeout(timer); }
  }

  const panel = sheet({
    title: `Invoke ${name}`, width: 720, saveLabel: 'Send', body: el('div', { class: 'stack fn-invoke' },
      el('p', { class: 'muted', text: `This request goes through the gateway at /functions/v1/${name} with a short-lived token for the chosen role.` }),
      el('div', { class: 'row fn-invoke-top' }, field('Method', method),
        el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Role' }), role.button)),
      field('Headers (one Name: value per line)', headers, 'Authorization and apikey are added by the dashboard.'),
      field('Body', body),
      el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Response' }), responseStatus, responseHeaders, responseBody)),
    onSave: async () => { await invoke(); return false; }
  });
  return panel;
}

// Keep functionScreen's public shape small while letting the screen pass its ctx.
function buildFunctionScreen(ctx) {
  let alive = true;
  let data = null;
  const base = (ctx.meta.public_url || location.origin).replace(/\/$/, '');
  const body = el('div', { class: 'stack' });
  ctx.main.append(el('div', { class: 'page fn-page' },
    el('div', { class: 'page-head' }, el('div', {}, el('h1', { class: 'page-title', text: 'Edge Functions' }),
      el('p', { class: 'page-sub', text: 'Run server-side logic close to your users' }))), body));

  async function load() {
    body.replaceChildren(skeleton(5));
    try {
      const found = await api('/api/functions/list');
      if (!alive) return;
      data = found;
      draw();
    } catch (err) {
      if (!alive) return;
      body.replaceChildren(emptyState('Edge Functions could not be loaded', err.message, button('Try again', load)));
    }
  }

  function draw() {
    const blocks = [runtimeBox(data.runtime)];
    if (!data.dir_set) {
      blocks.push(el('div', { class: 'card fn-selfhost' },
        el('span', { class: 'badge', text: 'Self-hosted' }),
        el('p', { text: 'Place each function at volumes/functions/<function-name>/index.ts and restart the functions service to pick up changes.' }),
        el('p', { class: 'field-hint', text: 'Set FUNCTIONS_DIR to the functions folder so this page lists the functions found there.' }),
        el('div', { class: 'state-title', text: 'Add your first Edge Function' })));
      body.replaceChildren(...blocks);
      return;
    }
    if (!data.readable) {
      body.replaceChildren(blocks[0], emptyState('The functions folder could not be read', data.error || 'Check FUNCTIONS_DIR and its permissions.', button('Try again', load)));
      return;
    }
    if (!data.functions.length) {
      body.replaceChildren(...blocks, emptyState('No functions found', 'The functions folder has no folder with an index.ts or index.js file. Add one and restart the functions service.'));
      return;
    }
    const rows = data.functions.map((fn) => {
      const address = `${base}/functions/v1/${fn.name}`;
      return el('div', { class: 'fn-row' },
        el('div', { class: 'fn-main' }, el('span', { class: 'mono fn-name', text: fn.name }),
          el('code', { class: 'fn-address mono', text: address })),
        el('div', { class: 'row fn-actions' },
          button('Copy address', () => copyText(address, 'Function address copied'), { class: 'sm', 'aria-label': `Copy address of ${fn.name}` }),
          button('Invoke', () => { try { invokeSheet(fn.name); } catch (err) { failure(err); } }, { class: 'sm', 'aria-label': `Invoke ${fn.name}` })));
    });
    blocks.push(el('div', { class: 'fn-list', role: 'list', 'aria-label': 'Functions' }, ...rows));
    body.replaceChildren(...blocks);
  }

  load();
  return { destroy() { alive = false; } };
}

export default {
  id: 'functions',
  css: '/assets/screens/functions.css',
  mount(ctx) {
    useStyle('/assets/screens/role.css');
    return buildFunctionScreen(ctx);
  }
};

export const secretsScreen = {
  id: 'functions/secrets',
  css: '/assets/screens/functions.css',
  mount(ctx) {
    let alive = true;
    const body = el('div', { class: 'stack' });
    ctx.main.append(el('div', { class: 'page fn-page' },
      el('h1', { class: 'page-title', text: 'Edge Function Secrets' }),
      el('p', { class: 'page-sub', text: 'Names of secrets available to Edge Functions. Values are never shown.' }), body));
    async function load() {
      body.replaceChildren(skeleton(4));
      try {
        const data = await api('/api/functions/secrets');
        if (!alive) return;
        const custom = data.names.length
          ? el('div', { class: 'fn-secret-list' }, ...data.names.map((n) => el('code', { class: 'fn-secret-name mono', text: n })))
          : emptyState('No custom secrets listed', 'Set FUNCTIONS_SECRET_NAMES on the server to the names of environment settings in the functions container.');
        const reserved = el('table', { class: 'fn-table' },
          el('thead', {}, el('tr', {}, el('th', { scope: 'col', text: 'Name' }), el('th', { scope: 'col', text: 'Description' }))),
          el('tbody', {}, ...data.reserved.map((n) => el('tr', {}, el('td', { class: 'mono', text: n }), el('td', { text: RESERVED_NOTES[n] || 'Reserved by the functions runtime.' })))));
        body.replaceChildren(
          el('div', { class: 'fn-note' },
            el('span', { class: 'badge', text: 'Self-hosted' }),
            el('span', { text: 'Set custom secrets in the environment of the functions service, then restart it. Only their names are shown here.' })),
          el('h2', { class: 'section-title', text: 'Custom secrets' }), custom,
          el('h2', { class: 'section-title', text: 'Default secrets' }),
          el('p', { class: 'field-hint', text: 'Reserved secrets available in every project; their values are seen only inside the functions runtime.' }),
          el('div', { class: 'fn-table-wrap' }, reserved));
      } catch (err) {
        if (!alive) return;
        body.replaceChildren(emptyState('Secrets could not be loaded', err.message, button('Try again', load)));
      }
    }
    load();
    return { destroy() { alive = false; } };
  }
};
