// Project Settings: General, API Keys, JWT Keys and Log Drains. Server facts only; secret values
// are masked and revealed only by a POST that carries the session and X-Bloodbase header.
import { api, post } from '../api.js';
import { el, button, toast, emptyState, skeleton, copyText, useStyle } from '../ui.js';

const failure = (err) => toast(err.message || 'The request failed.', 'error', 9000);

const row = (label, value, extra) => el('div', { class: 'set-row' },
  el('div', { class: 'set-label' }, el('span', { text: label }), extra ? el('span', { class: 'field-hint', text: extra }) : null),
  el('div', { class: 'set-value' }, typeof value === 'string' ? el('span', { class: 'mono', text: value }) : value));

const note = (title, text) => el('div', { class: 'set-note' }, el('span', { class: 'badge', text: title }), el('span', { text }));

const card = (title, ...children) => el('section', { class: 'set-card', 'aria-label': title }, el('h2', { class: 'state-title', text: title }), ...children);

function screen(id, title, subtitle, load, render) {
  return {
    id,
    css: '/assets/screens/settings.css',
    mount(ctx) {
      useStyle('/assets/screens/users.css');
      let alive = true;
      const body = el('div', { class: 'stack' });
      ctx.main.append(el('div', { class: 'page set-page' },
        el('h1', { class: 'page-title', text: title }), el('p', { class: 'page-sub', text: subtitle }),
        el('div', { class: 'config set-config' }, body)));
      async function run() {
        body.replaceChildren(skeleton(5));
        try {
          const data = await load();
          if (!alive) return;
          body.replaceChildren(...render(data));
        } catch (err) {
          if (!alive) return;
          body.replaceChildren(emptyState(`${title} could not be loaded`, err.message, button('Try again', run)));
        }
      }
      run();
      return { destroy() { alive = false; } };
    }
  };
}

const general = screen('settings/general', 'Project Settings', 'General configuration, domains, ownership, and lifecycle',
  () => api('/api/settings/general'),
  (d) => {
    const copy = button('Copy', () => copyText(d.public_url || '', 'API URL copied'), { class: 'sm', 'aria-label': 'Copy API URL' });
    const url = el('div', { class: 'row nowrap set-url' }, el('code', { class: 'mono', text: d.public_url || '(not set)' }), copy);
    const schemas = el('div', { class: 'row set-tags' }, ...(d.exposed_schemas.length
      ? d.exposed_schemas.map((s) => el('span', { class: 'badge', text: s })) : [el('span', { class: 'muted', text: 'None exposed' })]));
    return [
      note('Self-hosted', 'These settings come from the server environment variables. Change them there and restart the server; nothing on this page changes them.'),
      card('General settings',
        row('Project name', d.database, 'POSTGRES_DB'),
        row('API URL', url, 'SUPABASE_PUBLIC_URL'),
        row('Exposed schemas', schemas, 'PGRST_DB_SCHEMAS'),
        row('Max rows', d.max_rows === null ? 'No limit set' : String(d.max_rows), 'PGRST_DB_MAX_ROWS'),
        row('JWT expiry', `${d.jwt_expiry_s} seconds`, 'JWT_EXPIRY'),
        row('Edge Functions runtime', d.functions_runtime ? 'Configured' : 'Not configured', 'FUNCTIONS_URL'),
        row('Functions folder', d.functions_dir ? 'Configured' : 'Not configured', 'FUNCTIONS_DIR'))
    ];
  });

const apiKeys = screen('settings/api-keys', 'API Keys', 'Configure API keys to securely control access to your project',
  () => api('/api/settings/api-keys'),
  (d) => {
    const revealed = new Map();
    const publish = d.publishable_key
      ? el('div', { class: 'row nowrap set-url' }, el('code', { class: 'mono set-key', text: d.publishable_key }),
        button('Copy', () => copyText(d.publishable_key, 'Publishable key copied'), { class: 'sm', 'aria-label': 'Copy publishable key' }))
      : el('div', { class: 'muted', text: 'No publishable key is set. Set SUPABASE_PUBLISHABLE_KEY in the server environment.' });
    const secrets = d.secrets.map((s) => {
      const value = el('code', { class: 'mono set-key', text: s.configured ? s.masked : 'Not configured' });
      const copy = button('Copy', () => copyText(revealed.get(s.id) || '', `${s.label} copied`), { class: 'sm', disabled: true });
      const reveal = button('Reveal', async () => {
        if (revealed.has(s.id)) {
          revealed.delete(s.id);
          value.textContent = s.masked;
          reveal.textContent = 'Reveal';
          copy.disabled = true;
          return;
        }
        reveal.disabled = true;
        try {
          const answer = await post('/api/settings/api-keys/reveal', { id: s.id });
          revealed.set(s.id, answer.value);
          value.textContent = answer.value;
          reveal.textContent = 'Hide';
          copy.disabled = false;
        } catch (err) { failure(err); } finally { reveal.disabled = false; }
      }, { class: 'sm', disabled: !s.configured, 'aria-label': `${s.configured ? 'Reveal' : 'No'} ${s.label}` });
      return el('div', { class: 'set-secret' },
        el('div', { class: 'set-secret-head' }, el('b', { text: s.label }), el('span', { class: `badge${s.configured ? ' ok' : ''}`, text: s.configured ? 'Configured' : 'Not configured' })),
        el('span', { class: 'field-hint', text: s.variable }),
        el('div', { class: 'row nowrap set-url' }, value, reveal, copy));
    });
    return [
      note('Self-hosted', 'Keys come from the server environment variables. Secret values are sent to this page only when you click Reveal; the request needs your session and is never cached.'),
      card('Publishable key',
        el('p', { class: 'muted', text: 'This key is safe to use in a browser when Row Level Security is enabled and policies are configured.' }),
        publish),
      card('Secret keys',
        el('p', { class: 'muted', text: 'These keys allow privileged access to your project APIs. Use them only in servers, functions or other backend components.' }),
        ...secrets)
    ];
  });

const jwt = screen('settings/jwt', 'JWT Keys', 'Control the keys used to sign JSON Web Tokens for your project',
  () => api('/api/settings/jwt'),
  (d) => [
    note('Self-hosted', 'Signing keys are configured in the environment of this server; this page only reports their shape, never the secret value.'),
    card('JWT Signing Keys',
      el('p', { class: 'muted', text: d.asymmetric_keys
        ? 'Asymmetric signing keys are configured for this project.'
        : 'This server signs tokens with the legacy shared secret. Asymmetric signing keys are not configured.' }),
      row('Algorithm', d.algorithm),
      row('Asymmetric keys', d.asymmetric_keys ? 'Configured' : 'Not configured')),
    card('Legacy JWT Secret',
      el('p', { class: 'muted', text: `The secret is set as ${d.secret_variable} in the server environment and never leaves the server. Changing it signs out existing sessions.` }),
      row('Status', d.configured ? 'Configured' : 'Not configured'),
      row('Token lifetime', `${d.expiry_seconds} seconds`))
  ]);

const logDrains = screen('settings/log-drains', 'Log Drains', 'Send your project logs to third party destinations',
  () => api('/api/settings/log-drains'),
  (d) => [el('div', { class: d.available ? 'set-card' : 'set-note' },
    el('span', { class: 'badge', text: d.available ? 'Available' : 'Not available' }),
    el('span', { text: d.message || 'Log drains are not available in Bloodbase.' }))]);

export const SETTINGS = [general, apiKeys, jwt, logDrains];
export default SETTINGS;
