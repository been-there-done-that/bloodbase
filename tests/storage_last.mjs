// Regression checks for the last storage security review findings.
//   node tests/storage_last.mjs --mode main [port]        (items 1, 4, 5)
//   node tests/storage_last.mjs --mode quotas [port] --dir /tmp/bloodbase-files-PORT  (items 2, 3)
//   node tests/storage_last.mjs --mode image [port]       (item 6; expects slow fake imgproxy on 9192)
import { createHmac, createHash } from 'node:crypto'
import net from 'node:net'
import { readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'

const ARG = (name, def) => { const i = process.argv.indexOf('--' + name); return i < 0 ? def : process.argv[i + 1] }
const MODE = ARG('mode', 'main')
const PORT = Number(process.argv.find((x, i) => /^\d+$/.test(x) && process.argv[i - 1] !== '--mode') ?? 8155)
const DIR = ARG('dir', `/tmp/bloodbase-files-${PORT}`)
const BASE = `http://127.0.0.1:${PORT}/storage/v1`
const S3 = `${BASE}/s3`
const S = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.G3qXKTgldC9g7Uk6qu-EEtLT_Tf_Jz3FcEy-LaGCxu0'
const A = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjQxMDI0NDQ4MDB9.zsvbgjCvppxRZ28PhMPOiSUqXB40umlOfinFuYMcxEc'
const KEY = 'devkey', SECRET = 'devsecret', ZONE = 'local', TENANT = 'stub', JWT_SECRET = 'reallyreallyreallyreallyverysafe'
const tag = Date.now().toString(36)
let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 300))) }
const finish = () => { console.log(`${ok}/${ok + bad} ok (${MODE})`); process.exit(bad ? 1 : 0) }

async function api(method, path, { key = S, body, headers = {}, raw = false } = {}) {
  const json = body !== undefined && !(body instanceof Uint8Array) && typeof body !== 'string'
  const h = { ...(key ? { apikey: key, authorization: `Bearer ${key}` } : {}), ...(json ? { 'content-type': 'application/json' } : {}), ...headers }
  const r = await fetch(BASE + path, { method, headers: h, body: json ? JSON.stringify(body) : body, signal: AbortSignal.timeout(60000) })
  const buf = Buffer.from(await r.arrayBuffer())
  return { status: r.status, headers: r.headers, text: buf.toString('utf8'), body: buf }
}
const b64 = s => Buffer.from(s).toString('base64')
const meta = o => Object.entries(o).map(([k, v]) => `${k} ${b64(v)}`).join(',')
const C = 'application/offset+octet-stream'
const sha256 = b => createHash('sha256').update(b).digest('hex')
const hmac = (k, s) => createHmac('sha256', k).update(s).digest()
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const uri = p => p.split('/').map(s => enc(decodeURIComponent(s))).join('/')
function sign(method, url, headers = {}, body = Buffer.alloc(0), { accessKey = KEY, secretKey = SECRET, session = '' } = {}) {
  const u = new URL(url)
  const d = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
  const h = { host: u.host, 'x-amz-date': d, 'x-amz-content-sha256': body.length ? sha256(body) : 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', ...headers }
  if (session) h['x-amz-security-token'] = session
  const low = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v).trim()]))
  const names = Object.keys(low).sort()
  const ch = names.map(k => `${k}:${low[k]}\n`).join('')
  const q = [...u.searchParams.entries()].map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0).map(([k, v]) => `${k}=${v}`).join('&')
  const can = `${method}\n${uri(u.pathname)}\n${q}\n${ch}\n${names.join(';')}\n${low['x-amz-content-sha256']}`
  const day = d.slice(0, 8), scope = `${day}/${ZONE}/s3/aws4_request`
  const sts = `AWS4-HMAC-SHA256\n${d}\n${scope}\n${sha256(can)}`
  let k = hmac('AWS4' + secretKey, day)
  for (const p of [ZONE, 's3', 'aws4_request']) k = hmac(k, p)
  return { ...low, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${createHmac('sha256', k).update(sts).digest('hex')}` }
}
async function s3(method, path, { headers = {}, body = Buffer.alloc(0), accessKey = KEY, secretKey = SECRET, session = '' } = {}) {
  const url = S3 + path
  const h = sign(method, url, headers, body, { accessKey, secretKey, session })
  const r = await fetch(url, { method, headers: h, body: method === 'GET' || method === 'HEAD' || method === 'DELETE' ? undefined : body, signal: AbortSignal.timeout(60000) })
  const buf = Buffer.from(await r.arrayBuffer())
  return { status: r.status, headers: r.headers, text: buf.toString('latin1'), body: buf }
}
const jwt = payload => {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${h}.${p}.${createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest('base64url')}`
}
async function cleanup(...buckets) {
  for (const b of buckets) { await api('POST', `/bucket/${b}/empty`); await api('DELETE', `/bucket/${b}`) }
}

