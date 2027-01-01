// Integrations: the Data API with its exposed schemas and max rows, and the installed state of
// the well-known extensions. Each links to the Extensions page; there are no separate screens.
import { api } from '../api.js';
import { el, button, emptyState, skeleton, copyText, useStyle } from '../ui.js';

const EXTENSIONS = [
  { id: 'cron', name: 'Cron', desc: 'Schedule recurring jobs in Postgres', extension: 'pg_cron', feature: 'cron' },
  { id: 'queues', name: 'Queues', desc: 'Lightweight message queue in Postgres', extension: 'pgmq', feature: 'queues' },
  { id: 'vault', name: 'Vault', desc: 'Application level encryption for your project', extension: 'supabase_vault', feature: 'vault', badge: 'BETA' },
  { id: 'webhooks', name: 'Webhooks', desc: 'Send database changes to another service', extension: 'pg_net', feature: 'webhooks' },
  { id: 'graphql', name: 'GraphQL', desc: 'Query your database through GraphQL', extension: 'pg_graphql', feature: 'graphql' }
];

export default {
  id: 'integrations',
  css: '/assets/screens/integrations.css',
  mount(ctx) {
    useStyle('/assets/screens/users.css');
    useStyle('/assets/screens/settings.css');
    let alive = true;
    let data = null;
    const body = el('div', { class: 'stack' });
    const refresh = button('Refresh', () => load());
    ctx.main.append(el('div', { class: 'page int-page' },
      el('div', { class: 'page-head' },
        el('div', {}, el('h1', { class: 'page-title', text: 'Integrations' }), el('p', { class: 'page-sub', text: 'Extend your database' })),
        el('div', { class: 'page-actions' }, refresh)),
      body));

    const installedList = () => (data?.features?.extensions || []);

    function card(item) {
      const rest = ctx.rest?.[0] || '';
      const active = rest === item.id;
      const elCard = el('section', {
        class: `int-card${active ? ' active' : ''}`, id: `integration-${item.id}`, 'aria-label': item.name
      });
      if (item.id === 'data_api') {
        const base = (ctx.meta.public_url || location.origin).replace(/\/$/, '');
        const url = `${base}/rest/v1`;
        const schemas = data.data_api.exposed_schemas || [];
        elCard.append(
          el('div', { class: 'int-head' }, el('h2', { class: 'int-name', text: item.name }),
            el('span', { class: 'badge ok', text: 'INSTALLED' }), el('span', { class: 'badge', text: 'OFFICIAL' })),
          el('p', { class: 'muted', text: 'Auto-generate an API directly from your database schema.' }),
          el('div', { class: 'set-row' }, el('span', { class: 'field-label', text: 'API URL' }),
            el('div', { class: 'row nowrap int-url' }, el('code', { class: 'mono', text: url }),
              button('Copy', () => copyText(url, 'API URL copied'), { class: 'sm', 'aria-label': 'Copy Data API URL' }))),
          el('div', { class: 'set-row' }, el('span', { class: 'field-label', text: 'Exposed schemas' }),
            el('div', { class: 'row' }, ...(schemas.length ? schemas.map((s) => el('span', { class: 'badge', text: s })) : [el('span', { class: 'muted', text: 'None' })]))),
          el('div', { class: 'set-row' }, el('span', { class: 'field-label', text: 'Max rows' }),
            el('span', { class: 'mono', text: data.data_api.max_rows === null ? 'No limit set' : `${data.data_api.max_rows} rows` })),
          el('p', { class: 'field-hint', text: 'These values come from PGRST_DB_SCHEMAS and PGRST_DB_MAX_ROWS in the server environment.' }));
        return elCard;
      }
      const ext = installedList().find((e) => e.name === item.extension);
      const installed = !!data.features[item.feature];
      elCard.append(
        el('div', { class: 'int-head' }, el('h2', { class: 'int-name', text: item.name }),
          el('span', { class: `badge${installed ? ' ok' : ''}`, text: installed ? 'INSTALLED' : 'NOT INSTALLED' }),
          item.badge ? el('span', { class: 'badge', text: item.badge }) : null),
        el('p', { class: 'muted', text: item.desc }),
        el('div', { class: 'set-row' }, el('span', { class: 'field-label', text: 'Extension' }),
          el('span', { class: 'mono', text: ext ? `${ext.name} ${ext.version} (${ext.schema})` : item.extension })),
        el('div', { class: 'int-actions' },
          button(`${installed ? 'Open' : 'Find'} extension ${item.extension}`, () => ctx.go('database/extensions', { q: item.extension }), { class: 'sm', 'aria-label': `Extension ${item.extension}` })));
      return elCard;
    }

    function draw() {
      const cards = [card({ id: 'data_api', name: 'Data API' }), ...EXTENSIONS.map(card)];
      body.replaceChildren(el('p', { class: 'muted int-sub', text: 'Installed integrations and the extensions that provide them.' }),
        el('div', { class: 'int-grid' }, ...cards));
      if (ctx.rest?.[0]) {
        const target = cards.find((c) => c.id === `integration-${ctx.rest[0]}`);
        if (target) {
          target.tabIndex = -1;
          queueMicrotask(() => { target.scrollIntoView({ block: 'nearest' }); target.focus({ preventScroll: true }); });
        }
      }
    }

    async function load() {
      refresh.disabled = true;
      body.replaceChildren(skeleton(6));
      try {
        const found = await api('/api/integrations');
        if (!alive) return;
        data = found;
        draw();
      } catch (err) {
        if (!alive) return;
        data = null;
        body.replaceChildren(emptyState('Integrations could not be loaded', err.message, button('Try again', load)));
      } finally { if (alive) refresh.disabled = false; }
    }
    load();
    return {
      update(next) {
        ctx.rest = next.rest;
        if (data) draw();
      },
      destroy() { alive = false; }
    };
  }
};
