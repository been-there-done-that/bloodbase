// The Storage screens' HTTP API: node tests/studio_storage.mjs <url> <db>.
// Makes and removes only buckets whose names begin with zz_st.
const base = process.argv[2] || 'http://127.0.0.1:8148';
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 500)); };

const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) });
const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
check('sign in', login.status === 200, String(login.status));
async function call(method, path, body, extra = {}) {
  const raw = body instanceof Uint8Array || typeof body === 'string';
  const headers = { cookie, 'x-bloodbase': '1', ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}), ...extra };
  for (const k of Object.keys(headers)) if (!headers[k]) delete headers[k];
  const r = await fetch(base + path, { method, headers, body: body === undefined || raw ? body : JSON.stringify(body) });
  const text = await r.text();
  let data = text;
  try { data = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: r.status, data, text, headers: r.headers };
}
const B = 'zz_st';
const BP = 'zz_st pub "q" <b>';
const at = (b) => `/api/storage/bucket/${encodeURIComponent(b)}`;
const obj = (b, p) => `/api/storage/object/${encodeURIComponent(b)}/${p.split('/').map(encodeURIComponent).join('/')}`;
const clean = async () => { for (const b of [B, BP]) { await call('POST', `${at(b)}/empty`, {}); await call('DELETE', at(b)); } };
await clean();

for (const [method, path] of [['GET', '/api/storage/bucket'], ['POST', '/api/storage/bucket'], ['DELETE', at(B)], ['POST', `${at(B)}/empty`], ['GET', obj(B, 'a.txt')],
  ['POST', obj(B, 'a.txt')], ['DELETE', `/api/storage/object/${B}`], ['POST', `/api/storage/object/list/${B}`], ['POST', '/api/storage/object/move'], ['POST', `/api/storage/object/sign/${B}/a.txt`]]) {
  const r = await call(method, path, method === 'GET' ? undefined : {}, { cookie: '' });
  check(`401 ${method} ${path}`, r.status === 401, `${r.status} ${r.text.slice(0, 100)}`);
}
let r = await call('POST', obj(B, 'a.txt'), 'x', { 'x-bloodbase': '', 'content-type': 'text/plain' });
check('an upload needs the header', r.status === 401 || r.status === 403, String(r.status));
r = await call('POST', obj(B, 'a.txt'), 'x', { cookie: 'bb_session=forged', 'content-type': 'text/plain' });
check('a forged cookie is refused', r.status === 401, String(r.status));
r = await call('GET', '/api/storage/s3/x');
check('only bucket and object paths', r.status === 404, String(r.status));

r = await call('POST', '/api/storage/bucket', { id: B, name: B, public: false, file_size_limit: 1000, allowed_mime_types: ['text/*', 'image/*', 'application/xhtml+xml'] });
check('create bucket', r.status === 200, r.data);
r = await call('POST', '/api/storage/bucket', { id: BP, name: BP, public: true });
check('a bucket with quotes and markup in its name', r.status === 200, r.data);
r = await call('GET', '/api/storage/bucket?search=zz_st&sortColumn=name&sortOrder=desc&limit=10');
check('search and sort buckets', r.data.length === 2 && r.data[0].name === BP, r.data);

const put = (b, p, body, type, extra = {}) => call('POST', obj(b, p), body, { 'content-type': type, ...extra });
r = await put(B, 'dir/a.txt', 'hello', 'text/plain');
check('upload', r.status === 200, r.data);
r = await put(B, 'dir/a.txt', 'again', 'text/plain');
check('no silent replace', r.data.error === 'Duplicate', r.data);
r = await put(B, 'dir/a.txt', 'again', 'text/plain', { 'x-upsert': 'true' });
check('replace when asked', r.status === 200, r.data);
r = await put(B, 'big.txt', 'x'.repeat(1001), 'text/plain');
check('the size limit of the bucket', r.status !== 200 && /exceeded|large/i.test(r.text), r.data);
r = await put(B, 'no.bin', 'x', 'application/zip');
check('the types of the bucket', r.status !== 200, r.data);
for (const bad of ['..%2Fx', '%2E%2E%2Fx', 'a%2F%2Fb', 'a%00b', 'a%5Cb', 'a%0Ab']) {
  r = await call('POST', `/api/storage/object/${B}/${bad}`, 'x', { 'content-type': 'text/plain' });
  check(`name ${bad} is refused`, r.status >= 400 && r.status < 500, `${r.status} ${r.text}`);
}

