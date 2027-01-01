// Small SVG line charts for the Reports screen. Every value is drawn as text and geometry, never markup.
import { el } from '../ui.js';

const NS = 'http://www.w3.org/2000/svg';
const W = 640;
const H = 200;
const PAD = { left: 54, right: 14, top: 12, bottom: 26 };

function svg(tag, attrs = {}, text) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function timeLabel(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function niceMax(v) {
  if (!(v > 0)) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = 10 ** exp;
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * base) return m * base;
  return 10 * base;
}

/// Draws one responsive line chart. `series` holds `{ name, cls, points: [{ t, v }] }`.
export function chart({ title, series, unit = '', format = (v) => String(v), hint = '' }) {
  const card = el('section', { class: 'chart-card' });
  const head = el('div', { class: 'chart-head' },
    el('h3', { class: 'chart-title', text: title }),
    hint ? el('span', { class: 'field-hint', text: hint }) : null);
  if (series.length > 1) {
    head.append(el('div', { class: 'chart-legend' }, ...series.map((s) => el('span', { class: 'chart-key' },
      el('span', { class: `chart-swatch ${s.cls}` }), el('span', { text: s.name })))));
  }
  card.append(head);
  let total = 0;
  let maxV = 0;
  let minT = Infinity;
  let maxT = -Infinity;
  for (const s of series) {
    for (const p of s.points) {
      total++;
      if (p.v > maxV) maxV = p.v;
      if (p.t < minT) minT = p.t;
      if (p.t > maxT) maxT = p.t;
    }
  }
  if (!total) {
    card.append(el('div', { class: 'chart-empty', text: 'No numbers in this range yet.' }));
    return card;
  }
  const top = niceMax(maxV);
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const xOf = (t) => PAD.left + (maxT === minT ? plotW / 2 : ((t - minT) / (maxT - minT)) * plotW);
  const yOf = (v) => PAD.top + plotH - (Math.max(0, Math.min(top, v)) / top) * plotH;
  const root = svg('svg', {
    class: 'chart-svg', viewBox: `0 0 ${W} ${H}`, role: 'img',
    'aria-label': `${title}${unit ? ` in ${unit}` : ''}`
  });
  for (let i = 0; i <= 4; i++) {
    const value = top * (i / 4);
    const y = yOf(value);
    root.append(svg('line', { class: 'chart-grid', x1: PAD.left, x2: W - PAD.right, y1: y, y2: y }));
    root.append(svg('text', { class: 'chart-axis', x: PAD.left - 8, y: y + 4, 'text-anchor': 'end' }, format(value)));
  }
  for (let i = 0; i <= 3; i++) {
    const t = minT + ((maxT - minT) * i) / 3;
    const x = xOf(t);
    root.append(svg('text', { class: 'chart-axis', x, y: H - 7, 'text-anchor': i === 0 ? 'start' : i === 3 ? 'end' : 'middle' }, timeLabel(t)));
  }
  for (const s of series) {
    if (!s.points.length) continue;
    const coords = s.points.map((p) => `${xOf(p.t).toFixed(1)},${yOf(p.v).toFixed(1)}`);
    root.append(svg('polyline', { class: `chart-line ${s.cls}`, points: coords.join(' ') }));
  }
  card.append(root);
  return card;
}
