// The role button shared by the Realtime inspector and the Edge Functions invoker.
import { api, qs } from '../api.js';
import { el, icon, popover } from '../ui.js';

export function rolePicker({ initialRole = 'service_role', onChange = () => {}, label = 'Role' } = {}) {
  const state = { role: initialRole, userId: '', label: '' };
  const text = el('span');
  const btn = el('button', { type: 'button', class: 'btn sm role-btn', 'aria-label': label }, icon('user'), text);
  const update = () => {
    const shown = `Role ${state.role === 'authenticated' ? (state.label || 'authenticated') : state.role}`;
    text.textContent = shown;
    btn.setAttribute('aria-label', shown);
    btn.title = state.role === 'authenticated' && state.userId ? `User id ${state.userId}` : label;
    onChange({ ...state });
  };
  update();

  function open() {
    let close = () => {};
    const box = el('div', { class: 'stack role-pop' });
    const usersBox = el('div', { class: 'stack role-users', hidden: state.role !== 'authenticated' });
    const search = el('input', { class: 'input', type: 'search', placeholder: 'Email, name, or ID', 'aria-label': 'Find a user' });
    const found = el('div', { class: 'menu-list' });
    const idInput = el('input', { class: 'input', type: 'text', placeholder: 'User id (UUID)', 'aria-label': 'User id' });
    idInput.value = state.userId;
    const option = (value, title, hint) => el('button', {
      type: 'button', class: 'menu-item tall', role: 'menuitemradio', 'aria-checked': String(state.role === value),
      onClick: () => {
        state.role = value;
        if (value !== 'authenticated') { state.userId = ''; state.label = ''; }
        usersBox.hidden = state.role !== 'authenticated';
        update();
        if (value === 'authenticated') search.focus(); else close();
      }
    }, el('span', { class: 'menu-text' }, el('div', { text: title }), el('div', { class: 'field-hint', text: hint })),
    state.role === value ? el('span', { text: '✓' }) : null);
    let timer = 0;
    const searchUsers = () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        try {
          const out = await api(`/api/editor/users${qs({ q: search.value })}`);
          found.replaceChildren(...(out.users.length
            ? out.users.map((u) => el('button', {
              type: 'button', class: 'menu-item', onClick: () => {
                state.userId = u.id; state.label = u.email || u.phone || u.id; idInput.value = u.id; update(); close();
              }
            }, el('span', { class: 'menu-text' }, el('span', { text: u.email || u.phone || u.id }), el('span', { class: 'field-hint', text: u.id }))))
            : [el('div', { class: 'field-hint', text: 'No users matched. Enter a user id below.' })]));
        } catch (_) {
          found.replaceChildren(el('div', { class: 'field-hint', text: 'Users cannot be listed here. Enter a user id below.' }));
        }
      }, 200);
    };
    search.addEventListener('input', searchUsers);
    idInput.addEventListener('input', () => {
      state.userId = idInput.value.trim();
      state.label = state.userId ? state.userId.slice(0, 8) : '';
      update();
    });
    usersBox.append(el('span', { class: 'field-label', text: 'User' }), search, found,
      el('span', { class: 'field-label', text: 'Or type a user id' }), idInput);
    box.append(
      option('service_role', 'Service role - Bypasses RLS', 'Bypasses RLS and can return all rows'),
      option('anon', 'Anonymous - Not logged in', 'Acts as the anon role'),
      option('authenticated', 'Authenticated - Logged-in user', 'Acts as a signed-in user'),
      usersBox,
      el('div', { class: 'field-hint', text: 'The dashboard signs a short-lived token for the chosen role.' })
    );
    const float = popover(btn, box, { label, cls: 'popover role-pop-box' });
    close = () => float.close();
    if (state.role === 'authenticated') searchUsers();
  }

  btn.addEventListener('click', open);
  return { button: btn, get value() { return { ...state }; } };
}
