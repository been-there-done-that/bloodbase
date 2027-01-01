// Compares the same sequence of Storage requests against the official server and Bloodbase.
//   node tests/storage_compare.mjs [--show] [--port 8145] [--group name]
// Uses only Node builtins. Creates matching RLS policies in storage_a and storage_b.
import { request } from 'node:http'
import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'

const OURS = Number(arg('port', 8145))
const OFFICIAL = 8133
const SHOW = process.argv.includes('--show')
const ONLY = arg('group', '')
const ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjQxMDI0NDQ4MDB9.zsvbgjCvppxRZ28PhMPOiSUqXB40umlOfinFuYMcxEc'
const SVC = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.G3qXKTgldC9g7Uk6qu-EEtLT_Tf_Jz3FcEy-LaGCxu0'

function arg(n, d) { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1] }

function psql(db, sql) {
    execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-d', db, '-v', 'ON_ERROR_STOP=1', '-q', '-c', sql], { stdio: ['ignore', 'pipe', 'pipe'] })
}

const POLICIES = `
select set_config('storage.allow_delete_query', 'true', true);
do $$ declare r record; begin
  for r in select schemaname, tablename, policyname from pg_policies where schemaname='storage' loop
    execute format('drop policy %I on %I.%I', r.policyname, r.schemaname, r.tablename);
  end loop;
end $$;
drop policy if exists p_select on storage.objects;
drop policy if exists p_insert on storage.objects;
drop policy if exists p_update on storage.objects;
drop policy if exists p_delete on storage.objects;
drop policy if exists p_other on storage.objects;
drop policy if exists b_select on storage.buckets;
drop policy if exists b_insert on storage.buckets;
drop policy if exists b_update on storage.buckets;
drop policy if exists b_delete on storage.buckets;
create policy p_select on storage.objects for select to anon, authenticated using (bucket_id = 'pub');
create policy p_insert on storage.objects for insert to anon, authenticated with check (bucket_id = 'pub');
create policy p_update on storage.objects for update to anon, authenticated using (bucket_id = 'pub') with check (bucket_id = 'pub');
create policy p_delete on storage.objects for delete to anon, authenticated using (bucket_id = 'pub');
create policy b_select on storage.buckets for select to anon, authenticated using (name = 'pub');
create policy b_insert on storage.buckets for insert to anon, authenticated with check (name = 'pub');
create policy b_update on storage.buckets for update to anon, authenticated using (name = 'pub') with check (name = 'pub');
create policy b_delete on storage.buckets for delete to anon, authenticated using (name = 'pub');
delete from storage.objects;
delete from storage.buckets;
`

for (const db of ['storage_a', 'storage_b']) psql(db, POLICIES)

const send = (port, prefix, step) => new Promise(done => {
    const headers = {}
    if (!step.noKey) {
        headers.apikey = step.key === 'anon' ? ANON : SVC
        headers.authorization = `Bearer ${step.key === 'anon' ? ANON : SVC}`
    }
    for (const [k, v] of Object.entries(step.headers ?? {})) headers[k] = v
    let body = step.body ?? null
    if (body !== null && typeof body !== 'string' && !Buffer.isBuffer(body)) {
        body = JSON.stringify(body)
        headers['content-type'] = headers['content-type'] ?? 'application/json'
    }
    if (body !== null && headers['content-length'] === undefined) headers['content-length'] = Buffer.byteLength(body)
    const path = prefix + step.path
    let r
    try {
        r = request({ host: '127.0.0.1', port, method: step.method, path, headers, timeout: 10000 }, res => {
            const parts = []
            res.on('data', d => parts.push(d)).on('end', () => done({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(parts).toString('latin1')
            }))
        })
    } catch (e) { return done({ status: 'ERR ' + e.message, headers: {}, body: '' }) }
    r.on('error', e => done({ status: 'ERR ' + e.message, headers: {}, body: '' }))
    r.on('timeout', () => r.destroy(new Error('timeout')))
    if (body !== null) r.write(body)
    r.end()
})

// `x-content-type-options` and `content-security-policy` are our origin protections
// (R); the official server does not send them and they are deliberately ignored here.
const KEEP = new Set(['content-type', 'etag', 'cache-control', 'content-disposition', 'content-range', 'accept-ranges', 'x-robots-tag', 'expires', 'last-modified', 'allow'])

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/
const HTTP_DATE = /^[A-Z][a-z]{2}, \d\d [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d GMT$/
const VOLATILE = new Set(['id', 'Id', 'version', 'token', 'created_at', 'updated_at', 'last_accessed_at', 'lastModified', 'last_modified', 'archived_at', 'expires'])

function canonical(v) {
    if (Array.isArray(v)) return v.map(canonical)
    if (v && typeof v === 'object') {
        const out = {}
        for (const k of Object.keys(v).sort()) out[k] = canonical(v[k])
        return out
    }
    return v
}

function maskUrl(s) {
    return s.replace(/token=([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2})/g, (_, tok) => {
        try {
            const p = JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8'))
            delete p.iat
            delete p.exp
            return 'token=' + JSON.stringify(canonical(p))
        } catch { return 'token=<TOKEN>' }
    })
}

function mask(v, key = '') {
    if (v === null || v === undefined) return v
    if (typeof v === 'string') {
        if (VOLATILE.has(key)) {
            if (UUID.test(v) || ISO.test(v) || HTTP_DATE.test(v)) return '<MASKED>'
        }
        if (key === 'signedURL' || key === 'url' || v.includes('token=')) return maskUrl(v)
        if (ISO.test(v) || HTTP_DATE.test(v) || UUID.test(v)) return '<MASKED>'
        return maskUrl(v)
    }
    if (Array.isArray(v)) return v.map(x => mask(x))
    if (typeof v === 'object') {
        const out = {}
        for (const [k, val] of Object.entries(v)) out[k] = mask(val, k)
        return out
    }
    return v
}

function normalize(res, sortArray = false) {
    const headers = []
    for (const [k, v] of Object.entries(res.headers ?? {})) {
        if (!KEEP.has(k)) continue
        let val = v
        if (HTTP_DATE.test(val)) val = '<MASKED>'
        headers.push(`${k}: ${val}`)
    }
    let body = res.body
    try {
        let parsed = JSON.parse(body)
        if (parsed && parsed.code === 'InvalidKey') parsed.message = '<INVALID_KEY>'
        if (sortArray && Array.isArray(parsed)) parsed = parsed.sort((a, b) => String(a.name).localeCompare(String(b.name)))
        body = JSON.stringify(mask(parsed))
    } catch { body = maskUrl(body) }
    return { status: res.status, headers: headers.sort(), body }
}

const H = (extra = {}) => ({ ...extra })
const MP = (boundary, parts) => ({
    body: parts.map(p => `--${boundary}\r\n${p}\r\n`).join('') + `--${boundary}--\r\n`,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }
})

