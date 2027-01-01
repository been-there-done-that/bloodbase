// Storage > Files: the buckets, and inside one of them its file browser.
import { api, qs } from '../api.js';
import { svc } from '../svc.js';
import { el, button, iconButton, menu, emptyState, skeleton, textInput, select, toast, useStyle } from '../ui.js';
import { editBucket, emptyBucket, deleteBucket } from './buckets.js';
import { openFiles } from './files.js';
import { size } from './file-common.js';

const PER = 50;

export default {
  id: 'storage/files',
  css: '/assets/screens/storage.css',
  mount(ctx) {
    useStyle('/assets/screens/users.css');
    const root = el('div', { class: 'files-screen' });
    ctx.main.append(root);
    let view = null;
    const show = (next) => {
      const bucket = next.query.get('bucket') || '';
      const path = next.query.get('path') || '';
      if (view && view.bucket === bucket && bucket) { view.open(path); return; }
      view?.destroy();
      view = bucket ? openFiles(next, root, bucket, path) : openBuckets(next, root);
    };
    show(ctx);
    return { update: show, destroy() { view?.destroy(); } };
  }
};

function openBuckets(ctx, root) {
  let alive = true;
  let seq = 0;
  let page = 0;
  const search = textInput({ type: 'search', placeholder: 'Search for a bucket', 'aria-label': 'Search for a bucket' });
  const sort = select([{ value: 'name:asc', label: 'Name A to Z' }, { value: 'name:desc', label: 'Name Z to A' }, { value: 'created_at:desc', label: 'Newest first' }, { value: 'created_at:asc', label: 'Oldest first' }], { 'aria-label': 'Sort buckets' });
  const list = el('div', { class: 'users-table' });
  const foot = el('div', { class: 'row between users-foot' });
  const tabs = el('div', { class: 'storage-tabs', role: 'tablist', 'aria-label': 'Storage sections' },
    el('button', { type: 'button', role: 'tab', class: 'storage-tab', 'aria-selected': 'true', text: 'Buckets' }),
    el('button', { type: 'button', role: 'tab', class: 'storage-tab', 'aria-selected': 'false', text: 'Policies', onClick: () => ctx.go('storage/policies') }));
  root.replaceChildren(el('div', { class: 'page storage-page' },
    el('div', { class: 'page-head' },
      el('div', {}, el('h1', { class: 'page-title', text: 'Files' }),
        el('p', { class: 'page-sub', text: 'General file storage for most types of digital content' })),
      el('a', { class: 'btn', href: 'https://supabase.com/docs/guides/storage', target: '_blank', rel: 'noopener', text: 'Docs' })),
    tabs,
    el('div', { class: 'row users-tools' }, search, sort, el('span', { class: 'users-grow' }),
      button('New bucket', () => editBucket(null, load), { class: 'primary', icon: 'plus' })),
    list, foot));
  let timer = 0;
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { page = 0; load(); }, 250); });
  sort.addEventListener('change', () => { page = 0; load(); });

  async function load() {
    const mine = ++seq;
    const [sortColumn, sortOrder] = sort.value.split(':');
    if (!list.firstChild) list.replaceChildren(skeleton(6));
    try {
      const found = await api(`/api/storage/bucket${qs({ limit: PER + 1, offset: page * PER, sortColumn, sortOrder, search: search.value.trim() })}`);
      if (!alive || mine !== seq) return;
      if (!found.length && page > 0) { page--; load(); return; }
      draw(found.slice(0, PER), found.length > PER);
    } catch (err) {
      if (alive && mine === seq) { list.replaceChildren(emptyState('Buckets not loaded', err.message, button('Try again', load))); foot.replaceChildren(); }
    }
  }

  function draw(buckets, more) {
    foot.replaceChildren(el('span', {}), page || more ? el('div', { class: 'row' },
      button('Previous', () => { page--; load(); }, { class: 'sm', disabled: page ? null : true }),
      el('span', { class: 'muted', text: `Page ${page + 1}` }),
      button('Next', () => { page++; load(); }, { class: 'sm', disabled: more ? null : true })) : el('span', {}));
    if (!buckets.length) {
      list.replaceChildren(search.value.trim()
        ? emptyState('No buckets found', 'No bucket has this in its name.')
        : emptyState('Create a file bucket', 'Buckets hold your files; each one has its own access rules and limits.', button('New bucket', () => editBucket(null, load), { class: 'primary', icon: 'plus' })));
      return;
    }
    const rows = buckets.map((bucket) => {
      const open = () => ctx.go('storage/files', { bucket: bucket.id });
      const actions = iconButton('dots', `Actions for bucket ${bucket.name}`, (e) => {
        e.stopPropagation();
        menu(actions, [
          { label: 'Edit bucket', run: () => editBucket(bucket, load) },
          { label: 'Empty bucket', run: () => emptyBucket(bucket, load) },
          { label: 'Delete bucket', danger: true, run: () => deleteBucket(bucket, load) }
        ]);
      });
      return el('tr', { onClick: open },
        el('td', {}, el('button', { type: 'button', class: 'users-sort bucket-name', text: bucket.name, onClick: (e) => { e.stopPropagation(); open(); } }),
          bucket.public ? el('span', { class: 'badge warn', text: 'PUBLIC' }) : null),
        el('td', { text: bucket.file_size_limit ? size(bucket.file_size_limit) : 'Unset' }),
        el('td', { title: (bucket.allowed_mime_types || []).join(', '), text: bucket.allowed_mime_types?.length ? bucket.allowed_mime_types.join(', ') : 'Any' }),
        el('td', { text: new Date(bucket.created_at).toLocaleDateString('en-GB') }),
        el('td', { onClick: (e) => e.stopPropagation() }, actions));
    });
    list.replaceChildren(el('table', {}, el('thead', {}, el('tr', {}, ...['Name', 'File size limit', 'Allowed MIME types', 'Created', ''].map((t) => el('th', { text: t, 'aria-label': t || 'Actions' })))), el('tbody', {}, ...rows)));
  }

  load().catch((e) => toast(e.message, 'error'));
  return { bucket: '', open() {}, destroy() { alive = false; clearTimeout(timer); } };
}
