// Authentication > OAuth Apps: list, search, filter, pages of 100, create, edit, regenerate
// secret and delete. Names and addresses from clients stay text; the secret is shown only in
// the answer to create and regenerate, inside a dialog that is removed when closed.
import { api, post, qs } from '../api.js';
import { el, button, field, textInput, select, sheet, dialog, confirmDialog, toast, emptyState, skeleton, useStyle, copyText } from '../ui.js';

const PAGE_ROWS = 100;
const failure = (err) => toast(err?.message || 'The request failed.', 'error', 9000);
const timeText = (value) => {
  if (!value) return '–';
  const dt = new Date(value);
  return Number.isNaN(dt.getTime()) ? value : dt.toLocaleString();
};
const typeLabel = (value) => (value === 'public' ? 'Public' : 'Confidential');
const registrationLabel = (value) => (value === 'dynamic' ? 'Dynamic' : 'Dashboard / API');

function copyField(label, value, copied) {
  return el('div', { class: 'oauth-copy-row' },
    el('div', { class: 'row between' },
      el('span', { class: 'field-label', text: label }),
      button('Copy', () => copyText(value, copied), { class: 'sm', 'aria-label': `Copy ${label}` })),
    el('pre', { class: 'mono oauth-secret', text: value }));
}

function showCredentials({ title, clientId, secret, name, regenerated = false }) {
  const parts = [
    el('p', { class: 'muted', text: secret
      ? (regenerated
        ? 'The previous secret no longer works. Copy the new client secret now: it is shown only once and cannot be recovered later.'
        : 'Copy the client secret now: it is shown only once and cannot be recovered later.')
      : 'This client does not have a client secret. Copy the client ID to configure the app.' }),
    el('div', { class: 'oauth-secret-box' }, copyField('Client ID', clientId, 'Client ID copied'))
  ];
  if (secret) {
    parts.push(el('div', { class: 'oauth-secret-box oauth-secret-once' },
      copyField('Client Secret', secret, 'Client secret copied'),
      el('span', { class: 'field-hint', text: 'Shown once. Store it somewhere safe before closing this dialog.' })));
  } else if (name) {
    parts.push(el('p', { class: 'field-hint', text: `${name} is a public client and uses PKCE without a secret.` }));
  }
  const d = dialog({
    title,
    body: el('div', { class: 'stack oauth-credentials' }, ...parts),
    actions: [button('Close', () => d.close(), { class: 'primary' })]
  });
  return d;
}

function parseRedirectUris(text) {
  return String(text || '').split(/\r?\n/).filter((line) => line.trim().length > 0);
}

function createSheet(onCreated) {
  const name = textInput({ autocomplete: 'off', maxlength: '1024', 'aria-label': 'Client name' });
  const uris = el('textarea', { class: 'textarea', rows: '4', spellcheck: 'false', 'aria-label': 'Redirect URIs', placeholder: 'https://app.example.com/callback' });
  const type = select([
    { value: 'confidential', label: 'Confidential' },
    { value: 'public', label: 'Public' }
  ], { 'aria-label': 'Client type' });
  type.value = 'confidential';
  const before = JSON.stringify([name.value, uris.value, type.value]);
  sheet({
    title: 'Add a new client', width: 600, saveLabel: 'Create',
    dirty: () => JSON.stringify([name.value, uris.value, type.value]) !== before,
    body: el('div', { class: 'stack' },
      field('Client name', name),
      field('Redirect URIs', uris, 'One redirect URI per line. Use https, or http only on localhost, 127.0.0.1 or [::1].'),
      field('Client type', type, 'Public: mobile and single-page apps, no secret. Confidential: server-side apps, with a secret.')),
    onSave: async () => {
      const cleanName = name.value.trim();
      if (!name.value.trim()) throw new Error('Enter a client name');
      const list = parseRedirectUris(uris.value);
      if (!list.length) throw new Error('Enter at least one redirect URI');
      const out = await post('/api/oauth-apps/create', {
        client_name: name.value, redirect_uris: list, client_type: type.value
      });
      toast('Created OAuth app', 'ok');
      onCreated();
      setTimeout(() => showCredentials({
        title: 'OAuth app created', clientId: out.client_id, secret: out.client_secret || '',
        name: out.client_name || cleanName
      }), 0);
      return true;
    }
  });
}