const seq = []
let group = 'setup'
const G = name => { group = name }
const T = (name, method, path, body = null, headers = {}, extra = {}) => seq.push({ group, name, method, path, body, headers, ...extra })

G('buckets')
T('list empty', 'GET', '/bucket')
T('create public', 'POST', '/bucket', { name: 'pub', public: true })
T('create private with limits', 'POST', '/bucket', { name: 'priv', public: false, file_size_limit: 10, allowed_mime_types: ['text/plain'] })
T('create simple', 'POST', '/bucket', { name: 'b1' })
T('list buckets', 'GET', '/bucket')
T('get public', 'GET', '/bucket/pub')
T('get missing', 'GET', '/bucket/nope')
T('update public', 'PUT', '/bucket/b1', { public: true, file_size_limit: 1000, allowed_mime_types: ['text/plain', 'image/png'] })
T('get updated', 'GET', '/bucket/b1')
T('duplicate bucket', 'POST', '/bucket', { name: 'pub' })
T('bad bucket name', 'POST', '/bucket', { name: 'bad/name' })
T('long bucket name', 'POST', '/bucket', { name: 'a'.repeat(101) })
T('empty bucket name', 'POST', '/bucket', { name: '' })
T('list sort desc', 'GET', '/bucket?sortColumn=name&sortOrder=desc&limit=2')
T('list search', 'GET', '/bucket?search=pub')
T('delete b1', 'DELETE', '/bucket/b1')
T('delete missing', 'DELETE', '/bucket/b1')
// Buckets with no RLS policies at all: service_role creates and seeds them.
T('create policy-free public', 'POST', '/bucket', { name: 'pub_np', public: true })
T('create policy-free private', 'POST', '/bucket', { name: 'priv_np', public: false })
T('create wildcard mime', 'POST', '/bucket', { name: 'wild', public: false, allowed_mime_types: ['image/*', 'application/json'] })
T('seed policy-free public', 'POST', '/object/pub_np/seed.txt', 'public data', H({ 'content-type': 'text/plain' }))
T('seed policy-free private', 'POST', '/object/priv_np/seed.txt', 'private data', H({ 'content-type': 'text/plain' }))

G('uploads')
T('raw text', 'POST', '/object/pub/hello.txt', 'hello world', H({ 'content-type': 'text/plain', 'cache-control': 'max-age=120', 'x-metadata': Buffer.from('{"a":1}').toString('base64') }))
T('duplicate object', 'POST', '/object/pub/hello.txt', 'again', H({ 'content-type': 'text/plain' }))
T('upsert object', 'POST', '/object/pub/hello.txt', 'hello world', H({ 'content-type': 'text/plain', 'x-upsert': 'true' }))
T('put raw', 'PUT', '/object/pub/put.txt', 'put content', H({ 'content-type': 'text/plain' }))
T('nested object', 'POST', '/object/pub/dir/sub/deep.txt', 'deep', H({ 'content-type': 'text/plain' }))
T('object with space', 'POST', '/object/pub/a%20b.txt', 'space', H({ 'content-type': 'text/plain' }))
T('bucket size limit', 'POST', '/object/priv/big.txt', '0123456789ABCDEF', H({ 'content-type': 'text/plain' }))
T('bucket mime limit', 'POST', '/object/priv/bad.html', '<b>hi</b>', H({ 'content-type': 'text/html' }))
T('allowed upload', 'POST', '/object/priv/ok.txt', 'ok', H({ 'content-type': 'text/plain' }))
T('missing bucket upload', 'POST', '/object/nope/x.txt', 'x', H({ 'content-type': 'text/plain' }))
const mp = MP('BOUND', [
    'Content-Disposition: form-data; name=""; filename="form.txt"\r\nContent-Type: text/plain\r\n\r\nform content',
    'Content-Disposition: form-data; name="metadata"\r\n\r\n{"foo":"bar"}',
    'Content-Disposition: form-data; name="cacheControl"\r\n\r\n3600'
])
T('multipart upload', 'POST', '/object/pub/form.txt', mp.body, mp.headers)
T('get multipart', 'GET', '/object/pub/form.txt')

