// The SQL Editor: saved queries at the side, tabs, the editor, and what a run answered.
import { api, post, qs } from '../api.js';
import { el, button, iconButton, icon, menu, popover, dialog, confirmDialog, select, textInput, field, toast, emptyState, skeleton, copyText } from '../ui.js';
import { createEditor } from '../sql-editor.js';
import { createResults } from '../sql-results.js';
import { destructive } from '../sql-lex.js';
import { tryFormat } from '../sql-format.js';
import { TEMPLATES, EXAMPLES } from '../sql-templates.js';
import { openRunningQueries } from './running-queries.js';

const TABS_KEY = 'bb-sql-tabs';
const LIMIT_KEY = 'bb-sql-limit';
const HEIGHT_KEY = 'bb-sql-height';
const UNTITLED = 'Untitled query';

const store = {
  read(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch (_) { return fallback; } },
  write(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) { /* full or disabled */ } }
};
const runId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
/// The server counts characters; the browser counts UTF-16 units.
const units = (text, chars) => Array.from(text).slice(0, chars).join('').length;
const failure = (err) => toast(err.message || 'The request failed.', 'error', 8000);
/// Name an untitled saved query after its first words, or number it when no text is there yet.
function suggestedName(text, snippets) {
  const words = text.replace(/--[^\n]*/g, '').trim().split(/\s+/).slice(0, 5).join(' ');
  if (!words) return `${UNTITLED} ${(snippets || []).filter((s) => s.name.startsWith(UNTITLED)).length + 1}`;
  const base = words.length > 60 ? `${words.slice(0, 57)}...` : words;
  const used = new Set((snippets || []).map((s) => s.name));
  let name = base, n = 2;
  while (used.has(name)) name = `${base} (${n++})`;
  return name;
}

