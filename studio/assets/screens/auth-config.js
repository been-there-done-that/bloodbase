// Authentication > Providers, URL Configuration, Email Templates and Rate Limits: what is in
// force and the variable that sets it. Nothing is changed here, and no secret is shown.
import { api } from '../api.js';
import { el, button, emptyState, skeleton } from '../ui.js';

const row = (item) => el('div', { class: 'config-row' },
  el('div', {}, el('div', { text: item.label }), item.env ? el('code', { class: 'field-hint', text: item.env }) : el('span', { class: 'field-hint', text: 'Fixed in this server' })),
  el('div', { class: 'config-value mono', text: item.value }));

const card = (title, ...body) => el('section', { class: 'config-card', 'aria-label': title }, el('h2', { class: 'state-title', text: title }), ...body);

const provider = (name, on, note) => el('div', { class: 'config-row' },
  el('div', {}, el('div', { text: name }), el('div', { class: 'field-hint', text: note })),
  el('span', { class: `badge${on ? ' ok' : ''}`, text: on ? 'Enabled' : 'Disabled' }));

const PAGES = {
  providers: ['Providers', 'How users can sign in', (c) => [
    card('User Signups', ...c.signup.map(row)),
    card('Auth Providers',
      provider('Email', true, 'Password, magic link and one-time code'),
      provider('Anonymous', c.signup[1].value === 'Enabled', 'ENABLE_ANONYMOUS_USERS'),
      provider('Phone', false, 'Not available in this server'),
      provider('Social providers', false, 'OAuth sign-in cannot be set up from here yet')),
    card('SMTP', ...c.smtp.map(row))
  ]],
  'url-configuration': ['URL Configuration', 'Where mail links and sign-ins may lead', (c) => [card('Addresses', ...c.url.map(row))]],
  templates: ['Email Templates', 'The mails this server sends. Their words are part of the server and cannot be changed.', (c) => c.templates.map((t) =>
    card(t.name, el('div', { class: 'field-hint', text: 'Subject' }), el('div', { text: t.subject }), el('div', { class: 'field-hint', text: 'Message' }), el('pre', { class: 'config-mail mono', text: t.body })))],
  'rate-limits': ['Rate Limits', 'How often the sensitive requests may be made', (c) => [card('Limits and lifetimes', ...c.limits.map(row))]]
};

const screen = (key) => {
  const [title, sub, draw] = PAGES[key];
  return {
    id: `auth/${key}`,
    css: '/assets/screens/users.css',
    mount(ctx) {
      let alive = true;
      const box = el('div', { class: 'stack' });
      ctx.main.append(el('div', { class: 'page' }, el('h1', { class: 'page-title', text: title }), el('p', { class: 'page-sub', text: sub }), el('div', { class: 'config' }, box)));
      async function load() {
        box.replaceChildren(skeleton(6));
        try {
          const config = await api('/api/auth-config');
          if (alive) box.replaceChildren(...draw(config));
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
