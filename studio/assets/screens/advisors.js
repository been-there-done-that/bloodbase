// Advisors > Security and Performance: grouped findings with severity tiles, a filter,
// refresh, CSV export and a link to each object.
import { api } from '../api.js';
import { el, button, textInput, emptyState, skeleton, download, exportCsvChoice } from '../ui.js';

const LEVELS = [
  { id: 'ERROR', title: 'Errors', one: 'error', many: 'errors', cls: 'danger' },
  { id: 'WARN', title: 'Warnings', one: 'warning', many: 'warnings', cls: 'warn' },
  { id: 'INFO', title: 'Info', one: 'suggestion', many: 'suggestions', cls: 'ok' }
];

const csvCell = (value, safe = false) => {
  let text = String(value ?? '');
  if (safe && /^[=+\-@\t]/.test(text)) text = "'" + text;
  return `"${text.replace(/"/g, '""')}"`;
};

function advisor(type, title) {
  return {
    id: `advisors/${type}`,
    css: '/assets/screens/advisors.css',
    mount(ctx) {
      let alive = true;
      let data = null;
      let query = '';
      let level = '';
      const tiles = el('div', { class: 'adv-tiles', role: 'group', 'aria-label': 'Filter by severity' });
      const filter = textInput({ type: 'search', placeholder: 'Filter issues', 'aria-label': 'Filter advisor findings' });
      const refresh = button('Refresh', () => load());
      const exportBtn = button('Export', () => exportCsv());
      const body = el('div', { class: 'adv-body', 'aria-live': 'polite' });
      const tools = el('div', { class: 'row adv-tools' }, filter, el('span', { class: 'spacer' }), refresh, exportBtn);
      ctx.main.append(el('div', { class: 'page adv-page' },
        el('div', { class: 'page-head' }, el('h1', { class: 'page-title', text: title }),
          el('a', { class: 'btn', href: 'https://supabase.com/docs/guides/database/database-linter', target: '_blank', rel: 'noopener', text: 'Docs' })),
        tiles, tools, body,
        el('details', { class: 'adv-help' }, el('summary', { text: 'How are these suggestions generated?' }),
          el('p', { class: 'muted', text: 'These checks read the PostgreSQL catalog for tables, policies, views, functions and indexes. Change the database, then press Refresh.' }))));

      filter.addEventListener('input', () => { query = filter.value.trim().toLowerCase(); render(); });

      const shown = () => {
        const all = data?.lints || [];
        return all.filter((l) => (!level || l.level === level) &&
          (!query || `${l.title} ${l.entity} ${l.detail} ${l.name}`.toLowerCase().includes(query)));
      };

      function renderTiles() {
        const all = data?.lints || [];
        tiles.replaceChildren(...LEVELS.map((lv) => {
          const n = all.filter((l) => l.level === lv.id).length;
          const text = `${n} ${n === 1 ? lv.one : lv.many}`;
          return el('button', {
            type: 'button', class: `adv-tile ${lv.cls}${level === lv.id ? ' active' : ''}`, 'aria-pressed': String(level === lv.id),
            onClick: () => { level = level === lv.id ? '' : lv.id; render(); }
          }, el('span', { class: 'adv-tile-title', text: lv.title }), el('span', { class: 'adv-tile-count', text }));
        }));
      }

      function linkFor(l) {
        const enc = encodeURIComponent;
        if (l.name === 'policy_exists_rls_disabled' || l.name === 'multiple_permissive_policies') {
          return () => ctx.go('database/policies', { schema: l.schema, search: l.target });
        }
        if (l.kind === 'function') return () => ctx.go('database/functions', { schema: l.schema, q: l.target });
        if (l.kind === 'index') return () => ctx.go('database/indexes', { schema: l.schema, q: l.target });
        return () => ctx.go(`editor/${enc(l.schema)}/${enc(l.target)}`);
      }

      function render() {
        renderTiles();
        if (!data) return;
        const rows = shown();
        if (!rows.length) {
          const all = data.lints.length;
          body.replaceChildren(all
            ? emptyState('Nothing matches', 'No finding matches the current filter.', button('Clear filter', () => { query = ''; level = ''; filter.value = ''; render(); }))
            : emptyState('No issues found', type === 'security' ? 'No security issues were found in this database.' : 'No performance issues were found in this database.'));
          return;
        }
        body.replaceChildren(el('div', { class: 'adv-table', role: 'table', 'aria-label': `${title} findings` },
          el('div', { class: 'adv-row adv-head', role: 'row' },
            el('span', { role: 'columnheader', text: 'Issue type' }),
            el('span', { role: 'columnheader', text: 'Entity/item' }),
            el('span', { role: 'columnheader', text: 'Description' })),
          ...rows.map((l) => el('div', { class: 'adv-row', role: 'row' },
            el('div', { role: 'cell', class: 'adv-issue' },
              el('span', { class: `badge ${l.level === 'ERROR' ? 'danger' : l.level === 'WARN' ? 'warn' : 'ok'}`, text: l.level === 'WARN' ? 'WARN' : l.level }),
              el('span', { class: 'adv-title', text: l.title })),
            el('div', { role: 'cell', class: 'adv-entity' },
              el('button', { type: 'button', class: 'db-link mono adv-link', text: l.entity, title: `Open ${l.entity}`, onClick: linkFor(l) })),
            el('div', { role: 'cell', class: 'adv-desc' },
              el('div', { text: l.detail }),
              l.remediation ? el('code', { class: 'adv-fix mono', text: l.remediation }) : null)))));
      }

      async function exportCsv() {
        const safe = await exportCsvChoice();
        if (safe === null) return;
        const rows = shown();
        const lines = [['Level', 'Issue type', 'Entity', 'Description', 'Remediation'].map((c) => csvCell(c, safe)).join(',')];
        for (const l of rows) lines.push([l.level, l.title, l.entity, l.detail, l.remediation].map((c) => csvCell(c, safe)).join(','));
        download(`${type}-advisor.csv`, 'text/csv', `${lines.join('\r\n')}\r\n`);
      }

      async function load() {
        data = null;
        body.replaceChildren(skeleton(6));
        refresh.disabled = true;
        exportBtn.disabled = true;
        tiles.replaceChildren();
        try {
          const found = await api(`/api/advisors/${type}`);
          if (!alive) return;
          data = found;
          render();
        } catch (err) {
          if (!alive) return;
          data = null;
          body.replaceChildren(emptyState(`${title} could not be loaded`, err.message, button('Try again', load)));
        } finally {
          if (alive) { refresh.disabled = false; exportBtn.disabled = false; }
        }
      }
      load();
      return { destroy() { alive = false; } };
    }
  };
}

export const securityAdvisor = advisor('security', 'Security Advisor');
export const performanceAdvisor = advisor('performance', 'Performance Advisor');

export default [securityAdvisor, performanceAdvisor];
