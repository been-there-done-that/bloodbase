// Database > Roles: who may connect and what they may do. Roles the system needs are protected.
import { api, post, qs } from '../../api.js';
import { el, button, field, textInput, select, sheet, sidePanel, confirmDialog, toast, useStyle } from '../../ui.js';
import { listPage, actions, check, failure } from './common.js';

const RIGHTS = [
  ['can_login', 'User can login'],
  ['can_create_role', 'User can create roles'],
  ['can_create_db', 'User can create databases'],
  ['can_bypass_rls', 'User bypasses every row level security policy'],
  ['is_replication_role', 'User can initiate streaming replication and put the system in and out of backup mode']
];
const SHORT = { can_login: 'login', can_create_role: 'create roles', can_create_db: 'create databases', can_bypass_rls: 'bypass RLS', is_replication_role: 'replication' };

function roleSheet({ role, locked, onSaved }) {
  const name = textInput({ value: role?.name || '', autocomplete: 'off', maxlength: '63', disabled: locked ? true : null });
  const password = textInput({ type: 'password', autocomplete: 'new-password', placeholder: role ? 'Unchanged' : 'No password' });
  const rights = RIGHTS.map(([key, label]) => {
    const c = check(label, role?.[key]);
    c.input.disabled = !!locked;
    return { key, ...c };
  });
  const superuser = check('User is a Superuser', role?.is_superuser, 'This right cannot be given from the dashboard.');
  superuser.input.disabled = true;
  // Only what was changed is sent, so that nothing else about the role moves.
  const changed = () => {
    const out = {};
    if (name.value.trim() !== (role?.name || '')) out.name = name.value.trim();
    if (password.value) out.password = password.value;
    for (const r of rights) if (r.input.checked !== !!role?.[r.key]) out[r.key] = r.input.checked;
    return out;
  };
  const attributes = () => !role ? null : el('div', { class: 'stack' },
    el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Attributes' }),
      el('div', { class: 'row wrap' },
        el('span', { class: 'badge', text: `ID ${role.id}` }),
        el('span', { class: `badge${role.active_connections ? ' ok' : ''}`, text: `${role.active_connections} ${role.active_connections === 1 ? 'connection' : 'connections'}` }),
        el('span', { class: 'badge', text: `Connection limit ${role.connection_limit || 'unlimited'}` }),
        el('span', { class: 'badge', text: role.inherit_role ? 'inherits role rights' : 'no role inheritance' }),
        role.valid_until ? el('span', { class: 'badge warn', text: `Valid until ${role.valid_until}` }) : null)),
    role.config && Object.keys(role.config).length ? el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Configuration' }),
      el('div', { class: 'row wrap' }, ...Object.entries(role.config).map(([k, v]) => el('span', { class: 'badge mono', text: `${k} = ${v}` })))) : null);

  const summary = el('div', { class: 'info-box' });
  const syncSummary = () => { const keys = Object.keys(changed()); summary.textContent = role ? (keys.length ? `Changes to save: ${keys.join(', ')}.` : 'No changes yet.') : `Creating role ${name.value.trim() || '…'} with the attributes below.`; };
  name.addEventListener('input', syncSummary);
  password.addEventListener('input', syncSummary);
  for (const r of rights) r.input.addEventListener('change', syncSummary);
  syncSummary();

  sheet({
    title: !role ? 'Create a new role' : locked ? `Role ${role.name}` : `Edit role ${role.name}`, width: 560, saveLabel: 'Save',
    onSave: locked ? null : async () => {
      const ask = changed();
      if (!name.value.trim()) throw new Error('Please provide a name for the role');
      if (role) await post(`/api/database/roles/update${qs({ id: role.id })}`, ask);
      else await post('/api/database/roles/create', ask);
      toast(role ? `Updated role ${name.value.trim()}` : `Created role ${name.value.trim()}`, 'ok');
      onSaved();
      return true;
    },
    dirty: () => Object.keys(changed()).length > 0,
    body: el('div', { class: 'stack' },
      locked ? el('div', { class: 'info-box', text: 'The system needs this role, so it cannot be changed here.' }) : null,
      field('Name', name), locked ? null : field('Password', password, 'Needed to sign in to the database directly with this role.'),
      locked ? null : summary, attributes(),
      el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Role privileges' }), el('div', { class: 'stack' }, ...rights.map((r) => r.node), superuser.node)))
  });
}