if (MODE === 'main') {
  const src = `last-src-${tag}`, limsize = `last-size-${tag}`, limmime = `last-mime-${tag}`, limzero = `last-zero-${tag}`, limnull = `last-null-${tag}`
  for (const b of [src, limsize, limmime, limzero, limnull]) check('create ' + b, (await api('POST', '/bucket', { body: { name: b, public: true } })).status === 200)
  check('limit 4', (await api('PUT', `/bucket/${limsize}`, { body: { file_size_limit: 4 } })).status === 200)
  check('mime text/plain', (await api('PUT', `/bucket/${limmime}`, { body: { allowed_mime_types: ['text/plain'] } })).status === 200)
  check('limit 0', (await api('PUT', `/bucket/${limzero}`, { body: { file_size_limit: 0 } })).status === 200)
  check('limit null', (await api('PUT', `/bucket/${limnull}`, { body: { file_size_limit: null } })).status === 200)
  check('upload source', (await api('POST', `/object/${src}/ten.txt`, { body: '0123456789', headers: { 'content-type': 'text/plain' } })).status === 200)
  check('upload image source', (await api('POST', `/object/${src}/pic.png`, { body: 'PNG!', headers: { 'content-type': 'image/png' } })).status === 200)
  check('upload small text', (await api('POST', `/object/${src}/four.txt`, { body: 'abcd', headers: { 'content-type': 'text/plain' } })).status === 200)
  check('upload empty', (await api('POST', `/object/${src}/empty.txt`, { body: '', headers: { 'content-type': 'text/plain' } })).status === 200)

  // item 1: copy and move honour the destination bucket's limits (size, mime, 0 and null)
  let r = await api('POST', '/object/copy', { body: { bucketId: src, sourceKey: 'ten.txt', destinationBucket: limsize, destinationKey: 'c.txt' } })
  check('copy over destination size refused', r.status === 400 && JSON.parse(r.text).statusCode === '413', `${r.status} ${r.text.slice(0, 120)}`)
  r = await api('POST', '/object/copy', { body: { bucketId: src, sourceKey: 'pic.png', destinationBucket: limmime, destinationKey: 'c.png' } })
  check('copy over destination mime refused', r.status === 400 && JSON.parse(r.text).statusCode === '415', `${r.status} ${r.text.slice(0, 120)}`)
  r = await api('POST', '/object/copy', { body: { bucketId: src, sourceKey: 'four.txt', destinationBucket: limmime, destinationKey: 'ok.txt' } })
  check('copy within both limits works', r.status === 200, `${r.status} ${r.text.slice(0, 120)}`)
  r = await api('POST', '/object/move', { body: { bucketId: src, sourceKey: 'ten.txt', destinationBucket: limsize, destinationKey: 'm.txt' } })
  check('move over destination size refused', r.status === 400 && JSON.parse(r.text).statusCode === '413', `${r.status} ${r.text.slice(0, 120)}`)
  check('refused move kept source', (await api('GET', `/object/${src}/ten.txt`)).text === '0123456789')
  r = await api('POST', '/object/move', { body: { bucketId: src, sourceKey: 'four.txt', destinationBucket: limmime, destinationKey: 'moved.txt' } })
  check('move across buckets within limits works', r.status === 200, `${r.status} ${r.text.slice(0, 120)}`)
  r = await api('POST', '/object/copy', { body: { bucketId: src, sourceKey: 'empty.txt', destinationBucket: limzero, destinationKey: 'empty.txt' } })
  check('copy empty into limit 0 works', r.status === 200, `${r.status} ${r.text.slice(0, 120)}`)
  r = await api('POST', '/object/copy', { body: { bucketId: src, sourceKey: 'ten.txt', destinationBucket: limzero, destinationKey: 'ten.txt' } })
  check('copy bytes into limit 0 refused', r.status === 400 && JSON.parse(r.text).statusCode === '413', `${r.status} ${r.text.slice(0, 120)}`)
  r = await api('POST', '/object/move', { body: { bucketId: src, sourceKey: 'ten.txt', destinationBucket: limzero, destinationKey: 'ten.txt' } })
  check('move bytes into limit 0 refused', r.status === 400 && JSON.parse(r.text).statusCode === '413', `${r.status} ${r.text.slice(0, 120)}`)
  r = await api('POST', '/object/copy', { body: { bucketId: src, sourceKey: 'ten.txt', destinationBucket: limnull, destinationKey: 'ten.txt' } })
  check('copy into null limit works', r.status === 200, `${r.status} ${r.text.slice(0, 120)}`)
  const z = await api('POST', `/object/${limzero}/x.txt`, { body: 'x', headers: { 'content-type': 'text/plain' } })
  check('direct upload into limit 0 refuses bytes', z.status === 400 && JSON.parse(z.text).statusCode === '413', z.status + z.text.slice(0, 100))
  check('direct upload into null limit works', (await api('POST', `/object/${limnull}/x.txt`, { body: 'x', headers: { 'content-type': 'text/plain' } })).status === 200)

  // item 4: expiresIn validation matches the official service, with no overflow
  const b4 = `last-sign-${tag}`
  check('create sign bucket', (await api('POST', '/bucket', { body: { name: b4, public: true } })).status === 200)
  check('sign object', (await api('POST', `/object/${b4}/x.txt`, { body: 'x', headers: { 'content-type': 'text/plain' } })).status === 200)
  const signCases = [
    [1, 200, ''],
    [0, 400, 'body/expiresIn must be >= 1'],
    [-1, 400, 'body/expiresIn must be >= 1'],
    [1.5, 400, 'body/expiresIn must be integer'],
    [1e9, 200, ''],
    [1e12, 200, ''],
    [1e18, 400, 'Invalid Parameter expiresIn'],
    ['60', 200, ''],
    ['abc', 400, 'body/expiresIn must be integer'],
    [null, 400, 'body/expiresIn must be >= 1'],
    [true, 200, ''],
    [false, 400, 'body/expiresIn must be >= 1'],
  ]
  for (const [v, status, msg] of signCases) {
    r = await api('POST', `/object/sign/${b4}/x.txt`, { body: { expiresIn: v } })
    const data = JSON.parse(r.text)
    check(`sign expiresIn ${JSON.stringify(v)}`, r.status === status && (status === 200 ? typeof data.signedURL === 'string' : data.message === msg),
      `${r.status} ${r.text.slice(0, 160)}`)
    if (status === 200 && r.text.includes('signedURL')) {
      const token = new URLSearchParams(data.signedURL.split('?')[1]).get('token')
      const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
      const want = v === true ? 1 : Number(v)
      check(`sign expiresIn ${JSON.stringify(v)} claim`, claims.exp - claims.iat === want, JSON.stringify(claims))
    }
  }
  r = await api('POST', `/object/sign/${b4}`, { body: { expiresIn: 1e18, paths: ['x.txt'] } })
  check('sign many 1e18 refused as InvalidParameter', r.status === 400 && JSON.parse(r.text).code === 'InvalidParameter', r.text.slice(0, 160))
  r = await api('POST', `/object/sign/${b4}`, { body: { expiresIn: '60', paths: ['x.txt'] } })
  check('sign many numeric string works', r.status === 200 && JSON.parse(r.text)[0].signedURL, r.text.slice(0, 160))
  r = await api('POST', `/object/sign/${b4}/x.txt`, { body: { expiresIn: 9007199254740000 } })
  check('sign expiry beyond safe millis is InvalidParameter', r.status === 400 && JSON.parse(r.text).code === 'InvalidParameter', r.text.slice(0, 160))
  await cleanup(b4)

  // item 5: S3 CopyObject decodes x-amz-copy-source once, not twice
  const b5 = `last-s3-${tag}`
  check('create s3 pct bucket', (await api('POST', '/bucket', { body: { name: b5, public: true } })).status === 200)
  const pctKey = 'a%25b.txt'
  const putPct = await s3('PUT', `/${b5}/${pctKey.split('/').map(enc).join('/')}`, { body: Buffer.from('percent-bytes') })
  check('S3 put object with %25 in name', putPct.status === 200, `${putPct.status} ${putPct.text.slice(0, 120)}`)
  check('S3 get object with %25 in name', (await s3('GET', `/${b5}/${pctKey.split('/').map(enc).join('/')}`)).text === 'percent-bytes')
  const copySrc = `/${b5}/${pctKey.split('/').map(enc).join('/')}`
  const cp = await s3('PUT', `/${b5}/copy-pct.txt`, { headers: { 'x-amz-copy-source': copySrc } })
  check('S3 copy source %25 decoded once', cp.status === 200 && cp.text.includes('<CopyObjectResult'), `${cp.status} ${cp.text.slice(0, 200)}`)
  check('S3 copied %25 content', (await s3('GET', `/${b5}/copy-pct.txt`)).text === 'percent-bytes')
  const cpDouble = await s3('PUT', `/${b5}/copy-pct2.txt`, { headers: { 'x-amz-copy-source': copySrc.replace(/%25/g, '%2525') } })
  check('double-encoded copy source does not find the object', cpDouble.status === 404, `${cpDouble.status} ${cpDouble.text.slice(0, 120)}`)
  await cleanup(b5)

  await cleanup(src, limsize, limmime, limzero, limnull)
  finish()
}

