// The drawing: boxes and lines on a surface that pans and zooms. Boxes are dragged by their header;
// everything also works with the keyboard. Text goes in with textContent.
import { el } from '../../ui.js';
import { BOX, curve, height, layout } from './graph-layout.js';

const SVG = 'http://www.w3.org/2000/svg';
const MIN_ZOOM = 0.08;
const MAX_ZOOM = 2;

/// `store` is the key under which moved positions are remembered.
export function createGraph({ nodes, edges, store, onOpen }) {
  const lines = document.createElementNS(SVG, 'svg');
  lines.setAttribute('class', 'graph-lines');
  lines.setAttribute('aria-hidden', 'true');
  const world = el('div', { class: 'graph-world' });
  world.append(lines);
  const surface = el('div', { class: 'graph-surface', tabindex: '0', role: 'application', 'aria-label': 'Diagram. Arrow keys move the view, plus and minus zoom, Tab reaches the tables.' }, world);
  const view = { x: 20, y: 20, zoom: 1 };
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(store)) || {}; } catch (_) { /* storage disabled */ }
  const auto = layout(nodes, edges);
  const places = new Map(nodes.map((n) => [n.id, Array.isArray(saved[n.id]) ? { x: +saved[n.id][0] || 0, y: +saved[n.id][1] || 0 } : { ...auto.get(n.id) }]));
  const boxes = new Map();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const paths = new Map(nodes.map((n) => [n.id, []]));

  const remember = () => {
    try { localStorage.setItem(store, JSON.stringify(Object.fromEntries([...places].map(([id, p]) => [id, [Math.round(p.x), Math.round(p.y)]])))); } catch (_) { /* storage disabled */ }
  };
  const apply = () => {
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
    surface.style.backgroundPosition = `${view.x}px ${view.y}px`;
    // Far out, fewer dots.
    const dots = 22 * view.zoom * (view.zoom < 0.5 ? 4 : 1);
    surface.style.backgroundSize = `${dots}px ${dots}px`;
  };
  const rowY = (node, column) => {
    const i = node.columns.findIndex((c) => c.name === column);
    return BOX.head + Math.max(0, i) * BOX.row + BOX.row / 2;
  };
  function draw(edge) {
    const a = places.get(edge.from);
    const b = places.get(edge.to);
    const ay = a.y + rowY(byId.get(edge.from), edge.fromColumn);
    const by = b.y + rowY(byId.get(edge.to), edge.toColumn);
    // Leave on the side that faces the other box; boxes above each other connect on the right.
    edge.path.setAttribute('d', curve(a, ay, b, by));
  }
  for (const edge of edges) {
    edge.path = document.createElementNS(SVG, 'path');
    lines.append(edge.path);
    paths.get(edge.from).push(edge);
    if (edge.to !== edge.from) paths.get(edge.to).push(edge);
    draw(edge);
  }

  const put = (id) => {
    const p = places.get(id);
    boxes.get(id).style.transform = `translate(${p.x}px, ${p.y}px)`;
  };
  const move = (id, x, y) => {
    places.set(id, { x, y });
    put(id);
    paths.get(id).forEach(draw);
  };
  const mark = (id, on) => paths.get(id).forEach((e) => e.path.classList.toggle('on', on));

  for (const node of nodes) {
    const head = el('div', { class: 'graph-head' },
      el('span', { class: 'truncate mono', text: node.title }),
      node.external ? null : el('button', { type: 'button', class: 'db-link graph-open', text: 'Open', 'aria-label': `Open ${node.title} in the Table Editor`, onClick: () => onOpen(node) }));
    const box = el('div', { class: `graph-box${node.external ? ' external' : ''}`, tabindex: '0', role: 'group', 'aria-label': `Table ${node.title}. Arrow keys move it.` }, head,
      ...node.columns.map((c) => el('div', { class: 'graph-col', title: `${c.name} ${c.type}` },
        el('span', { class: 'graph-marks' },
          c.pk ? el('span', { class: 'key-mark', text: 'PK', title: 'Primary key' }) : c.unique ? el('span', { class: 'key-mark uq', text: 'UQ', title: 'Unique' }) : c.identity ? el('span', { class: 'key-mark', text: 'ID', title: 'Identity' }) : null),
        el('span', { class: 'truncate', text: c.name }),
        el('span', { class: 'graph-type truncate', text: c.nullable ? `${c.type}?` : c.type }))));
    box.style.width = `${BOX.width}px`;
    box.style.height = `${height(node)}px`;
    boxes.set(node.id, box);
    put(node.id);
    world.append(box);
    box.addEventListener('pointerenter', () => mark(node.id, true));
    box.addEventListener('pointerleave', () => mark(node.id, false));
    box.addEventListener('focusin', () => mark(node.id, true));
    box.addEventListener('focusout', () => mark(node.id, false));
    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      e.preventDefault();
      e.stopPropagation();
      box.focus({ preventScroll: true });
      head.setPointerCapture(e.pointerId);
      const start = places.get(node.id);
      const from = { x: e.clientX, y: e.clientY };
      const drag = (ev) => move(node.id, start.x + (ev.clientX - from.x) / view.zoom, start.y + (ev.clientY - from.y) / view.zoom);
      const up = () => { head.removeEventListener('pointermove', drag); head.removeEventListener('pointerup', up); head.removeEventListener('pointercancel', up); remember(); };
      head.addEventListener('pointermove', drag);
      head.addEventListener('pointerup', up);
      head.addEventListener('pointercancel', up);
    });
    box.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 100 : 20;
      const by = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (!by || e.target !== box) return;
      e.preventDefault();
      e.stopPropagation();
      const p = places.get(node.id);
      move(node.id, p.x + by[0], p.y + by[1]);
      remember();
    });
    // A focused box off the screen is brought into view.
    box.addEventListener('focus', () => { if (box.matches(':focus-visible')) reveal(node.id); });
  }

  function zoomAt(factor, cx = surface.clientWidth / 2, cy = surface.clientHeight / 2) {
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, view.zoom * factor));
    view.x = cx - (cx - view.x) * (zoom / view.zoom);
    view.y = cy - (cy - view.y) * (zoom / view.zoom);
    view.zoom = zoom;
    apply();
  }
  function fit() {
    if (!nodes.length) return;
    const all = nodes.map((n) => ({ ...places.get(n.id), h: height(n) }));
    const left = Math.min(...all.map((p) => p.x));
    const top = Math.min(...all.map((p) => p.y));
    const w = Math.max(...all.map((p) => p.x + BOX.width)) - left;
    const h = Math.max(...all.map((p) => p.y + p.h)) - top;
    view.zoom = Math.min(1, Math.max(MIN_ZOOM, Math.min((surface.clientWidth - 40) / w, (surface.clientHeight - 40) / h)));
    view.x = (surface.clientWidth - w * view.zoom) / 2 - left * view.zoom;
    view.y = Math.max(20, (surface.clientHeight - h * view.zoom) / 2) - top * view.zoom;
    apply();
  }
  function reveal(id) {
    const p = places.get(id);
    const x = p.x * view.zoom + view.x;
    const y = p.y * view.zoom + view.y;
    if (x >= 0 && y >= 0 && x + BOX.width * view.zoom <= surface.clientWidth && y + BOX.head * view.zoom <= surface.clientHeight) return;
    view.x = surface.clientWidth / 2 - (p.x + BOX.width / 2) * view.zoom;
    view.y = 40 - p.y * view.zoom;
    apply();
  }

  // One finger or the mouse pans; two fingers also zoom.
  const pointers = new Map();
  const spread = () => { const [a, b] = [...pointers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  surface.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('.graph-box')) return;
    surface.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  });
  surface.addEventListener('pointermove', (e) => {
    const last = pointers.get(e.pointerId);
    if (!last) return;
    const before = pointers.size === 2 ? spread() : 0;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    view.x += (e.clientX - last.x) / pointers.size;
    view.y += (e.clientY - last.y) / pointers.size;
    if (before) {
      const r = surface.getBoundingClientRect();
      const [a, b] = [...pointers.values()];
      zoomAt(spread() / before, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
    } else apply();
  });
  for (const type of ['pointerup', 'pointercancel']) surface.addEventListener(type, (e) => pointers.delete(e.pointerId));
  surface.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = surface.getBoundingClientRect();
    zoomAt(Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });
  surface.addEventListener('keydown', (e) => {
    if (e.target !== surface) return;
    const by = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }[e.key];
    if (by) { view.x += by[0]; view.y += by[1]; apply(); }
    else if (e.key === '+' || e.key === '=') zoomAt(1.25);
    else if (e.key === '-') zoomAt(0.8);
    else if (e.key === '0') fit();
    else return;
    e.preventDefault();
  });
  // Focusing a box must not scroll the clipped surface; the view does the moving.
  surface.addEventListener('scroll', () => { surface.scrollTop = 0; surface.scrollLeft = 0; });
  apply();

  return {
    element: surface,
    /// The whole drawing and the current positions, for exports.
    snapshot() {
      return {
        nodes,
        edges: edges.map((e) => ({ from: e.from, fromColumn: e.fromColumn, to: e.to, toColumn: e.toColumn })),
        places: new Map([...places].map(([id, p]) => [id, { x: p.x, y: p.y }]))
      };
    },
    fit,
    zoom: (factor) => zoomAt(factor),
    find(id) {
      reveal(id);
      boxes.get(id)?.focus({ preventScroll: true });
    },
    /// Forget moved positions and place everything again.
    arrange() {
      for (const [id, p] of auto) move(id, p.x, p.y);
      try { localStorage.removeItem(store); } catch (_) { /* storage disabled */ }
      fit();
    }
  };
}
