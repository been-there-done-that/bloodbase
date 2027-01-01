// TUS 1.0.0 resumable uploads through the dashboard's own session. No key is held here: every
// request carries the signed-in cookie and X-Bloodbase, and the server maps it to its storage role.
import { headers } from '../svc.js';

export const TUS_VERSION = '1.0.0';
export const CHUNK = 5 * 1024 * 1024;
export const RESUMABLE_OVER = 6 * 1024 * 1024;
export const TUS_URL = '/api/storage/upload/resumable';

const enc = (s) => {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/// `Upload-Metadata` header for TUS creation.
export function uploadMetadata(bucket, path, type) {
  return [
    `bucketName ${enc(bucket)}`,
    `objectName ${enc(path)}`,
    `contentType ${enc(type || 'application/octet-stream')}`
  ].join(',');
}

/// One XHR as a promise; `item.request` is assigned so pause and cancel can abort it.
export function request(item, method, url, extra = {}, onUpload = null) {
  return new Promise((ok, no) => {
    const x = new XMLHttpRequest();
    item.request = x;
    x.open(method, url);
    for (const [k, v] of Object.entries(headers(extra.headers || {}))) x.setRequestHeader(k, v);
    if (onUpload) x.upload.onprogress = onUpload;
    x.onload = () => ok({ status: x.status, text: x.responseText, header: (name) => x.getResponseHeader(name) });
    x.onabort = () => no({ aborted: true });
    x.onerror = () => no({ network: true });
    x.send(extra.body ?? null);
  });
}

const failOf = (r, fallback) => {
  let data = null;
  try { data = JSON.parse(r.text); } catch (_) { /* plain text */ }
  const text = r.text && r.text.length < 160 ? r.text.trim() : '';
  return data?.message || (text && text !== 'null' && text !== 'undefined' ? text : '') || fallback;
};

const errorOf = (r, fallback) => {
  const err = new Error(failOf(r, fallback));
  err.status = r.status;
  let data = null;
  try { data = JSON.parse(r.text); } catch (_) { /* plain text */ }
  // The storage service answers a duplicate name with 400 and "error": "Duplicate"
  // (statusCode "409") when the final piece tries to commit the object.
  err.exists = data?.error === 'Duplicate';
  return err;
};

/// Create a TUS upload and return its id and starting offset.
export async function create(item) {
  const type = item.file.type && !item.file.type.startsWith('multipart/') ? item.file.type : 'application/octet-stream';
  const r = await request(item, 'POST', TUS_URL, { headers: {
    'Tus-Resumable': TUS_VERSION,
    'Upload-Length': String(item.file.size),
    'Upload-Metadata': uploadMetadata(item.bucket, item.path, type),
    ...(item.upsert ? { 'x-upsert': 'true' } : {})
  } });
  if (r.status !== 201) {
    throw errorOf(r, `The resumable upload could not start (${r.status}).`);
  }
  const loc = r.header('Location') || '';
  const id = loc.split('/').filter(Boolean).pop() || '';
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('The server did not return a resumable upload address.');
  const offset = Number(r.header('Upload-Offset') || '0');
  item.tusId = id;
  item.offset = Number.isFinite(offset) && offset >= 0 ? offset : 0;
}

/// Ask the server where it stopped, after a broken connection or a pause.
export async function offsetOf(item) {
  const r = await request(item, 'HEAD', `${TUS_URL}/${item.tusId}`, { headers: { 'Tus-Resumable': TUS_VERSION } });
  if (r.status === 404 || r.status === 410) return null;
  if (r.status !== 200) throw new Error(failOf(r, `The upload offset could not be read (${r.status}).`));
  const offset = Number(r.header('Upload-Offset'));
  if (!Number.isFinite(offset) || offset < 0 || offset > item.file.size) throw new Error('The server returned an invalid upload offset.');
  item.offset = offset;
  return offset;
}

/// Send one piece and update `item.offset` from the server's answer.
export async function patch(item, onProgress) {
  const end = Math.min(item.offset + CHUNK, item.file.size);
  const r = await request(item, 'PATCH', `${TUS_URL}/${item.tusId}`, {
    headers: { 'Tus-Resumable': TUS_VERSION, 'Upload-Offset': String(item.offset), 'Content-Type': 'application/offset+octet-stream' },
    body: item.file.slice(item.offset, end)
  }, (e) => {
    if (e.lengthComputable) onProgress?.(Math.min(end, item.offset + e.loaded));
  });
  if (r.status !== 204) {
    throw errorOf(r, `The upload piece failed (${r.status}).`);
  }
  // Continue from the offset the server reports, even when it is below the end of our piece.
  const wrote = Number(r.header('Upload-Offset'));
  if (!Number.isFinite(wrote) || wrote < 0 || wrote > item.file.size) {
    throw new Error('The server returned an invalid upload offset.');
  }
  item.offset = wrote;
  onProgress?.(item.offset);
}

/// Remove the unfinished upload from storage when the person cancels.
export async function terminate(item) {
  if (!item.tusId) return;
  const id = item.tusId;
  item.tusId = '';
  try {
    await request({ ...item, request: null }, 'DELETE', `${TUS_URL}/${id}`, { headers: { 'Tus-Resumable': TUS_VERSION } });
  } catch (_) { /* a lost connection leaves the server's expiry to clean up */ }
}
