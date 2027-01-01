// The role button shared by the SQL Editor, Table Editor, Realtime inspector and Edge Functions invoker.
import { api, qs } from '../api.js';
import { el, icon, popover } from '../ui.js';

const RESERVED = new Set([
  'sub', 'role', 'aud', 'email', 'phone', 'app_metadata', 'user_metadata',
  'is_anonymous', 'aal', 'session_id', 'iat', 'exp', 'amr', 'iss'
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function claimError(raw) {
  const text = raw.trim();
  if (!text) return '';
  let obj;
  try { obj = JSON.parse(text); } catch (_) { return 'Extra claims must be a JSON object.'; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return 'Extra claims must be a JSON object.';
  for (const key of Object.keys(obj)) {
    if (RESERVED.has(key)) return `Extra claims may not replace ${key}.`;
  }
  if (text.length > 8192) return 'Extra claims are too long.';
  return '';
}

export function rolePicker({
  initialRole = 'service_role',
  adminRole = 'service_role',
  onChange = () => {},
  label = 'Role',
  prefix = 'Role',
  hint = 'The dashboard signs a short-lived token for the chosen role.'
} = {}) {
  const state = { role: initialRole, userId: '', label: '', aal: 'aal1', extraClaims: '' };
  const text = el('span');
  const btn = el('button', { type: 'button', class: 'btn sm role-btn', 'aria-label': label }, icon('user'), text);
  const back = el('button', {
    type: 'button', class: 'btn sm role-back', text: `Back to ${adminRole}`,
    onClick: () => set({ role: adminRole, userId: '', label: '', aal: 'aal1', extraClaims: '' })
  });

  function set(next) {
    Object.assign(state, next);
    update();
  }
  function update(notify = true) {
    const who = state.role === 'authenticated' ? (state.label || 'authenticated (choose a user)') : state.role;
    const level = state.role === 'authenticated' && state.aal !== 'aal1' ? `, ${state.aal}` : '';
    const shown = `${prefix} ${who}${level}`;
    text.textContent = shown;
    btn.setAttribute('aria-label', shown);
    btn.title = state.role === 'authenticated' && state.userId ? `User id ${state.userId}` : label;
    btn.classList.toggle('on', state.role !== adminRole);
    back.hidden = state.role === adminRole;
    if (notify) onChange({ ...state });
  }
  update();

  function open() {
    let close = () => {};
    const box = el('div', { class: 'stack role-pop' });
    const usersBox = el('div', { class: 'stack role-users', hidden: state.role !== 'authenticated' });
    const search = el('input', { class: 'input', type: 'search', placeholder: 'Email, phone, or ID', 'aria-label': 'Find a user' });
    const found = el('div', { class: 'menu-list' });
    const idRow = el('div', { class: 'row nowrap' });
    const idInput = el('input', { class: 'input', type: 'text', placeholder: 'User id (UUID)', 'aria-label': 'User id' });
    idInput.value = state.userId;
    const idError = el('div', { class: 'field-error', role: 'alert', hidden: true });
    const chooseUser = (id, name) => {
      set({ role: 'authenticated', userId: id, label: name, aal: level.value, extraClaims: extra.value.trim() });
      close();
    };
    const useId = () => {
      const id = idInput.value.trim();
      if (!UUID.test(id)) { idError.textContent = 'A user id is a UUID.'; idError.hidden = false; return; }
      idError.hidden = true;
      chooseUser(id, id.slice(0, 8));
    };
    idRow.append(idInput, el('button', { type: 'button', class: 'btn sm', text: 'Use id', onClick: useId }));
    idInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); useId(); } });
    const level = el('select', { class: 'input', 'aria-label': 'Assurance level' },
      el('option', { value: 'aal1', text: 'aal1' }), el('option', { value: 'aal2', text: 'aal2' }));
    level.value = state.aal;
    level.addEventListener('change', () => set({ aal: level.value }));
    const extra = el('textarea', {
      class: 'textarea mono', rows: '2', spellcheck: 'false', 'aria-label': 'Extra claims (JSON)',
      placeholder: '{"team":"alpha"}'
    });
    extra.value = state.extraClaims;
    const claimErrorBox = el('div', { class: 'field-error', role: 'alert', hidden: true });
    extra.addEventListener('input', () => {
      const err = claimError(extra.value);
      if (err) { claimErrorBox.textContent = err; claimErrorBox.hidden = false; return; }
      claimErrorBox.hidden = true;
      set({ extraClaims: extra.value.trim() });
    });
    const option = (value, title, detail) => el('button', {
      type: 'button', class: 'menu-item tall role-option', role: 'menuitemradio', 'aria-checked': String(state.role === value),
      onClick: () => {
        if (value === 'authenticated') {
          state.role = 'authenticated';
          state.userId = '';
          state.label = '';
          usersBox.hidden = false;
          update(false);
          search.focus();
          searchUsers();
          return;
        }
        set({ role: value, userId: '', label: '', aal: 'aal1', extraClaims: '' });
        close();
      }
    }, el('span', { class: 'menu-text' }, el('div', { text: title }), el('div', { class: 'field-hint', text: detail })),
    state.role === value ? el('span', { text: '✓' }) : null);
    let timer = 0;
    const searchUsers = () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        try {
          const out = await api(`/api/users/list${qs({ field: 'all', per: 20, q: search.value })}`);
          const users = (out.users || []).slice(0, 20);
          found.replaceChildren(...(users.length
            ? users.map((u) => el('button', {
              type: 'button', class: 'menu-item', onClick: () => chooseUser(u.id, u.email || u.phone || u.id)
            }, el('span', { class: 'menu-text' }, el('span', { text: u.email || u.phone || u.id }),
              el('span', { class: 'field-hint', text: u.id }))))
            : [el('div', { class: 'field-hint', text: 'No users matched. Enter a user id below.' })]));
        } catch (_) {
          found.replaceChildren(el('div', { class: 'field-hint', text: 'Users cannot be listed here. Enter a user id below.' }));
        }
      }, 200);
    };
    search.addEventListener('input', searchUsers);
    usersBox.append(
      el('span', { class: 'field-label', text: 'Choose a user' }), search, found,
      el('span', { class: 'field-label', text: 'Or type a user id' }), idRow, idError,
      el('span', { class: 'field-label', text: 'Assurance level' }), level,
      el('span', { class: 'field-label', text: 'Extra claims (JSON object, optional)' }), extra, claimErrorBox
    );
    box.append(
      option(adminRole, `${adminRole} - Administrator`, 'Bypasses row security and can return all rows'),
      option('anon', 'Anonymous - Not logged in', 'Acts as the anon role'),
      option('authenticated', 'Authenticated - Logged-in user', 'Acts as a signed-in user'),
      usersBox,
      el('div', { class: 'field-hint', text: hint })
    );
    const before = { ...state };
    const float = popover(btn, box, { label, cls: 'popover role-pop-box', onClose: () => {
      // A half-chosen identity never becomes the view of the editor.
      if (state.role === 'authenticated' && !state.userId && before.role !== state.role) {
        set(before);
      }
    } });
    close = () => float.close();
    if (state.role === 'authenticated') searchUsers();
    float.box.querySelector('.role-option')?.focus();
  }

  btn.addEventListener('click', open);
  return { button: btn, backButton: back, get value() { return { ...state }; }, set };
}
