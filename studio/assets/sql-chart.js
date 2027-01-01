// A small SVG chart for SQL results: bars or a line from chosen columns of the result.
// No library, no network; values are always text in SVG nodes.
import { el, button, select } from './ui.js';

const NUMERIC = /^(int2|int4|int8|float4|float8|numeric|oid|money)/;
const PALETTE = ['#8c1c2b', '#b8860b', '#2c5a39', '#3b6ea8', '#8250a8'];

const number = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
};
const niceMax = (v) => {
  if (!(v > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  return Math.ceil(v / p) * p;
};
const svgNode = (tag, attrs = {}, text) => {
  const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  if (text !== undefined) n.textContent = String(text);
  return n;
};

/// `data`: { columns: [{name,type,width}], rows: [[...]] } as `shape()` returns.
export function createChart() {
  const element = el('div', { class: 'sql-chart' });
  let data = null;
  let mode = 'bar';
  let axis = '';
  let series = [];

  const draw = () => {
    element.replaceChildren();
    if (!data || !data.columns.length || !data.rows.length) {
      element.append(el('div', { class: 'sql-note', text: 'Run a query that returns rows to draw a chart.' }));
      return;
    }
    const cols = data.columns;
    const numeric = cols.map((c, i) => ({ ...c, i })).filter((c) => NUMERIC.test(c.type) || data.rows.some((r) => number(r[c.i]) !== null));
    const labels = cols.map((c, i) => ({ ...c, i })).filter((c) => !numeric.some((n) => n.i === c.i));
    if (!numeric.length) {
      element.append(el('div', { class: 'sql-note', text: 'No numeric column to plot in this result.' }));
      return;
    }
    if (!axis || !cols.some((c) => c.name === axis)) axis = (labels[0] || cols[0]).name;
    if (!series.length) series = [numeric[0].name];
    const axisIndex = Math.max(0, cols.findIndex((c) => c.name === axis));
    const chosen = series.map((name) => numeric.find((c) => c.name === name)).filter(Boolean);
    if (!chosen.length) chosen.push(numeric[0]);
    const axisSelect = select([...labels, ...numeric.filter((c) => !labels.includes(c))].map((c) => ({ value: c.name, label: c.name })), { 'aria-label': 'Category column' });
    axisSelect.value = axis;
    axisSelect.addEventListener('change', () => { axis = axisSelect.value; draw(); });
    const seriesSelect = select(numeric.map((c) => ({ value: c.name, label: c.name })), { 'aria-label': 'Value column' });
    seriesSelect.value = chosen[0].name;
    seriesSelect.addEventListener('change', () => { series = [seriesSelect.value]; draw(); });
    const barBtn = button('Bar', () => { mode = 'bar'; draw(); }, { class: `sm${mode === 'bar' ? ' primary' : ''}`, 'aria-pressed': String(mode === 'bar') });
    const lineBtn = button('Line', () => { mode = 'line'; draw(); }, { class: `sm${mode === 'line' ? ' primary' : ''}`, 'aria-pressed': String(mode === 'line') });
    const bar = el('div', { class: 'sql-chart-tools' },
      el('span', { class: 'muted', text: 'Category' }), axisSelect,
      el('span', { class: 'muted', text: 'Value' }), seriesSelect,
      el('span', { class: 'spacer' }), barBtn, lineBtn);
    element.append(bar);

    const rows = data.rows.slice(0, 60);
    const key = chosen[0].i;
    const values = rows.map((r) => number(r[key]));
    const max = niceMax(Math.max(0, ...values.map((v) => v || 0)));
    const W = 720, H = 260, L = 54, R = 16, T = 16, B = 52;
    const innerW = W - L - R, innerH = H - T - B;
    const svg = svgNode('svg', { class: 'chart-svg sql-chart-svg', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${mode} chart of ${chosen[0].name}` });
    for (let i = 0; i <= 4; i++) {
      const y = T + innerH - (innerH * i) / 4;
      svg.append(svgNode('line', { x1: L, y1: y, x2: W - R, y2: y, class: 'chart-grid' }));
      svg.append(svgNode('text', { x: L - 8, y: y + 4, 'text-anchor': 'end', class: 'chart-label' }, String(Math.round((max * i) / 4))));
    }
    const step = innerW / Math.max(1, rows.length);
    const barW = Math.max(2, Math.min(36, step * 0.7));
    const pts = [];
    rows.forEach((r, i) => {
      const value = values[i] || 0;
      const h = max ? (value / max) * innerH : 0;
      const y = T + innerH - h;
      const x = L + i * step + (step - barW) / 2;
      if (mode === 'bar') {
        const rect = svgNode('rect', { x, y, width: barW, height: Math.max(0, h), class: 'chart-bar', fill: PALETTE[0] });
        rect.append(svgNode('title', {}, `${r[axisIndex] ?? i + 1}: ${r[key] ?? 'NULL'}`));
        svg.append(rect);
      } else pts.push([x + barW / 2, y]);
      if (rows.length <= 14 || i % Math.ceil(rows.length / 12) === 0) {
        const label = String(r[axisIndex] ?? i + 1);
        svg.append(svgNode('text', { x: L + i * step + step / 2, y: H - B + 16, 'text-anchor': 'middle', class: 'chart-label' }, label.length > 10 ? `${label.slice(0, 9)}…` : label));
      }
    });
    if (mode === 'line' && pts.length) {
      svg.append(svgNode('polyline', { points: pts.map((p) => p.join(',')).join(' '), fill: 'none', stroke: PALETTE[0], 'stroke-width': '2', class: 'chart-line' }));
      pts.forEach(([x, y]) => svg.append(svgNode('circle', { cx: x, cy: y, r: '3', fill: PALETTE[0], class: 'chart-dot' })));
    }
    svg.append(svgNode('text', { x: L, y: H - 8, class: 'chart-label' }, `${chosen[0].name} by ${axis} · ${rows.length} row${rows.length === 1 ? '' : 's'}${data.rows.length > rows.length ? ` (of ${data.rows.length})` : ''}`));
    element.append(el('div', { class: 'sql-chart-box' }, svg));
  };
  draw();
  return {
    element,
    setData(next) { data = next; axis = ''; series = []; draw(); }
  };
}