G('downloads')
T('GET object', 'GET', '/object/pub/hello.txt')
T('HEAD object', 'HEAD', '/object/pub/hello.txt')
T('GET public', 'GET', '/object/public/pub/hello.txt')
T('GET authenticated', 'GET', '/object/authenticated/pub/hello.txt')
T('GET info', 'GET', '/object/info/pub/hello.txt')
T('GET info x-metadata', 'GET', '/object/info/pub/form.txt')
T('GET download name', 'GET', '/object/pub/hello.txt?download=my.txt')
T('GET download empty', 'GET', '/object/pub/hello.txt?download=')
T('GET range', 'GET', '/object/pub/hello.txt', null, H({ Range: 'bytes=0-4' }))
T('GET range suffix', 'GET', '/object/pub/hello.txt', null, H({ Range: 'bytes=-3' }))
T('GET range bad', 'GET', '/object/pub/hello.txt', null, H({ Range: 'bytes=100-200' }))
T('GET missing', 'GET', '/object/pub/missing.txt')
T('GET public private bucket', 'GET', '/object/public/priv/ok.txt')
T('GET public no key', 'GET', '/object/public/pub/hello.txt', null, {}, { noKey: true })
T('GET If-None-Match star', 'GET', '/object/pub/hello.txt', null, H({ 'If-None-Match': '*' }))
T('GET If-Modified-Since old', 'GET', '/object/pub/hello.txt', null, H({ 'If-Modified-Since': 'Thu, 01 Jan 1970 00:00:00 GMT' }))
T('GET range open end', 'GET', '/object/pub/hello.txt', null, H({ Range: 'bytes=6-' }))
T('GET html content-type', 'POST', '/object/pub/page.html', '<script>alert(1)</script>', H({ 'content-type': 'text/html', 'x-upsert': 'true' }))
T('GET html', 'GET', '/object/public/pub/page.html')
T('POST svg', 'POST', '/object/pub/pic.svg', '<svg/>', H({ 'content-type': 'image/svg+xml' }))
T('GET svg', 'GET', '/object/public/pub/pic.svg')
T('POST xml', 'POST', '/object/pub/doc.xml', '<a/>', H({ 'content-type': 'application/xml' }))
T('GET xml', 'GET', '/object/public/pub/doc.xml')
// Conditional requests use the etag / last-modified from the previous GET on both servers.
const etagA = {}, lmB = {}
seq.push({ group: 'downloads', name: 'conditional', method: 'RAW', run: async () => {
    const a = await send(OFFICIAL, '', { method: 'GET', path: '/object/pub/hello.txt', key: 'svc' })
    const b = await send(OURS, '/storage/v1', { method: 'GET', path: '/object/pub/hello.txt', key: 'svc' })
    etagA.etag = a.headers.etag
    lmB.lm = a.headers['last-modified']
    // Use the later of the two servers' last-modified seconds so both answer 304.
    const ta = Date.parse(a.headers['last-modified'])
    const tb = Date.parse(b.headers['last-modified'])
    const ims = new Date(Math.max(ta, tb)).toUTCString()
    return [
        { name: 'If-None-Match', method: 'GET', path: '/object/pub/hello.txt', headers: { 'If-None-Match': a.headers.etag } },
        { name: 'If-Modified-Since', method: 'GET', path: '/object/pub/hello.txt', headers: { 'If-Modified-Since': ims } }
    ]
} })

G('listing')
T('list root', 'POST', '/object/list/pub', { prefix: '', limit: 100, offset: 0 })
T('list prefix dir/', 'POST', '/object/list/pub', { prefix: 'dir/', limit: 100, offset: 0 })
T('list limit 2', 'POST', '/object/list/pub', { prefix: '', limit: 2, offset: 0 })
T('list offset', 'POST', '/object/list/pub', { prefix: '', limit: 2, offset: 2 })
T('list search', 'POST', '/object/list/pub', { prefix: '', limit: 100, offset: 0, search: 'form' })
T('list sortBy', 'POST', '/object/list/pub', { prefix: '', limit: 100, offset: 0, sortBy: { column: 'updated_at', order: 'desc' } })
T('list missing bucket', 'POST', '/object/list/nope', { prefix: '', limit: 100 })
T('list-v2 root', 'POST', '/object/list-v2/pub', { prefix: '', limit: 100, offset: 0 })
T('list-v2 limit 2', 'POST', '/object/list-v2/pub', { prefix: '', limit: 2, offset: 0 })
T('list-v2 sortBy', 'POST', '/object/list-v2/pub', { prefix: '', limit: 100, sortBy: { column: 'name', order: 'desc' } })
T('list-v2 missing prefix', 'POST', '/object/list-v2/pub', { limit: 100 })
T('list-v2 invalid sortBy', 'POST', '/object/list-v2/pub', { sortBy: { name: 'asc' } })
T('list missing prefix', 'POST', '/object/list/pub', { limit: 100 })

G('modify')
T('move', 'POST', '/object/move', { bucketId: 'pub', sourceKey: 'put.txt', destinationKey: 'moved/put.txt' })
T('copy', 'POST', '/object/copy', { bucketId: 'pub', sourceKey: 'hello.txt', destinationKey: 'copied/hello.txt' })
T('delete one', 'DELETE', '/object/pub/copied/hello.txt')
T('delete missing', 'DELETE', '/object/pub/copied/hello.txt')
T('delete many', 'DELETE', '/object/pub', { prefixes: ['pic.svg', 'doc.xml'] }, {}, { sortArray: true })
T('delete many empty', 'DELETE', '/object/pub', { prefixes: ['nope.txt'] })
T('move missing source', 'POST', '/object/move', { bucketId: 'pub', sourceKey: 'nope.txt', destinationKey: 'x.txt' })
T('copy missing source', 'POST', '/object/copy', { bucketId: 'pub', sourceKey: 'nope.txt', destinationKey: 'x.txt' })
T('move hostile dest', 'POST', '/object/move', { bucketId: 'pub', sourceKey: 'hello.txt', destinationKey: '../evil.txt' })
T('empty bucket', 'POST', '/bucket/pub/empty')