function editSheet(app, onSaved) {
  const name = textInput({ autocomplete: 'off', maxlength: '1024', 'aria-label': 'Client name' });
  name.value = app.name || '';
  const uris = el('textarea', { class: 'textarea', rows: '5', spellcheck: 'false', 'aria-label': 'Redirect URIs' });
  uris.value = (app.redirect_uris || []).join('\n');
  const type = select([
    { value: 'confidential', label: 'Confidential' },
    { value: 'public', label: 'Public' }
  ], { 'aria-label': 'Client type' });
  type.value = app.client_type === 'public' ? 'public' : 'confidential';
  const before = JSON.stringify([name.value, uris.value, type.value]);
  const addresses = [];
  if (app.client_uri) addresses.push(el('div', { class: 'oauth-address' }, el('span', { class: 'field-label', text: 'Client URI' }), el('span', { class: 'mono oauth-uri', text: app.client_uri })));
  if (app.logo_uri) addresses.push(el('div', { class: 'oauth-address' }, el('span', { class: 'field-label', text: 'Logo URI' }), el('span', { class: 'mono oauth-uri', text: app.logo_uri })));
  const typeNote = el('span', { class: 'field-hint' });
  const syncNote = () => {
    if (app.client_type === 'confidential' && type.value === 'public') typeNote.textContent = 'Changing to Public removes the client secret.';
    else if (app.client_type === 'public' && type.value === 'confidential') typeNote.textContent = 'Confidential clients need a secret: regenerate one after saving.';
    else typeNote.textContent = 'Public: mobile and single-page apps, no secret. Confidential: server-side apps, with a secret.';
  };
  type.addEventListener('change', syncNote);
  syncNote();
  sheet({
    title: `Edit OAuth app`, width: 600, saveLabel: 'Save',
    dirty: () => JSON.stringify([name.value, uris.value, type.value]) !== before,
    body: el('div', { class: 'stack' },
      field('Client name', name),
      field('Redirect URIs', uris, 'One redirect URI per line. Use https, or http only on localhost, 127.0.0.1 or [::1].'),
      el('div', { class: 'field' },
        el('label', { class: 'field' }, el('span', { class: 'field-label', text: 'Client type' })),
        type, typeNote),
      el('div', { class: 'oauth-client-id' }, el('span', { class: 'field-label', text: 'Client ID' }), el('code', { class: 'mono oauth-id', text: app.client_id })),
      addresses.length ? el('div', { class: 'oauth-addresses' }, ...addresses) : null),
    onSave: async () => {
      if (!name.value.trim()) throw new Error('Enter a client name');
      const list = parseRedirectUris(uris.value);
      if (!list.length) throw new Error('Enter at least one redirect URI');
      await post('/api/oauth-apps/update', {
        client_id: app.client_id, client_name: name.value, redirect_uris: list, client_type: type.value
      });
      let message = 'Updated OAuth app';
      if (app.client_type === 'confidential' && type.value === 'public') message = 'Updated OAuth app. The client secret was removed.';
      else if (app.client_type === 'public' && type.value === 'confidential') message = 'Updated OAuth app. Regenerate a client secret for this confidential client.';
      toast(message, 'ok');
      onSaved();
      return true;
    }
  });
}

function regenerateSecret(app, onDone) {
  const label = app.name || app.client_id;
  confirmDialog({
    title: 'Regenerate client secret',
    text: `The current secret for ${label} stops working immediately. Apps using it can no longer exchange authorization codes or refresh tokens until you give them the new secret. The new secret is shown only once.`,
    confirmLabel: 'Regenerate secret', danger: true
  }).then(async (ok) => {
    if (!ok) return;
    try {
      const out = await post('/api/oauth-apps/regenerate', { client_id: app.client_id });
      toast('Client secret regenerated', 'ok');
      showCredentials({
        title: 'Client secret regenerated', clientId: out.client_id || app.client_id,
        secret: out.client_secret || '', name: out.client_name || app.name, regenerated: true
      });
      onDone();
    } catch (err) { failure(err); }
  });
}

function deleteApp(app, onDone) {
  const label = app.name || app.client_id;
  confirmDialog({
    title: 'Delete OAuth app',
    text: `Deleting ${label} stops every app using it immediately: the client ID and secret stop working, active sessions and refresh tokens end, and users lose their grants and pending authorization requests. This cannot be undone.`,
    confirmLabel: 'Delete app', danger: true
  }).then(async (ok) => {
    if (!ok) return;
    try {
      await post('/api/oauth-apps/delete', { client_id: app.client_id });
      toast('Deleted OAuth app', 'ok');
      onDone();
    } catch (err) { failure(err); }
  });
}

