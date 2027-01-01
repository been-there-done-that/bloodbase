// Observability: requests, errors and duration per minute, plus pg_stat_statements.
import { api } from '../api.js';
import { el, button, select, emptyState, skeleton, copyText } from '../ui.js';
import { chart } from './charts.js';

const RANGES = [
  { value: '60', label: 'Last hour' },
  { value: '360', label: 'Last 6 hours' },
  { value: '1440', label: 'Last 24 hours' }
];
const SERVICE_NAMES = ['rest', 'auth', 'storage', 'realtime', 'functions', 'graphql', 'mcp', 'meta', 'studio', 'health', 'metrics'];
const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const ms = (us) => `${(Number(us || 0) / 1000).toFixed(us >= 100000 ? 0 : 2)} ms`;
const pct = (rate) => `${(Number(rate || 0) * 100).toFixed(1)}%`;

function statCard(label, value, note) {
  return el('div', { class: 'obs-stat' }, el('span', { class: 'field-label', text: label }), el('strong', { class: 'obs-value', text: value }),
    note ? el('span', { class: 'field-hint', text: note }) : null);
}

function mountObservability(ctx, forcedTab) {
  let alive = true;
  let tab = forcedTab || (ctx.rest.includes('query-performance') ? 'queries' : 'reports');
  const state = { minutes: 60, service: 'all' };
  let reports = null;
  let reportsKey = '';
  let queries = null;
  let queryLoaded = false;

  const tabs = el('div', { class: 'obs-tabs', role: 'tablist', 'aria-label': 'Observability views' });
  const body = el('div', { class: 'obs-body' });
  const root = el('div', { class: 'page obs-page' },
    el('div', { class: 'page-head' }, el('h1', { class: 'page-title', text: 'Observability' }),
      el('a', { class: 'btn', href: 'https://supabase.com/docs/guides/platform/performance', target: '_blank', rel: 'noopener', text: 'Docs' })),
    tabs, body);
  ctx.main.append(root);

  function drawTabs() {
    const item = (id, label) => el('button', {
      type: 'button', role: 'tab', class: `obs-tab${tab === id ? ' on' : ''}`, 'aria-selected': String(tab === id),
      onClick: () => { ctx.go(id === 'queries' ? 'observability/query-performance' : 'observability'); }
    }, label);
    tabs.replaceChildren(item('reports', 'Reports'), item('queries', 'Query Performance'));
  }

  function show() {
    drawTabs();
    if (tab === 'queries') showQueries(); else showReports(false);
  }

  async function showReports(force) {
    const key = `${state.minutes}:${state.service}`;
    if (!force && reports && reportsKey === key) { paintReports(); return; }
    reportsKey = key;
    body.replaceChildren(skeleton(8));
    try {
      const data = await api(`/api/observability/metrics?minutes=${state.minutes}`);
      if (!alive || tab !== 'reports' || reportsKey !== key) return;
      reports = data;
      paintReports();
    } catch (err) {
      if (alive && tab === 'reports') {
        body.replaceChildren(emptyState('Reports not loaded', err.message, button('Try again', () => showReports(true))));
      }
    }
  }

  function paintReports() {
    if (!reports) return;
    const minutes = select(RANGES, { 'aria-label': 'Time range', class: 'select sm' });
    minutes.value = String(state.minutes);
    minutes.addEventListener('change', () => { state.minutes = Number(minutes.value); showReports(true); });
    const service = select([{ value: 'all', label: 'All services' }, ...SERVICE_NAMES.map((s) => ({ value: s, label: s }))], { 'aria-label': 'Service', class: 'select sm' });
    service.value = state.service;
    service.addEventListener('change', () => { state.service = service.value; showReports(true); });
    const refresh = button('Refresh', () => showReports(true), { class: 'sm' });
    const toolbar = el('div', { class: 'obs-tools' }, service, minutes, el('span', { class: 'spacer' }), refresh);

    const series = reports.series || [];
    const chosen = state.service === 'all' ? null : series.find((s) => s.service === state.service);
    const points = chosen ? chosen.points : (reports.overall || []);
    if (!points.length) {
      body.replaceChildren(toolbar, emptyState('No numbers yet', 'Requests answered by this server appear here as they arrive.'));
      return;
    }
    let requests = 0, e4 = 0, e5 = 0, active = 0, latest = null;
    for (const p of points) {
      requests += p.requests;
      e4 += p.e4;
      e5 += p.e5;
      if (p.requests > 0) { active++; latest = p; }
    }
    const errors = e4 + e5;
    const errorRate = requests ? errors / requests : 0;
    const durationNote = latest
      ? `Last active minute: p50 ${ms(latest.p50)}, p95 ${ms(latest.p95)}, p99 ${ms(latest.p99)}. Percentiles are approximate from fixed latency buckets.`
      : 'No request was answered in this range.';
    const stats = el('div', { class: 'obs-stats' },
      statCard('Requests', fmt(requests), 'In the chosen range'),
      statCard('4xx errors', fmt(e4), 'Client errors'),
      statCard('5xx errors', fmt(e5), 'Server errors'),
      statCard('Error rate', pct(errorRate), '4xx and 5xx together'),
      statCard('Active minutes', fmt(active), durationNote));

    const times = (field) => points.map((p) => ({ t: p.t, v: p[field] }));
    const durationSeries = [
      { name: 'p50', cls: 's0', points: points.map((p) => ({ t: p.t, v: p.p50 / 1000 })) },
      { name: 'p95', cls: 's1', points: points.map((p) => ({ t: p.t, v: p.p95 / 1000 })) },
      { name: 'p99', cls: 's2', points: points.map((p) => ({ t: p.t, v: p.p99 / 1000 })) }
    ];
    const charts = el('div', { class: 'obs-charts' },
      chart({ title: 'Requests', unit: 'per minute', series: [{ name: 'Requests', cls: 's0', points: times('requests') }] }),
      chart({ title: 'Errors', unit: 'per minute', series: [{ name: '4xx', cls: 's1', points: times('e4') }, { name: '5xx', cls: 's2', points: times('e5') }] }),
      chart({ title: 'Duration', unit: 'milliseconds', format: (v) => (v >= 10 ? String(Math.round(v)) : v.toFixed(1)), series: durationSeries, hint: 'p50, p95 and p99 in milliseconds' }));
    body.replaceChildren(toolbar, stats, charts);
  }

  async function showQueries(force) {
    if (!force && queryLoaded && queries) { paintQueries(); return; }
    body.replaceChildren(skeleton(6));
    try {
      const data = await api('/api/observability/query-performance');
      if (!alive || tab !== 'queries') return;
      queries = data;
      queryLoaded = true;
      paintQueries();
    } catch (err) {
      if (alive && tab === 'queries') {
        body.replaceChildren(emptyState('Query statistics not loaded', err.message, button('Try again', () => showQueries(true))));
      }
    }
  }

  function paintQueries() {
    if (!queries) return;
    if (!queries.available) {
      const step = (text) => el('li', { text });
      const card = el('div', { class: 'card obs-install' },
        el('h2', { class: 'section-title first', text: 'Query statistics are not collected yet' }),
        el('p', { text: queries.instructions || 'Enable pg_stat_statements in PostgreSQL to see per-query timing here.' }),
        el('ol', { class: 'obs-steps' }, ...(queries.steps || []).map(step)),
        el('div', { class: 'obs-code-row' },
          el('pre', { class: 'obs-code', text: "shared_preload_libraries = 'pg_stat_statements'" }),
          button('Copy setting', () => copyText("shared_preload_libraries = 'pg_stat_statements'", 'Setting copied'), { class: 'sm' })),
        el('div', { class: 'obs-code-row' },
          el('pre', { class: 'obs-code', text: 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements;' }),
          button('Copy SQL', () => copyText('CREATE EXTENSION IF NOT EXISTS pg_stat_statements;', 'SQL copied'), { class: 'sm' })),
        el('div', { class: 'row' }, button('Check again', () => showQueries(true), { class: 'primary' })));
      body.replaceChildren(card);
      return;
    }
    const s = queries.summary || {};
    const stats = el('div', { class: 'obs-figures' },
      el('span', { text: `${fmt(s.calls)} Calls` }),
      el('span', { text: `${pct(s.cache_hit_rate)} Cache Hit Rate` }),
      el('span', { text: `${Number(s.total_ms || 0).toFixed(2)} ms Total Time` }),
      el('span', { text: `${Number(s.mean_ms || 0).toFixed(2)} ms Mean Time` }));
    if (queries.error) {
      body.replaceChildren(stats, el('div', { class: 'error-box', text: queries.error }), el('p', { class: 'field-hint', text: queries.instructions || '' }));
      return;
    }
    const rows = queries.stats || [];
    if (!rows.length) {
      body.replaceChildren(stats, emptyState('No query statistics yet', 'Run a statement, then reload this page. PostgreSQL fills pg_stat_statements after a statement completes.'));
      return;
    }
    const table = el('table', { class: 'obs-table' },
      el('thead', {}, el('tr', {},
        el('th', { text: 'Query' }), el('th', { class: 'num', text: 'Time' }), el('th', { class: 'num', text: 'Calls' }),
        el('th', { class: 'num', text: 'Mean' }), el('th', { class: 'num', text: 'Max' }), el('th', { class: 'num', text: 'Rows' }),
        el('th', { class: 'num', text: 'Cache hit' }), el('th', { text: 'Role' }))),
      el('tbody', {}, ...rows.map((r) => el('tr', {},
        el('td', { class: 'obs-query-cell' }, el('pre', { class: 'obs-query', text: r.query || '' })),
        el('td', { class: 'num', text: `${Number(r.total_ms).toFixed(2)} ms` }),
        el('td', { class: 'num', text: fmt(r.calls) }),
        el('td', { class: 'num', text: `${Number(r.mean_ms).toFixed(2)} ms` }),
        el('td', { class: 'num', text: `${Number(r.max_ms).toFixed(2)} ms` }),
        el('td', { class: 'num', text: fmt(r.rows) }),
        el('td', { class: 'num', text: pct(r.cache_hit_rate) }),
        el('td', { text: r.role || 'unknown' })))));
    body.replaceChildren(el('div', { class: 'obs-tools' }, el('span', { class: 'spacer' }), button('Refresh', () => showQueries(true), { class: 'sm' })),
      stats, el('div', { class: 'obs-table-wrap' }, table));
  }

  show();

  return {
    update(next) {
      const nextTab = forcedTab || (next.rest.includes('query-performance') ? 'queries' : 'reports');
      if (nextTab !== tab) { tab = nextTab; show(); }
    },
    destroy() { alive = false; }
  };
}

function makeScreen(id, forcedTab) {
  return { id, css: '/assets/screens/observability.css', mount(ctx) { return mountObservability(ctx, forcedTab); } };
}

export const observability = makeScreen('observability', '');
export const queryPerformance = makeScreen('advisors/query-performance', 'queries');
