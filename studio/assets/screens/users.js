// Authentication > Users: the list with search, filters, sorting, column choice and pages, and
// adding, inviting and deleting users.
import { api, qs } from '../api.js';
import { svc } from '../svc.js';
import { el, button, iconButton, icon, menu, popover, sheet, confirmDialog, select, textInput, field, toast, emptyState, skeleton, useStyle } from '../ui.js';
import { openUser, providersOf, when } from './user-panel.js';

const PER = 50;
const COLUMNS = [
  { id: 'id', name: 'UID', sort: 'id' },
  { id: 'display_name', name: 'Display name' },
  { id: 'email', name: 'Email', sort: 'email' },
  { id: 'phone', name: 'Phone', sort: 'phone' },
  { id: 'providers', name: 'Providers' },
  { id: 'type', name: 'Provider type' },
  { id: 'created_at', name: 'Created at', sort: 'created_at' },
  { id: 'last_sign_in_at', name: 'Last sign in at', sort: 'last_sign_in_at' }
];
const SEARCHES = [
  { value: 'email', label: 'Email address', hint: 'Search by email' },
  { value: 'phone', label: 'Phone number', hint: 'Search by phone' },
  { value: 'id', label: 'User ID', hint: 'Search by the start of a user id' },
  { value: 'all', label: 'Unified search', hint: 'Search ids, emails, phones and metadata' }
];
const stored = () => {
  try { const v = JSON.parse(localStorage.getItem('bb-user-columns')); if (Array.isArray(v)) return new Set(v); } catch (_) { /* unset */ }
  return new Set(COLUMNS.filter((c) => c.id !== 'last_sign_in_at').map((c) => c.id));
};

