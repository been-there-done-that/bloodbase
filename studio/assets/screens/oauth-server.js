// Authentication > OAuth Server: read-only state of the OAuth server, its paths, issuer and
// discovery addresses, with warnings for the default public address and missing signing key.
import { api } from '../api.js';
import { el, button, emptyState, skeleton, copyText, useStyle } from '../ui.js';

const badge = (on) => el('span', { class: `badge${on ? ' ok' : ''}`, text: on ? 'Enabled' : 'Disabled' });

function copyValue(label, value, copied) {
  return el('div', { class: 'row nowrap oauth-copy-value' },
    el('code', { class: 'mono oauth-url', text: value }),
    button('Copy', () => copyText(value, copied), { class: 'sm', 'aria-label': `Copy ${label}` }));
}

const row = (label, value, env) => el('div', { class: 'set-row' },
  el('div', { class: 'set-label' }, el('span', { text: label }), env ? el('code', { class: 'field-hint', text: env }) : null),
  el('div', { class: 'set-value' }, typeof value === 'string' ? el('span', { class: 'mono', text: value }) : value));

function warning(title, text) {
  return el('div', { class: 'oauth-warning', role: 'alert' },
    el('span', { class: 'badge warn', text: title }), el('span', { text }));
}

export default {
  id: 'auth/oauth-server',
  css: '/assets/screens/oauth.css',
  mount(ctx) {
    useStyle('/assets/screens/users.css');
    useStyle('/assets/screens/settings.css');
    let alive = true;
    const body = el('div', { class: 'stack' });
    ctx.main.append(el('div', { class: 'page set-page oauth-server-page' },
      el('h1', { class: 'page-title', text: 'OAuth Server' }),
      el('p', { class: 'page-sub', text: 'OAuth 2.1 and OpenID Connect server settings' }),
      el('div', { class: 'config' }, body)));

    function draw(d) {
      const warnings = [];
      if (d.public_url_warning) {
        warnings.push(warning('Public URL is the default',
          `SUPABASE_PUBLIC_URL is still the default http://localhost:8000, but this page was opened at ${d.opened_under}. Set SUPABASE_PUBLIC_URL to the address apps use, so discovery and registration send them to the right place.`));
      }
      if (d.id_token_warning) {
        warnings.push(warning('No ES256 signing key',
          'No ES256 signing key is set in GOTRUE_JWT_KEYS, so no ID tokens are issued and openid requests are refused. Add a private ES256 JWK with key_ops ["sign"] and restart the server to issue OpenID Connect ID tokens.'));
      }
      const cards = [];
      if (!d.enabled) {
        cards.push(el('div', { class: 'info-box', role: 'status',
          text: 'The OAuth server is switched off. Set GOTRUE_OAUTH_SERVER_ENABLED=true in the server environment and restart the server to serve these endpoints.' }));
      }
      cards.push(el('section', { class: 'set-card', 'aria-label': 'Server' },
        el('h2', { class: 'state-title', text: 'Server' }),
        row('OAuth 2.1 server', badge(d.enabled), 'GOTRUE_OAUTH_SERVER_ENABLED'),
        row('Dynamic registration', badge(d.dynamic_registration), 'GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION'),
        row('Authorization path', el('code', { class: 'mono', text: d.authorization_path }), 'GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH'),
        row('Authorization URL', copyValue('authorization URL', d.authorization_url, 'Authorization URL copied'), 'SITE_URL'),
        row('ID token signing key', el('span', { class: `badge${d.es256_signing_key ? ' ok' : ''}`, text: d.es256_signing_key ? 'ES256 configured' : 'Not set: no ID tokens' }), 'GOTRUE_JWT_KEYS'),
        el('p', { class: 'field-hint', text: 'These settings are read from the server environment at startup. Change them there and restart the server; nothing on this page switches the server on or off.' })));
      cards.push(el('section', { class: 'set-card', 'aria-label': 'Issuer' },
        el('h2', { class: 'state-title', text: 'Issuer' }),
        row('Issuer', copyValue('issuer', d.issuer, 'Issuer copied'), 'SUPABASE_PUBLIC_URL'),
        row('Public URL', d.public_url, 'SUPABASE_PUBLIC_URL'),
        row('Site URL', d.site_url, 'SITE_URL')));
      cards.push(el('section', { class: 'set-card', 'aria-label': 'Discovery addresses' },
        el('h2', { class: 'state-title', text: 'Discovery addresses' }),
        el('p', { class: 'muted', text: 'Clients read these addresses to find the authorization, token, registration and key endpoints.' }),
        ...d.discovery.map((item) => row(item.label, copyValue(item.label, item.url, `${item.label} copied`), ''))));
      body.replaceChildren(...warnings, ...cards);
    }

    async function load() {
      body.replaceChildren(skeleton(6));
      try {
        const d = await api('/api/oauth-server');
        if (alive) draw(d);
      } catch (err) {
        if (alive) body.replaceChildren(emptyState('OAuth server settings could not be loaded', err.message, button('Try again', load)));
      }
    }
    load();
    return { destroy() { alive = false; } };
  }
};
