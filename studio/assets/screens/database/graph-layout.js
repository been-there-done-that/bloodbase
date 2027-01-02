// Where the boxes of the Schema Visualizer go: related tables in layers from the referenced to the
// referring, unrelated tables in a grid below. No library.
export const BOX = { width: 260, head: 34, row: 24, gapX: 90, gapY: 28 };
export const height = (node) => BOX.head + Math.max(1, node.columns.length) * BOX.row + 6;

/// Full extent of the drawing: the union of every box's rectangle.
export function bounds(nodes, places) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const n of nodes) {
    const p = places.get(n.id);
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    left = Math.min(left, p.x);
    top = Math.min(top, p.y);
    right = Math.max(right, p.x + BOX.width);
    bottom = Math.max(bottom, p.y + height(n));
  }
  if (!Number.isFinite(left)) return { left: 0, top: 0, width: BOX.width, height: BOX.head + BOX.row };
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

/// The cubic Bézier joining two box positions at the given row centres.
export function curve(a, ay, b, by) {
  const left = b.x + BOX.width < a.x;
  const right = b.x > a.x + BOX.width;
  const ax = a.x + (left ? 0 : BOX.width);
  const bx = b.x + (right ? 0 : BOX.width);
  const bend = Math.max(40, Math.abs(bx - ax) / 2);
  return `M ${ax} ${ay} C ${ax + (left ? -bend : bend)} ${ay}, ${bx + (right ? -bend : bend)} ${by}, ${bx} ${by}`;
}

/// `nodes`: [{ id, columns }], `edges`: [{ from, to }] (from refers to to). Returns Map id -> {x, y}.
export function layout(nodes, edges) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const refs = new Map(nodes.map((n) => [n.id, []]));
  const near = new Map(nodes.map((n) => [n.id, []]));
  for (const e of edges) {
    if (e.from === e.to || !byId.has(e.from) || !byId.has(e.to)) continue;
    refs.get(e.from).push(e.to);
    near.get(e.from).push(e.to);
    near.get(e.to).push(e.from);
  }
  // Layer: one more than the deepest table referred to. A cycle is cut where it closes.
  const layer = new Map();
  const open = new Set();
  const depth = (id) => {
    if (layer.has(id)) return layer.get(id);
    open.add(id);
    let d = 0;
    for (const to of refs.get(id)) if (!open.has(to)) d = Math.max(d, depth(to) + 1);
    open.delete(id);
    layer.set(id, d);
    return d;
  };
  const linked = nodes.filter((n) => near.get(n.id).length);
  linked.forEach((n) => depth(n.id));
  const layers = [];
  for (const n of linked) (layers[layer.get(n.id)] ||= []).push(n);

  const at = new Map();
  const total = nodes.reduce((sum, n) => sum + height(n) + BOX.gapY, 0);
  const limit = Math.max(900, Math.sqrt(total * (BOX.width + BOX.gapX)) * 1.1);
  let x = 0;
  let bottom = 0;
  for (const list of layers) {
    if (!list) continue;
    // Near the tables it refers to, so that lines cross less.
    const middle = (n) => {
      const ys = near.get(n.id).filter((id) => at.has(id)).map((id) => at.get(id).y);
      return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : Infinity;
    };
    const keyed = list.map((n) => [middle(n), n]).sort((a, b) => (a[0] === b[0] ? a[1].id.localeCompare(b[1].id) : a[0] - b[0]));
    let y = 0;
    for (const [, n] of keyed) {
      if (y > 0 && y + height(n) > limit) { x += BOX.width + BOX.gapX; y = 0; }
      at.set(n.id, { x, y });
      y += height(n) + BOX.gapY;
      bottom = Math.max(bottom, y);
    }
    x += BOX.width + BOX.gapX;
  }

  const alone = nodes.filter((n) => !near.get(n.id).length);
  const width = Math.max(x - BOX.gapX, limit * 1.3);
  const columns = Math.max(1, Math.floor((width + BOX.gapX) / (BOX.width + BOX.gapX)));
  const fill = new Array(Math.min(columns, Math.max(1, alone.length))).fill(bottom ? bottom + BOX.gapY * 2 : 0);
  for (const n of alone) {
    let i = 0;
    for (let k = 1; k < fill.length; k++) if (fill[k] < fill[i]) i = k;
    at.set(n.id, { x: i * (BOX.width + BOX.gapX), y: fill[i] });
    fill[i] += height(n) + BOX.gapY;
  }
  return at;
}