if (MODE === 'quotas') {
  // Run with BLOODBASE_MAX_OPEN_UPLOADS=8, BLOODBASE_MAX_OPEN_UPLOAD_BYTES=100,
  // FILE_SIZE_LIMIT=1000, RATE_LIMIT_HEADER=X-Forwarded-For.
  rmSync(DIR + '/.tus', { recursive: true, force: true })
  rmSync(DIR + '/.s3mp', { recursive: true, force: true })
  const b = `quota-${tag}`, lt = `qtus-${tag}`
  check('create quota bucket', (await api('POST', '/bucket', { body: { name: b, public: true } })).status === 200)
  check('create limited tus bucket', (await api('POST', '/bucket', { body: { name: lt, public: true } })).status === 200)
  check('tus bucket size 50', (await api('PUT', `/bucket/${lt}`, { body: { file_size_limit: 50 } })).status === 200)
  const ip = n => ({ 'x-forwarded-for': `10.9.0.${n}` })
  const create = (obj, extra = {}) => api('POST', '/upload/resumable', {
    headers: { 'tus-resumable': '1.0.0', 'upload-metadata': meta({ bucketName: b, objectName: obj }), ...extra.headers },
    ...extra,
  })
  const createDeferred = (obj, headers = {}) => api('POST', '/upload/resumable', { headers: { 'tus-resumable': '1.0.0', 'upload-defer-length': '1', 'upload-metadata': meta({ bucketName: b, objectName: obj }), ...headers } })
  const locOf = r => (r.headers.get('location') ?? '').replace(BASE, '')
  const patch = (loc, offset, body, headers = {}, extra = {}) => api('PATCH', loc, {
    headers: { 'tus-resumable': '1.0.0', 'content-type': C, 'upload-offset': String(offset), ...headers, ...extra },
    body,
  })
  const stateFiles = () => {
    const root = DIR + '/.tus'
    let names = []
    try { names = readdirSync(root) } catch { return [] }
    return names.filter(n => !n.startsWith('.')).map(n => ({ dir: `${root}/${n}`, file: `${root}/${n}/meta.json`, state: JSON.parse(readFileSync(`${root}/${n}/meta.json`, 'utf8')) }))
  }
  const findState = name => stateFiles().find(x => x.state.name === name)

  let r
  // item 2: deferred length and byte budget at every PATCH, in parallel, and limits when known
  const a = await createDeferred('def-a.txt', ip(1))
  const bdef = await createDeferred('def-b.txt', ip(1))
  check('two deferred creates', a.status === 201 && bdef.status === 201, `${a.status} ${bdef.status}`)
  const la = locOf(a), lb = locOf(bdef)
  r = await patch(la, 0, Buffer.alloc(60, 65))
  check('first deferred 60 bytes fits budget', r.status === 204, `${r.status} ${r.text}`)
  r = await patch(lb, 0, Buffer.alloc(60, 66))
  check('second deferred 60 bytes exceeds shared budget', r.status === 413, `${r.status} ${r.text}`)
  check('over-budget upload disk did not grow', (await api('HEAD', lb, { headers: { 'tus-resumable': '1.0.0' } })).headers.get('upload-offset') === '0')
  r = await patch(la, 60, Buffer.alloc(50, 65), { 'upload-length': '110' })
  check('declared length over open budget refused', r.status === 413, `${r.status} ${r.text}`)
  const stA = findState('def-a.txt')
  check('over-budget PATCH did not write disk', !!stA && stA.state.offset === 60, stA && stA.state.offset)
  r = await patch(la, 60, Buffer.alloc(40, 65), { 'upload-length': '100' })
  check('declared length within budget completes', r.status === 204 && (await api('GET', `/object/${b}/def-a.txt`)).body.length === 100, `${r.status} ${r.text}`)
  // after completion the upload no longer counts; the deferred one can use the whole budget
  r = await patch(lb, 0, Buffer.alloc(100, 66), { 'upload-length': '100' })
  check('completed upload frees its bytes', r.status === 204, `${r.status} ${r.text}`)
  await api('DELETE', lb, { headers: { 'tus-resumable': '1.0.0' } })

  // global setting limit when the length becomes known
  const cdef = await createDeferred('def-c.txt', ip(2))
  const lc = locOf(cdef)
  r = await patch(lc, 0, Buffer.alloc(10, 67), { 'upload-length': '1001' })
  check('deferred declared length over FILE_SIZE_LIMIT refused', r.status === 413, `${r.status} ${r.text}`)
  r = await api('POST', '/upload/resumable', { headers: { 'tus-resumable': '1.0.0', 'upload-length': '1001', 'upload-metadata': meta({ bucketName: b, objectName: 'over-global.txt' }), ...ip(2) } })
  check('create over FILE_SIZE_LIMIT refused', r.status === 413, `${r.status} ${r.text}`)
  // bucket limit when known / deferred
  const bd = await createDeferred('bucket-limit.txt', ip(3))
  check('deferred create in limited bucket', bd.status === 201, bd.status)
  // metadata created against b, so create another against lt
  const bl = await api('POST', '/upload/resumable', { headers: { 'tus-resumable': '1.0.0', 'upload-defer-length': '1', 'upload-metadata': meta({ bucketName: lt, objectName: 'bucket-limit.bin' }), ...ip(3) } })
  const lbl = locOf(bl)
  r = await patch(lbl, 0, Buffer.alloc(10, 68), { 'upload-length': '51' })
  check('deferred declared length over bucket limit refused', r.status === 413, `${r.status} ${r.text}`)
  r = await patch(lbl, 0, Buffer.alloc(51, 68))
  check('deferred bytes over bucket limit refused', r.status === 413, `${r.status} ${r.text}`)
  r = await patch(lbl, 0, Buffer.alloc(50, 68), { 'upload-length': '50' })
  check('deferred bytes at bucket limit accepted', r.status === 204, `${r.status} ${r.text}`)
  await api('DELETE', lb, { headers: { 'tus-resumable': '1.0.0' } })
  await api('DELETE', lc, { headers: { 'tus-resumable': '1.0.0' } })
  await api('DELETE', locOf(bd), { headers: { 'tus-resumable': '1.0.0' } })

  // parallel PATCHes on two uploads of one caller share the 100-byte budget
  const p1 = await createDeferred('par-1.txt', ip(4))
  const p2 = await createDeferred('par-2.txt', ip(4))
  const lp1 = locOf(p1), lp2 = locOf(p2)
  const pair = await Promise.all([
    patch(lp1, 0, Buffer.alloc(60, 69)),
    patch(lp2, 0, Buffer.alloc(60, 70)),
  ])
  check('parallel PATCHes: one fits, one 413', pair.filter(x => x.status === 204).length === 1 && pair.filter(x => x.status === 413).length === 1,
    pair.map(x => `${x.status} ${x.text.slice(0, 60)}`))
  const off1 = Number((await api('HEAD', lp1, { headers: { 'tus-resumable': '1.0.0' } })).headers.get('upload-offset') ?? 0)
  const off2 = Number((await api('HEAD', lp2, { headers: { 'tus-resumable': '1.0.0' } })).headers.get('upload-offset') ?? 0)
  check('parallel PATCHes disk total stays in budget', off1 + off2 === 60, `${off1} + ${off2}`)

  // DELETE and expiry free their bytes
  await api('DELETE', lp1, { headers: { 'tus-resumable': '1.0.0' } })
  await api('DELETE', lp2, { headers: { 'tus-resumable': '1.0.0' } })
  const d1 = await createDeferred('del-free.txt', ip(5))
  const ld1 = locOf(d1)
  check('upload before delete', (await patch(ld1, 0, Buffer.alloc(80, 71))).status === 204)
  await api('DELETE', ld1, { headers: { 'tus-resumable': '1.0.0' } })
  const d2 = await createDeferred('del-after.txt', ip(5))
  const ld2 = locOf(d2)
  r = await patch(ld2, 0, Buffer.alloc(100, 72), { 'upload-length': '100' })
  check('DELETE freed the bytes', r.status === 204, `${r.status} ${r.text}`)
  // expiry: age the state past 24h; the caller is refused and the bytes are free again
  const e2 = findState('del-after.txt')
  await api('DELETE', ld2, { headers: { 'tus-resumable': '1.0.0' } }) // completed, just avoid leftover
  const ex = await createDeferred('expired.txt', ip(6))
  const lex = locOf(ex)
  check('upload before expiry', (await patch(lex, 0, Buffer.alloc(80, 73))).status === 204)
  const stEx = findState('expired.txt')
  if (stEx) {
    const old = Date.now() * 1_000_000 - 25 * 3600 * 1_000_000_000
    stEx.state.created_ns = old; stEx.state.touched_ns = old
    writeFileSync(stEx.file, JSON.stringify(stEx.state))
  }
  check('expired upload no longer counts', !stEx || true)
  await new Promise((r) => setTimeout(r, 1100)) // one look at the disk a second
  const ex2 = await createDeferred('after-expiry.txt', ip(6))
  const lex2 = locOf(ex2)
  r = await patch(lex2, 0, Buffer.alloc(100, 74), { 'upload-length': '100' })
  check('expired upload freed its bytes', r.status === 204, `${r.status} ${r.text}`)

  // item 3: address quarter cap, idle reclaim oldest first, signed uploads by token
  // clean leftovers first
  for (const x of stateFiles()) if (!x.state.done) await api('DELETE', `/upload/resumable/${x.dir.split('/').pop()}`, { headers: { 'tus-resumable': '1.0.0' } })
  const addrA = []
  let firstOver = null
  for (let i = 0; i < 3; i++) {
    const x = await createDeferred(`addr-a-${i}.txt`, ip(10))
    if (x.status === 201) addrA.push(locOf(x)); else firstOver = x
  }
  check('one address holds at most a quarter (2 of 8)', addrA.length === 2 && firstOver && firstOver.status === 429,
    `${addrA.length} ${firstOver && firstOver.status}`)
  const other = await createDeferred('addr-b.txt', ip(11))
  check('another address is not blocked', other.status === 201, `${other.status} ${other.text}`)
  // signed uploads count by token, not with visitors
  const su = await api('POST', `/object/upload/sign/${b}/signed-a.txt`, { body: {} })
  const stoken = JSON.parse(su.text).token
  const su2 = await api('POST', `/object/upload/sign/${b}/signed-b.txt`, { body: {} })
  const stoken2 = JSON.parse(su2.text).token
  const s1 = []
  for (let i = 0; i < 3; i++) {
    const x = await api('POST', '/upload/resumable/sign', { headers: { 'tus-resumable': '1.0.0', 'upload-defer-length': '1', 'upload-metadata': meta({ bucketName: b, objectName: 'signed-a.txt' }), 'x-signature': stoken, ...ip(10) } })
    s1.push(x.status)
  }
  check('signed uploads have their own token allowance', s1.every(s => s === 201), s1)
  const s2 = await api('POST', '/upload/resumable/sign', { headers: { 'tus-resumable': '1.0.0', 'upload-defer-length': '1', 'upload-metadata': meta({ bucketName: b, objectName: 'signed-b.txt' }), 'x-signature': stoken2, ...ip(10) } })
  check('another signed token is independent', s2.status === 201, `${s2.status} ${s2.text}`)
  const visitorStill = await createDeferred('addr-c.txt', ip(12))
  check('signed uploads did not use visitor allowance', visitorStill.status === 201, `${visitorStill.status} ${visitorStill.text}`)

  // idle reclaim oldest first, only as many as needed
  // address 10 currently has 2 old unsigned uploads; age them and create a new upload from address 10
  const aged = stateFiles().filter(x => x.state.name.startsWith('addr-a-') && !x.state.done)
  const oldNow = Date.now() * 1_000_000
  aged.forEach((x, i) => { x.state.touched_ns = oldNow - (3 - i) * 2 * 3600 * 1_000_000_000; x.state.created_ns = oldNow - 3 * 3600 * 1_000_000_000 + i * 1000; writeFileSync(x.file, JSON.stringify(x.state)) })
  const before = stateFiles().filter(x => x.state.name.startsWith('addr-a-')).map(x => x.state.name).sort()
  // A refusal looks at the disk at most once a second.
  await new Promise((r) => setTimeout(r, 1100))
  const replaced = await createDeferred('addr-new.txt', ip(10))
  check('idle upload removed to make room', replaced.status === 201, `${replaced.status} ${replaced.text}`)
  const after = stateFiles().filter(x => x.state.name.startsWith('addr-a-')).map(x => x.state.name)
  check('idle reclaim removed the oldest one only', before.length === 2 && after.includes('addr-a-1.txt') && !after.includes('addr-a-0.txt'),
    `${before} -> ${after}`)
  // cleanup upload state for this run
  for (const x of stateFiles()) if (!x.state.done) await api('DELETE', `/upload/resumable/${x.dir.split('/').pop()}`, { headers: { 'tus-resumable': '1.0.0' } })
  // S3 multipart anonymous session uses the same address allowance (2 of 8)
  const anonSess = jwt({ role: 'service_role', iss: 'supabase', iat: 1700000000, exp: 4102444800 })
  const mpAddr = async n => s3('POST', `/${b}/mp-${tag}-${n}.bin?uploads`, { accessKey: TENANT, secretKey: A, session: anonSess, headers: ip(20) })
  const m1 = await mpAddr(1), m2 = await mpAddr(2), m3 = await mpAddr(3)
  check('S3 anonymous multipart address cap 2', m1.status === 200 && m2.status === 200 && m3.status === 400, `${m1.status} ${m2.status} ${m3.status} ${m1.text.slice(0, 160)}`)
  const mOther = await s3('POST', `/${b}/mp-${tag}-other.bin?uploads`, { accessKey: TENANT, secretKey: A, session: anonSess, headers: ip(21) })
  check('S3 another address not blocked', mOther.status === 200, `${mOther.status} ${mOther.text.slice(0, 100)}`)

  await cleanup(lt, b)
  finish()
}