G('signed')
T('seed signed', 'POST', '/object/pub/s.txt', 'signed data', H({ 'content-type': 'text/plain', 'x-upsert': 'true' }))
T('sign one', 'POST', '/object/sign/pub/s.txt', { expiresIn: 60 })
T('sign many', 'POST', '/object/sign/pub', { expiresIn: 60, paths: ['s.txt', 'missing.txt'] })
T('sign missing', 'POST', '/object/sign/pub/missing.txt', { expiresIn: 60 })
T('upload sign create', 'POST', '/object/upload/sign/pub/up.txt', { expiresIn: 60 })
T('upload sign create upsert', 'POST', '/object/upload/sign/pub/up.txt', { expiresIn: 60, upsert: true })
seq.push({ group: 'signed', name: 'signed GET/PUT', method: 'RAW', run: async () => {
    const a = await send(OFFICIAL, '', { method: 'POST', path: '/object/sign/pub/s.txt', key: 'svc', body: JSON.stringify({ expiresIn: 60 }), headers: { 'content-type': 'application/json' } })
    const b = await send(OURS, '/storage/v1', { method: 'POST', path: '/object/sign/pub/s.txt', key: 'svc', body: JSON.stringify({ expiresIn: 60 }), headers: { 'content-type': 'application/json' } })
    const ta = JSON.parse(a.body).signedURL
    const tb = JSON.parse(b.body).signedURL
    const ua = await send(OFFICIAL, '', { method: 'POST', path: '/object/upload/sign/pub/up.txt', key: 'svc', body: JSON.stringify({ expiresIn: 60 }), headers: { 'content-type': 'application/json' } })
    const ub = await send(OURS, '/storage/v1', { method: 'POST', path: '/object/upload/sign/pub/up.txt', key: 'svc', body: JSON.stringify({ expiresIn: 60 }), headers: { 'content-type': 'application/json' } })
    const tokenA = JSON.parse(ua.body).token
    const tokenB = JSON.parse(ub.body).token
    return [
        { name: 'GET signed', method: 'GET', path: ta.split('?')[0] + '?token=' + ta.split('token=')[1], noKey: true },
        { name: 'GET signed wrong path', method: 'GET', path: '/object/sign/pub/other.txt?token=' + ta.split('token=')[1], noKey: true },
        { name: 'PUT download token', method: 'PUT', path: '/object/upload/sign/pub/up.txt?token=' + ta.split('token=')[1], body: 'x', headers: { 'content-type': 'text/plain' }, noKey: true },
        { name: 'PUT signed upload', method: 'PUT', path: '/object/upload/sign/pub/up.txt?token=' + tokenA, body: 'uploaded', headers: { 'content-type': 'text/plain' }, noKey: true },
        { name: 'PUT signed wrong path', method: 'PUT', path: '/object/upload/sign/pub/other.txt?token=' + tokenB, body: 'x', headers: { 'content-type': 'text/plain' }, noKey: true }
    ]
} })
const b64u = v => Buffer.from(JSON.stringify(v)).toString('base64url')
const signJwt = payload => {
    const h = b64u({ alg: 'HS256' }), p = b64u(payload)
    return `${h}.${p}.${createHmac('sha256', 'reallyreallyreallyreallyverysafe').update(`${h}.${p}`).digest('base64url')}`
}
const nowS = Math.floor(Date.now() / 1000)
G('tokens')
T('expired download token', 'GET', `/object/sign/pub/s.txt?token=${signJwt({ url: 'pub/s.txt', scope: 'download', iat: nowS - 120, exp: nowS - 60 })}`, null, {}, { noKey: true })
T('login token as signed url', 'GET', `/object/sign/pub/s.txt?token=${signJwt({ role: 'service_role', iss: 'supabase', iat: nowS, exp: nowS + 3600 })}`, null, {}, { noKey: true })
T('login token as upload', 'PUT', `/object/upload/sign/pub/s.txt?token=${signJwt({ role: 'service_role', iss: 'supabase', iat: nowS, exp: nowS + 3600 })}`, 'x', H({ 'content-type': 'text/plain' }), { noKey: true })
T('tampered token', 'GET', `/object/sign/pub/s.txt?token=${signJwt({ url: 'pub/s.txt', scope: 'download', iat: nowS, exp: nowS + 60 }).slice(0, -2)}AA`, null, {}, { noKey: true })
T('token for other path', 'GET', `/object/sign/pub/hello.txt?token=${signJwt({ url: 'pub/s.txt', scope: 'download', iat: nowS, exp: nowS + 60 })}`, null, {}, { noKey: true })
T('upload token as download', 'GET', `/object/sign/pub/s.txt?token=${signJwt({ url: 'pub/s.txt', scope: 'upload', upsert: false, iat: nowS, exp: nowS + 60 })}`, null, {}, { noKey: true })

