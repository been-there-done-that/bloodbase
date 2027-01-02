// Saving the Schema Visualizer as SVG or PNG, without a library. The whole drawing is exported,
// not just the visible part; every name is escaped and drawn as text.
import { download } from '../../ui.js';
import { BOX, bounds, curve, height } from './graph-layout.js';

const PAD = 24;
const TYPE_CHARS = 17; // what fits beside the column name in the 11 pixel monospace font
const MAX_PNG_SIDE = 8000;
const SANS = 'Inter, system-ui, "Helvetica Neue", "Segoe UI", sans-serif';
const MONO = 'ui-monospace, "Source Code Pro", Menlo, Consolas, monospace';

// XML 1.0 forbids most C0 controls; everything else is escaped, never parsed as markup.
const esc = (s) => String(s ?? '')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const num = (v) => Math.round(v * 100) / 100;

/// The computed colour of a theme variable, in a form SVG and Canvas both accept.
function cssColor(name) {
  const probe = document.createElement('span');
  probe.style.cssText = `position:fixed;left:-9999px;top:0;visibility:hidden;color:var(${name})`;
  document.body.append(probe);
  const value = getComputedStyle(probe).color || getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  probe.remove();
  return value || '#000000';
}

function rowY(node, column) {
  const i = node.columns.findIndex((c) => c.name === column);
  return BOX.head + Math.max(0, i) * BOX.row + BOX.row / 2;
}

/// `drawing` is the object returned by graph.snapshot().
export function graphSvg(schema, drawing) {
  const { nodes, edges, places } = drawing;
  const b = bounds(nodes, places);
  const width = Math.ceil(b.width + PAD * 2);
  const heightPx = Math.ceil(b.height + PAD * 2);
  const dx = PAD - b.left;
  const dy = PAD - b.top;
  const c = {
    ground: cssColor('--ground'), surface: cssColor('--surface'), ink: cssColor('--ink'),
    muted: cssColor('--muted'), faint: cssColor('--faint'), rule: cssColor('--rule'),
    ruleStrong: cssColor('--rule-strong'), hover: cssColor('--hover'), accent: cssColor('--accent')
  };
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${heightPx}" viewBox="0 0 ${width} ${heightPx}" role="img" aria-label="Schema diagram for ${esc(schema)}">`);
  out.push('<defs><pattern id="bb-dots" width="22" height="22" patternUnits="userSpaceOnUse">'
    + `<circle cx="1" cy="1" r="0.9" fill="${c.ruleStrong}"/></pattern></defs>`);
  out.push(`<rect width="${width}" height="${heightPx}" fill="${c.ground}"/>`);
  out.push(`<rect width="${width}" height="${heightPx}" fill="url(#bb-dots)"/>`);
  out.push(`<g transform="translate(${num(dx)} ${num(dy)})">`);

  const paths = [];
  for (const edge of edges) {
    const a = places.get(edge.from);
    const z = places.get(edge.to);
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!a || !z || !from || !to) continue;
    paths.push(`<path d="${curve(a, a.y + rowY(from, edge.fromColumn), z, z.y + rowY(to, edge.toColumn))}"/>`);
  }
  if (paths.length) out.push(`<g fill="none" stroke="${c.muted}" stroke-width="1.2">${paths.join('')}</g>`);

  const nameW = BOX.width - 10 - 38 - 120;
  for (const node of nodes) {
    const p = places.get(node.id);
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const x = num(p.x), y = num(p.y), h = num(height(node));
    out.push(`<g>`);
    out.push(`<rect x="${x}" y="${y}" width="${BOX.width}" height="${h}" rx="8" fill="${c.surface}" stroke="${c.ruleStrong}"${node.external ? ' stroke-dasharray="5 3"' : ''}/>`);
    out.push(`<path d="M ${x} ${num(y + BOX.head)} H ${num(x + BOX.width)}" stroke="${c.rule}"/>`);
    out.push(`<rect x="${num(x + 1)}" y="${num(y + 1)}" width="${BOX.width - 2}" height="${BOX.head - 1}" rx="7" fill="${c.hover}"/>`);
    out.push(`<svg x="${num(x + 10)}" y="${y}" width="${BOX.width - 20}" height="${BOX.head}" overflow="hidden">`
      + `<text x="0" y="${BOX.head / 2}" dominant-baseline="central" fill="${c.ink}" font-family="${esc(SANS)}" font-size="12" font-weight="600">${esc(node.title)}</text></svg>`);
    node.columns.forEach((col, i) => {
      const ry = num(y + BOX.head + i * BOX.row);
      const mark = col.pk ? 'PK' : col.unique ? 'UQ' : col.identity ? 'ID' : '';
      if (i) out.push(`<path d="M ${x} ${ry} H ${num(x + BOX.width)}" stroke="${c.rule}"/>`);
      if (mark) out.push(`<text x="${num(x + 10)}" y="${num(ry + BOX.row / 2)}" dominant-baseline="central" fill="${mark === 'UQ' ? c.muted : c.accent}" font-family="${esc(MONO)}" font-size="9">${mark}</text>`);
      const full = col.nullable ? `${col.type}?` : col.type;
      const type = full.length > TYPE_CHARS ? `${full.slice(0, TYPE_CHARS - 1)}…` : full;
      out.push(`<svg x="${num(x + 38)}" y="${ry}" width="${nameW}" height="${BOX.row}" overflow="hidden">`
        + `<text x="0" y="${BOX.row / 2}" dominant-baseline="central" fill="${c.ink}" font-family="${esc(SANS)}" font-size="12">${esc(col.name)}</text></svg>`);
      out.push(`<svg x="${num(x + BOX.width - 130)}" y="${ry}" width="120" height="${BOX.row}" overflow="hidden">`
        + `<text x="120" y="${BOX.row / 2}" dominant-baseline="central" text-anchor="end" fill="${c.faint}" font-family="${esc(MONO)}" font-size="11">${esc(type)}</text></svg>`);
    });
    out.push('</g>');
  }
  out.push('</g></svg>');
  return { svg: out.join(''), width, height: heightPx, background: c.ground };
}

function pngBlob(svg, width, height, background) {
  return new Promise((resolve, reject) => {
    // The dashboard's CSP allows data: images, not blob: images.
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, MAX_PNG_SIDE / width, MAX_PNG_SIDE / height);
        const cw = Math.max(1, Math.round(width * scale));
        const ch = Math.max(1, Math.round(height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Canvas is not available');
        ctx.fillStyle = background;
        ctx.fillRect(0, 0, cw, ch);
        ctx.drawImage(img, 0, 0, cw, ch);
        canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Could not encode PNG')), 'image/png');
      } catch (err) { reject(err); }
    };
    img.onerror = () => reject(new Error('Could not render the image'));
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  });
}

const fileName = (schema, ext) => `${(schema || 'schema').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')}.${ext}`;

/// Saves the whole diagram as `<schema>.svg` or `<schema>.png`; returns the file name.
export async function saveImage(schema, drawing, format) {
  const { svg, width, height, background } = graphSvg(schema, drawing);
  if (format === 'svg') {
    download(fileName(schema, 'svg'), 'image/svg+xml;charset=utf-8', svg);
    return fileName(schema, 'svg');
  }
  const blob = await pngBlob(svg, width, height, background);
  download(fileName(schema, 'png'), 'image/png', blob);
  return fileName(schema, 'png');
}
