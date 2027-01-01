// Delete, move, rename, new folder, download and addresses of files and folders.
import { svc, headers } from '../svc.js';
import { el, menu, sheet, confirmDialog, textInput, field, toast, copyText, select, dialog, button } from '../ui.js';
import { fileUrl, filesUnder, badName, PLACEHOLDER } from './file-common.js';

// The files behind a choice of entries: a folder stands for everything in it.
async function expand(bucket, entries) {
  const out = [];
  for (const e of entries) {
    if (e.folder) out.push(...(await filesUnder(bucket, e.path)));
    else out.push(e.path);
  }
  return out;
}

export async function removeEntries(bucket, entries, done) {
  const what = entries.length === 1 ? `"${entries[0].name}"` : `${entries.length} items`;
  const ok = await confirmDialog({ title: `Delete ${what}`, text: `Are you sure you want to delete ${what}${entries.some((e) => e.folder) ? ' and everything inside' : ''}? This cannot be undone.`, confirmLabel: 'Delete', danger: true });
  if (!ok) return;
  try {
    const names = await expand(bucket, entries);
    for (let i = 0; i < names.length; i += 1000) await svc('DELETE', `/api/storage/object/${encodeURIComponent(bucket)}`, { prefixes: names.slice(i, i + 1000) });
    toast(`Deleted ${names.length} file${names.length === 1 ? '' : 's'}`, 'ok');
  } catch (err) { toast(err.message, 'error', 9000); }
  done();
}

const move = (bucket, sourceKey, destinationKey) => svc('POST', '/api/storage/object/move', { bucketId: bucket, sourceKey, destinationKey });

// Moves each entry to `target(entry)`; a folder moves file by file.
async function relocate(bucket, entries, target, done) {
  let moved = 0;
  try {
    for (const e of entries) {
      const to = target(e);
      if (to === e.path) continue;
      if (!e.folder) { await move(bucket, e.path, to); moved++; continue; }
      if (`${to}/`.startsWith(`${e.path}/`)) throw new Error('A folder cannot be moved into itself.');
      for (const name of await filesUnder(bucket, e.path)) { await move(bucket, name, to + name.slice(e.path.length)); moved++; }
    }
    toast(`Moved ${moved} file${moved === 1 ? '' : 's'}`, 'ok');
  } catch (err) { toast(`${err.message}${moved ? ` (${moved} files were moved before this)` : ''}`, 'error', 9000); }
  done();
}

function ask({ title, label, value, saveLabel, hint, check, run }) {
  const input = textInput({ value, autocomplete: 'off' });
  const error = el('span', { class: 'field-error', role: 'alert' });
  const panel = sheet({
    title, width: 440, saveLabel, body: el('div', { class: 'stack' }, field(label, input, hint), error),
    onSave: async () => { error.textContent = check(input.value); if (error.textContent) return false; await run(input.value); return true; }
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.ctrlKey) { e.preventDefault(); panel.element.querySelector('.sheet-foot .primary').click(); } });
}

const parent = (path) => path.split('/').slice(0, -1).join('/');
const join = (a, b) => (a ? `${a}/${b}` : b);

export function renameEntry(bucket, entry, done) {
  ask({
    title: `Rename ${entry.folder ? 'folder' : 'file'}`, label: 'Name', value: entry.name, saveLabel: 'Rename',
    check: (v) => (v.includes('/') ? 'A name may not hold "/". Use Move for that.' : badName(v)),
    run: (v) => relocate(bucket, [entry], () => join(parent(entry.path), v), done)
  });
}

export function moveEntries(bucket, entries, done) {
  ask({
    title: `Move ${entries.length === 1 ? entries[0].name : `${entries.length} items`}`, label: 'To folder', value: parent(entries[0].path), saveLabel: 'Move',
    hint: 'A path inside this bucket. Leave empty for the top level.',
    check: (v) => (v.replace(/\/+$/, '') ? badName(v.replace(/\/+$/, '')) : ''),
    run: (v) => relocate(bucket, entries, (e) => join(v.replace(/\/+$/, ''), e.name), done)
  });
}

export function newFolder(bucket, folder, done) {
  ask({
    title: 'New folder', label: 'Folder name', value: '', saveLabel: 'Create folder',
    check: (v) => (v.includes('/') ? 'A folder name may not hold "/".' : badName(v)),
    run: async (v) => {
      // A folder is only the start of its files' names; an empty file keeps it in the list.
      const res = await fetch(fileUrl(bucket, `${join(folder, v)}/${PLACEHOLDER}`), { method: 'POST', credentials: 'same-origin', headers: headers({ 'Content-Type': 'text/plain' }), body: '' });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.message || 'The folder could not be made.');
      done(join(folder, v));
    }
  });
}

export function downloadEntry(bucket, entry) {
  const a = el('a', { href: `${fileUrl(bucket, entry.path)}?download=${encodeURIComponent(entry.name)}`, download: entry.name });
  document.body.append(a);
  a.click();
  a.remove();
}

export function copyAddress(anchor, meta, bucket, entry) {
  const base = `${meta.public_url.replace(/\/$/, '')}/storage/v1`;
  const path = `${encodeURIComponent(bucket.id)}/${entry.path.split('/').map(encodeURIComponent).join('/')}`;
  if (bucket.public) { copyText(`${base}/object/public/${path}`, 'Public URL copied'); return; }
  const signed = async (seconds) => {
    try {
      const got = await svc('POST', `/api/storage/object/sign/${path}`, { expiresIn: seconds });
      await copyText(base + got.signedURL, 'Signed URL copied');
    } catch (err) { toast(err.message, 'error'); }
  };
  menu(anchor, [{ heading: 'Signed URL, valid for' },
    { label: '1 hour', run: () => signed(3600) }, { label: '1 week', run: () => signed(604800) },
    { label: '1 month', run: () => signed(2592000) }, { label: '1 year', run: () => signed(31536000) },
    { label: 'Another time…', run: () => {
      const amount = textInput({ type: 'number', min: '1', value: '10' });
      const unit = select([{ value: '60', label: 'Minutes' }, { value: '3600', label: 'Hours' }, { value: '86400', label: 'Days' }], { 'aria-label': 'Unit' });
      const d = dialog({ title: 'Signed URL', body: el('div', { class: 'form-row' }, field('Valid for', amount), field('Unit', unit)),
        actions: [button('Cancel', () => d.close()), button('Copy URL', () => {
          const seconds = Math.floor(Number(amount.value) * Number(unit.value));
          if (!(seconds >= 1 && seconds <= 1e10)) return;
          d.close();
          signed(seconds);
        }, { class: 'primary' })] });
    } }]);
}
