// Authentication > Audit Logs: the newest entries of auth.audit_log_entries with search, an
// action filter, pages of 100 and the details of one entry. Everything from the table is text.
import { api, qs } from '../api.js';
import { el, button, textInput, select, emptyState, skeleton, sidePanel, copyText, useStyle } from '../ui.js';

const PAGE_ROWS = 100;

const when = (value) => {
  if (!value) return '–';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
};

function prettyPayload(text) {
  if (typeof text !== 'string' || !text) return '';
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch (_) { return text; }
}

function detailRow(label, value) {
  return el('div', { class: 'config-row' },
    el('div', {}, el('div', { text: label })),
    el('div', { class: 'config-value mono', text: value === undefined || value === null || value === '' ? '–' : String(value) }));
}

export default {
  id: 'auth/audit-logs',
  css: '/assets/screens/auth-pages.css',
  mount(ctx) {
    useStyle('/assets/screens/users.css');
    useStyle('/assets/screens/database.css');
    let alive = true;
    let seq = 0;
    let data = null;
    let panel = null;
    let timer = 0;
    const state = {
      q: ctx.query.get('q') || '',
      action: ctx.query.get('action') || '',
      page: Math.max(0, parseInt(ctx.query.get('page'), 10) || 0)
    };
    const search = textInput({ type: 'search', placeholder: 'Search by action, actor, IP or payload', 'aria-label': 'Search audit logs', maxlength: '300', value: state.q });
    const actionFilter = select([{ value: '', label: 'All actions' }], { 'aria-label': 'Filter by action' });
    actionFilter.value = state.action;
    const tools = el('div', { class: 'row nowrap auth-tools' }, search, actionFilter, button('Refresh', () => load(), { class: 'sm' }));
    const card = el('div', { class: 'db-card audit-card' });
    const foot = el('div', { class: 'row between db-foot' });
    const note = el('div', { class: 'info-box audit-note', role: 'status', text: '' });
    ctx.main.append(el('div', { class: 'page db-page auth-pages-page audit-page' },
      el('div', { class: 'page-head' },
        el('div', {}, el('h1', { class: 'page-title', text: 'Audit Logs' }),
          el('p', { class: 'page-sub', text: 'Newest entries of auth.audit_log_entries' }))),
      note, tools, card, foot));

    const address = () => {
      const q = {};
      if (state.q) q.q = state.q;
      if (state.action) q.action = state.action;
      if (state.page) q.page = state.page;
      return q;
    };
    const remember = () => ctx.replace('auth/audit-logs', address());

    const clearFilters = () => {
      state.q = '';
      state.action = '';
      state.page = 0;
      search.value = '';
      actionFilter.value = '';
      remember();
      load();
    };

    search.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => { state.q = search.value.trim(); state.page = 0; remember(); load(); }, 250);
    });
    actionFilter.addEventListener('change', () => {
      state.action = actionFilter.value;
      state.page = 0;
      remember();
      load();
    });

    function actorText(entry) {
      const name = entry.actor_name || '';
      const user = entry.actor_username || '';
      if (name && user && name !== user) return `${name} (${user})`;
      return name || user || entry.actor_id || '–';
    }

    function drawRow(entry) {
      return el('tr', {
        class: 'audit-row', tabindex: '0',
        onClick: () => openEntry(entry.id),
        onKeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) { e.preventDefault(); openEntry(entry.id); } }
      },
        el('td', { 'data-label': 'Time' }, el('span', { class: 'mono', text: when(entry.created_at) })),
        el('td', { 'data-label': 'Action' }, el('span', { class: 'audit-action', text: entry.action || '(none)' })),
        el('td', { 'data-label': 'Actor' }, el('span', { class: 'audit-actor', text: actorText(entry) })),
        el('td', { 'data-label': 'IP address' }, el('span', { class: 'mono', text: entry.ip_address || '–' })),
        el('td', { 'data-label': 'Entry ID' }, el('code', { class: 'mono audit-id', text: entry.id })));
    }

    function draw() {
      if (!data) return;
      note.textContent = data.server_writes_entries
        ? 'Bloodbase writes authentication audit entries to auth.audit_log_entries. This page reads them and never changes them.'
        : 'Bloodbase does not write entries to auth.audit_log_entries today. This page reads any entries already in the table and never changes them.';
      const actions = data.actions || [];
      actionFilter.setOptions([{ value: '', label: 'All actions' }, ...actions.map((a) => ({ value: a, label: a }))]);
      actionFilter.value = state.action;
      const rows = data.rows || [];
      if (!rows.length) {
        const filtered = !!(state.q || state.action);
        card.replaceChildren(emptyState(
          filtered ? 'No audit entries match' : 'No audit log entries',
          filtered ? 'No entry matches this search and action filter.'
            : data.server_writes_entries
              ? 'No authentication events have been written yet.'
              : 'Bloodbase does not write entries to auth.audit_log_entries today, so the table is empty.',
          filtered ? button('Clear filters', clearFilters, { class: 'sm' }) : null));
        foot.replaceChildren(el('span', { class: 'muted', text: 'Total: 0 entries' }));
        return;
      }
      card.replaceChildren(el('table', { class: 'db-table audit-table' },
        el('thead', {}, el('tr', {},
          el('th', { scope: 'col', text: 'Time' }),
          el('th', { scope: 'col', text: 'Action' }),
          el('th', { scope: 'col', text: 'Actor' }),
          el('th', { scope: 'col', text: 'IP address' }),
          el('th', { scope: 'col', text: 'Entry ID' }))),
        el('tbody', {}, ...rows.map(drawRow))));
      const pages = Math.max(1, data.pages || 1);
      const turn = (by) => {
        state.page = Math.max(0, Math.min(pages - 1, state.page + by));
        remember();
        load();
      };
      foot.replaceChildren(
        el('span', { class: 'muted', text: `Total: ${(data.total || 0).toLocaleString('en-US')} entr${data.total === 1 ? 'y' : 'ies'}` }),
        el('div', { class: 'row' },
          button('Previous', () => turn(-1), { class: 'sm', disabled: state.page <= 0 ? true : null }),
          el('span', { class: 'muted', text: `Page ${state.page + 1} of ${pages}` }),
          button('Next', () => turn(1), { class: 'sm', disabled: state.page >= pages - 1 ? true : null })));
    }

    function openEntry(id) {
      const body = el('div', { class: 'stack audit-detail' }, skeleton(6));
      panel = sidePanel({ title: 'Audit log entry', body });
      api(`/api/auth-pages/audit-logs/entry${qs({ id })}`).then((entry) => {
        if (!alive || !panel || !document.contains(panel)) return;
        if (!entry.found) {
          body.replaceChildren(emptyState('Entry not found', 'This audit log entry no longer exists.'));
          return;
        }
        const payload = prettyPayload(entry.payload || '');
        body.replaceChildren(
          detailRow('Entry ID', entry.id),
          detailRow('Created at', when(entry.created_at)),
          detailRow('Action', entry.action),
          detailRow('Actor name', entry.actor_name),
          detailRow('Actor username', entry.actor_username),
          detailRow('Actor ID', entry.actor_id),
          detailRow('IP address', entry.ip_address),
          el('div', { class: 'row between' },
            el('span', { class: 'field-label', text: 'Payload' }),
            payload ? button('Copy payload', () => copyText(payload, 'Payload copied'), { class: 'sm' }) : null),
          el('pre', { class: 'audit-payload mono', text: payload || '(empty)' }),
          entry.truncated ? el('p', { class: 'field-hint', text: 'The stored payload is larger than 200 KB and was cut.' }) : null);
      }).catch((err) => {
        if (alive && panel && document.contains(panel)) body.replaceChildren(emptyState('Entry not loaded', err.message));
      });
    }

    async function load() {
      const mine = ++seq;
      if (!data) card.replaceChildren(skeleton(6));
      card.setAttribute('aria-busy', 'true');
      try {
        const found = await api(`/api/auth-pages/audit-logs${qs({ q: state.q, action: state.action, page: state.page })}`);
        if (!alive || mine !== seq) return;
        if (!(found.rows || []).length && (found.total || 0) > 0 && state.page > 0) {
          state.page = Math.max(0, Math.ceil(found.total / PAGE_ROWS) - 1);
          remember();
          load();
          return;
        }
        data = found;
        draw();
      } catch (err) {
        if (!alive || mine !== seq) return;
        data = null;
        card.replaceChildren(emptyState('Audit logs could not be loaded', err.message, button('Try again', load)));
        foot.replaceChildren();
      } finally {
        if (alive && mine === seq) card.removeAttribute('aria-busy');
      }
    }
    load();
    return {
      update(next) {
        state.q = next.query.get('q') || '';
        state.action = next.query.get('action') || '';
        state.page = Math.max(0, parseInt(next.query.get('page'), 10) || 0);
        search.value = state.q;
        actionFilter.value = state.action;
        load();
      },
      destroy() { alive = false; clearTimeout(timer); if (panel) panel.remove(); }
    };
  }
};