export default {
  id: 'sql',
  side: true,
  css: '/assets/screens/sql.css',
  mount(ctx) {
    let alive = true;
    let snippets = null;
    let filter = '';
    let role = { kind: 'postgres', id: '', label: 'postgres' };
    let limit = store.read(LIMIT_KEY, 100);
    let tabs = [];
    let active = null;
    let view = 'editor';
    let serial = 0;
    const closedFolders = new Set();

    // ---- layout ----------------------------------------------------------
    const tabBar = el('div', { class: 'sql-tabs', role: 'tablist', 'aria-label': 'Open queries' });
    const body = el('div', { class: 'sql-body' });
    const root = el('div', { class: 'sql-screen' }, el('h1', { class: 'sr-only', text: 'SQL Editor' }), tabBar, body);
    ctx.main.append(root);

    const status = el('span', { class: 'sql-status muted', role: 'status' });
    const roleButton = button('', () => chooseRole(), { class: 'sm', 'aria-haspopup': 'dialog' });
    const limitSelect = select([
      { value: '100', label: 'Limit 100 rows' }, { value: '500', label: 'Limit 500 rows' },
      { value: '1000', label: 'Limit 1,000 rows' }, { value: '0', label: 'No limit' }
    ], { class: 'select sm', 'aria-label': 'Row limit' });
    limitSelect.value = String(limit);
    limitSelect.addEventListener('change', () => { limit = Number(limitSelect.value); store.write(LIMIT_KEY, limit); });
    const formatButton = button('Format', () => format(), { class: 'sm', title: 'Format SQL (Ctrl+Shift+F)', 'aria-keyshortcuts': 'Control+Shift+F' });
    const explainButton = button('Explain', () => menu(explainButton, [
      { label: 'Explain (plan only)', run: () => explain(false) },
      { label: 'Explain analyze (runs, then rolls back)', run: () => explain(true) }
    ]), { class: 'sm', 'aria-haspopup': 'menu' });
    const runButton = button('Run', () => run(), { class: 'primary sm sql-run', title: 'Run all, or the selection (Ctrl+Enter)' });
    const cancelButton = button('Cancel', () => cancel(), { class: 'danger sm' });
    const more = iconButton('dots', 'More actions', () => menu(more, [
      { label: 'Favorite', disabled: !active?.id, checked: !!snippetOf(active)?.favorite, run: () => setFavorite(active.id, !snippetOf(active)?.favorite) },
      { label: 'Rename query', disabled: !active?.id, run: () => rename(snippetOf(active)) },
      { label: 'Copy query', run: () => copyText(active.editor.value, 'Query copied') },
      { label: 'History', run: () => ctx.go('sql/history') },
      { label: 'Templates', run: () => ctx.go('sql/templates') }
    ]));
    const toolbar = el('div', { class: 'sql-toolbar' }, status, el('span', { class: 'spacer' }), more, roleButton, limitSelect, formatButton, explainButton, cancelButton, runButton);
    const editorPane = el('div', { class: 'sql-editorpane' });
    const splitter = el('div', { class: 'sql-splitter', role: 'separator', tabindex: '0', 'aria-orientation': 'horizontal', 'aria-label': 'Resize the editor' });
    const resultPane = el('div', { class: 'sql-resultpane' });
    const editorView = el('div', { class: 'sql-view' }, toolbar, editorPane, splitter, resultPane);

    // ---- splitter --------------------------------------------------------
    function setHeight(px) {
      const max = Math.max(160, root.clientHeight - 220);
      const height = Math.max(100, Math.min(max, px));
      editorPane.style.height = `${height}px`;
      splitter.setAttribute('aria-valuenow', String(Math.round(height)));
      store.write(HEIGHT_KEY, height);
    }
    editorPane.style.height = `${store.read(HEIGHT_KEY, 300)}px`;
    splitter.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      splitter.setPointerCapture(e.pointerId);
      const y = e.clientY;
      const h = editorPane.offsetHeight;
      const move = (ev) => setHeight(h + ev.clientY - y);
      const up = () => { splitter.removeEventListener('pointermove', move); splitter.removeEventListener('pointerup', up); };
      splitter.addEventListener('pointermove', move);
      splitter.addEventListener('pointerup', up);
    });
    splitter.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowDown' ? 24 : e.key === 'ArrowUp' ? -24 : 0;
      if (d) { e.preventDefault(); setHeight(editorPane.offsetHeight + d); }
    });

    // ---- tabs ------------------------------------------------------------
    function persist() {
      store.write(TABS_KEY, {
        active: tabs.indexOf(active),
        tabs: tabs.map((t) => t.id ? { id: t.id, name: t.name } : { id: '', name: t.name, draft: t.editor.value.slice(0, 200000) })
      });
    }

    function newTab({ id = '', name = UNTITLED, text = '', loaded = true } = {}) {
      const tab = { key: ++serial, id, name, loaded, timer: 0, saving: Promise.resolve(), running: '' };
      tab.results = createResults();
      tab.editor = createEditor({ onChange: () => changed(tab), onRun: () => run(), onFormat: () => format() });
      tab.editor.value = text;
      if (!loaded) tab.editor.input.readOnly = true;
      tabs.push(tab);
      return tab;
    }

    function drawTabs() {
      tabBar.replaceChildren();
      for (const tab of tabs) {
        const on = view === 'editor' && tab === active;
        const label = el('button', { type: 'button', role: 'tab', class: 'sql-tabname', 'aria-selected': String(on), title: tab.name, onClick: () => show(tab) }, icon('sql'), el('span', { class: 'truncate', text: tab.name }));
        tabBar.append(el('div', { class: `sql-tab${on ? ' on' : ''}` }, label, iconButton('x', `Close ${tab.name}`, () => closeTab(tab), { class: 'sql-tabclose' })));
      }
      for (const [path, name] of [['templates', 'Templates'], ['examples', 'Examples'], ['history', 'History']]) {
        if (view !== path) continue;
        tabBar.append(el('div', { class: 'sql-tab on' }, el('button', { type: 'button', role: 'tab', class: 'sql-tabname', 'aria-selected': 'true' }, el('span', { text: name })),
          iconButton('x', `Close ${name}`, () => show(active), { class: 'sql-tabclose' })));
      }
      tabBar.append(iconButton('plus', 'New query', () => ctx.go('sql/new'), { class: 'sql-tabadd' }));
    }

    async function closeTab(tab) {
      if (tab.running) { toast('Cancel the running query first.', 'error'); return; }
      flush(tab);
      const i = tabs.indexOf(tab);
      tabs.splice(i, 1);
      tab.results.destroy();
      if (!tabs.length) newTab();
      if (tab === active) show(tabs[Math.min(i, tabs.length - 1)]); else { drawTabs(); persist(); }
    }

    function show(tab) {
      active = tab;
      view = 'editor';
      editorPane.replaceChildren(tab.editor.element);
      resultPane.replaceChildren(tab.results.element);
      body.replaceChildren(editorView);
      ctx.replace(tab.id ? `sql/${tab.id}` : 'sql');
      drawTabs();
      drawSide();
      drawRunState();
      status.textContent = 'Autosave enabled';
      persist();
      // Colours and line numbers are laid out once the editor is on the page.
      tab.editor.value = tab.editor.value;
      if (!tab.loaded) load(tab);
    }

    async function load(tab) {
      status.textContent = 'Loading...';
      try {
        const found = await api(`/api/sql/snippet${qs({ id: tab.id })}`);
        tab.loaded = true;
        tab.name = found.name;
        tab.editor.input.readOnly = false;
        tab.editor.value = found.body;
        if (tab === active) { status.textContent = 'Saved'; drawTabs(); }
      } catch (err) {
        if (!alive) return;
        failure(err);
        if (err.code === 'unknown_query') { tab.id = ''; tab.loaded = true; closeTab(tab); }
        else if (tab === active) status.textContent = 'Could not load this query';
      }
    }

    // ---- formatting ------------------------------------------------------
    function format() {
      const tab = active;
      if (!tab || !tab.loaded || tab.editor.input.readOnly) return;
      const before = tab.editor.value;
      const out = tryFormat(before);
      if (!out.ok) { toast(out.reason, 'error', 7000); return; }
      if (out.text === before) { status.textContent = 'Already formatted'; return; }
      tab.editor.replaceAll(out.text);
      status.textContent = 'Formatted';
    }

    // ---- saving ----------------------------------------------------------
    function changed(tab) {
      if (!tab.loaded) return;
      clearTimeout(tab.timer);
      if (tab === active) status.textContent = 'Saving...';
      tab.timer = setTimeout(() => flush(tab), 800);
      persist();
    }

    function flush(tab) {
      if (!tab.timer) return tab.saving;
      clearTimeout(tab.timer);
      tab.timer = 0;
      const text = tab.editor.value;
      tab.saving = tab.saving.then(async () => {
        if (!tab.id && !text.trim()) return;
        try {
          const saved = await post('/api/sql/save', tab.id ? { id: tab.id, body: text } : { name: tab.name === UNTITLED ? suggestedName(text, snippets) : tab.name, body: text });
          const first = !tab.id;
          tab.id = saved.id;
          if (!alive) return;
          if (tab === active && view === 'editor') {
            status.textContent = tab.timer ? 'Saving...' : 'Saved';
            if (first) ctx.replace(`sql/${tab.id}`);
          }
          persist();
          if (first) await refresh();
        } catch (err) {
          if (tab === active) status.textContent = 'Not saved';
          failure(err);
        }
      });
      return tab.saving;
    }

    // ---- running ---------------------------------------------------------
    function drawRunState() {
      const busy = !!active?.running;
      runButton.disabled = busy;
      explainButton.disabled = busy;
      cancelButton.hidden = !busy;
      runButton.textContent = busy ? 'Running...' : active?.editor.input.selectionStart !== active?.editor.input.selectionEnd ? 'Run selection' : 'Run';
      if (!busy) runButton.append(el('span', { class: 'kbd', text: 'Ctrl \u21b5' }));
    }
    const selectionMoved = () => { if (view === 'editor' && document.activeElement === active?.editor.input) drawRunState(); };
    document.addEventListener('selectionchange', selectionMoved);

    function drawRole() {
      roleButton.textContent = `Role ${role.label}`;
      roleButton.title = role.kind === 'postgres' ? 'Runs as the database administrator, bypassing row security' : 'Runs with row security, as this role';
    }

    function chooseRole() {
      const list = el('div', { class: 'role-users' });
      const search = textInput({ type: 'search', placeholder: 'Search users by email or id', 'aria-label': 'Search users' });
      const idInput = textInput({ placeholder: 'User id (UUID)', 'aria-label': 'User id' });
      const pick = (next) => { role = next; drawRole(); float.close(); };
      const option = (label, hint, checked, run) => el('button', { type: 'button', class: 'role-option', 'aria-pressed': String(checked), onClick: run },
        el('span', { text: label }), el('span', { class: 'field-hint', text: hint }));
      const useId = () => {
        const id = idInput.value.trim();
        if (!/^[0-9a-f-]{36}$/i.test(id)) { toast('A user id is a UUID.', 'error'); return; }
        pick({ kind: 'user', id, label: `user ${id.slice(0, 8)}` });
      };
      idInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') useId(); });
      const box = el('div', { class: 'role-box' },
        option('postgres', 'Administrator. Bypasses row security and can return all rows.', role.kind === 'postgres', () => pick({ kind: 'postgres', id: '', label: 'postgres' })),
        option('anon', 'Not signed in. Row security applies.', role.kind === 'anon', () => pick({ kind: 'anon', id: '', label: 'anon' })),
        el('div', { class: 'menu-heading', text: 'A signed-in user (authenticated)' }), search, list,
        el('div', { class: 'row nowrap' }, idInput, button('Use id', useId, { class: 'sm' })),
        role.kind === 'postgres' ? null : el('p', { class: 'field-hint', text: 'One run cannot change its role.' }));
      const float = popover(roleButton, box, { label: 'Role to run as' });
      let timer = 0;
      const find = async () => {
        try {
          const found = await api(`/api/editor/users${qs({ q: search.value })}`);
          list.replaceChildren(...(found.users.length ? found.users.map((u) => option(u.email || u.phone || u.id, u.id, role.id === u.id, () => pick({ kind: 'user', id: u.id, label: u.email || u.id.slice(0, 8) })))
            : [el('div', { class: 'field-hint', text: 'No users found.' })]));
        } catch (_) { list.replaceChildren(el('div', { class: 'field-hint', text: 'This database has no list of users. Give an id below.' })); }
      };
      search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(find, 250); });
      find();
      float.box.querySelector('.role-option')?.focus();
    }

    async function send(path, extra, done) {
      const tab = active;
      if (!tab || tab.running || !tab.loaded) return;
      const target = tab.editor.target();
      if (!target.text.trim()) { toast('Write a statement first.', 'error', 3000); return; }
      const id = runId();
      tab.running = id;
      drawRunState();
      tab.results.running();
      flush(tab);
      try {
        const answer = await post(path, { sql: target.text, limit, role: role.kind, user_id: role.id, run_id: id, ...extra });
        if (answer.failed) showError(tab, target, answer.failed); else done(tab, answer);
      } catch (err) {
        tab.results.error({ message: err.message }, null);
      } finally {
        tab.running = '';
        if (alive) drawRunState();
      }
    }

    function showError(tab, target, failed) {
      let where = null;
      const whole = tab.editor.value;
      // The text may have been edited while it ran; then no line is marked.
      const unchanged = whole.slice(target.offset, target.offset + target.text.length) === target.text;
      if (unchanged && (failed.position > 0 || failed.end > failed.start)) {
        const at = target.offset + units(target.text, failed.position > 0 ? failed.position - 1 : failed.start);
        const to = failed.position > 0 ? at : target.offset + units(target.text, failed.end);
        const lines = tab.editor.mark(at, to);
        const start = whole.lastIndexOf('\n', at - 1) + 1;
        const end = whole.indexOf('\n', at);
        where = { line: lines.from, source: whole.slice(start, end < 0 ? whole.length : end), column: failed.position > 0 ? at - start : null };
      }
      tab.results.error(failed, where);
    }

    async function run() {
      if (view !== 'editor' || !active || active.running) return;
      const found = destructive(active.editor.target().text);
      if (found.length) {
        const ok = await confirmDialog({
          title: 'Potential issue detected',
          text: `This query includes destructive operations (${found.join(', ')}). It may permanently change or remove data, tables, schemas or other objects. Run it only if you intend these changes.`,
          confirmLabel: 'Run query', danger: true
        });
        if (!ok) return;
      }
      await send('/api/sql/run', {}, (tab, answer) => tab.results.results(answer));
    }

    async function explain(analyze) {
      await send('/api/sql/explain', { analyze }, (tab, answer) => tab.results.plan(answer, analyze));
    }

    async function cancel() {
      if (!active?.running) return;
      try {
        const done = await post('/api/sql/cancel', { run_id: active.running });
        if (!done.cancelled) toast('The query had already finished or not yet started.', 'info', 3000);
      } catch (err) { failure(err); }
    }

    // ---- side list -------------------------------------------------------
    const snippetOf = (tab) => snippets?.find((s) => s.id === tab?.id);
    const list = el('div', { class: 'sql-list' });
    const search = textInput({ type: 'search', placeholder: 'Search queries...', 'aria-label': 'Search queries' });
    search.addEventListener('input', () => { filter = search.value.trim().toLowerCase(); drawSide(); });
    ctx.side.append(el('div', { class: 'sql-side' },
      el('div', { class: 'row nowrap sql-sidetop' }, search, iconButton('plus', 'Create a new query', () => { ctx.closeNav(); ctx.go('sql/new'); }, { class: 'sql-new' })),
      list,
      el('div', { class: 'sql-sidefoot' },
        el('a', { class: 'side-item', href: ctx.href('sql/history'), onClick: ctx.closeNav }, 'History'),
        button('View running queries', () => openRunningQueries(), { class: 'wide sql-running' }))));

    async function refresh() {
      try {
        const found = await api('/api/sql/snippets');
        snippets = found.snippets;
        for (const tab of tabs) { const s = snippetOf(tab); if (s) tab.name = s.name; }
        if (alive) { drawSide(); drawTabs(); }
      } catch (err) {
        if (alive) list.replaceChildren(emptyState('Queries not loaded', err.message, button('Try again', refresh, { class: 'sm' })));
      }
    }

    function snippetActions(s) {
      return [
        { label: 'Open in new tab', run: () => { ctx.closeNav(); ctx.go(`sql/${s.id}`); } },
        { label: 'Rename query', run: () => rename(s) },
        { label: s.favorite ? 'Remove from favorites' : 'Add to favorites', run: () => setFavorite(s.id, !s.favorite) },
        { label: 'Move query', run: () => move(s) },
        { label: 'Duplicate query', run: () => duplicate(s) },
        '-',
        { label: 'Delete query', danger: true, run: () => remove(s) }
      ];
    }

    function row(s) {
      const current = view === 'editor' && active?.id === s.id;
      const kebab = iconButton('dots', `More options for ${s.name}`, () => menu(kebab, snippetActions(s)), { class: 'sql-kebab' });
      return el('div', { class: `sql-item${current ? ' on' : ''}`, onContextmenu: (e) => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }, snippetActions(s)); } },
        el('a', { class: 'side-item', href: ctx.href(`sql/${s.id}`), 'aria-current': current ? 'page' : null, title: s.name, onClick: ctx.closeNav }, icon('sql'), el('span', { class: 'truncate', text: s.name })),
        kebab);
    }

    const groupButton = (title, open, onClick, cls = '') => el('button', {
      type: 'button', class: `side-item sql-group ${cls}`.trim(), 'aria-expanded': String(!!open), onClick
    }, icon(open ? 'down' : 'right'), el('span', { class: 'truncate', text: title }));
    const toggleGroup = (key) => { if (closedFolders.has(key)) closedFolders.delete(key); else closedFolders.add(key); drawSide(); };

    function drawSide() {
      if (!snippets) return;
      const seen = snippets.filter((s) => !filter || s.name.toLowerCase().includes(filter));
      const nodes = [];
      const privateOpen = !!filter || !closedFolders.has('PRIVATE');
      nodes.push(groupButton('PRIVATE', privateOpen, () => toggleGroup('PRIVATE')));
      if (privateOpen) {
        const favorites = seen.filter((s) => s.favorite);
        if (favorites.length) nodes.push(el('div', { class: 'side-group', text: 'Favorites' }), ...favorites.map(row));
        const folders = [...new Set(seen.map((s) => s.folder).filter(Boolean))].sort();
        for (const folder of folders) {
          const open = filter || !closedFolders.has(folder);
          nodes.push(groupButton(folder, open, () => toggleGroup(folder), 'sql-folder'));
          if (open) nodes.push(el('div', { class: 'sql-infolder' }, ...seen.filter((s) => s.folder === folder).map(row)));
        }
        nodes.push(...seen.filter((s) => !s.folder).map(row));
        if (!seen.length) nodes.push(el('p', { class: 'field-hint sql-none', text: filter ? 'No query has this name.' : 'No saved queries yet. What you type is saved here.' }));
      }
      const referenceOpen = !!filter || !closedFolders.has('REFERENCE');
      nodes.push(groupButton('REFERENCE', referenceOpen, () => toggleGroup('REFERENCE'), 'reference'));
      if (referenceOpen) {
        for (const [path, label] of [['templates', 'Templates'], ['examples', 'Examples']]) {
          if (filter && !label.toLowerCase().includes(filter)) continue;
          nodes.push(el('a', { class: 'side-item', href: ctx.href(`sql/${path}`), 'aria-current': view === path ? 'page' : null, onClick: ctx.closeNav }, icon('page'), el('span', { text: label })));
        }
      }
      list.replaceChildren(...nodes);
    }

    /// A small form in a dialog; `apply` gets the trimmed text.
    function ask(title, label, value, apply, suggestions = []) {
      const input = textInput({ value, maxlength: '100', list: suggestions.length ? 'sql-folders' : null });
      let box = null;
      const done = async () => { try { await apply(input.value.trim()); box.close(); } catch (err) { failure(err); } };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); done(); } });
      box = dialog({
        title,
        body: el('div', {}, field(label, input), suggestions.length ? el('datalist', { id: 'sql-folders' }, ...suggestions.map((v) => el('option', { value: v }))) : null),
        actions: [button('Cancel', () => box.close()), button(title, done, { class: 'primary' })]
      });
      input.focus();
      input.select();
    }

    const change = async (id, patch) => { await post('/api/sql/save', { id, ...patch }); await refresh(); };
    function rename(s) {
      if (!s) return;
      ask('Rename query', 'Name', s.name, async (name) => {
        if (!name) throw new Error('Give the query a name.');
        await change(s.id, { name });
      });
    }
    function move(s) {
      ask('Move query', 'Folder (empty for none)', s.folder, (folder) => change(s.id, { folder }), [...new Set(snippets.map((x) => x.folder).filter(Boolean))]);
    }
    const setFavorite = (id, favorite) => change(id, { favorite }).catch(failure);
    async function duplicate(s) {
      try {
        const found = await api(`/api/sql/snippet${qs({ id: s.id })}`);
        const saved = await post('/api/sql/save', { name: `${found.name} (copy)`, body: found.body, folder: found.folder });
        await refresh();
        ctx.go(`sql/${saved.id}`);
      } catch (err) { failure(err); }
    }
    async function remove(s) {
      const ok = await confirmDialog({ title: 'Delete query', text: `Delete the query "${s.name}"? This cannot be undone.`, confirmLabel: 'Delete', danger: true });
      if (!ok) return;
      try {
        await post('/api/sql/delete', { id: s.id });
        const tab = tabs.find((t) => t.id === s.id);
        if (tab) { clearTimeout(tab.timer); tab.timer = 0; tab.id = ''; await closeTab(tab); }
        await refresh();
      } catch (err) { failure(err); }
    }

    async function openAsNew(name, text) {
      const tab = newTab({ name, text });
      tab.timer = 1;
      show(tab);
      await flush(tab);
    }

    // ---- templates and history -------------------------------------------
    function templates() {
      view = 'templates';
      body.replaceChildren(el('div', { class: 'page sql-page' },
        el('h2', { class: 'page-title', text: 'Templates' }), el('p', { class: 'page-sub', text: 'Short statements to start from. Each opens in a new tab; nothing runs by itself.' }),
        el('div', { class: 'cards' }, ...TEMPLATES.map((t) => el('button', { type: 'button', class: 'card sql-template', onClick: () => openAsNew(t.name, t.sql) },
          el('span', { class: 'state-title', text: t.name }), el('span', { class: 'muted', text: t.about }))))));
      drawTabs();
      drawSide();
    }

    function examples() {
      view = 'examples';
      body.replaceChildren(el('div', { class: 'page sql-page' },
        el('h2', { class: 'page-title', text: 'Examples' }), el('p', { class: 'page-sub', text: 'Complete starting projects you can open and run.' }),
        el('div', { class: 'cards' }, ...EXAMPLES.map((t) => el('button', { type: 'button', class: 'card sql-template', onClick: () => openAsNew(t.name, t.sql) },
          el('span', { class: 'state-title', text: t.name }), el('span', { class: 'muted', text: t.about }))))));
      drawTabs();
      drawSide();
    }

    async function history() {
      view = 'history';
      const out = el('div', { class: 'stack' }, skeleton(4));
      const clear = button('Clear history', async () => {
        const ok = await confirmDialog({ title: 'Clear history', text: 'Delete the list of past runs? Saved queries stay.', confirmLabel: 'Clear', danger: true });
        if (!ok) return;
        try { await post('/api/sql/history/clear', {}); history(); } catch (err) { failure(err); }
      }, { class: 'sm' });
      body.replaceChildren(el('div', { class: 'page sql-page' }, el('div', { class: 'page-head' }, el('h2', { class: 'page-title', text: 'History' }), clear), out));
      drawTabs();
      drawSide();
      try {
        const found = await api('/api/sql/history');
        if (view !== 'history') return;
        clear.disabled = !found.history.length;
        out.replaceChildren(...(found.history.length ? found.history.map((h) => el('div', { class: 'card sql-past' },
          el('div', { class: 'row' }, el('span', { class: 'muted', text: new Date(h.ran_at).toLocaleString() }), el('span', { class: 'badge', text: h.role }),
            el('span', { class: 'muted', text: `${h.ms} ms` }), h.error ? el('span', { class: 'badge danger', text: 'failed' }) : null, el('span', { class: 'spacer' }),
            button('Open in new tab', () => openAsNew(UNTITLED, h.body), { class: 'sm' })),
          el('pre', { class: 'mono', text: h.body.length > 600 ? `${h.body.slice(0, 600)} ...` : h.body }),
          h.error ? el('div', { class: 'field-hint', text: h.error }) : null))
          : [emptyState('Nothing has run yet', 'Each run appears here, the newest first.')]));
      } catch (err) {
        out.replaceChildren(emptyState('History not loaded', err.message, button('Try again', history, { class: 'sm' })));
      }
    }

    // ---- the address -----------------------------------------------------
    function route(rest) {
      const [part] = rest;
      if (part === 'templates') { templates(); return; }
      if (part === 'examples') { examples(); return; }
      if (part === 'history') { history(); return; }
      if (part === 'new') {
        show(tabs.find((t) => !t.id && t.loaded && !t.editor.value.trim()) || newTab());
        active.editor.focus();
        return;
      }
      if (part) { show(tabs.find((t) => t.id === part) || newTab({ id: part, name: snippets?.find((s) => s.id === part)?.name || 'Query', loaded: false })); return; }
      show(active || tabs[0]);
    }

    const keys = (e) => {
      if (!e.defaultPrevented && (e.ctrlKey || e.metaKey) && e.key === 'Enter' && view === 'editor' && !document.querySelector('dialog[open]')) { e.preventDefault(); run(); }
    };
    window.addEventListener('keydown', keys);

    const kept = store.read(TABS_KEY, null);
    for (const t of (kept?.tabs || []).slice(0, 20)) newTab(t.id ? { id: t.id, name: t.name, loaded: false } : { name: t.name, text: t.draft || '' });
    if (!tabs.length) newTab();
    active = tabs[kept?.active] || tabs[0];
    drawRole();
    list.replaceChildren(skeleton(5));
    route(ctx.rest);
    refresh();

    return {
      update(next) { route(next.rest); },
      destroy() {
        for (const tab of tabs) { flush(tab); tab.results.destroy(); }
        alive = false;
        document.removeEventListener('selectionchange', selectionMoved);
        window.removeEventListener('keydown', keys);
      }
    };
  }
};
