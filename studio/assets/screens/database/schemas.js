// Database > Schema Visualizer: the tables of a schema as boxes, their foreign keys as lines.
import { api, qs } from '../../api.js';
import { el, button, select, emptyState, skeleton, useStyle, menu, copyText, toast } from '../../ui.js';
import { createGraph } from './graph.js';
import { saveImage } from './graph-export.js';

/// The boxes and lines of the server's answer; a table of another schema becomes a small box.
export function diagram(data, schema) {
  const nodes = data.tables.map((t) => ({ id: `${schema}.${t.name}`, title: t.name, table: t.name, columns: t.columns }));
  const known = new Map(nodes.map((n) => [n.id, n]));
  const edges = [];
  for (const t of data.tables) {
    for (const key of t.keys) {
      const to = `${key.schema}.${key.table}`;
      // A table left out because of the limit gets no line.
      if (!known.has(to) && key.schema === schema) continue;
      if (!known.has(to)) {
        const node = { id: to, title: to, external: true, columns: [] };
        known.set(to, node);
        nodes.push(node);
      }
      const other = known.get(to);
      if (other.external) for (const c of key.ref_columns) if (!other.columns.some((x) => x.name === c)) other.columns.push({ name: c, type: '', nullable: false });
      edges.push({ from: `${schema}.${t.name}`, fromColumn: key.columns[0], to, toColumn: key.ref_columns[0] });
    }
  }
  return { nodes, edges };
}

export default {
  id: 'database/schemas',
  css: '/assets/screens/database.css',
  mount(ctx) {
    useStyle('/assets/screens/editor.css');
    let alive = true;
    let seq = 0;
    let data = null;
    let graph = null;
    let schema = ctx.query.get('schema') || 'public';
    const schemaSelect = select([schema], { 'aria-label': 'Schema' });
    const find = select([''], { 'aria-label': 'Find table' });
    const exportBtn = button('Export', () => {
      const items = [
        { label: 'Copy as SQL', icon: 'sql', disabled: !data?.sql, run: () => copyText(data?.sql || '', 'SQL copied to clipboard') },
        { label: 'Save as SVG', icon: 'down', disabled: !graph, run: () => save('svg') },
        { label: 'Save as PNG', icon: 'down', disabled: !graph, run: () => save('png') }
      ];
      menu(exportBtn, items, { label: 'Export diagram' });
    }, { class: 'sm', 'aria-haspopup': 'menu' });
    const tools = [button('Zoom out', () => graph?.zoom(0.8), { class: 'sm' }), button('Zoom in', () => graph?.zoom(1.25), { class: 'sm' }),
      button('Fit', () => graph?.fit(), { class: 'sm' }), button('Auto layout', () => graph?.arrange(), { class: 'sm' }), exportBtn];
    const note = el('span', { class: 'field-hint', role: 'status' });
    const stage = el('div', { class: 'graph-stage' });
    ctx.main.append(el('div', { class: 'db-page graph-page' },
      el('div', { class: 'row graph-bar' }, el('h1', { class: 'sr-only', text: 'Schema Visualizer' }), schemaSelect, find, note, el('div', { class: 'row db-tools-end' }, ...tools)),
      stage,
      el('div', { class: 'row graph-legend field-hint' }, el('span', { text: 'PK primary key' }), el('span', { text: 'UQ unique' }), el('span', { text: 'ID identity' }), el('span', { text: 'type? can be null' }), el('span', { text: 'Drag a header to move a table' }))));

    async function save(format) {
      if (!graph) { toast('There is no diagram to save.', 'error'); return; }
      try {
        const name = await saveImage(schema, graph.snapshot(), format);
        toast(`Saved ${name}`, 'ok', 2500);
      } catch (err) {
        toast(`Could not save the image: ${err.message || 'unknown error'}`, 'error', 8000);
      }
    }

    async function load() {
      const mine = ++seq;
      graph = null;
      data = null;
      note.textContent = '';
      stage.replaceChildren(el('div', { class: 'graph-state' }, skeleton(6)));
      try {
        data = await api(`/api/database/graph${qs({ schema })}`);
        if (!alive || mine !== seq) return;
        if (!data.schemas.includes(schema) && data.schemas.length) { schema = data.schemas[0]; ctx.replace('database/schemas', { schema }); load(); return; }
        schemaSelect.replaceChildren(...data.schemas.map((s) => el('option', { value: s, text: `schema ${s}` })));
        schemaSelect.value = schema;
        const { nodes, edges } = diagram(data, schema);
        find.replaceChildren(el('option', { value: '', text: 'Find table…' }), ...nodes.filter((n) => !n.external).map((n) => el('option', { value: n.id, text: n.title })));
        if (!nodes.length) {
          stage.replaceChildren(el('div', { class: 'graph-state' }, emptyState('No tables in schema', `The schema ${schema} has no tables to draw.`, button('New table', () => ctx.go('editor', { new: '1' }), { class: 'primary', icon: 'plus' }))));
          return;
        }
        note.textContent = data.total > data.tables.length ? `Showing ${data.tables.length} of ${data.total} tables` : `${data.total} ${data.total === 1 ? 'table' : 'tables'}`;
        graph = createGraph({ nodes, edges, store: `bb-graph:${ctx.meta.database}:${schema}`,
          onOpen: (n) => ctx.go(`editor/${encodeURIComponent(schema)}/${encodeURIComponent(n.table)}`) });
        stage.replaceChildren(graph.element);
        graph.fit();
      } catch (err) {
        if (alive && mine === seq) stage.replaceChildren(el('div', { class: 'graph-state' }, emptyState('The schema could not be read', err.message, button('Try again', load))));
      }
    }
    schemaSelect.addEventListener('change', () => { schema = schemaSelect.value; ctx.replace('database/schemas', { schema }); load(); });
    find.addEventListener('change', () => { if (find.value) graph?.find(find.value); find.value = ''; });
    load();
    return {
      update(next) { schema = next.query.get('schema') || 'public'; load(); },
      destroy() { alive = false; }
    };
  }
};