export default {
  id: 'auth/oauth-apps',
  css: '/assets/screens/oauth.css',
  mount(ctx) {
    useStyle('/assets/screens/database.css');
    let alive = true;
    let seq = 0;
    let data = null;
    const state = {
      q: ctx.query.get('q') || '',
      type: ctx.query.get('type') || '',
      registration: ctx.query.get('registration') || '',
      page: Math.max(0, parseInt(ctx.query.get('page'), 10) || 0)
    };
    const head = el('div', { class: 'page-head' },
      el('div', {}, el('h1', { class: 'page-title', text: 'OAuth Apps' }),
        el('p', { class: 'page-sub', text: 'OAuth 2.1 applications that can sign users in' })));
    const notices = el('div', { class: 'stack' });
    const search = textInput({ type: 'search', placeholder: 'Search by name or client ID', 'aria-label': 'Search OAuth apps', maxlength: '300', value: state.q });
    const typeFilter = select([
      { value: '', label: 'All types' }, { value: 'public', label: 'Public' }, { value: 'confidential', label: 'Confidential' }
    ], { 'aria-label': 'Filter by type' });
    typeFilter.value = state.type;
    const regFilter = select([
      { value: '', label: 'All registrations' }, { value: 'manual', label: 'Dashboard / API' }, { value: 'dynamic', label: 'Dynamic' }
    ], { 'aria-label': 'Filter by registration' });
    regFilter.value = state.registration;
    const create = () => createSheet(() => load());
    const addButton = button('Add a new client', create, { class: 'primary', icon: 'plus' });
    const tools = el('div', { class: 'row nowrap db-tools oauth-tools' },
      search, typeFilter, regFilter, el('span', { class: 'oauth-grow' }), addButton);
    const card = el('div', { class: 'db-card oauth-card' });
    const foot = el('div', { class: 'row between db-foot' });
    ctx.main.append(el('div', { class: 'page db-page oauth-page' }, head, notices, tools, card, foot));

    const address = () => {
      const q = {};
      if (state.q) q.q = state.q;
      if (state.type) q.type = state.type;
      if (state.registration) q.registration = state.registration;
      if (state.page) q.page = state.page;
      return q;
    };
    const remember = () => ctx.replace('auth/oauth-apps', address());
    let timer = 0;
    search.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => { state.q = search.value.trim(); state.page = 0; remember(); load(); }, 200);
    });
    typeFilter.addEventListener('change', () => { state.type = typeFilter.value; state.page = 0; remember(); load(); });
    regFilter.addEventListener('change', () => { state.registration = regFilter.value; state.page = 0; remember(); load(); });
    const clearFilters = () => {
      state.q = ''; state.type = ''; state.registration = ''; state.page = 0;
      search.value = ''; typeFilter.value = ''; regFilter.value = '';
      remember(); load();
    };

    function drawDisabled() {
      notices.replaceChildren(el('section', { class: 'config-card oauth-disabled', 'aria-label': 'OAuth server is off' },
        el('h2', { class: 'state-title', text: 'OAuth server is switched off' }),
        el('p', { text: data.notice || 'Set GOTRUE_OAUTH_SERVER_ENABLED=true in the server environment and restart the server to manage OAuth apps.' }),
        el('p', { class: 'field-hint', text: 'Add GOTRUE_OAUTH_SERVER_ENABLED=true to the server environment and restart the server. GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION=true also allows dynamic client registration.' }),
        el('div', {}, button('Open OAuth Server', () => ctx.go('auth/oauth-server'), { class: 'sm' }))));
      tools.hidden = true;
      card.hidden = true;
      foot.hidden = true;
    }

    function drawRow(app) {
      const label = app.name || app.client_id;
      const idCell = el('div', { class: 'row nowrap oauth-id-cell' },
        el('code', { class: 'mono oauth-id', text: app.client_id }),
        button('Copy', () => copyText(app.client_id, 'Client ID copied'), { class: 'sm', 'aria-label': `Copy client ID for ${label}` }));
      const nameCell = el('div', { class: 'db-name oauth-name-cell' },
        el('span', { class: 'oauth-name', text: app.name || '(unnamed)' }),
        idCell,
        app.client_uri ? el('span', { class: 'field-hint oauth-uri', text: `Client URI: ${app.client_uri}` }) : null,
        app.logo_uri ? el('span', { class: 'field-hint oauth-uri', text: `Logo URI: ${app.logo_uri}` }) : null,
        app.client_type === 'confidential' && !app.has_secret ? el('span', { class: 'badge warn', text: 'No secret' }) : null);
      const actions = el('div', { class: 'row nowrap oauth-row-actions' },
        button('Edit', () => editSheet(app, () => load()), { class: 'sm', 'aria-label': `Edit ${label}` }),
        app.client_type !== 'public' ? button('New secret', () => regenerateSecret(app, () => load()), { class: 'sm', 'aria-label': `Regenerate secret for ${label}` }) : null,
        button('Delete', () => deleteApp(app, () => load()), { class: 'sm danger', 'aria-label': `Delete ${label}` }));
      return el('tr', {},
        el('td', { 'data-label': 'Name and client ID' }, nameCell),
        el('td', { 'data-label': 'Type' }, el('span', { class: 'badge', text: typeLabel(app.client_type) }),
          el('span', { class: 'field-hint oauth-registration', text: registrationLabel(app.registration_type) })),
        el('td', { 'data-label': 'Created' }, el('span', { class: 'mono', text: timeText(app.created_at) })),
        el('td', { class: 'end', 'data-label': '' }, actions));
    }

    function draw() {
      if (!data) return;
      if (!data.enabled) { drawDisabled(); return; }
      notices.replaceChildren();
      tools.hidden = false;
      card.hidden = false;
      foot.hidden = false;
      const rows = data.rows || [];
      if (!rows.length) {
        const filtered = !!(state.q || state.type || state.registration);
        card.replaceChildren(emptyState(
          filtered ? 'No apps match' : 'No OAuth apps yet',
          filtered ? 'No OAuth app matches this search and these filters.' : 'Add an OAuth app so external apps can sign users in with OAuth 2.1.',
          filtered ? button('Clear filters', clearFilters, { class: 'sm' }) : button('Add a new client', create, { class: 'primary', icon: 'plus' })));
        foot.replaceChildren(el('span', { class: 'muted', text: 'Total: 0 apps' }));
        return;
      }
      card.replaceChildren(el('table', { class: 'db-table oauth-table' },
        el('thead', {}, el('tr', {},
          el('th', { scope: 'col', text: 'Name and client ID' }),
          el('th', { scope: 'col', text: 'Type' }),
          el('th', { scope: 'col', text: 'Created' }), el('th', { scope: 'col', class: 'end', text: 'Actions' }))),
        el('tbody', {}, ...rows.map(drawRow))));
      const pages = Math.max(1, Math.ceil((data.total || 0) / PAGE_ROWS));
      const turn = (by) => { state.page = Math.max(0, Math.min(pages - 1, state.page + by)); remember(); load(); };
      foot.replaceChildren(
        el('span', { class: 'muted', text: `Total: ${(data.total || 0).toLocaleString('en-US')} app${data.total === 1 ? '' : 's'}` }),
        el('div', { class: 'row' },
          button('Previous', () => turn(-1), { class: 'sm', disabled: state.page <= 0 ? true : null }),
          el('span', { class: 'muted', text: `Page ${state.page + 1} of ${pages}` }),
          button('Next', () => turn(1), { class: 'sm', disabled: state.page >= pages - 1 ? true : null })));
    }

    async function load() {
      const mine = ++seq;
      if (!data || data.enabled) { card.hidden = false; if (!data) card.replaceChildren(skeleton(6)); }
      card.setAttribute('aria-busy', 'true');
      try {
        const found = await api(`/api/oauth-apps${qs({ q: state.q, type: state.type, registration: state.registration, page: state.page })}`);
        if (!alive || mine !== seq) return;
        if (found.enabled && !(found.rows || []).length && (found.total || 0) > 0 && state.page > 0) {
          state.page = Math.max(0, Math.ceil(found.total / PAGE_ROWS) - 1);
          remember(); load(); return;
        }
        data = found;
        draw();
      } catch (err) {
        if (!alive || mine !== seq) return;
        data = null;
        notices.replaceChildren();
        tools.hidden = true; foot.hidden = true; card.hidden = false;
        card.replaceChildren(emptyState('OAuth apps could not be loaded', err.message, button('Try again', load)));
      } finally { if (alive && mine === seq) card.removeAttribute('aria-busy'); }
    }
    load();
    return {
      update(next) {
        state.q = next.query.get('q') || '';
        state.type = next.query.get('type') || '';
        state.registration = next.query.get('registration') || '';
        state.page = Math.max(0, parseInt(next.query.get('page'), 10) || 0);
        search.value = state.q; typeFilter.value = state.type; regFilter.value = state.registration;
        load();
      },
      destroy() { alive = false; clearTimeout(timer); }
    };
  }
};
