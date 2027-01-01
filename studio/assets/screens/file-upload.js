// Uploads, three at a time, each with its progress and a way to stop it. A file is handed to
// the browser's request as it is, so it is read from disk while it is sent, not held in memory.
// Files above 6 MB use TUS pieces through the dashboard's session and can be paused and resumed.
import { headers } from '../svc.js';
import { el, button, toast } from '../ui.js';
import { fileUrl, badName, size } from './file-common.js';
import { RESUMABLE_OVER, request, create, offsetOf, patch, terminate } from './file-tus.js';

const SHOWN = 40;

export function createUploads(done) {
  const items = [];
  let running = 0;
  const box = el('section', { class: 'uploads', hidden: true, 'aria-label': 'Uploads' });
  let drawn = 0;

  function draw() {
    cancelAnimationFrame(drawn);
    drawn = requestAnimationFrame(() => {
      box.hidden = !items.length;
      const left = items.filter((i) => i.state === 'waiting' || i.state === 'sending').length;
      const failed = items.filter((i) => i.state === 'failed').length;
      const rank = { sending: 0, failed: 1, waiting: 2, paused: 2, done: 3, cancelled: 4 };
      const shown = [...items].sort((a, b) => rank[a.state] - rank[b.state]).slice(0, SHOWN);
      box.replaceChildren(
        el('div', { class: 'row between' },
          el('b', { text: left ? `Uploading ${left} file${left === 1 ? '' : 's'}…` : failed ? `${failed} upload${failed === 1 ? '' : 's'} failed` : 'Uploads finished' }),
          left ? button('Cancel all', cancelAll, { class: 'sm' }) : button('Close', () => { items.length = 0; draw(); }, { class: 'sm' })),
        el('div', { class: 'uploads-list' }, ...shown.map((i) => {
          const active = i.state === 'sending' || i.state === 'waiting';
          const canPause = i.tus && active;
          const canResume = i.tus && !i.exists && (i.state === 'paused' || i.state === 'failed');
          const replace = () => {
            i.upsert = true;
            i.exists = false;
            if (i.tus) { i.tusId = ''; i.offset = 0; }
            i.state = 'waiting';
            pump();
          };
          const pct = i.file.size ? Math.round((i.offset ?? i.progress * i.file.size) / i.file.size * 100) : 100;
          return el('div', { class: 'upload' },
            el('div', { class: 'row between nowrap' },
              el('span', { class: 'truncate', title: i.path, text: i.path }),
              el('div', { class: 'row nowrap' },
                canPause ? button('Pause', () => pause(i), { class: 'sm ghost' }) : null,
                canResume ? button('Resume', () => resume(i), { class: 'sm ghost' }) : null,
                active || canResume ? button('Cancel', () => cancel(i), { class: 'sm ghost' })
                  : i.exists ? button('Replace', replace, { class: 'sm' }) : null)),
            active || canResume ? el('progress', { max: '1', value: String(i.tus ? (i.offset ?? 0) / i.file.size : i.progress), 'aria-label': `Progress of ${i.path}` }) : null,
            el('div', { class: `field-hint${i.state === 'failed' ? ' field-error' : ''}`, text: active || canResume ? `${Math.min(100, i.tus ? pct : Math.round(i.progress * 100))}% of ${size(i.file.size)}${i.message ? ` · ${i.message}` : ''}` : i.message || i.state }));
        })),
        ...(items.length > SHOWN ? [el('div', { class: 'field-hint', text: `and ${items.length - SHOWN} more` })] : []));
    });
  }

  const finish = (item, state, message = '') => {
    if (item.state !== 'sending') return;
    item.state = state;
    item.message = message;
    item.request = null;
    running--;
    pump();
    if (!running) done();
  };

  function send(item) {
    const x = new XMLHttpRequest();
    item.request = x;
    x.open('POST', fileUrl(item.bucket, item.path));
    const type = item.file.type && !item.file.type.startsWith('multipart/') ? item.file.type : 'application/octet-stream';
    for (const [k, v] of Object.entries(headers({ 'Content-Type': type, ...(item.upsert ? { 'x-upsert': 'true' } : {}) }))) x.setRequestHeader(k, v);
    x.upload.onprogress = (e) => { if (e.lengthComputable) { item.progress = e.loaded / e.total; draw(); } };
    x.onload = () => {
      if (x.status === 200) return finish(item, 'done', 'Uploaded');
      let data = null;
      try { data = JSON.parse(x.responseText); } catch (_) { /* no JSON */ }
      if (x.status === 401) window.dispatchEvent(new Event('bb:signed-out'));
      item.exists = data?.error === 'Duplicate';
      finish(item, 'failed', item.exists ? 'A file with this name already exists.' : data?.message || `The upload failed (${x.status}).`);
    };
    x.onerror = () => finish(item, 'failed', 'The connection was lost. The server may have refused the size.');
    x.send(item.file);
  }

  async function sendResumable(item) {
    const broken = (err) => {
      if (err?.aborted) return;
      if (err?.exists) {
        item.exists = true;
        finish(item, 'failed', 'A file with this name already exists.');
        return;
      }
      if (err?.status === 401) window.dispatchEvent(new Event('bb:signed-out'));
      finish(item, 'failed', err?.message || 'The connection was lost. Resume to continue from the server offset.');
    };
    try {
      if (!item.tusId) {
        await create(item);
        // Cancel may have been pressed while the first request was still on its way.
        if (item.state !== 'sending') { await terminate(item); return; }
      }
      else {
        const at = await offsetOf(item);
        if (at === null) { item.tusId = ''; item.offset = 0; await create(item); }
      }
      let conflicts = 0;
      while (item.offset < item.file.size) {
        if (item.state !== 'sending') return;
        try {
          await patch(item, (at) => { if (item.state === 'sending') { item.offset = Math.max(item.offset, at); draw(); } });
        } catch (err) {
          // A paused or broken piece may have finished on the server after we stopped listening.
          if (err?.aborted) return;
          if (err?.status === 409 && conflicts < 3) {
            conflicts++;
            const at = await offsetOf(item);
            if (at === null) { item.tusId = ''; item.offset = 0; await create(item); }
            continue;
          }
          throw err;
        }
      }
      if (item.state === 'sending') finish(item, 'done', 'Uploaded');
    } catch (err) { broken(err); }
  }

  function pump() {
    for (const item of items) {
      if (running >= 3) break;
      if (item.state !== 'waiting') continue;
      item.state = 'sending';
      item.progress = 0;
      item.message = '';
      running++;
      if (item.tus && item.file.size > RESUMABLE_OVER) sendResumable(item);
      else send(item);
    }
    draw();
  }

  function pause(item) {
    if (item.state !== 'sending') return;
    item.state = 'paused';
    item.message = 'Paused';
    item.request?.abort();
    item.request = null;
    running--;
    pump();
    if (!running) done();
    draw();
  }

  function resume(item) {
    if (item.state !== 'paused' && item.state !== 'failed') return;
    item.state = 'waiting';
    item.message = '';
    item.request = null;
    pump();
  }

  function cancel(item) {
    if (item.state === 'waiting') { item.state = 'cancelled'; draw(); return; }
    if (item.state === 'paused' || item.state === 'failed') {
      item.state = 'cancelled';
      if (item.tusId) terminate(item);
      draw();
      return;
    }
    if (item.state === 'sending') {
      item.state = 'cancelled';
      // While the first POST is in flight we do not know its id yet: let its answer arrive
      // so that sendResumable can delete the upload it created.
      if (!item.tus || item.tusId) item.request?.abort();
      item.request = null;
      const id = item.tusId;
      if (id) terminate(item);
      running--;
      pump();
      if (!running) done();
      draw();
    }
  }
  const cancelAll = () => { for (const i of [...items].reverse()) cancel(i); };

  /// `files` are `{ file, path }`, the path relative to the folder they are dropped into.
  function add(bucket, folder, files) {
    let skipped = 0;
    for (const { file, path } of files) {
      const full = folder ? `${folder}/${path}` : path;
      const wrong = badName(full) || (bucket.file_size_limit && file.size > bucket.file_size_limit ? `Larger than the bucket's limit of ${size(bucket.file_size_limit)}.` : '');
      if (wrong) skipped++;
      items.push({ bucket: bucket.id, path: full, file, state: wrong ? 'failed' : 'waiting', message: wrong, progress: 0, tus: !wrong && file.size > RESUMABLE_OVER, tusId: '', offset: 0 });
    }
    if (skipped) toast(`${skipped} file${skipped === 1 ? '' : 's'} cannot be uploaded; see the list.`, 'error');
    pump();
  }

  return { element: box, add, stop: cancelAll, get busy() { return running > 0; } };
}

/// What was dropped, folders walked through. Only handles are collected, no contents.
export async function droppedFiles(transfer) {
  const entries = [...transfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return [...transfer.files].map((file) => ({ file, path: file.name }));
  const out = [];
  const walk = async (entry, prefix) => {
    if (out.length >= 20000) return;
    if (entry.isFile) {
      const file = await new Promise((ok, no) => entry.file(ok, no));
      out.push({ file, path: prefix + entry.name });
      return;
    }
    const reader = entry.createReader();
    for (;;) {
      const batch = await new Promise((ok, no) => reader.readEntries(ok, no));
      if (!batch.length) break;
      for (const child of batch) await walk(child, `${prefix}${entry.name}/`);
    }
  };
  for (const entry of entries) await walk(entry, '');
  return out;
}