const markup = '<script>alert(document.cookie)</script><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>';
const hostile = [['p.html', 'text/html'], ['p.svg', 'image/svg+xml'], ['q.svg', 'image/svg+xml; charset=utf-8'], ['x.xhtml', 'application/xhtml+xml; a=b'], ['m.bin', 'image/png, text/html']];
for (const [name, type] of hostile) {
  r = await put(BP, name, markup, type);
  check(`upload ${name}`, r.status === 200, r.data);
  const got = await call('GET', obj(BP, name));
  const shown = got.headers.get('content-type');
  check(`${name} runs nothing in the dashboard`, got.status === 200 && got.headers.get('content-security-policy').startsWith('sandbox') && got.headers.get('x-content-type-options') === 'nosniff' && !/html|xml(?!\b)|,/.test(shown.replace('image/svg+xml', '')), `${shown} ${got.headers.get('content-security-policy')}`);
  const pub = await fetch(`${base}/storage/v1/object/public/${encodeURIComponent(BP)}/${name}`);
  const type2 = pub.headers.get('content-type');
  check(`${name} by its public address`, type2.startsWith('text/plain') || (pub.headers.get('content-security-policy') || '').includes('sandbox'), `${type2} ${pub.headers.get('content-security-policy')}`);
}
r = await call('GET', `${obj(B, 'dir/a.txt')}?download=a.txt`);
check('download', r.text === 'again' && r.headers.get('content-disposition').startsWith('attachment'), r.text);
r = await call('GET', obj(B, 'dir/a.txt'), undefined, { range: 'bytes=0-1' });
check('a part of a file', r.status === 206 && r.text === 'ag', `${r.status} ${r.text}`);

r = await call('POST', `/api/storage/object/list/${B}`, { prefix: '', limit: 10 });
check('folders are listed', r.data.length === 1 && r.data[0].name === 'dir' && r.data[0].id === null, r.data);
r = await call('POST', `/api/storage/object/list/${B}`, { prefix: 'dir/', search: 'a', limit: 10 });
check('search in a folder', r.data.length === 1 && r.data[0].name === 'a.txt', r.data);
r = await call('POST', `/api/storage/object/sign/${B}/dir/a.txt`, { expiresIn: 60 });
const signed = await fetch(`${base}/storage/v1${r.data.signedURL}`);
check('signed address', signed.status === 200 && (await signed.text()) === 'again', r.data);
r = await call('POST', '/api/storage/object/move', { bucketId: B, sourceKey: 'dir/a.txt', destinationKey: '../a.txt' });
check('a move cannot leave the bucket', r.status === 400, r.data);
r = await call('POST', '/api/storage/object/move', { bucketId: B, sourceKey: 'dir/a.txt', destinationKey: 'e/b.txt' });
check('move', r.status === 200, r.data);
r = await call('POST', `/api/storage/object/list-v2/${B}`, { prefix: 'e/', limit: 1000 });
check('all files under a folder', r.data.objects.map((o) => o.name).join() === 'e/b.txt' && r.data.hasNext === false, r.data);
r = await call('DELETE', `/api/storage/object/${B}`, { prefixes: ['e/b.txt'] });
check('delete files', r.status === 200 && r.data.length === 1, r.data);

r = await call('PUT', at(B), { public: true, file_size_limit: null, allowed_mime_types: null });
const after = await call('GET', at(B));
check('edit removes limits', r.status === 200 && after.data.public === true && after.data.file_size_limit === null && after.data.allowed_mime_types === null, after.data);
r = await call('PUT', at(B), { public: false });
check('edit leaves what it does not name', r.status === 200, r.data);
r = await call('DELETE', at(BP));
check('a full bucket is not deleted', r.status !== 200, r.data);
r = await call('POST', `${at(BP)}/empty`, {});
const gone = await call('DELETE', at(BP));
check('empty and delete', r.status === 200 && gone.status === 200, [r.data, gone.data]);

// A file of 20 MB goes through the dashboard's large upload route.
await call('PUT', at(B), { file_size_limit: null });
r = await put(B, 'large.bin', new Uint8Array(20 * 1048576), 'application/octet-stream');
check('a 20 MB upload', r.status === 200, r.data);

await clean();
console.log(`${ok}/${all} storage checks passed`);
process.exit(ok === all ? 0 : 1);