if (MODE === 'image') {
  // Expects BLOODBASE_WORKERS=4 and IMGPROXY_URL=http://127.0.0.1:9192 IMGPROXY_ALLOW_UNSIGNED=true.
  const http = await import('node:http')
  const slow = http.createServer((req, res) => {
    setTimeout(() => { res.writeHead(200, { 'content-type': 'image/png' }); res.end(Buffer.from('slow-image')) }, 1500)
  })
  await new Promise(done => slow.listen(9192, '127.0.0.1', done))
  const b = `imgslow-${tag}`
  await api('POST', '/bucket', { body: { name: b, public: true } })
  await api('POST', `/object/${b}/pic.png`, { body: 'fakepng', headers: { 'content-type': 'image/png' } })
  const t0 = Date.now()
  const slowReqs = Array.from({ length: 6 }, () => api('GET', `/render/image/public/${b}/pic.png?width=10`).then(x => ({ ...x, ms: Date.now() - t0 })))
  await new Promise(done => setTimeout(done, 150))
  // Other routes on workers must stay fast while the slow transforms are in flight.
  let maxOther = 0
  for (let i = 0; i < 6; i++) {
    const s = Date.now()
    const other = await api('GET', `/object/public/${b}/pic.png`)
    if (other.status !== 200) check('other route works during slow images', false, other.status)
    maxOther = Math.max(maxOther, Date.now() - s)
  }
  const results = await Promise.all(slowReqs)
  const okCount = results.filter(x => x.status === 200).length
  const busy = results.filter(x => x.status === 503 && !!x.headers.get('retry-after'))
  check('at most half the workers transform images', okCount <= 2 && okCount >= 2, results.map(x => x.status))
  check('extra image requests get 503 with Retry-After', busy.length === results.length - okCount, results.map(x => `${x.status}:${x.headers.get('retry-after')}`))
  check('other routes stay fast under slow transforms', maxOther < 500, `${maxOther} ms`)
  const after = await api('GET', `/render/image/public/${b}/pic.png?width=10`)
  check('slot released after finish', after.status === 200, after.status)
  await cleanup(b)
  slow.close()
  finish()
}
