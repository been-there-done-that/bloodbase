// Database > Settings: facts about the server. They are set where the server is run, not here.
import { api } from '../../api.js';
import { el, button, emptyState, skeleton, useStyle } from '../../ui.js';

export default {
  id: 'database/settings',
  css: '/assets/screens/database.css',
  mount(ctx) {
    useStyle('/assets/screens/database.css');
    let alive = true;
    const body = el('div', { class: 'stack' });
    ctx.main.append(el('div', { class: 'page db-page' }, el('h1', { class: 'page-title', text: 'Database Settings' }),
      el('p', { class: 'page-sub', text: 'Connections, security and configuration' }), body));
    const facts = (rows) => el('dl', { class: 'db-facts' }, ...rows.flatMap(([name, value, about]) => [el('dt', { text: name, title: about || null }), el('dd', { class: 'mono', text: value })]));
    async function load() {
      body.replaceChildren(skeleton(8));
      try {
        const d = await api('/api/database/settings');
        if (!alive) return;
        body.replaceChildren(
          el('div', { class: 'info-box', text: 'This is your own server: PostgreSQL settings and passwords are changed in its configuration and environment, then the server is restarted. Nothing on this page changes them.' }),
          el('h2', { class: 'section-title', text: 'Database' }),
          el('div', { class: 'card' }, facts([['Name', d.database], ['PostgreSQL version', d.version], ['Size', d.size], ['Port', String(d.port)], ['Open connections', String(d.connections)]])),
          el('div', {}, button('Connection strings', () => ctx.connect())),
          el('h2', { class: 'section-title', text: 'Configuration' }),
          el('div', { class: 'card' }, facts(d.settings.map((s) => [s.name, s.value, s.about]))));
      } catch (err) {
        if (alive) body.replaceChildren(emptyState('Settings could not be read', err.message, button('Try again', load)));
      }
    }
    load();
    return { destroy() { alive = false; } };
  }
};