export default {
  id: 'auth/users',
  css: '/assets/screens/users.css',
  mount(ctx) {
    let alive = true;
    let seq = 0;
    let data = null;
    let config = { mail: false };
    let panel = null;
    const chosen = new Set();
    let shown = stored();
    const q = ctx.query;
    const state = {
      q: q.get('q') || '', field: q.get('field') || 'email', status: q.get('status') || '', provider: q.get('provider') || '',
      sort: q.get('sort') || 'created_at', dir: q.get('dir') || 'desc', page: Math.max(1, Number(q.get('page')) || 1)
    };

    const fieldSelect = select(SEARCHES, { 'aria-label': 'Search by' });
    const search = textInput({ type: 'search', 'aria-label': 'Search users', maxlength: '300' });
    const status = select([{ value: '', label: 'All users' }, { value: 'confirmed', label: 'Confirmed' }, { value: 'unconfirmed', label: 'Waiting for confirmation' }, { value: 'banned', label: 'Banned' }, { value: 'anonymous', label: 'Anonymous' }], { 'aria-label': 'Filter by state' });
    const provider = select([{ value: '', label: 'All providers' }, ...['email', 'phone', 'anonymous', 'google', 'github', 'gitlab', 'apple', 'azure', 'discord'].map((p) => ({ value: p, label: p }))], { 'aria-label': 'Filter by provider' });
    const columnsButton = button('Columns', () => chooseColumns(columnsButton));
    const sortButton = button('', () => chooseSort(sortButton));
    const tools = el('div', { class: 'row nowrap users-tools' });
    const table = el('div', { class: 'users-table' });
    const foot = el('div', { class: 'row between users-foot' });
    ctx.main.append(el('div', { class: 'users' },
      el('h1', { class: 'page-title', text: 'Users' }), tools, table, foot));
    fieldSelect.value = state.field;
    search.value = state.q;
    status.value = state.status;
    provider.value = state.provider;

    let timer = 0;
    search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => apply({ q: search.value.trim() }), 250); });
    fieldSelect.addEventListener('change', () => { hint(); apply({ field: fieldSelect.value }); });
    status.addEventListener('change', () => apply({ status: status.value }));
    provider.addEventListener('change', () => apply({ provider: provider.value }));
    const hint = () => { search.placeholder = SEARCHES.find((s) => s.value === fieldSelect.value)?.hint || 'Search'; };
    hint();

    function apply(change, keepPage) {
      Object.assign(state, change, keepPage ? {} : { page: 1 });
      chosen.clear();
      const query = Object.fromEntries(Object.entries(state).filter(([k, v]) => v && !(k === 'field' && v === 'email') && !(k === 'sort' && v === 'created_at') && !(k === 'dir' && v === 'desc') && !(k === 'page' && v === 1)));
      ctx.replace('auth/users', query);
      load();
    }

    function drawTools() {
      if (chosen.size) {
        tools.replaceChildren(
          button(`Delete ${chosen.size} user${chosen.size === 1 ? '' : 's'}`, removeChosen, { class: 'danger' }),
          iconButton('x', 'Clear the selection', () => { chosen.clear(); draw(); }));
        return;
      }
      const column = COLUMNS.find((c) => c.sort === state.sort) || COLUMNS[6];
      sortButton.textContent = `Sorted by ${column.name} ${state.dir === 'asc' ? '↑' : '↓'}`;
      const add = button('Add user', () => menu(add, [
        { label: 'Send invitation', run: invite },
        { label: 'Create new user', run: create }
      ]), { class: 'primary', icon: 'plus' });
      const filters = el('div', { class: 'row nowrap users-filters' }, status, provider);
      tools.replaceChildren(fieldSelect, search, filters, columnsButton, sortButton,
        el('span', { class: 'users-grow' }), iconButton('refresh', 'Refresh', () => load()), add);
    }

    function header(columns, all) {
      const box = all ? el('input', { type: 'checkbox', 'aria-label': 'Choose all users on this page', checked: data.users.every((u) => chosen.has(u.id)) ? true : null, onChange: () => { for (const u of data.users) { if (box.checked) chosen.add(u.id); else chosen.delete(u.id); } draw(); } }) : null;
      return el('tr', {}, el('th', {}, box),
        ...columns.map((c) => el('th', { 'aria-sort': c.sort === state.sort ? (state.dir === 'asc' ? 'ascending' : 'descending') : null },
          c.sort ? el('button', { type: 'button', class: 'users-sort', text: c.name, onClick: () => apply({ sort: c.sort, dir: state.sort === c.sort && state.dir === 'asc' ? 'desc' : 'asc' }) }) : c.name)));
    }

    async function load() {
      const mine = ++seq;
      if (!data) {
        const columns = COLUMNS.filter((c) => shown.has(c.id));
        table.replaceChildren(el('table', {}, el('thead', {}, header(columns, false)),
          el('tbody', {}, ...Array.from({ length: 8 }, () => el('tr', { class: 'users-skel' }, el('td', { colSpan: String(columns.length + 1) }, el('div', { class: 'skeleton-bar', style: { width: '60%' } })))))));
      }
      table.setAttribute('aria-busy', 'true');
      try {
        const found = await api(`/api/users/list${qs({ ...state, per: PER })}`);
        if (!alive || mine !== seq) return;
        if (!found.users.length && found.total && state.page > 1) { apply({ page: Math.ceil(found.total / PER) }, true); return; }
        data = found;
        draw();
      } catch (err) {
        if (alive && mine === seq) { data = null; table.replaceChildren(emptyState('Users not loaded', err.message, button('Try again', load))); foot.replaceChildren(); }
      } finally { if (mine === seq) table.removeAttribute('aria-busy'); }
    }

    function cell(u, column) {
      if (column === 'providers') return el('div', { class: 'row nowrap' }, ...providersOf(u).map((p) => el('span', { class: 'badge', text: p })));
      if (column === 'type') return el('span', { text: u.is_sso_user ? 'SSO' : u.is_anonymous ? 'Anonymous' : providersOf(u).some((p) => p !== 'email' && p !== 'phone') ? 'Social' : '-' });
      if (column === 'created_at' || column === 'last_sign_in_at') return el('span', { text: when(u[column]) });
      if (column === 'email') {
        const banned = u.banned_until && new Date(u.banned_until) > new Date();
        return el('span', {}, el('span', { text: u.email || '-' }),
          banned ? el('span', { class: 'badge danger', text: 'Banned' }) : null,
          !u.confirmed_at && u.invited_at ? el('span', { class: 'badge warn', text: 'Invited' }) : !u.confirmed_at && !u.is_anonymous ? el('span', { class: 'badge warn', text: 'Waiting' }) : null);
      }
      return el('span', { text: u[column] || '-' });
    }

    function draw() {
      drawTools();
      if (!data) return;
      const columns = COLUMNS.filter((c) => shown.has(c.id));
      if (!data.users.length) {
        const filtered = state.q || state.status || state.provider;
        const empty = el('div', { class: 'empty users-empty' }, icon('users'),
          el('div', { class: 'state-title', text: filtered ? 'No users found' : 'No users in your project' }),
          el('div', { class: 'state-body', text: filtered ? 'No user matches this search and these filters.' : 'There are currently no users who signed up to your project.' }),
          filtered ? button('Clear the filters', () => { search.value = ''; status.value = ''; provider.value = ''; apply({ q: '', status: '', provider: '' }); }, { class: 'sm' }) : null);
        table.replaceChildren(el('table', {}, el('thead', {}, header(columns, false)),
          el('tbody', {}, el('tr', { class: 'users-empty-row' }, el('td', { colSpan: String(columns.length + 1) }, empty)))));
        foot.replaceChildren(el('span', { class: 'muted', text: 'Total: 0 users' }));
        return;
      }
      const rows = data.users.map((u) => {
        const box = el('input', { type: 'checkbox', 'aria-label': `Choose ${u.email || u.phone || u.id}`, checked: chosen.has(u.id) ? true : null, onClick: (e) => e.stopPropagation(), onChange: () => { if (box.checked) chosen.add(u.id); else chosen.delete(u.id); drawTools(); all.checked = data.users.every((x) => chosen.has(x.id)); } });
        return el('tr', { tabindex: '0', dataset: { id: u.id }, onClick: () => show(u), onKeydown: (e) => { if (e.key === 'Enter' && e.target.tagName === 'TR') { e.preventDefault(); show(u); } } },
          el('td', { onClick: (e) => e.stopPropagation() }, box),
          ...columns.map((c) => el('td', { title: c.id === 'providers' ? null : String(u[c.id] ?? '') }, cell(u, c.id))));
      });
      table.replaceChildren(el('table', {}, el('thead', {}, header(columns, true)), el('tbody', {}, ...rows)));
      const pages = Math.max(1, Math.ceil(data.total / PER));
      foot.replaceChildren(
        el('span', { class: 'muted', text: `Total: ${data.total.toLocaleString('en-US')} user${data.total === 1 ? '' : 's'}` }),
        el('div', { class: 'row' },
          button('Previous', () => apply({ page: state.page - 1 }, true), { class: 'sm', disabled: state.page <= 1 ? true : null }),
          el('span', { class: 'muted', text: `Page ${state.page} of ${pages}` }),
          button('Next', () => apply({ page: state.page + 1 }, true), { class: 'sm', disabled: state.page >= pages ? true : null })));
    }

    function show(u) {
      panel = openUser(u.id, { config, changed: () => load(), providers: providersOf(u) });
    }

    function chooseColumns(anchor) {
      const save = () => { try { localStorage.setItem('bb-user-columns', JSON.stringify([...shown])); } catch (_) { /* storage disabled */ } draw(); };
      const boxes = COLUMNS.map((c) => {
        const box = el('input', { type: 'checkbox', checked: shown.has(c.id) ? true : null, onChange: () => { if (box.checked) shown.add(c.id); else if (shown.size > 1) shown.delete(c.id); else box.checked = true; save(); } });
        return el('label', { class: 'check' }, box, el('span', { text: c.name }));
      });
      popover(anchor, el('div', { class: 'stack users-columns' }, el('b', { text: 'Select columns to show' }), ...boxes,
        button('Reset', () => { shown = new Set(COLUMNS.map((c) => c.id)); for (const b of boxes) b.querySelector('input').checked = true; save(); }, { class: 'sm' })), { label: 'Columns' });
    }

    function chooseSort(anchor) {
      menu(anchor, [...COLUMNS.filter((c) => c.sort).map((c) => ({ label: c.name, checked: state.sort === c.sort, run: () => apply({ sort: c.sort }) })), '-',
        { label: 'Ascending', checked: state.dir === 'asc', run: () => apply({ dir: 'asc' }) },
        { label: 'Descending', checked: state.dir === 'desc', run: () => apply({ dir: 'desc' }) }]);
    }

    function create() {
      const email = textInput({ type: 'email', placeholder: 'user@example.com', autocomplete: 'off' });
      const password = textInput({ type: 'password', autocomplete: 'new-password' });
      const confirm = el('input', { type: 'checkbox', checked: true });
      const emailError = el('span', { class: 'field-error', role: 'alert' });
      const passwordError = el('span', { class: 'field-error', role: 'alert' });
      sheet({
        title: 'Create a new user', width: 420, saveLabel: 'Create user', dirty: () => !!(email.value || password.value),
        body: el('div', { class: 'stack' },
          el('div', { class: 'stack users-field' }, field('Email address', email), emailError),
          el('div', { class: 'stack users-field' }, field('User Password', password), passwordError),
          el('label', { class: 'check' }, confirm, el('span', {}, el('b', { text: 'Auto confirm user?' }), el('span', { class: 'field-hint', text: 'A confirmation email will not be sent when creating a user via this form.' })))),
        onSave: async () => {
          emailError.textContent = email.value.trim() ? '' : 'Email is required';
          passwordError.textContent = password.value ? '' : 'Password is required';
          if (!email.value.trim() || !password.value) return false;
          await svc('POST', '/api/auth/admin/users', { email: email.value.trim(), password: password.value, email_confirm: confirm.checked });
          toast('User created', 'ok');
          load();
          return true;
        }
      });
    }

    function invite() {
      const email = textInput({ type: 'email', placeholder: 'user@example.com', autocomplete: 'off' });
      const error = el('span', { class: 'field-error', role: 'alert' });
      sheet({
        title: 'Send invitation', width: 420, saveLabel: 'Invite user', dirty: () => !!email.value,
        body: el('div', { class: 'stack' }, field('User email', email), error,
          config.mail ? el('p', { class: 'muted', text: 'An email with a link to accept the invitation is sent.' })
            : el('div', { class: 'users-warning', text: 'Mail is not configured (SMTP_HOST). The user is added, but no invitation can be sent.' })),
        onSave: async () => {
          if (!email.value.trim()) { error.textContent = 'Email is required'; return false; }
          await svc('POST', '/api/auth/invite', { email: email.value.trim() });
          toast(config.mail ? 'Invitation sent' : 'User added. No mail was sent.', 'ok');
          load();
          return true;
        }
      });
    }

    async function removeChosen() {
      const ids = [...chosen];
      const ok = await confirmDialog({ title: `Confirm to delete ${ids.length} user${ids.length === 1 ? '' : 's'}`, text: 'Deleting a user is irreversible. This removes the chosen users and all data that belongs to them.', confirmLabel: 'Delete', danger: true });
      if (!ok) return;
      let failed = 0;
      for (const id of ids) {
        try { await svc('DELETE', `/api/auth/admin/users/${id}`); } catch (_) { failed++; }
      }
      chosen.clear();
      if (failed) toast(`${failed} of ${ids.length} users could not be deleted.`, 'error');
      else toast(`${ids.length} user${ids.length === 1 ? '' : 's'} deleted`, 'ok');
      load();
    }

    drawTools();
    api('/api/auth-config').then((c) => { config = c; }).catch(() => {});
    load();
    return {
      update() { /* the address follows the controls */ },
      destroy() { alive = false; clearTimeout(timer); panel?.close(); }
    };
  }
};
