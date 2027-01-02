// Authentication configuration pages: URL Configuration, Rate Limits, Passkeys, Sessions,
// Multi-Factor, Attack Protection and Auth Hooks. Everything is read-only, taken from the
// running server's Configuration and shown with the variable that sets it.
import { api } from '../api.js';
import { el, button, emptyState, skeleton, useStyle } from '../ui.js';
import { renderCards } from './auth-parts.js';

const PAGES = {
  'url-configuration': {
    title: 'URL Configuration', sub: 'Where mail links and sign-ins may lead',
    endpoint: '/api/auth-config', pick: (c) => [{ title: 'Addresses', rows: c.url }]
  },
  'rate-limits': {
    title: 'Rate Limits', sub: 'How often the sensitive requests may be made',
    endpoint: '/api/auth-config', pick: (c) => [{ title: 'Limits and lifetimes', rows: c.limits }]
  },
  passkeys: {
    title: 'Passkeys', sub: 'First-factor passkeys and the relying party they sign in to',
    endpoint: '/api/auth-pages/passkeys', pick: (d) => d.cards
  },
  sessions: {
    title: 'Sessions', sub: 'Lifetimes and limits applied to access and refresh tokens',
    endpoint: '/api/auth-pages/sessions', pick: (d) => d.cards
  },
  mfa: {
    title: 'Multi-Factor', sub: 'Second factors users may enrol and verify',
    endpoint: '/api/auth-pages/mfa', pick: (d) => d.cards
  },
  'attack-protection': {
    title: 'Attack Protection', sub: 'CAPTCHA and leaked-password checks',
    endpoint: '/api/auth-pages/attack-protection', pick: (d) => d.cards
  },
  hooks: {
    title: 'Auth Hooks', sub: 'Functions and HTTP endpoints called during authentication',
    endpoint: '/api/auth-pages/hooks',
    pick: (d) => (d.hooks || []).map((h) => ({ title: h.name, rows: h.rows }))
  }
};

const screen = (key) => {
  const def = PAGES[key];
  return {
    id: `auth/${key}`,
    css: '/assets/screens/auth-pages.css',
    mount(ctx) {
      useStyle('/assets/screens/users.css');
      let alive = true;
      const box = el('div', { class: 'stack' });
      ctx.main.append(el('div', { class: 'page auth-pages-page' },
        el('h1', { class: 'page-title', text: def.title }),
        el('p', { class: 'page-sub', text: def.sub }),
        el('div', { class: 'config' }, box)));
      async function load() {
        box.replaceChildren(skeleton(6));
        try {
          const data = await api(def.endpoint);
          if (alive) box.replaceChildren(...renderCards(def.pick(data)));
        } catch (err) {
          if (alive) box.replaceChildren(emptyState('Settings not loaded', err.message, button('Try again', load)));
        }
      }
      load();
      return { destroy() { alive = false; } };
    }
  };
};

export const AUTH_CONFIG = Object.keys(PAGES).map(screen);
