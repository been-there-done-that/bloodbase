// What the file browser's parts share: addresses, names and sizes.
import { svc } from '../svc.js';

export const PLACEHOLDER = '.emptyFolderPlaceholder';

export const size = (n) => {
  if (n === null || n === undefined) return '-';
  if (n < 1024) return `${n} bytes`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024, i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[i]}`;
};

/// A name the server would refuse, or that a browser would rewrite inside an address.
export function badName(path) {
  if (!path) return 'Give a name.';
  if (path.length > 1024) return 'The name is too long.';
  // eslint-disable-next-line no-control-regex
  if (/[^\x20-\x7e]|[\\#%]/.test(path)) return 'A name may hold only printable ASCII characters, without # % and backslash.';
  if (path.split('/').some((s) => s === '' || s === '.' || s === '..')) return 'A name may not have empty parts, "." or "..".';
  return '';
}

const enc = (path) => path.split('/').map(encodeURIComponent).join('/');

/// The dashboard's own address of one file.
export const fileUrl = (bucket, path) => `/api/storage/object/${encodeURIComponent(bucket)}/${enc(path)}`;

/// One page of a folder: folders have no id. `limit + 1` entries are asked for.
export async function listFolder(bucket, folder, { offset = 0, limit = 100, search = '', sort = 'name', order = 'asc' } = {}) {
  const found = await svc('POST', `/api/storage/object/list/${encodeURIComponent(bucket)}`,
    { prefix: folder ? `${folder}/` : '', search, limit: limit + 1, offset, sortBy: { column: sort, order } });
  const entries = found.slice(0, limit).filter((e) => e.name !== PLACEHOLDER).map((e) => ({
    name: e.name, path: folder ? `${folder}/${e.name}` : e.name, folder: e.id === null,
    size: e.metadata?.size ?? null, type: e.metadata?.mimetype || '', created: e.created_at, updated: e.updated_at
  }));
  return { entries, more: found.length > limit };
}

/// Every file below a folder, a thousand at a time.
export async function filesUnder(bucket, folder) {
  const names = [];
  for (let offset = 0; offset < 1000000; offset += 1000) {
    const found = await svc('POST', `/api/storage/object/list-v2/${encodeURIComponent(bucket)}`, { prefix: `${folder}/`, limit: 1000, offset });
    names.push(...found.objects.map((o) => o.name));
    if (!found.hasNext) break;
  }
  return names;
}
