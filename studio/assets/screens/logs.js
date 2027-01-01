// Logs: answered requests from the in-memory ring, newest first, with filters, live switch and detail.
import { api, qs } from '../api.js';
import { el, button, field, select, textInput, sidePanel, sheet, skeleton, emptyState, copyText } from '../ui.js';
import { TEMPLATES, FIELDS, OPERATORS, runLogQuery, savedQueries, saveLogQuery, deleteLogQuery } from './logs/query.js';

const SERVICES = ['rest', 'auth', 'storage', 'realtime', 'functions', 'graphql', 'mcp', 'meta', 'studio', 'health', 'metrics'];
const COLLECTIONS = { api: '', postgres: 'meta', rest: 'rest', auth: 'auth', storage: 'storage', realtime: 'realtime', functions: 'functions', cron: '' };
const STATUSES = [['', 'All statuses'], ['2xx', '2xx success'], ['3xx', '3xx redirect'], ['4xx', '4xx client error'], ['5xx', '5xx server error']];
const METHODS = ['', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const RANGES = [['900', 'Last 15 minutes'], ['3600', 'Last hour'], ['21600', 'Last 6 hours'], ['86400', 'Last 24 hours'], ['0', 'All kept']];

const statusClass = (s) => s >= 500 ? 'danger' : s >= 400 ? 'warn' : s >= 300 ? 'accent' : 'ok';
const bytesText = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
const timeText = (ms) => {
  const d = new Date(ms);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString()}`;
};

function mountLogs(ctx) {
  let alive = true;
  let live = false;
  let timer = 0;
  let loading = false;
  let seq = 0;
  let entries = [];
  let meta = null;
  let before = 0;
  let queryMode = false;
  let queryText = ctx.query.get('query') || '';

  let collection = ctx.rest[0] || 'explorer';
  const state = {
    service: ctx.query.get('service') ?? (COLLECTION_HAS(collection) ? COLLECTIONS[collection] : ''),
    q: ctx.query.get('q') || '',
    status: ctx.query.get('status') || '',
    method: ctx.query.get('method') || '',
    range: ctx.query.get('range') || '3600'
  };
  let basePath = ctx.rest.length ? `logs/${ctx.rest.join('/')}` : 'logs/explorer';

  const service = select([{ value: '', label: 'All services' }, ...SERVICES.map((s) => ({ value: s, label: s }))], { 'aria-label': 'Service', class: 'select sm' });
  const search = textInput({ type: 'search', placeholder: 'Search path, query, role, user agent...', 'aria-label': 'Search logs', maxlength: '300' });
  const status = select(STATUSES.map(([value, label]) => ({ value, label })), { 'aria-label': 'Status', class: 'select sm' });
  const method = select(METHODS.map((m) => ({ value: m, label: m || 'All methods' })), { 'aria-label': 'Method', class: 'select sm' });
  const range = select(RANGES.map(([value, label]) => ({ value, label })), { 'aria-label': 'Time range', class: 'select sm' });
  const liveBox = el('input', { type: 'checkbox', 'aria-label': 'Live updates' });
  const refresh = button('Refresh', () => load(true), { class: 'sm' });
  service.value = state.service;
  search.value = state.q;
  status.value = state.status;
  method.value = state.method;
  range.value = state.range;

  // Query editor over our own small filter language; the browser never sends SQL for logs.
  const queryInput = el('textarea', { class: 'textarea mono logs-query-input', rows: '2', 'aria-label': 'Log query',
    placeholder: 'service = rest and status >= 400   (use ?, and, or, not, parentheses)', spellcheck: 'false' });
  queryInput.value = queryText;
  const queryError = el('div', { class: 'error-box', role: 'alert', hidden: 'true' });
  const queryLibrary = el('div', { class: 'logs-query-library' });
  const refBox = el('div', { class: 'logs-ref', hidden: 'true' },
    el('div', { class: 'field-label', text: 'Fields' }),
    el('div', { class: 'db-facts' }, ...FIELDS.map(([name, hint]) => el('div', { class: 'row' },
      el('code', { class: 'mono', text: name }), el('span', { class: 'field-hint', text: hint })))),
    el('div', { class: 'field-label', text: 'Operators' }),
    el('div', { class: 'field-hint', text: OPERATORS }),
    el('div', { class: 'field-hint', text: 'Searches the newest 20,000 kept requests; at most 200 rows are shown at a time. Bodies and secret values are never stored.' }));
  const runBtn = button('Run', () => executeQuery(), { class: 'primary sm' });
  const saveBtn = button('Save query', () => saveCurrent(), { class: 'sm' });
  const refBtn = button('Field Reference', () => { refBox.hidden = !refBox.hidden; }, { class: 'sm' });
  const clearBtn = button('Clear query', () => { queryMode = false; queryText = ''; queryInput.value = ''; clearBtn.hidden = true; queryError.hidden = true; syncUrl(); load(true); }, { class: 'sm', hidden: 'true' });
  queryInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); executeQuery(); } });
  const queryBox = el('div', { class: 'logs-query' },
    el('div', { class: 'logs-query-bar' }, queryInput,
      el('div', { class: 'row logs-query-actions' }, runBtn, saveBtn, refBtn, clearBtn)),
    queryError, queryLibrary, refBox);

  const toolbar = el('div', { class: 'logs-tools' },
    service, status, method, range, search,
    el('label', { class: 'check logs-live' }, liveBox, el('span', { text: 'Live' })),
    refresh);
  const note = el('div', { class: 'info-box', hidden: 'true' });
  function drawNote() {
    const missing = !(collection in COLLECTIONS) || (COLLECTIONS[collection] === '' && collection !== 'explorer' && collection !== 'api');
    note.hidden = !missing;
    if (missing) note.textContent = `The ${collection} collection is not stored in this request log; use the filters above to see requests this server answered.`;
  }
  drawNote();
  const summary = el('div', { class: 'logs-summary muted', role: 'status' });
  const list = el('div', { class: 'logs-list' });
  const more = el('div', { class: 'logs-more' });
  const root = el('div', { class: 'page logs-page' },
    el('div', { class: 'page-head' },
      el('div', {}, el('h1', { class: 'page-title', text: 'Logs' }),
        el('p', { class: 'page-sub', text: 'Each answered request is noted in memory: time, method, path, status, duration, service, role, user, size and client. Secrets and bodies are never kept.' }))),
    queryBox, toolbar, note, summary, list, more);
  ctx.main.append(root);

  function COLLECTION_HAS(name) { return Object.prototype.hasOwnProperty.call(COLLECTIONS, name) && COLLECTIONS[name] !== ''; }

  // Filters named in the address that are not one of the choices fall back to all.
  if (!SERVICES.includes(state.service) && state.service) state.service = '';
  if (!METHODS.includes(state.method)) state.method = '';
  if (!STATUSES.some(([v]) => v === state.status)) state.status = '';
  if (!RANGES.some(([v]) => v === state.range)) state.range = '3600';

  function syncUrl() {
    const params = {};
    if (state.service) params.service = state.service;
    if (state.q) params.q = state.q;
    if (state.status) params.status = state.status;
    if (state.method) params.method = state.method;
    if (state.range !== '3600') params.range = state.range;
    if (queryMode && queryText) params.query = queryText;
    ctx.replace(basePath, params);
  }

  function filterQuery() {
    const params = { service: state.service, q: state.q, status: state.status, method: state.method, range: state.range, limit: 200 };
    if (before) params.before = before;
    return qs(params);
  }

  function scheduleLive() {
    clearTimeout(timer);
    if (live && alive) timer = setTimeout(() => { if (alive && live) load(true); }, 2000);
  }

  async function load(reset) {
    if (loading) return;
    const mine = ++seq;
    loading = true;
    if (reset) {
      before = 0;
      more.replaceChildren();
      list.replaceChildren(skeleton(10));
    }
    try {
      let found;
      if (queryMode && queryText.trim()) {
        found = await runLogQuery(queryText, state.range, 200, before);
        queryError.hidden = true;
      } else {
        found = await api(`/api/logs/list${filterQuery()}`);
      }
      if (!alive || mine !== seq) return;
      if (reset) entries = found.entries || [];
      else entries = entries.concat(found.entries || []);
      meta = found;
      if (entries.length) before = entries[entries.length - 1].seq;
      draw(found, reset);
    } catch (err) {
      if (!alive || mine !== seq) return;
      if (queryMode) { queryError.hidden = false; queryError.textContent = err.message || 'The query could not be run.'; }
      if (reset) list.replaceChildren(emptyState('Logs not loaded', err.message, button('Try again', () => load(true), { class: 'sm' })));
    } finally {
      if (mine === seq) loading = false;
      scheduleLive();
    }
  }

  function row(e) {
    const target = e.query ? `${e.path}?${e.query}` : e.path;
    return el('button', {
      type: 'button', class: 'log-row', dataset: { seq: String(e.seq) }, onClick: () => openDetail(e),
      'aria-label': `${e.method} ${e.path} answered ${e.status} in ${e.duration_us} microseconds`
    },
      el('span', { class: 'log-time mono', title: e.time, text: timeText(e.ts_ms) }),
      el('span', { class: `badge log-status ${statusClass(e.status)}`, text: String(e.status) }),
      el('span', { class: 'log-method mono', text: e.method }),
      el('span', { class: 'badge log-service', text: e.service }),
      el('span', { class: 'log-target mono truncate', title: target, text: target }),
      el('span', { class: 'log-duration mono', title: `${e.duration_us} microseconds`, text: e.duration_us >= 1000 ? `${(e.duration_us / 1000).toFixed(2)} ms` : `${e.duration_us} µs` }),
      el('span', { class: 'log-bytes mono faint', text: bytesText(e.bytes) }));
  }

  function draw(found, reset) {
    if (!entries.length) {
      const filtered = state.service || state.q || state.status || state.method || state.range !== '0';
      list.replaceChildren(filtered
        ? emptyState('No requests match', 'No request in the kept log matches these filters and this time range.', button('Clear filters', clearFilters, { class: 'sm' }))
        : emptyState('No requests yet', 'Requests answered by this server appear here as they arrive.'));
    } else {
      const frag = document.createDocumentFragment();
      if (reset || list.querySelector('.empty')) {
        for (const e of entries) frag.append(row(e));
        list.replaceChildren(frag);
      } else {
        for (const e of found.entries) frag.append(row(e));
        list.append(frag);
      }
    }
    summary.textContent = `${entries.length.toLocaleString('en-US')} shown of ${found.matched.toLocaleString('en-US')} matching · ${found.total.toLocaleString('en-US')} kept · ${bytesText(found.bytes)} of ${bytesText(found.max_bytes)} · limit ${found.keep.toLocaleString('en-US')} entries${found.truncated ? ' · scan stopped after 20,000 requests' : ''}`;
    more.replaceChildren(found.has_more && entries.length < found.matched
      ? button('Load older requests', () => load(false), { class: 'sm' })
      : null);
  }

  function clearFilters() {
    state.service = ''; state.q = ''; state.status = ''; state.method = ''; state.range = '3600';
    queryMode = false; queryText = ''; queryInput.value = ''; clearBtn.hidden = true; queryError.hidden = true;
    service.value = ''; search.value = ''; status.value = ''; method.value = ''; range.value = '3600';
    syncUrl();
    load(true);
  }

  function executeQuery() {
    queryText = queryInput.value.trim();
    if (!queryText) { queryMode = false; clearBtn.hidden = true; queryError.hidden = true; syncUrl(); load(true); return; }
    queryMode = true;
    clearBtn.hidden = false;
    syncUrl();
    load(true);
  }

  function selectQuery(text) {
    queryInput.value = text;
    executeQuery();
    queryInput.focus();
  }

  function saveCurrent() {
    const body = queryInput.value.trim();
    if (!body) { queryError.hidden = false; queryError.textContent = 'Write a query before saving it.'; return; }
    const name = textInput({ value: '', placeholder: 'Name of query', 'aria-label': 'Query name', maxlength: '120' });
    sheet({
      title: 'Save log query', width: 480, saveLabel: 'Save query',
      body: el('div', { class: 'stack' }, field('Name', name),
        el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Expression' }),
          el('pre', { class: 'db-pre mono', text: body }))),
      onSave: async () => {
        if (!name.value.trim()) throw new Error('Please give the query a name');
        await saveLogQuery(name.value.trim(), body);
        refreshLibrary();
        return true;
      }
    });
  }

  async function refreshLibrary() {
    let saved = [];
    try { saved = await savedQueries(); } catch (_) { /* saved queries are optional */ }
    if (!alive) return;
    const item = (label, body, onDelete) => el('div', { class: 'logs-query-chip' },
      el('button', { type: 'button', class: 'btn sm', title: body, text: label, onClick: () => selectQuery(body) }),
      onDelete ? el('button', { type: 'button', class: 'icon-btn sm', 'aria-label': `Delete query ${label}`, title: 'Delete query', onClick: async () => {
        try { await deleteLogQuery(onDelete); refreshLibrary(); } catch (err) { queryError.hidden = false; queryError.textContent = err.message; }
      } }, '×') : null);
    queryLibrary.replaceChildren(
      el('span', { class: 'field-label', text: 'Templates' }),
      ...TEMPLATES.map(([label, body]) => item(label, body)),
      saved.length ? el('span', { class: 'field-label', text: 'Saved queries' }) : null,
      ...saved.map((q) => item(q.name, q.body, q.id)));
  }
  if (queryMode && queryText) clearBtn.hidden = false;
  refreshLibrary();

  function openDetail(e) {
    const rows = [
      ['Time', e.time || timeText(e.ts_ms)],
      ['Service', e.service],
      ['Method', e.method],
      ['Status', String(e.status)],
      ['Duration', `${e.duration_us.toLocaleString('en-US')} µs`],
      ['Answer size', `${e.bytes.toLocaleString('en-US')} bytes`],
      ['Path', e.path],
      ['Query', e.query || '(none)'],
      ['Role', e.role || '(none)'],
      ['User id', e.user_id || '(none)'],
      ['Client address', e.client || 'unknown'],
      ['User agent', e.user_agent || '(none)'],
      ['Error code', e.error_code || '(none)']
    ];
    const body = el('div', { class: 'log-detail' },
      el('div', { class: 'row' },
        button('Copy path', () => copyText(e.path, 'Path copied'), { class: 'sm' }),
        button('Copy request as JSON', () => copyText(JSON.stringify(e, null, 2), 'Request copied'), { class: 'sm' })),
      ...rows.map(([label, value]) => el('div', { class: 'log-field' },
        el('span', { class: 'field-label', text: label }),
        el('pre', { class: 'log-value', text: value }))));
    sidePanel({ title: `Request #${e.seq}`, body });
  }

  let searchTimer = 0;
  search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { state.q = search.value.trim(); syncUrl(); load(true); }, 250); });
  service.addEventListener('change', () => { state.service = service.value; syncUrl(); load(true); });
  status.addEventListener('change', () => { state.status = status.value; syncUrl(); load(true); });
  method.addEventListener('change', () => { state.method = method.value; syncUrl(); load(true); });
  range.addEventListener('change', () => { state.range = range.value; syncUrl(); load(true); });
  liveBox.addEventListener('change', () => { live = liveBox.checked; scheduleLive(); if (live) load(true); });
  refresh.addEventListener('click', () => load(true));

  load(true);

  return {
    update(next) {
      basePath = next.rest.length ? `logs/${next.rest.join('/')}` : 'logs/explorer';
      const nextCollection = next.rest[0] || 'explorer';
      if (nextCollection !== collection) {
        collection = nextCollection;
        drawNote();
        const wanted = COLLECTION_HAS(collection) ? COLLECTIONS[collection] : '';
        if (wanted !== state.service) {
          state.service = wanted;
          service.value = wanted;
          load(true);
        }
      }
    },
    destroy() { alive = false; clearTimeout(timer); clearTimeout(searchTimer); }
  };
}

export default { id: 'logs', css: '/assets/screens/logs.css', mount: mountLogs };
