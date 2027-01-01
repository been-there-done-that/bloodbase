// What the Database pages share: the page shape (title, filters, table card, pager) with its
// loading, empty and error states, and the small form parts.
import { api, qs } from '../../api.js';
import { el, button, iconButton, menu, select, textInput, toast, emptyState, skeleton } from '../../ui.js';

export const failure = (err) => toast(err.message || 'The request failed.', 'error', 9000);
export const PAGE_ROWS = 100;

/// A button that opens a menu of actions for one row.
export function actions(label, items) {
  const more = iconButton('dots', `Actions for ${label}`, () => menu(more, items()));
  return more;
}

/// An on/off switch. `run(on)` may be async; the switch goes back when it throws or returns false.
export function toggle(label, on, run, props = {}) {
  const input = el('input', { type: 'checkbox', role: 'switch', class: 'db-switch', 'aria-label': label, ...props });
  input.checked = on;
  input.addEventListener('change', async () => {
    const wanted = input.checked;
    input.disabled = true;
    try { if (await run(wanted) === false) input.checked = !wanted; }
    catch (err) { input.checked = !wanted; failure(err); }
    input.disabled = false;
    input.focus();
  });
  return input;
}

export function check(label, value, hint) {
  const input = el('input', { type: 'checkbox' });
  input.checked = !!value;
  return { input, node: el('label', { class: 'check' }, input, el('span', {}, el('span', { text: label }), hint ? el('span', { class: 'field-hint', text: hint }) : null)) };
}

/// A cell of a name with a line of explanation under it.
export const named = (name, note, onClick) => el('div', { class: 'db-name' },
  onClick ? el('button', { type: 'button', class: 'db-link', text: name, onClick }) : el('span', { text: name }),
  note ? el('span', { class: 'field-hint', text: note }) : null);