G('rls')
T('anon list buckets', 'GET', '/bucket', null, {}, { key: 'anon' })
T('anon create forbidden', 'POST', '/bucket', { name: 'evil' }, {}, { key: 'anon' })
T('anon create allowed', 'POST', '/bucket', { name: 'pub' }, {}, { key: 'anon' })
T('anon upload priv', 'POST', '/object/priv/evil.txt', 'x', H({ 'content-type': 'text/plain' }), { key: 'anon' })
T('anon upload pub', 'POST', '/object/pub/anon.txt', 'x', H({ 'content-type': 'text/plain' }), { key: 'anon' })
T('anon list pub', 'POST', '/object/list/pub', { prefix: '', limit: 100 }, {}, { key: 'anon' })
T('anon list priv', 'POST', '/object/list/priv', { prefix: '', limit: 100 }, {}, { key: 'anon' })
T('anon download priv', 'GET', '/object/priv/ok.txt', null, {}, { key: 'anon' })
T('anon delete priv', 'DELETE', '/object/priv/ok.txt', null, {}, { key: 'anon' })
T('anon sign priv', 'POST', '/object/sign/priv/ok.txt', { expiresIn: 60 }, {}, { key: 'anon' })
T('anon delete pub', 'DELETE', '/object/pub/anon.txt', null, {}, { key: 'anon' })

// ---- Policy-free buckets, anon callers, and review checks ----

G('no_policy')
T('GET public no policies nokey', 'GET', '/object/public/pub_np/seed.txt', null, {}, { noKey: true })
T('HEAD public no policies anon', 'HEAD', '/object/public/pub_np/seed.txt', null, {}, { key: 'anon' })
T('GET info public no policies nokey', 'GET', '/object/info/public/pub_np/seed.txt', null, {}, { noKey: true })
T('HEAD info public no policies', 'HEAD', '/object/info/public/pub_np/seed.txt', null, {}, { noKey: true })
T('GET info authenticated no policies anon', 'GET', '/object/info/authenticated/pub_np/seed.txt', null, {}, { key: 'anon' })
T('HEAD info authenticated no policies anon', 'HEAD', '/object/info/authenticated/pub_np/seed.txt', null, {}, { key: 'anon' })
T('GET public private bucket nokey', 'GET', '/object/public/priv_np/seed.txt', null, {}, { noKey: true })
T('GET info public private bucket', 'GET', '/object/info/public/priv_np/seed.txt', null, {}, { noKey: true })
T('GET authenticated no policies anon', 'GET', '/object/authenticated/pub_np/seed.txt', null, {}, { key: 'anon' })
T('GET object no policies anon', 'GET', '/object/pub_np/seed.txt', null, {}, { key: 'anon' })
T('HEAD object no policies anon', 'HEAD', '/object/pub_np/seed.txt', null, {}, { key: 'anon' })
T('upload sign priv anon', 'POST', '/object/upload/sign/priv_np/new.txt', { expiresIn: 60 }, {}, { key: 'anon' })
T('upload sign pub anon', 'POST', '/object/upload/sign/pub_np/new.txt', { expiresIn: 60 }, {}, { key: 'anon' })
T('upload sign priv svc exist', 'POST', '/object/upload/sign/priv_np/seed.txt', { expiresIn: 60 })
T('upload sign priv svc exist upsert', 'POST', '/object/upload/sign/priv_np/seed.txt', { expiresIn: 60 }, H({ 'x-upsert': 'true' }))
T('upload sign no ttl', 'POST', '/object/upload/sign/priv_np/new.txt', {}, {}, { key: 'anon' })
T('anon upload pub_np', 'POST', '/object/pub_np/no.txt', 'x', H({ 'content-type': 'text/plain' }), { key: 'anon' })
T('anon sign pub_np', 'POST', '/object/sign/pub_np/seed.txt', { expiresIn: 60 }, {}, { key: 'anon' })
T('anon delete pub_np', 'DELETE', '/object/pub_np/seed.txt', null, {}, { key: 'anon' })
T('anon list pub_np', 'POST', '/object/list/pub_np', { prefix: '', limit: 100 }, {}, { key: 'anon' })
T('anon empty pub_np', 'POST', '/bucket/pub_np/empty', null, {}, { key: 'anon' })

seq.push({ group: 'no_policy', name: 'signed upload PUT with upsert token', method: 'RAW', run: async () => {
    const a = await send(OFFICIAL, '', 'POST', '/object/upload/sign/priv_np/seed.txt', { expiresIn: 60 }, { 'x-upsert': 'true' })
    const b = await send(OURS, '/storage/v1', 'POST', '/object/upload/sign/priv_np/seed.txt', { expiresIn: 60 }, { 'x-upsert': 'true' })
    if (!a.body.includes('token') || !b.body.includes('token')) return []
    const ta = JSON.parse(a.body).token
    const tb = JSON.parse(b.body).token
    return [
        { name: 'PUT with upsert token', method: 'PUT', path: '/object/upload/sign/priv_np/seed.txt?token=' + ta, body: 'upserted', headers: { 'content-type': 'text/plain' }, noKey: true },
        { name: 'PUT with our upsert token', method: 'PUT', path: '/object/upload/sign/priv_np/seed.txt?token=' + tb, body: 'upserted', headers: { 'content-type': 'text/plain' }, noKey: true },
        { name: 'GET after upsert', method: 'GET', path: '/object/priv_np/seed.txt' },
        { name: 'PUT without x-upsert existing', method: 'PUT', path: '/object/upload/sign/priv_np/seed.txt?token=' + ta, body: 'x', headers: { 'content-type': 'text/plain' }, noKey: true }
    ]
} })

