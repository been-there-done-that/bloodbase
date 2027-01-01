// Bloodbase dashboard: sign in, then the page frame.
import { api, post } from './api.js';
import { el, button, field, textInput, toast, icon } from './ui.js';
import { renderFrame } from './frame.js';

const root = document.getElementById('root');
const loadMeta = () => api('/api/meta').catch(() => ({ database: 'database', public_url: '', exposed_schemas: [] }));

async function boot() {
  let session = null;
  try { session = await api('/api/session'); } catch (_) { /* treated as signed out */ }
  if (!session?.signed_in) { renderSignIn(); return; }
  await enter(session.user || '');
}

async function enter(user) {
  if (location.pathname === '/_kit' && !location.hash) history.replaceState(null, '', '/_kit#/kit');
  const leave = async (path) => {
    try { await post(path, {}); } catch (_) { /* leave anyway */ }
    location.reload();
  };
  renderFrame(root, await loadMeta(), user, () => leave('/api/logout'), () => leave('/api/logout-everywhere'));
}

let signingOut = false;
window.addEventListener('bb:signed-out', () => {
  if (signingOut || document.querySelector('.signin')) return;
  signingOut = true;
  location.reload();
});

function renderSignIn() {
  const userInput = textInput({ id: 'username', name: 'username', autocomplete: 'username', placeholder: 'User name', required: 'true' });
  const passInput = textInput({ id: 'password', name: 'password', type: 'password', autocomplete: 'current-password', placeholder: 'Password', required: 'true' });
  const errorBox = el('div', { class: 'error-box', hidden: 'true', role: 'alert' });
  const submit = button('Sign in', async () => {
    errorBox.hidden = true;
    submit.disabled = true;
    try {
      const result = await post('/api/login', { username: userInput.value, password: passInput.value });
      await enter(result.user);
      toast('Signed in. Session lasts 12 hours.', 'ok');
    } catch (err) {
      let message = err.message || 'Sign-in failed.';
      if (err.code === 'unconfigured') message = 'Sign-in is locked: set DASHBOARD_USERNAME and DASHBOARD_PASSWORD in the server environment, then restart Bloodbase.';
      else if (err.code === 'denied') message = 'Incorrect user name or password. Check the values and try again.';
      else if (err.code === 'throttled') message = `Too many failed attempts. Wait ${err.retry_s || 60} seconds and try again.`;
      errorBox.textContent = message;
      errorBox.hidden = false;
      userInput.focus();
    } finally {
      submit.disabled = false;
    }
  }, { class: 'primary', type: 'submit' });

  const form = el('form', { class: 'signin-form' }, field('User name', userInput), field('Password', passInput), errorBox, submit);
  form.addEventListener('submit', (e) => { e.preventDefault(); submit.click(); });
  root.replaceChildren(el('main', { class: 'signin', id: 'main' },
    el('div', { class: 'signin-card' },
      el('div', { class: 'signin-header' },
        el('div', { class: 'brand' }, icon('brand'), el('span', { class: 'brand-name', text: 'Bloodbase' })),
        el('h1', { class: 'signin-title', text: 'Sign in' }),
        el('p', { class: 'muted', text: 'Sign in to the dashboard of this project.' })),
      form,
      el('div', { class: 'signin-foot', text: 'The session is kept in an HttpOnly, SameSite=Strict cookie. Queries run on the server; the browser never receives a key.' }))));
  userInput.focus();
}

boot();
