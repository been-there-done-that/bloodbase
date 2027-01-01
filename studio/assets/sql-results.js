// What a run or an explain answered: result grid, error text and plan.
import { el, button, menu, dialog, copyText, download, icon, exportCsvChoice } from './ui.js';
import { createDataTable } from './table.js';
import { createChart } from './sql-chart.js';

const NUMBER = /^(int2|int4|int8|float4|float8|numeric|oid)/;
/// The short names people know.
const SHORT = { smallint: 'int2', integer: 'int4', bigint: 'int8', real: 'float4', 'double precision': 'float8', boolean: 'bool',
  'timestamp with time zone': 'timestamptz', 'timestamp without time zone': 'timestamp', 'time with time zone': 'timetz',
  'time without time zone': 'time', 'character varying': 'varchar', character: 'char' };
const short = (type = '') => type.replace(/^[a-z ]+?(?=$|\(|\[)/, (name) => SHORT[name] || name);
/// Wide enough for the header and the first rows, within reason.
const width = (column, i, rows) => {
  let text = 0;
  for (const row of rows.slice(0, 50)) text = Math.max(text, row[i] === null ? 4 : row[i].length);
  return Math.max(70, Math.min(420, Math.max((column.name.length + column.type.length) * 8 + 46, text * 8 + 22)));
};

/// Rows that came as objects (a role's `returning`, `explain`) turned into columns and lists.
export function shape(result) {
  let columns = result.columns || [];
  let rows = result.rows || [];
  if (rows.length && !Array.isArray(rows[0])) {
    columns = Object.keys(rows[0]).map((name) => ({ name, type: '' }));
    rows = rows.map((r) => columns.map((c) => {
      const v = r[c.name];
      return v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : String(v);
    }));
  }
  columns = columns.map((c) => ({ name: c.name, type: short(c.type) }));
  rows = rows.map((r) => r.map((v, i) => (columns[i]?.type === 'bool' && (v === 't' || v === 'f')) ? (v === 't' ? 'true' : 'false') : v));
  columns.forEach((c, i) => { c.width = width(c, i, rows); });
  return { columns, rows };
}

/// `safe` prefixes cells that look like spreadsheet formulas, for a downloaded CSV file.
export function toCsv({ columns, rows }, { safe = false } = {}) {
  const cell = (v) => {
    if (v === null) return '';
    let s = v;
    if (safe && typeof s === 'string' && /^[=+\-@\t]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) || s === '' ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [columns.map((c) => cell(c.name)), ...rows.map((r) => r.map(cell))].map((r) => r.join(',')).join('\r\n') + '\r\n';
}

function jsonValue(v, type) {
  if (v === null) return null;
  if (type === 'bool') return v === 'true';
  if (type === 'json' || type === 'jsonb') { try { return JSON.parse(v); } catch (_) { return v; } }
  // Only numbers that a JavaScript number holds exactly; the rest stay text.
  if (NUMBER.test(type) && type !== 'numeric' && !type.endsWith('[]')) { const n = Number(v); return Number.isFinite(n) && (!/^-?\d+$/.test(v) || Number.isSafeInteger(n)) ? n : v; }
  return v;
}

export function toJson({ columns, rows }) {
  // A repeated column name gets a number, so that no value is lost.
  const seen = new Map();
  const names = columns.map((c) => { const n = (seen.get(c.name) || 0) + 1; seen.set(c.name, n); return n > 1 ? `${c.name}_${n}` : c.name; });
  return JSON.stringify(rows.map((r) => Object.fromEntries(r.map((v, i) => [names[i], jsonValue(v, columns[i].type)]))), null, 2);
}

const note = (text) => el('div', { class: 'sql-note', text });
const bar = (...children) => el('div', { class: 'sql-resultbar' }, ...children);

export function createResults() {
  const element = el('div', { class: 'sql-results', 'aria-live': 'polite' });
  const chart = createChart();
  let tab = 'results';
  let pane = null;
  const resultTab = el('button', { type: 'button', role: 'tab', class: 'sql-resulttab', 'aria-selected': 'true', text: 'Results', onClick: () => selectTab('results') });
  const chartTab = el('button', { type: 'button', role: 'tab', class: 'sql-resulttab', 'aria-selected': 'false', text: 'Chart', onClick: () => selectTab('chart') });
  const tabs = el('div', { class: 'sql-resulttabs', role: 'tablist', 'aria-label': 'Result view' }, resultTab, chartTab);
  const content = el('div', { class: 'sql-resultcontent' });
  element.append(tabs, content);
  let table = null;
  const show = (node) => { pane = node; content.replaceChildren(tab === 'chart' ? chart.element : node); };
  const selectTab = (next) => {
    tab = next;
    resultTab.setAttribute('aria-selected', String(tab === 'results'));
    chartTab.setAttribute('aria-selected', String(tab === 'chart'));
    show(pane);
  };
  const clear = () => { table?.destroy(); table = null; pane = null; chart.setData({ columns: [], rows: [] }); content.replaceChildren(); if (tab === 'chart') show(chart.element); };

  function idle() { clear(); show(note('Run a query to see its result here.')); }
  function running() { clear(); show(note('Running...')); }

  /// `failed` as the server sends it; `line` and `source` show where it went wrong.
  function error(failed, where) {
    clear();
    const lines = [`ERROR:  ${failed.sqlstate ? `${failed.sqlstate}: ` : ''}${failed.message}`];
    if (where) {
      lines.push(`LINE ${where.line}: ${where.source}`);
      if (where.column !== null) lines.push(`${' '.repeat(`LINE ${where.line}: `.length + where.column)}^`);
    }
    if (failed.detail) lines.push(`DETAIL:  ${failed.detail}`);
    if (failed.hint) lines.push(`HINT:  ${failed.hint}`);
    const text = lines.join('\n');
    show(el('div', { class: 'stack' },
      el('div', { class: 'sql-error', role: 'alert' }, el('pre', { class: 'mono', text }), button('Copy', () => copyText(text, 'Error copied'), { class: 'sm' })),
      note('Nothing was changed: the whole run was rolled back.')));
  }

  function grid(result, ms, limit) {
    const data = shape(result);
    const box = el('div', { class: 'sql-grid' });
    const count = `${data.rows.length} ${data.rows.length === 1 ? 'row' : 'rows'}`;
    const cut = result.cut === 'rows'
      ? (limit >= 10000 ? ' (stopped at 10,000 rows, also with "No limit")' : ` (Limited to only ${limit} rows)`)
      : result.cut === 'bytes' ? ' (cut at 8 MB; select fewer or shorter columns)' : '';
    const slug = 'query-result';
    const exportButton = button('Export', () => menu(exportButton, [
      { label: 'Download CSV', run: async () => {
        const safe = await exportCsvChoice();
        if (safe !== null) download(`${slug}.csv`, 'text/csv', toCsv(data, { safe }));
      } },
      { label: 'Download JSON', run: () => download(`${slug}.json`, 'application/json', toJson(data)) },
      { label: 'Copy as CSV', run: () => copyText(toCsv(data), 'Copied as CSV') },
      { label: 'Copy as JSON', run: () => copyText(toJson(data), 'Copied as JSON') }
    ]), { class: 'sm', 'aria-haspopup': 'menu' });
    const head = bar(el('span', { class: 'sql-count', text: `${count}${cut}` }), el('span', { class: 'muted', text: `${ms} ms` }), el('span', { class: 'spacer' }), data.columns.length ? exportButton : null);
    box.append(head);
    if (!data.columns.length) { box.append(note('Success. No rows returned')); return box; }
    if (data.columns.length === 1 && data.columns[0].name === 'QUERY PLAN') {
      box.append(el('pre', { class: 'sql-plantext mono', text: data.rows.map((r) => r[0]).join('\n') }));
      return box;
    }
    let shown = data.rows;
    let order = { name: '', dir: '' };
    const show = () => table.setData({ columns: data.columns, rows: shown, sort: order.name, dir: order.dir });
    table = createDataTable({
      onSort(name, dir) {
        order = { name, dir };
        const i = data.columns.findIndex((c) => c.name === name);
        const numeric = i >= 0 && NUMBER.test(data.columns[i].type);
        shown = !dir ? data.rows : [...data.rows].sort((a, b) => {
          if (a[i] === null || b[i] === null) return (a[i] === null) - (b[i] === null);
          const d = numeric ? Number(a[i]) - Number(b[i]) : a[i].localeCompare(b[i]);
          return dir === 'asc' ? d : -d;
        });
        show();
      }
    });
    const open = (cell) => {
      const row = cell.closest('.data-row');
      const i = Number(cell.dataset.idx);
      if (!row || i < 0 || Number.isNaN(i)) return;
      const value = shown[Number(row.dataset.r)][i];
      let text = value === null ? 'NULL' : value;
      if (value !== null && /^json/.test(data.columns[i].type)) { try { text = JSON.stringify(JSON.parse(value), null, 2); } catch (_) { /* as it is */ } }
      dialog({ title: data.columns[i].name, body: el('pre', { class: 'sql-cell mono', tabindex: '0', text }), actions: [button('Copy value', () => copyText(value ?? '', 'Value copied'), { class: 'primary' })] });
    };
    table.element.addEventListener('dblclick', (e) => { const cell = e.target.closest('.data-cell'); if (cell) open(cell); });
    box.append(table.element);
    // The grid measures itself, so it gets its rows once it is on the page.
    requestAnimationFrame(show);
    return box;
  }

  /// One run's answer. With several statements the last one with columns is shown first.
  function results(answer) {
    const list = answer.results;
    let chosen = list.length - 1;
    for (let i = list.length - 1; i >= 0; i--) if (list[i].columns) { chosen = i; break; }
    const draw = () => {
      clear();
      const r = list[chosen];
      if (list.length > 1) {
        element.append(el('div', { class: 'sql-chips', role: 'group', 'aria-label': 'Statements' }, ...list.map((x, i) =>
          el('button', { type: 'button', class: 'sql-chip', 'aria-pressed': String(i === chosen), onClick: () => { chosen = i; draw(); } }, `${i + 1}. ${x.command}`))));
      }
      if (r.columns) {
        const shaped = shape(r);
        chart.setData(shaped);
        show(grid(r, answer.ms, answer.limit));
        return;
      }
      chart.setData({ columns: [], rows: [] });
      const changed = ['insert', 'update', 'delete', 'merge', 'with'].includes(r.command) ? ` ${r.affected} ${r.affected === 1 ? 'row' : 'rows'} affected.` : '';
      show(el('div', {}, bar(el('span', { class: 'muted', text: `${answer.ms} ms` })), note(`Success. No rows returned.${changed}`)));
    };
    draw();
  }

  function planNode(node, total) {
    const what = [node['Node Type'], node['Join Type'] && node['Node Type'] !== 'Seq Scan' ? `(${node['Join Type']})` : '', node['Relation Name'] ? `on ${node.Schema ? `${node.Schema}.` : ''}${node['Relation Name']}` : '', node['Index Name'] ? `using ${node['Index Name']}` : ''].filter(Boolean).join(' ');
    const facts = [`cost ${node['Startup Cost']}..${node['Total Cost']}`, `estimated ${node['Plan Rows']} rows`];
    if (node['Actual Total Time'] !== undefined) facts.push(`actual ${node['Actual Rows']} rows in ${node['Actual Total Time']} ms`, `${node['Actual Loops']} ${node['Actual Loops'] === 1 ? 'loop' : 'loops'}`);
    const share = total ? Math.round(100 * node['Total Cost'] / total) : 0;
    const details = ['Index Cond', 'Recheck Cond', 'Hash Cond', 'Merge Cond', 'Join Filter', 'Filter', 'Rows Removed by Filter', 'Sort Key', 'Group Key', 'Sort Method', 'Shared Hit Blocks', 'Shared Read Blocks']
      .filter((k) => node[k] !== undefined && node[k] !== 0)
      .map((k) => el('div', { class: 'plan-detail', text: `${k}: ${Array.isArray(node[k]) ? node[k].join(', ') : node[k]}` }));
    return el('li', {},
      el('div', { class: 'plan-node' }, el('div', { class: 'row' }, el('b', { text: what }), el('span', { class: 'badge', text: `${share}% of cost` })),
        el('div', { class: 'plan-facts muted', text: facts.join(' · ') }), ...details),
      node.Plans ? el('ul', {}, ...node.Plans.map((p) => planNode(p, total))) : null);
  }

  function plan(answer, analyzed) {
    clear();
    const top = answer.plan?.[0];
    if (!top) { show(note('PostgreSQL returned no plan.')); return; }
    const raw = JSON.stringify(answer.plan, null, 2);
    const tree = el('ul', { class: 'plan-tree' }, planNode(top.Plan, top.Plan['Total Cost']));
    const code = el('pre', { class: 'sql-plantext mono', hidden: true, text: raw });
    const toggle = button('Show JSON', () => {
      code.hidden = !code.hidden;
      tree.hidden = !tree.hidden;
      toggle.textContent = code.hidden ? 'Show JSON' : 'Show plan';
    }, { class: 'sm' });
    const times = analyzed ? `planning ${top['Planning Time']} ms · execution ${top['Execution Time']} ms · changes were rolled back` : 'estimates only, the statement was not run';
    show(el('div', { class: 'sql-grid' }, bar(el('span', { class: 'sql-count', text: 'Query plan' }), el('span', { class: 'muted', text: times }), el('span', { class: 'spacer' }), toggle), el('div', { class: 'sql-planbox' }, tree, code)));
  }

  idle();
  return { element, idle, running, error, results, plan, destroy: clear };
}