G('endpoints')
T('GET info public', 'GET', '/object/info/public/pub/hello.txt', null, {}, { noKey: true })
T('GET info authenticated', 'GET', '/object/info/authenticated/pub/hello.txt')
T('GET info legacy', 'GET', '/object/info/pub/hello.txt')
T('GET info public missing object', 'GET', '/object/info/public/pub/nope.txt', null, {}, { noKey: true })
T('GET info authenticated missing object', 'GET', '/object/info/authenticated/pub/nope.txt')
seq.push({ group: 'endpoints', name: 'HEAD info and signed HEAD', method: 'RAW', run: async () => {
    const a = await send(OFFICIAL, '', 'POST', '/object/sign/pub_np/seed.txt', { expiresIn: 60 })
    if (!a.body.includes('signedURL')) return []
    const u = JSON.parse(a.body).signedURL
    const [p, q] = u.split('?')
    return [
        { name: 'HEAD info public', method: 'HEAD', path: '/object/info/public/pub/hello.txt', noKey: true },
        { name: 'HEAD info authenticated', method: 'HEAD', path: '/object/info/authenticated/pub/hello.txt' },
        { name: 'HEAD info legacy', method: 'HEAD', path: '/object/info/pub/hello.txt' },
        { name: 'HEAD sign without token', method: 'HEAD', path: '/object/sign/pub/hello.txt' },
        { name: 'HEAD signed download', method: 'HEAD', path: p + '?' + q, noKey: true },
        { name: 'GET signed download', method: 'GET', path: p + '?' + q, noKey: true }
    ]
} })

G('anon_all')
T('anon list buckets', 'GET', '/bucket', null, {}, { key: 'anon' })
T('anon get bucket', 'GET', '/bucket/pub', null, {}, { key: 'anon' })
T('anon update bucket', 'PUT', '/bucket/pub', { public: true }, {}, { key: 'anon' })
T('anon delete bucket', 'DELETE', '/bucket/pub', null, {}, { key: 'anon' })
T('anon upload pub', 'POST', '/object/pub/anon2.txt', 'anon data', H({ 'content-type': 'text/plain' }), { key: 'anon' })
T('anon upload priv', 'POST', '/object/priv/anon2.txt', 'anon data', H({ 'content-type': 'text/plain' }), { key: 'anon' })
T('anon GET pub', 'GET', '/object/pub/anon2.txt', null, {}, { key: 'anon' })
T('anon HEAD pub', 'HEAD', '/object/pub/anon2.txt', null, {}, { key: 'anon' })
T('anon GET public path', 'GET', '/object/public/pub/anon2.txt', null, {}, { noKey: true })
T('anon GET info public path', 'GET', '/object/info/public/pub/anon2.txt', null, {}, { noKey: true })
T('anon GET info authenticated path', 'GET', '/object/info/authenticated/pub/anon2.txt', null, {}, { key: 'anon' })
T('anon GET authenticated path', 'GET', '/object/authenticated/pub/anon2.txt', null, {}, { key: 'anon' })
T('anon list v1', 'POST', '/object/list/pub', { prefix: '', limit: 100 }, {}, { key: 'anon' })
T('anon list v2', 'POST', '/object/list-v2/pub', { prefix: '', limit: 100 }, {}, { key: 'anon' })
T('anon move', 'POST', '/object/move', { bucketId: 'pub', sourceKey: 'anon2.txt', destinationKey: 'anon3.txt' }, {}, { key: 'anon' })
T('anon copy', 'POST', '/object/copy', { bucketId: 'pub', sourceKey: 'anon2.txt', destinationKey: 'anon4.txt' }, {}, { key: 'anon' })
T('anon sign one', 'POST', '/object/sign/pub/anon2.txt', { expiresIn: 60 }, {}, { key: 'anon' })
T('anon sign many', 'POST', '/object/sign/pub', { expiresIn: 60, paths: ['anon2.txt', 'missing.txt'] }, {}, { key: 'anon' })
T('anon upload sign existing', 'POST', '/object/upload/sign/pub/anon2.txt', { expiresIn: 60 }, {}, { key: 'anon' })
T('anon upload sign new', 'POST', '/object/upload/sign/pub/fresh.txt', { expiresIn: 60 }, {}, { key: 'anon' })
T('anon upload sign upsert', 'POST', '/object/upload/sign/pub/fresh.txt', { expiresIn: 60 }, H({ 'x-upsert': 'true' }), { key: 'anon' })
T('anon delete many', 'DELETE', '/object/pub', { prefixes: ['anon2.txt'] }, {}, { key: 'anon' })
T('anon empty bucket', 'POST', '/bucket/pub/empty', null, {}, { key: 'anon' })
T('anon delete pub', 'DELETE', '/object/pub/anon2.txt', null, {}, { key: 'anon' })

G('limits')
T('sign many empty', 'POST', '/object/sign/pub', { expiresIn: 60, paths: [] })
T('sign many 1001', 'POST', '/object/sign/pub', { expiresIn: 60, paths: Array.from({ length: 1001 }, (_, i) => 'nope/' + i) })
T('sign many no ttl', 'POST', '/object/sign/pub', { paths: ['hello.txt'] })
T('sign one ttl zero', 'POST', '/object/sign/pub/hello.txt', { expiresIn: 0 })
const BULK_SEED = (b) => `select set_config('storage.allow_delete_query','true',true);
insert into storage.buckets (id,name,public) values ('${b}','${b}',true) on conflict do nothing;
insert into storage.objects (bucket_id,name,metadata,version)
  select '${b}','f/'||lpad(g::text,4,'0'),'{}'::jsonb,g::text from generate_series(1,1050) g on conflict do nothing;`
