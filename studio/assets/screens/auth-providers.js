// Authentication > Sign In / Providers: every sign-in method the server supports with its
// current state. Opening a row shows the provider's settings; the redirect URL can be copied
// and secrets are only shown as Set or Not set.
import { api } from '../api.js';
import { el, button, emptyState, skeleton, copyText, useStyle } from '../ui.js';
import { renderCards } from './auth-parts.js';

function copyButton(label, value) {
  const name = /redirect/i.test(label) ? 'redirect URL' : label.toLowerCase();
  return button('Copy', () => copyText(value, `${label} copied`), { class: 'sm', 'aria-label': `Copy ${name}` });
}

function detailRow(d) {
  const value = d.copy
    ? el('div', { class: 'row nowrap provider-copy' },
        el('code', { class: 'mono provider-url', text: d.value }), copyButton(d.label, d.value))
    : el('span', { class: 'mono', text: d.value });
  return el('div', { class: 'config-row provider-detail' },
    el('div', {}, el('div', { text: d.label }),
      d.env ? el('code', { class: 'field-hint', text: d.env }) : el('span', { class: 'field-hint', text: 'Fixed in this server' })),
    el('div', { class: 'config-value' }, value));
}

function methodNode(m) {
  const details = el('div', { class: 'provider-details', hidden: 'true' },
    ...(m.details || []).map(detailRow));
  const toggle = el('button', {
    type: 'button', class: 'provider-toggle', 'aria-expanded': 'false',
    'aria-label': `${m.name} settings`,
    onClick: () => {
      const open = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', open ? 'false' : 'true');
      details.hidden = open;
    }
  },
    el('div', { class: 'provider-main' },
      el('span', { class: 'provider-name', text: m.name }),
      el('span', { class: 'field-hint provider-note', text: m.note || '' })),
    el('span', { class: `badge${m.enabled ? ' ok' : ''}`, text: m.enabled ? 'Enabled' : 'Disabled' }));
  return el('div', { class: 'provider-row', dataset: { id: m.id || '' } }, toggle, details);
}

export default {
  id: 'auth/providers',
  css: '/assets/screens/auth-pages.css',
  mount(ctx) {
    useStyle('/assets/screens/users.css');
    let alive = true;
    const box = el('div', { class: 'stack' });
    ctx.main.append(el('div', { class: 'page auth-pages-page providers-page' },
      el('h1', { class: 'page-title', text: 'Sign In / Providers' }),
      el('p', { class: 'page-sub', text: 'Every sign-in method this server supports, its state and the credentials it uses' }),
      el('div', { class: 'config' }, box)));

    function draw(data) {
      const methods = el('section', { class: 'config-card providers-card', 'aria-label': 'Sign-in methods' },
        el('h2', { class: 'state-title', text: 'Sign-in methods' }),
        el('p', { class: 'muted', text: 'Open a row to see its settings, client ID, redirect URL and whether a secret is set.' }),
        ...(data.methods || []).map(methodNode));
      box.replaceChildren(methods, ...renderCards(data.cards));
    }

    async function load() {
      box.replaceChildren(skeleton(8));
      try {
        const data = await api('/api/auth-pages/sign-in');
        if (alive) draw(data);
      } catch (err) {
        if (alive) box.replaceChildren(emptyState('Sign-in providers could not be loaded', err.message, button('Try again', load)));
      }
    }
    load();
    return { destroy() { alive = false; } };
  }
};
