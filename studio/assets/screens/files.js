// The files of one bucket, as columns or as a list.
import { svc } from '../svc.js';
import { el, button, iconButton, icon, menu, emptyState, skeleton, textInput, select, toast } from '../ui.js';
import { listFolder, size, badName } from './file-common.js';
import { removeEntries, renameEntry, moveEntries, downloadEntry, newFolder, copyAddress } from './file-ops.js';
import { filePreview } from './file-preview.js';
import { createUploads, droppedFiles } from './file-upload.js';
import { editBucket } from './buckets.js';

const PER = 100;
const saved = () => { try { return localStorage.getItem('bb-files-view') === 'list' ? 'list' : 'columns'; } catch (_) { return 'columns'; } };

export function openFiles(ctx, root, name, startPath) {
  let alive = true;
  let seq = 0;
  let bucket = null;
  let folder = startPath;
  let view = saved();
  let page = 0;
  let file = null; // the previewed entry
  let columns = []; // { folder, entries, more, error }
  const chosen = new Map();
  const crumbs = el('nav', { class: 'row crumbs', 'aria-label': 'Folders' });
  const tools = el('div', { class: 'row users-tools' });
  const main = el('div', { class: 'files-main' });
  const side = el('div', { class: 'files-side' });
  const uploads = createUploads(() => { if (alive) load(); });
  const picker = el('input', { type: 'file', multiple: true, hidden: true, 'aria-label': 'Files to upload' });
  const folderPicker = el('input', { type: 'file', webkitdirectory: true, hidden: true, 'aria-label': 'Folder to upload' });
  for (const input of [picker, folderPicker]) input.addEventListener('change', () => {
    uploads.add(bucket, folder, [...input.files].map((f) => ({ file: f, path: f.webkitRelativePath || f.name })));
    input.value = '';
  });
  const search = textInput({ type: 'search', placeholder: 'Search in this folder', 'aria-label': 'Search in this folder', title: 'Finds names that start with this' });
  const sort = select([{ value: 'name:asc', label: 'Name A to Z' }, { value: 'name:desc', label: 'Name Z to A' }, { value: 'updated_at:desc', label: 'Last modified' }, { value: 'created_at:desc', label: 'Last added' }], { 'aria-label': 'Sort files' });
  let timer = 0;
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { page = 0; load(); }, 250); });
  sort.addEventListener('change', () => { page = 0; load(); });

  const drop = el('div', { class: 'files', onDragover: (e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); drop.classList.add('dropping'); } },
    onDragleave: (e) => { if (!drop.contains(e.relatedTarget)) drop.classList.remove('dropping'); },
    onDrop: async (e) => {
      e.preventDefault();
      drop.classList.remove('dropping');
      if (!bucket) return;
      try { uploads.add(bucket, folder, await droppedFiles(e.dataTransfer)); }
      catch (_) { toast('The dropped files could not be read.', 'error'); }
    } }, crumbs, tools, el('div', { class: 'files-body' }, main, side), uploads.element, picker, folderPicker);
  root.replaceChildren(drop);
  main.replaceChildren(skeleton(8));

  const go = (path) => ctx.go('storage/files', { bucket: name, path });
  const options = () => { const [column, order] = sort.value.split(':'); return { sort: column, order }; };

  function drawCrumbs() {
    const parts = folder ? folder.split('/') : [];
    const crumb = (label, run, current) => el('button', { type: 'button', class: 'crumb', text: label, 'aria-current': current ? 'page' : null, onClick: run });
    crumbs.replaceChildren(...[crumb('Buckets', () => ctx.go('storage/files')), el('span', { class: 'muted', text: '/' }),
      crumb(name, () => go(''), !parts.length),
      ...parts.flatMap((p, i) => [el('span', { class: 'muted', text: '/' }), crumb(p, () => go(parts.slice(0, i + 1).join('/')), i === parts.length - 1)]),
      bucket?.public ? el('span', { class: 'badge warn', text: 'PUBLIC' }) : null].filter(Boolean));
  }

  function drawTools() {
    if (chosen.size) {
      const entries = [...chosen.values()];
      tools.replaceChildren(el('b', { text: `${chosen.size} selected` }),
        button('Download', () => entries.filter((e) => !e.folder).forEach((e, i) => setTimeout(() => downloadEntry(name, e), i * 300)), { class: 'sm', disabled: entries.some((e) => !e.folder) ? null : true }),
        button('Move', () => moveEntries(name, entries, changed), { class: 'sm' }),
        button('Delete', () => removeEntries(name, entries, changed), { class: 'sm danger' }),
        iconButton('x', 'Clear the selection', () => { chosen.clear(); draw(); }));
      return;
    }
    const swap = (to) => () => { view = to; page = 0; try { localStorage.setItem('bb-files-view', to); } catch (_) { /* storage disabled */ } load(); };
    const upload = button('Upload', () => menu(upload, [{ label: 'Upload files', run: () => picker.click() }, { label: 'Upload a folder', run: () => folderPicker.click() }]), { class: 'primary' });
    tools.replaceChildren(
      el('div', { class: 'row nowrap', role: 'group', 'aria-label': 'View' },
        button('Columns', swap('columns'), { class: 'sm', 'aria-pressed': String(view === 'columns') }),
        button('List', swap('list'), { class: 'sm', 'aria-pressed': String(view === 'list') })),
      search, sort, el('span', { class: 'users-grow' }), button('Reload', () => load()),
      button('Edit bucket', () => bucket && editBucket(bucket, refreshBucket)),
      button('Policies', () => ctx.go('storage/policies')),
      button('New folder', () => newFolder(name, folder, () => load())), upload);
  }

  const changed = () => { chosen.clear(); file = null; load(); };

  async function refreshBucket() {
    bucket = await svc('GET', `/api/storage/bucket/${encodeURIComponent(name)}`);
    drawCrumbs();
  }

  async function load() {
    const mine = ++seq;
    chosen.clear();
    drawTools();
    drawCrumbs();
    const parts = folder ? folder.split('/') : [];
    const wanted = view === 'list' ? [folder] : ['', ...parts.map((_, i) => parts.slice(0, i + 1).join('/'))];
    const found = await Promise.all(wanted.map(async (path, i) => {
      const last = i === wanted.length - 1;
      try {
        const got = await listFolder(name, path, { limit: PER, offset: view === 'list' ? page * PER : 0, search: last ? search.value : '', ...options() });
        return { folder: path, ...got };
      } catch (err) { return { folder: path, entries: [], more: false, error: err.message }; }
    }));
    if (!alive || mine !== seq) return;
    columns = found;
    if (view === 'list' && page > 0 && !found[0].entries.length) { page--; load(); return; }
    if (file) file = columns.flatMap((c) => c.entries).find((e) => e.path === file.path) || null;
    draw();
  }

  async function loadMore(column) {
    try {
      const got = await listFolder(name, column.folder, { limit: PER, offset: column.offset = (column.offset || 0) + PER, search: column === columns[columns.length - 1] ? search.value : '', ...options() });
      column.entries.push(...got.entries);
      column.more = got.more;
      if (alive) draw();
    } catch (err) { toast(err.message, 'error'); }
  }

  const open = (entry) => {
    if (entry.folder) { file = null; go(entry.path); } else { file = entry; draw(); }
  };

  function actions(entry, anchor) {
    menu(anchor, entry.folder
      ? [{ label: 'Open', run: () => open(entry) }, { label: 'Rename', run: () => renameEntry(name, entry, changed) }, { label: 'Move', run: () => moveEntries(name, [entry], changed) }, { label: 'Delete', danger: true, run: () => removeEntries(name, [entry], changed) }]
      : [{ label: 'Preview', run: () => open(entry) }, { label: 'Download', run: () => downloadEntry(name, entry) }, { label: 'Copy URL', run: () => copyAddress(anchor, ctx.meta, bucket, entry) },
        { label: 'Rename', run: () => renameEntry(name, entry, changed) }, { label: 'Move', run: () => moveEntries(name, [entry], changed) }, { label: 'Delete', danger: true, run: () => removeEntries(name, [entry], changed) }]);
  }

  function parts(entry) {
    const box = el('input', { type: 'checkbox', 'aria-label': `Choose ${entry.name}`, checked: chosen.has(entry.path) ? true : null, onChange: () => { if (box.checked) chosen.set(entry.path, entry); else chosen.delete(entry.path); drawTools(); } });
    const label = el('button', { type: 'button', class: 'file-name', title: entry.name, onClick: () => open(entry),
      'aria-current': file?.path === entry.path || folder === entry.path || folder.startsWith(`${entry.path}/`) ? 'true' : null }, icon(entry.folder ? 'storage' : 'editor'), el('span', { class: 'truncate', text: entry.name }));
    const more = iconButton('dots', `Actions for ${entry.name}`, () => actions(entry, more));
    return { box, label, more };
  }

  const emptyText = (column) => column.error ? emptyState('Not loaded', column.error, button('Try again', load))
    : search.value && column === columns[columns.length - 1] ? emptyState('Nothing found', `No name in this folder starts with "${search.value}".`)
      : emptyState('This folder is empty', 'Drop files here or use Upload.');

  function draw() {
    drawTools();
    if (view === 'list') {
      const column = columns[0];
      const rows = column.entries.map((entry) => {
        const p = parts(entry);
        return el('tr', { onContextmenu: (e) => { e.preventDefault(); actions(entry, { x: e.clientX, y: e.clientY }); } },
          el('td', {}, p.box), el('td', {}, p.label), el('td', { text: entry.folder ? '-' : size(entry.size) }), el('td', { text: entry.folder ? 'Folder' : entry.type }),
          el('td', { text: entry.updated ? new Date(entry.updated).toLocaleString('en-GB') : '-' }), el('td', {}, p.more));
      });
      main.replaceChildren(el('div', { class: 'users-table' }, rows.length
        ? el('table', {}, el('thead', {}, el('tr', {}, ...['', 'Name', 'Size', 'Type', 'Last modified', ''].map((t, i) => el('th', { text: t, 'aria-label': t || (i ? 'Actions' : 'Choose') })))), el('tbody', {}, ...rows))
        : emptyText(column)),
      el('div', { class: 'row between users-foot' }, el('span', { class: 'muted', text: `${column.entries.length} shown` }), el('div', { class: 'row' },
        button('Previous', () => { page--; load(); }, { class: 'sm', disabled: page ? null : true }), el('span', { class: 'muted', text: `Page ${page + 1}` }),
        button('Next', () => { page++; load(); }, { class: 'sm', disabled: column.more ? null : true }))));
    } else {
      const old = [...main.querySelectorAll('.files-column')].map((c) => c.scrollTop);
      const strip = el('div', { class: 'files-columns' }, ...columns.map((column, i) => el('div', { class: 'files-column', dataset: { folder: column.folder } },
        ...(column.entries.length ? column.entries.map((entry) => {
          const p = parts(entry);
          return el('div', { class: 'file-row', onContextmenu: (e) => { e.preventDefault(); actions(entry, { x: e.clientX, y: e.clientY }); } }, p.box, p.label, p.more);
        }) : [emptyText(column)]),
        column.more ? button('Load more', () => loadMore(column), { class: 'sm' }) : null)));
      main.replaceChildren(strip);
      strip.querySelectorAll('.files-column').forEach((c, i) => { c.scrollTop = old[i] || 0; });
      strip.scrollLeft = strip.scrollWidth;
    }
    side.replaceChildren();
    if (file) side.append(filePreview({ ctx, bucket, entry: file, changed, close: () => { file = null; draw(); } }));
  }

  (async () => {
    try {
      await refreshBucket();
      if (alive) await load();
    } catch (err) {
      if (alive) main.replaceChildren(emptyState('Bucket not loaded', err.message, button('Back to buckets', () => ctx.go('storage/files'))));
    }
  })();

  return {
    bucket: name,
    open(path) {
      if (path && badName(path)) path = '';
      if (path === folder) return;
      folder = path;
      page = 0;
      file = null;
      search.value = '';
      if (bucket) load();
    },
    destroy() { alive = false; clearTimeout(timer); uploads.stop(); }
  };
}