for (const db of ['storage_a', 'storage_b']) psql(db, BULK_SEED('bulk') + BULK_SEED('bulk2'))
T('delete many 1050', 'DELETE', '/object/bulk', { prefixes: Array.from({ length: 1050 }, (_, i) => 'f/' + String(i + 1).padStart(4, '0')) }, {}, { sortArray: true })
T('empty bucket 1050', 'POST', '/bucket/bulk2/empty')
T('delete bucket with 1050', 'DELETE', '/bucket/bulk2')

G('encoded')
for (const [label, name] of [['hash', 'a%23b'], ['pct', 'a%25b'], ['utf8', '%C3%A9.txt']]) {
    T('upload ' + label, 'POST', '/object/pub/' + name, 'x', H({ 'content-type': 'text/plain' }))
    T('sign ' + label, 'POST', '/object/sign/pub/' + name, { expiresIn: 60 })
    T('download ' + label, 'GET', '/object/public/pub/' + name, null, {}, { noKey: true })
}
const special = 'a?b&c+d e/f?g&h+i j'
const specialEnc = encodeURIComponent(special).replace(/%2F/g, '/')
T('upload special', 'POST', '/object/pub/' + specialEnc, 'special', H({ 'content-type': 'text/plain', 'x-upsert': 'true' }))
T('download special', 'GET', '/object/public/pub/' + specialEnc, null, {}, { noKey: true })
T('sign special', 'POST', '/object/sign/pub/' + specialEnc, { expiresIn: 60 })
seq.push({ group: 'encoded', name: 'signed GET special', method: 'RAW', run: async () => {
    const a = await send(OFFICIAL, '', 'POST', '/object/sign/pub/' + specialEnc, { expiresIn: 60 })
    if (!a.body.includes('signedURL')) return []
    const u = JSON.parse(a.body).signedURL
    const [p, q] = u.split('?')
    return [{ name: 'GET signed special', method: 'GET', path: p.replace(/ /g, '%20') + '?' + q, noKey: true }]
} })
T('wild png', 'POST', '/object/wild/img.png', 'png', H({ 'content-type': 'image/png' }))
T('wild svg', 'POST', '/object/wild/img.svg', '<svg/>', H({ 'content-type': 'image/svg+xml' }))
T('wild json', 'POST', '/object/wild/data.json', '{}', H({ 'content-type': 'application/json' }))
T('wild rejected', 'POST', '/object/wild/note.txt', 'txt', H({ 'content-type': 'text/plain' }))

G('ranges')
T('range reversed', 'GET', '/object/pub/hello.txt', null, H({ Range: 'bytes=5-2' }))
T('range suffix longer', 'GET', '/object/pub/hello.txt', null, H({ Range: 'bytes=-100' }))
T('range past end', 'GET', '/object/pub/hello.txt', null, H({ Range: 'bytes=0-1000' }))
T('range zero suffix', 'GET', '/object/pub/hello.txt', null, H({ Range: 'bytes=-0' }))
T('range HEAD', 'HEAD', '/object/pub/hello.txt', null, H({ Range: 'bytes=0-4' }))
T('IMS huge year', 'GET', '/object/pub/hello.txt', null, H({ 'If-Modified-Since': 'Thu, 31 Dec 999999999 19:02:15 GMT' }))
T('IMS huge day', 'GET', '/object/pub/hello.txt', null, H({ 'If-Modified-Since': 'Thu, 99 Dec 2026 19:02:15 GMT' }))
T('IMS huge time', 'GET', '/object/pub/hello.txt', null, H({ 'If-Modified-Since': 'Thu, 31 Dec 2026 99:99:99 GMT' }))
T('cacheControl OWS trim', 'POST', '/object/pub/cc.txt', 'x', H({ 'content-type': 'text/plain', 'cache-control': 'max-age=1\t' }))
const ccMp = MP('CCB', [
    'Content-Disposition: form-data; name=""; filename="cc.txt"\r\nContent-Type: text/plain\r\n\r\nhello',
    'Content-Disposition: form-data; name="cacheControl"\r\n\r\n3600\r\nX: evil'
])
T('cacheControl control in form', 'POST', '/object/pub/cc2.txt', ccMp.body, ccMp.headers)
T('upload xhtml', 'POST', '/object/pub/page.xhtml', '<html/>', H({ 'content-type': 'application/xhtml+xml' }))
T('GET xhtml', 'GET', '/object/public/pub/page.xhtml', null, {}, { noKey: true })
T('bucket search literal pct', 'GET', '/bucket?search=%25')
T('bucket search literal underscore', 'GET', '/bucket?search=_')