/// A page listing things. `options`: { title, sub, endpoint, schema, placeholder, noun, columns,
/// row(item, data), empty: [title, text], tools(data), params(), local: { rows(data), match(item, q) } }.
/// Without `local` the server searches and pages: it answers { rows, total }.
export function listPage(ctx, o) {
  let alive = true;
  let data = null;
  let seq = 0;
  let timer = 0;
  let schema = ctx.query.get('schema') || 'public';
  let page = Math.max(0, parseInt(ctx.query.get('page'), 10) || 0);
  const search = textInput({ type: 'search', placeholder: o.placeholder, 'aria-label': o.placeholder, value: ctx.query.get('q') || '' });
  const schemaSelect = o.schema ? select([schema], { label: 'schema', 'aria-label': 'Schema' }) : null;
  const tools = el('div', { class: 'row db-tools-end' });
  const notes = el('div', { class: 'stack' });
  const body = el('div', { class: 'db-card' });
  const foot = el('div', { class: 'row between db-foot' });
  const root = el('div', { class: 'page db-page' },
    el('div', { class: 'page-head' },
      el('div', {}, el('h1', { class: 'page-title', text: o.title }), o.sub ? el('p', { class: 'page-sub', text: o.sub }) : null),
      el('a', { class: 'btn', href: 'https://supabase.com/docs', target: '_blank', rel: 'noopener', text: 'Docs' })),
    o.head || null,
    el('div', { class: 'row db-tools' }, schemaSelect, o.placeholder ? search : null, ...(o.filters || []), tools),
    notes, body);
  ctx.main.append(root);

  const address = () => {
    const q = { ...(o.params?.() || {}) };
    if (o.schema) q.schema = schema;
    if (search.value) q.q = search.value;
    if (page) q.page = page;
    return q;
  };
  const remember = () => ctx.replace(o.path, address());

  async function load() {
    const mine = ++seq;
    if (!data) body.replaceChildren(skeleton(6));
    try {
      const found = await api(`${o.endpoint}${qs(o.local ? { ...(o.params?.() || {}), ...(o.schema ? { schema } : {}) } : address())}`);
      if (!alive || mine !== seq) return;
      data = found;
      if (schemaSelect) {
        if (!found.schemas.includes(schema) && found.schemas.length) { schema = found.schemas[0]; data = null; remember(); load(); return; }
        schemaSelect.setOptions(found.schemas.map((s) => ({ value: s, label: s })));
        schemaSelect.value = schema;
      }
      draw();
    } catch (err) {
      if (!alive || mine !== seq) return;
      data = null;
      foot.replaceChildren();
      body.replaceChildren(emptyState(`${o.title} could not be loaded`, err.message, button('Try again', load)));
    }
  }

  function draw() {
    if (!data) return;
    tools.replaceChildren(...(o.tools?.(data) || []));
    notes.replaceChildren(...(o.notes?.(data) || []));
    let rows, total;
    if (o.local) {
      const want = search.value.trim().toLowerCase();
      const found = o.local.rows(data).filter((item) => (!want || o.local.match(item, want)) && (!o.filterLocal || o.filterLocal(item)));
      total = found.length;
      page = Math.min(page, Math.max(0, Math.ceil(total / PAGE_ROWS) - 1));
      rows = found.slice(page * PAGE_ROWS, (page + 1) * PAGE_ROWS);
    } else {
      rows = data.rows;
      total = data.total;
    }
    if (!rows.length) {
      const none = search.value ? ['Nothing matches', `Nothing here has "${search.value}" in its name.`] : page ? ['Nothing on this page', 'Go back a page.'] : typeof o.empty === 'function' ? o.empty(data) : o.empty;
      body.replaceChildren(emptyState(none[0], none[1], ...(search.value || page ? [button('Show the first page', () => { search.value = ''; page = 0; remember(); load(); })] : o.emptyActions?.(data) || [])));
    } else {
      body.replaceChildren(el('table', { class: 'db-table' },
        el('thead', {}, el('tr', {}, ...o.columns.map((c) => el('th', { scope: 'col', text: c.label, 'aria-label': c.label || 'Actions', class: c.class })))),
        el('tbody', {}, ...rows.flatMap((item, at) => {
          const group = o.rowGroup?.(item, data, at, rows)
          const line = el('tr', {}, ...o.row(item, data).map((cell, i) =>
            el('td', { class: o.columns[i].class, 'data-label': o.columns[i].label }, cell)))
          return group ? [group, line] : [line]
        }))), foot);
    }
    const first = page * PAGE_ROWS;
    foot.replaceChildren(...(total ? [el('span', { class: 'muted', text: total > PAGE_ROWS ? `${first + 1} to ${Math.min(total, first + PAGE_ROWS)} of ${total} ${o.noun}` : `${total} ${total === 1 ? o.noun.replace(/xes$/, 'x').replace(/s$/, '') : o.noun}` })] : []),
      total > PAGE_ROWS ? el('div', { class: 'row' },
        button('Previous', () => turn(-1), { class: 'sm', disabled: page === 0 ? true : null }),
        button('Next', () => turn(1), { class: 'sm', disabled: first + PAGE_ROWS >= total ? true : null })) : el('span'));
  }
  function turn(by) { page += by; remember(); if (o.local) draw(); else load(); }

  search.addEventListener('input', () => {
    page = 0;
    remember();
    if (o.local) { draw(); return; }
    clearTimeout(timer);
    timer = setTimeout(load, 200);
  });
  schemaSelect?.addEventListener('change', () => { schema = schemaSelect.value; page = 0; data = null; remember(); load(); });
  load();

  return {
    root,
    draw: () => { if (data) draw(); },
    reload: load,
    get schema() { return schema; },
    get data() { return data; },
    /// The address changed while the page stays.
    update(next) {
      schema = next.query.get('schema') || 'public';
      search.value = next.query.get('q') || '';
      page = Math.max(0, parseInt(next.query.get('page'), 10) || 0);
      load();
    },
    destroy() { alive = false; clearTimeout(timer); }
  };
}
