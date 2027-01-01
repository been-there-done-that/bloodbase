// The preview and details of one file. Nothing of a file is ever put into the page as markup:
// pictures, sound and film go into their own elements, text into textContent, and the server
// hands out every file with a type and a policy that run no script here.
import { headers } from '../svc.js';
import { el, button, iconButton } from '../ui.js';
import { fileUrl, size } from './file-common.js';
import { removeEntries, renameEntry, moveEntries, downloadEntry, copyAddress } from './file-ops.js';

const TEXT = /^text\/|json|xml|javascript|sql|yaml|toml/;

function preview(bucket, entry) {
  const url = fileUrl(bucket, entry.path);
  const type = entry.type.toLowerCase().split(';')[0].trim();
  const none = (text) => el('div', { class: 'preview-none muted', text });
  if (type.includes(',')) return none('No preview for this type.');
  if (/^image\/(png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)$/.test(type)) return el('img', { src: url, alt: entry.name });
  if (type.startsWith('video/')) return el('video', { src: url, controls: true, preload: 'metadata' });
  if (type.startsWith('audio/')) return el('audio', { src: url, controls: true, preload: 'metadata' });
  if (type === 'application/pdf') return el('iframe', { src: url, title: `Preview of ${entry.name}` });
  if (TEXT.test(type)) {
    const out = el('pre', { class: 'mono', text: 'Loading…' });
    const limit = 65536;
    fetch(url, { credentials: 'same-origin', headers: entry.size > limit ? headers({ Range: `bytes=0-${limit - 1}` }) : {} })
      .then(async (res) => {
        if (!res.ok) throw new Error(`The file could not be read (${res.status}).`);
        const text = await res.text();
        out.textContent = entry.size > limit ? `${text}\n… only the first 64 KB are shown` : text;
      })
      .catch((err) => { out.textContent = err.message; });
    return out;
  }
  return none('No preview for this type.');
}

export function filePreview({ ctx, bucket, entry, changed, close }) {
  const copy = button('Copy URL', () => copyAddress(copy, ctx.meta, bucket, entry), { class: 'sm' });
  const row = (label, value) => el('div', { class: 'preview-row' }, el('span', { class: 'muted', text: label }), el('span', { text: value }));
  const date = (v) => (v ? new Date(v).toLocaleString('en-GB') : '-');
  return el('aside', { class: 'file-preview', 'aria-label': `File ${entry.name}` },
    el('div', { class: 'row between nowrap' }, el('b', { class: 'preview-name', text: entry.name }), iconButton('x', 'Close preview', close)),
    el('div', { class: 'preview-box' }, preview(bucket.id, entry)),
    el('div', {}, row('Type', entry.type || '-'), row('Size', size(entry.size)), row('Added on', date(entry.created)), row('Last modified', date(entry.updated))),
    el('div', { class: 'row' },
      button('Download', () => downloadEntry(bucket.id, entry), { class: 'sm' }), copy,
      button('Rename', () => renameEntry(bucket.id, entry, changed), { class: 'sm' }),
      button('Move', () => moveEntries(bucket.id, [entry], changed), { class: 'sm' }),
      button('Delete', () => removeEntries(bucket.id, [entry], changed), { class: 'sm danger' })));
}