G('retry')
T('move conflict seed dest', 'POST', '/object/pub/dest.txt', 'original dest', H({ 'content-type': 'text/plain', 'x-upsert': 'true' }))
T('move conflict seed src', 'POST', '/object/pub/src.txt', 'original src', H({ 'content-type': 'text/plain', 'x-upsert': 'true' }))
T('move into existing', 'POST', '/object/move', { bucketId: 'pub', sourceKey: 'src.txt', destinationKey: 'dest.txt' })
T('move conflict src intact', 'GET', '/object/public/pub/src.txt', null, {}, { noKey: true })
T('move conflict dest intact', 'GET', '/object/public/pub/dest.txt', null, {}, { noKey: true })
T('seed no-policy move src', 'POST', '/object/pub_np/src.txt', 'keep me', H({ 'content-type': 'text/plain' }))
T('anon move refused', 'POST', '/object/move', { bucketId: 'pub_np', sourceKey: 'src.txt', destinationKey: 'dst.txt' }, {}, { key: 'anon' })
T('no-policy src intact', 'GET', '/object/public/pub_np/src.txt', null, {}, { noKey: true })
seq.push({ group: 'retry', name: '20 parallel upserts', method: 'RAW', run: async () => {
    const statuses = []
    for (const [port, prefix] of [[OFFICIAL, ''], [OURS, '/storage/v1']]) {
        const rs = await Promise.all(Array.from({ length: 20 }, (_, i) =>
            send(port, prefix, { method: 'POST', path: '/object/pub/parallel.txt', body: 'body-' + i,
                headers: { 'content-type': 'text/plain', 'x-upsert': 'true' } })))
        statuses.push(rs.filter(r => r.status === 200).length)
    }
    const rows = []
    for (const db of ['storage_a', 'storage_b']) {
        const out = execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-d', db, '-Atc',
            "select count(*) from storage.objects where bucket_id='pub' and name='parallel.txt'"], { encoding: 'utf8' }).trim()
        rows.push(out)
    }
    // Our content-addressed disk store must hold exactly one file per live DB row.
    const allRows = execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-d', 'storage_b', '-Atc',
        'select count(*) from storage.objects where archived_at is null'], { encoding: 'utf8' }).trim()
    // With Floci as the blob store the local folder is empty; count Floci objects for live rows.
    let files
    if (process.env.FLOCI) {
      const live = execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-d', 'storage_b', '-Atc',
        'select version from storage.objects where archived_at is null'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
      const keys = execFileSync('curl', ['-s', 'http://127.0.0.1:4566/files?list-type=2&prefix=stub/'], { encoding: 'utf8' }).match(/<Key>([^<]+)<\/Key>/g) ?? []
      files = keys.filter(k => live.some(v => k.includes(v))).length
    } else {
      files = execFileSync('find', ['/tmp/bloodbase-files-' + OURS, '-type', 'f'], { encoding: 'utf8' })
        .trim().split('\n').filter(Boolean).length
    }
    const okA = rows[0] === '1' && statuses[0] > 0
    const okB = rows[1] === '1' && Number(allRows) === files && statuses[1] > 0
    if (SHOW) console.log(`CUSTOM parallel upserts: statuses=${statuses.join('/')} rows=${rows[0]}/${rows[1]} files=${files}/${allRows}`)
    return [{ name: '20 parallel upserts leave one row and one file', method: 'GET', path: '/object/info/pub/parallel.txt',
        custom: [String(okA), String(okB)] }]
} })

G('hostile')
for (const [name, path] of [
    ['dot dot', '/object/pub/a%2F..%2Fsecret.txt'],
    ['dot', '/object/pub/a%2F.%2Fb.txt'],
    ['nul', '/object/pub/%00bad.txt'],
    ['control', '/object/pub/a%01b.txt'],
    ['backslash', '/object/pub/a%5Cb.txt'],
    ['non ascii', '/object/pub/%C3%A9.txt'],
    ['empty name', '/object/pub/'],
    ['long name', '/object/pub/' + 'a'.repeat(1025)]
]) T('upload ' + name, 'POST', path, 'x', H({ 'content-type': 'text/plain', 'x-upsert': 'true' }))
T('download CRLF disposition', 'GET', '/object/pub/hello.txt?download=a%0D%0AX%3Aevil')
T('bad json', 'POST', '/bucket', '{bad json', H({ 'content-type': 'application/json' }))
T('501 image transform', 'GET', '/render/image/authenticated/pub/hello.txt')
T('501 tus', 'POST', '/tus/foo', 'x')

let tally = {}
let diffs = 0
async function compare(step) {
    if (ONLY && step.group !== ONLY) return
    if (step.custom) {
        const t = tally[step.group] ??= [0, 0]
        t[1]++
        if (SHOW) console.log(`CUSTOM ${step.group}/${step.name}: ${JSON.stringify(step.custom)}`)
        if (JSON.stringify(step.custom[0]) === JSON.stringify(step.custom[1])) t[0]++
        else {
            diffs++
            if (SHOW) console.log(`\nDIFF ${step.group}/${step.name}: ${JSON.stringify(step.custom)}`)
        }
        return
    }
    let extra = []
    if (step.method === 'RAW') {
        extra = await step.run()
        for (const e of extra) await compare({ ...e, group: step.group })
        return
    }
    const a = normalize(await send(OFFICIAL, '', step), step.sortArray)
    const b = normalize(await send(OURS, '/storage/v1', step), step.sortArray)
    const t = tally[step.group] ??= [0, 0]
    t[1]++
    if (JSON.stringify(a) === JSON.stringify(b)) t[0]++
    else {
        diffs++
        if (SHOW) {
            console.log(`\nDIFF ${step.group}/${step.name}: ${step.method} ${step.path}`)
            console.log('  official:', JSON.stringify(a).slice(0, 900))
            console.log('  bloodbase:', JSON.stringify(b).slice(0, 900))
        }
    }
}
for (const s of seq) await compare(s)
let eq = 0, total = 0
for (const [k, [e, n]] of Object.entries(tally).sort()) {
    console.log(`${k.padEnd(14)} ${e}/${n}`)
    eq += e; total += n
}
console.log(`total          ${eq}/${total}${diffs ? ` (${diffs} differences${SHOW ? '' : ', rerun with --show'})` : ''}`)
process.exit(eq < total ? 1 : 0)
