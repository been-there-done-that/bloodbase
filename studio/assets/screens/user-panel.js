// The side panel of one user: overview, raw JSON and what can be done with the account.
import { api, post, qs } from '../api.js';
import { svc } from '../svc.js';
import { el, button, sidePanel, dialog, confirmDialog, select, textInput, field, toast, emptyState, skeleton, copyText } from '../ui.js';

export const providersOf = (u) => (Array.isArray(u.providers) ? u.providers.map(String) : Array.isArray(u.app_metadata?.providers) ? u.app_metadata.providers.map(String) : []);
export const when = (value) => {
  if (!value) return '-';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

export function openUser(id, { config, changed }) {
  const box = el('div', { class: 'stack user-panel' }, skeleton(8));
  let open = true;
  const node = sidePanel({ title: 'User', body: box, onClose: () => { open = false; } });
  const close = () => { if (open) node.querySelector('.panel-head button').click(); };
  let tab = 'overview';

  async function load() {
    try {
      const [user, extra] = await Promise.all([svc('GET', `/api/auth/admin/users/${id}`), api(`/api/users/factors${qs({ id })}`)]);
      if (open) draw(user, extra);
    } catch (err) {
      if (open) box.replaceChildren(emptyState('User not loaded', err.message, button('Try again', load)));
    }
  }

  const row = (label, value) => el('button', { type: 'button', class: 'user-row', title: `Copy ${label}`, onClick: () => copyText(String(value ?? ''), `${label} copied`) },
    el('span', { class: 'muted', text: label }), el('span', { class: 'mono', text: value === null || value === undefined || value === '' ? '-' : String(value) }));

  const action = (title, text, control) => el('div', { class: 'user-action' },
    el('div', {}, el('b', { text: title }), el('div', { class: 'field-hint', text })), control);

  // One request at a time, and the message of the server when it says no.
  const run = async (done, work) => {
    try { await work(); toast(done, 'ok'); changed(); load(); }
    catch (err) { toast(err.message, 'error', 9000); }
  };

  function draw(u, extra) {
    const name = u.user_metadata?.display_name || u.user_metadata?.full_name || u.user_metadata?.name;
    const banned = u.banned_until && new Date(u.banned_until) > new Date();
    const tabs = el('div', { class: 'row user-tabs', role: 'tablist' }, ...[['overview', 'Overview'], ['json', 'Raw JSON']].map(([key, label]) =>
      button(label, () => { tab = key; draw(u, extra); }, { class: 'sm ghost', role: 'tab', 'aria-selected': tab === key ? 'true' : 'false' })));
    const head = el('div', {}, name ? el('b', { class: 'user-name', text: String(name) }) : null,
      el('div', { class: 'muted user-name', text: u.email || u.phone || u.id }));
    if (tab === 'json') {
      const text = JSON.stringify(u, null, 2);
      box.replaceChildren(head, tabs, button('Copy JSON', () => copyText(text, 'JSON copied'), { class: 'sm' }), el('pre', { class: 'user-json mono', text }));
      return;
    }
    const overview = el('div', {},
      row('User ID', u.id), row('Email', u.email), row('Phone', u.phone), row('Providers', providersOf(u).join(', ')),
      row('Created', when(u.created_at)), row('Updated', when(u.updated_at)), row('Invited', when(u.invited_at)),
      row('Confirmation sent', when(u.confirmation_sent_at)), row('Confirmed', when(u.confirmed_at || u.email_confirmed_at || u.phone_confirmed_at)),
      row('Last signed in', when(u.last_sign_in_at)), row('Anonymous', u.is_anonymous ? 'Yes' : 'No'),
      row('Sessions', extra.sessions), row('Banned until', banned ? when(u.banned_until) : ''));
    const providers = el('div', { class: 'stack' }, el('h3', { class: 'state-title', text: 'Provider Information' }),
      ...(u.identities?.length ? u.identities.map((i) => el('div', { class: 'user-action' },
        el('div', {}, el('b', { text: i.provider }), el('div', { class: 'field-hint', text: i.identity_data?.email || i.identity_data?.phone || i.identity_id })),
        el('span', { class: 'muted', text: `since ${when(i.created_at)}` })))
        : [el('div', { class: 'muted', text: 'This user has no provider.' })]));

    const mailOff = !config.mail;
    const send = (path, done) => () => run(done, () => svc('POST', path, { email: u.email, create_user: false }));
    const mail = el('div', { class: 'stack' },
      mailOff ? el('div', { class: 'users-warning', text: 'Mail is not configured (SMTP_HOST), so no link can be sent.' }) : null,
      action('Reset password', 'Send a password recovery email to the user',
        button('Send password recovery', send('/api/auth/recover', 'Password recovery sent'), { class: 'sm', disabled: mailOff || !u.email ? true : null })),
      action('Send magic link', 'Send a passwordless magic link to the user',
        button('Send magic link', send('/api/auth/magiclink', 'Magic link sent'), { class: 'sm', disabled: mailOff || !u.email ? true : null })));

    const factors = extra.factors.length;
    const danger = el('div', { class: 'stack user-danger' },
      el('h3', { class: 'state-title', text: 'Danger zone' }),
      action('Remove MFA factors', factors ? `This user has ${factors} factor${factors === 1 ? '' : 's'}: ${extra.factors.map((f) => f.name || f.type).join(', ')}` : 'This user has no MFA factor',
        button('Remove MFA factors', async () => {
          const ok = await confirmDialog({ title: 'Confirm to remove MFA factors', text: `Are you sure you want to remove the MFA factors of ${u.email || u.id}? This does not sign the user out.`, confirmLabel: 'Remove factors', danger: true });
          if (ok) run('Factors removed', () => post('/api/users/remove-factors', { id }));
        }, { class: 'sm danger', disabled: factors ? null : true })),
      banned
        ? action('Unban user', `Banned until ${when(u.banned_until)}`, button('Unban user', () => run('User unbanned', () => svc('PUT', `/api/auth/admin/users/${id}`, { ban_duration: 'none' })), { class: 'sm' }))
        : action('Ban user', 'Revoke access to the project for a set duration', button('Ban user', () => ban(u), { class: 'sm danger' })),
      action('Delete user', 'User will no longer have access to the project', button('Delete user', async () => {
        const ok = await confirmDialog({ title: 'Confirm to delete user', text: `Deleting a user is irreversible. Are you sure you want to delete the user ${u.email || u.phone || u.id}?`, confirmLabel: 'Delete', danger: true });
        if (!ok) return;
        try { await svc('DELETE', `/api/auth/admin/users/${id}`); toast('User deleted', 'ok'); close(); changed(); }
        catch (err) { toast(err.message, 'error', 9000); }
      }, { class: 'sm danger' })));
    box.replaceChildren(head, tabs, overview, providers, mail, danger);
  }

  function ban(u) {
    const amount = textInput({ type: 'number', min: '1', max: '100000', value: '24' });
    const unit = select([{ value: 'h', label: 'Hours' }, { value: 'd', label: 'Days' }], { 'aria-label': 'Unit' });
    const until = el('p', { class: 'muted' });
    const hours = () => Math.floor(Number(amount.value)) * (unit.value === 'd' ? 24 : 1);
    const update = () => { const h = hours(); until.textContent = h > 0 && h < 2400000 ? `This user will not be able to log in until ${when(new Date(Date.now() + h * 3600000))}.` : 'Give a number of at least 1.'; };
    amount.addEventListener('input', update);
    unit.addEventListener('change', update);
    update();
    const d = dialog({
      title: 'Confirm to ban user',
      body: el('div', { class: 'stack' }, el('p', { text: `This revokes ${u.email || u.phone || u.id}'s access to your project for the chosen time.` }),
        el('div', { class: 'form-row' }, field('Ban duration', amount), field('Unit', unit)), until),
      actions: [button('Cancel', () => d.close()), button('Confirm ban', () => {
        const h = hours();
        if (!(h > 0 && h < 2400000)) return;
        d.close();
        run('User banned', () => svc('PUT', `/api/auth/admin/users/${id}`, { ban_duration: `${h}h` }));
      }, { class: 'danger-solid' })]
    });
  }

  load();
  return { close };
}
