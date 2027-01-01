// Project Overview: the project's name, its API address, how to start, and what it holds.
import { api } from '../api.js';
import { el, button, icon, menu, copyText } from '../ui.js';

const SERVICE_PAGES = {
  rest: ['api', 'API docs'], auth: ['auth/users', 'Users'], storage: ['storage/files', 'Storage'],
  realtime: ['realtime/inspector', 'Realtime'], functions: ['functions', 'Edge Functions'],
  graphql: ['integrations', 'Integrations'], mcp: ['integrations', 'Integrations'],
  meta: ['database/tables', 'Database'], studio: ['logs/explorer', 'Logs'],
  health: ['logs/explorer', 'Logs'], metrics: ['observability', 'Observability']
};

export default {
  id: 'overview',
  css: '/assets/screens/overview.css',
  mount(ctx) {
    let alive = true;
    const url = ctx.meta.public_url || location.origin;
    const copy = button('Copy', () => menu(copy, [
      { label: 'Copy API URL', run: () => copyText(url, 'API URL copied') },
      { label: 'Copy prompt', run: () => copyText(promptText(ctx, url), 'Prompt copied') }
    ]), { class: 'sm', 'aria-haspopup': 'menu' });
    const contents = el('div', { class: 'home-contents stack' });
    const root = el('div', { class: 'page home' },
      el('h1', { class: 'page-title', text: ctx.meta.database }),
      el('div', { class: 'row home-url' }, el('code', { class: 'mono truncate', text: url }), copy),
      el('h2', { class: 'section-title', text: 'Get started' }),
      el('div', { class: 'card home-start' },
        el('div', { class: 'home-start-icons' }, icon('editor'), icon('sql'), icon('database'), icon('auth'), icon('storage')),
        el('div', { class: 'home-start-copy' },
          el('div', { class: 'state-title', text: 'Prompt your agent' }),
          el('div', { class: 'muted', text: 'Everything your agent needs to work on this project.' })),
        el('div', { class: 'row home-start-actions' },
          button('Copy prompt', () => copyText(promptText(ctx, url), 'Prompt copied'), { class: 'primary' }),
          button('Connect yourself', () => ctx.connect()))),
      el('h2', { class: 'section-title', text: 'In this project' }),
      contents);
    ctx.main.append(root);

    const count = async (path, read) => {
      try { return read(await api(path)); } catch (_) { return null; }
    };
    Promise.all([
      count('/api/database/tables', (d) => d.total),
      count('/api/database/functions', (d) => d.total),
      count('/api/users/list?per=1', (d) => d.total),
      count('/api/storage/bucket', (d) => (Array.isArray(d) ? d.length : null)),
      count('/api/logs/list?interval=3600&limit=500', (d) => Array.isArray(d.entries) ? d.entries : null)
    ]).then(([tables, functions, users, buckets, logs]) => {
      if (!alive) return;
      const cards = el('div', { class: 'home-counts' },
        stat('Tables', tables, 'database/tables', 'editor', ctx),
        stat('Functions', functions, 'database/functions', 'functions', ctx),
        stat('Users', users, 'auth/users', 'users', ctx),
        stat('Buckets', buckets, 'storage/files', 'storage', ctx));
      contents.replaceChildren(cards, requests(ctx, logs));
    });
    return { destroy() { alive = false; } };
  }
};

function promptText(ctx, url) {
  return `Work on the ${ctx.meta.database} project at ${url}. Use the publishable key from Project Settings > API Keys.`;
}

function stat(label, value, path, glyph, ctx) {
  return el('button', { type: 'button', class: 'card home-stat', onClick: () => ctx.go(path) },
    el('span', { class: 'row home-stat-head' }, icon(glyph), el('span', { text: label })),
    el('span', { class: 'home-stat-value', text: value === null ? '–' : value.toLocaleString('en-US') }));
}

function requests(ctx, entries) {
  const counts = new Map();
  for (const e of entries || []) {
    const name = typeof e?.service === 'string' ? e.service : '';
    if (name) counts.set(name, (counts.get(name) || 0) + 1);
  }
  const services = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  const max = services.reduce((m, [, n]) => Math.max(m, n), 1);
  const chart = el('div', { class: 'home-bars', role: 'img', 'aria-label': 'Requests in the last hour by service' },
    ...services.map(([name, n]) => el('button', { type: 'button', class: 'home-bar', title: `${name}: ${n}`, onClick: () => ctx.go((SERVICE_PAGES[name] || ['logs/explorer'])[0]) },
      el('span', { class: 'home-bar-fill', style: { height: `${Math.max(4, Math.round((n * 100) / max))}%` } }),
      el('span', { class: 'home-bar-label', text: name }))));
  const legend = el('div', { class: 'home-services' },
    ...(services.length ? services.map(([name, n]) => {
      const [path] = SERVICE_PAGES[name] || ['logs/explorer'];
      const label = name.charAt(0).toUpperCase() + name.slice(1);
      return el('button', { type: 'button', class: 'home-service', onClick: () => ctx.go(path) },
        el('span', { class: 'home-service-name', text: label }),
        el('span', { class: 'home-service-count', text: n.toLocaleString('en-US') }));
    }) : [el('span', { class: 'muted', text: 'No requests in the last hour.' })]));
  return el('div', { class: 'card home-requests' },
    el('div', { class: 'row between' },
      el('div', {}, el('div', { class: 'state-title', text: 'Requests in the last hour' }),
        el('div', { class: 'field-hint', text: 'Answered by service; select one to open its page.' })),
      button('View logs', () => ctx.go('logs/explorer'), { class: 'sm' })),
    el('div', { class: 'home-request-body' }, chart, legend));
}