async function showConnections(role) {
  try {
    const rows = await api(`/api/database/roles/connections${qs({ name: role.name })}`);
    const body = el('div', { class: 'stack' },
      el('p', { class: 'muted', text: `${role.active_connections} ${role.active_connections === 1 ? 'connection' : 'connections'} for ${role.name} in this database. Query text is never shown.` }),
      rows.length ? el('div', { class: 'preview-wrap' }, el('table', { class: 'preview' },
        el('thead', {}, el('tr', {}, ...['PID', 'State', 'Application', 'Wait', 'Duration', 'Client'].map((h) => el('th', { text: h })))),
        el('tbody', {}, ...rows.map((c) => el('tr', {}, ...[c.pid, c.state || '–', c.application || '–', c.wait || '–',
          c.seconds !== null ? `${c.seconds} s` : '–', c.client || '–'].map((v) => el('td', { text: String(v) })))))))
        : el('div', { class: 'field-hint', text: 'No active connections for this role.' }));
    sidePanel({ title: `Connections: ${role.name}`, body });
  } catch (err) { failure(err); }
}

export default {
  id: 'database/roles',
  css: '/assets/screens/database.css',
  mount(ctx) {
    useStyle('/assets/screens/editor.css');
    let list;
    let only = ctx.query.get('show') === 'active';
    const show = select([{ value: '', label: 'All roles' }, { value: 'active', label: 'Active roles' }], { 'aria-label': 'Show' });
    show.value = only ? 'active' : '';
    const locked = (role) => list.data.protected.includes(role.name);
    const open = (role) => roleSheet({ role, locked: role && locked(role), onSaved: () => list.reload() });
    const remove = async (r) => {
      const ok = await confirmDialog({ title: `Delete role ${r.name}`, text: 'The role is deleted. A role that owns objects or holds rights is refused. This cannot be undone.', confirmLabel: 'Delete', danger: true });
      if (!ok) return;
      try { await post(`/api/database/roles/delete${qs({ id: r.id })}`, {}); toast(`Deleted role ${r.name}`, 'ok'); list.reload(); }
      catch (err) { failure(err); }
    };
    list = listPage(ctx, {
      path: 'database/roles', title: 'Database Roles', sub: 'Manage access control to your database through users, groups, and permissions', endpoint: '/api/database/roles',
      placeholder: 'Search for a role', noun: 'roles', filters: [show], params: () => (only ? { show: 'active' } : {}),
      rowGroup: (r, d, at, rows) => {
        if (at > 0 && locked(rows[at - 1]) === locked(r)) return null;
        return el('tr', { class: 'db-group' }, el('td', { colspan: '4' },
          el('div', { class: 'row between' },
            el('b', { text: locked(r) ? 'System roles' : 'Project database roles' }),
            locked(r) ? el('span', { class: 'badge ok', text: 'PROTECTED' })
              : el('span', { class: 'field-hint', text: 'Includes the postgres administrator role and custom roles.' }))));
      },
      // The project's own roles first.
      local: {
        rows: (d) => d.roles.filter((r) => !only || r.active_connections > 0).sort((a, b) => Number(d.protected.includes(b.name)) - Number(d.protected.includes(a.name)) || a.name.localeCompare(b.name)),
        match: (r, q) => r.name.toLowerCase().includes(q)
      },
      tools: (d) => [el('span', { class: 'muted', text: `Active connections ${d.connections.active}/${d.connections.max}` }),
        el('meter', { min: '0', max: String(d.connections.max), value: String(d.connections.active), 'aria-label': 'Active connections' }),
        button('Add role', () => open(null), { class: 'primary', icon: 'plus' })],
      columns: [{ label: 'Name' }, { label: 'Connections', class: 'tight' }, { label: 'Privileges' }, { label: '', class: 'end' }],
      empty: ['No roles', 'No role is connected.'],
      row: (r) => [
        el('div', { class: 'row' }, el('button', { type: 'button', class: 'db-link mono', text: r.name, onClick: () => open(r) }),
          el('span', { class: 'field-hint', text: `ID ${r.id}` }), locked(r) ? el('span', { class: 'badge', text: 'PROTECTED' }) : null),
        el('button', { type: 'button', class: `badge${r.active_connections ? ' ok' : ''}`, title: `Connections of ${r.name}`, text: `${r.active_connections} ${r.active_connections === 1 ? 'connection' : 'connections'}`, onClick: () => showConnections(r) }),
        el('div', { class: 'row' }, r.is_superuser ? el('span', { class: 'badge warn', text: 'superuser' }) : null,
          ...RIGHTS.filter(([key]) => r[key]).map(([key]) => el('span', { class: 'badge', text: SHORT[key] }))),
        actions(r.name, () => (locked(r) ? [{ label: 'View privileges', run: () => open(r) }]
          : [{ label: 'Edit role', run: () => open(r) }, { label: 'Delete role', danger: true, run: () => remove(r) }]))
      ]
    });
    show.addEventListener('change', () => { only = show.value === 'active'; ctx.replace('database/roles', only ? { show: 'active' } : {}); list.reload(); });
    return list;
  }
};
