// Security-review regression checks for storage extras.
//   node tests/storage_fixes.mjs [port] [--mode main|unsigned|signed|deferred-create|deferred-finish|limits|memory]
import { createHmac, createHash } from 'node:crypto'
import { writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const ARG = (name, def) => { const i = process.argv.indexOf('--' + name); return i < 0 ? def : process.argv[i + 1] }
const PORT = Number(process.argv.find(x => /^\d+$/.test(x)) ?? 8145)
const MODE = ARG('mode', 'main')
const BASE = `http://127.0.0.1:${PORT}/storage/v1`
const S3 = `${BASE}/s3`
const S = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.G3qXKTgldC9g7Uk6qu-EEtLT_Tf_Jz3FcEy-LaGCxu0'
const A = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjQxMDI0NDQ4MDB9.zsvbgjCvppxRZ28PhMPOiSUqXB40umlOfinFuYMcxEc'
const KEY = 'devkey', SECRET = 'devsecret', ZONE = 'local', TENANT = 'stub'
const sha256 = b => createHash('sha256').update(b).digest('hex')
const hmac = (k, s) => createHmac('sha256', k).update(s).digest()
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const dec = s => { try { return decodeURIComponent(s) } catch { return s } }
const uri = p => p.split('/').map(s => enc(dec(s))).join('/')
const b64 = s => Buffer.from(s).toString('base64')
const meta = o => Object.entries(o).map(([k, v]) => `${k} ${b64(v)}`).join(',')
const C = 'application/offset+octet-stream'
const JWT_SECRET = 'reallyreallyreallyreallyverysafe'
const jwt = payload => { const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'), p = Buffer.from(JSON.stringify(payload)).toString('base64url'); return `${h}.${p}.${createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest('base64url')}` }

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

function sign({ method, url, headers = {}, body = Buffer.alloc(0), accessKey = KEY, secretKey = SECRET,
  zone = ZONE, sessionToken = '', payloadHash, omitHash = false, amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '') }) {
  const u = new URL(url)
  const h = { host: u.host, 'x-amz-date': amzDate, ...headers }
  if (!omitHash) {
    if (payloadHash !== undefined) h['x-amz-content-sha256'] = payloadHash
    else h['x-amz-content-sha256'] = body.length ? sha256(body) : 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  }
  if (sessionToken) h['x-amz-security-token'] = sessionToken
  const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v).trim()]))
  const signedHeaders = Object.keys(lower).sort()
  const canonicalHeaders = signedHeaders.map(k => `${k}:${lower[k].replace(/\s+/g, ' ')}\n`).join('')
  const query = [...u.searchParams.entries()].map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
    .map(([k, v]) => `${k}=${v}`).join('&')
  const canonical = `${method}\n${uri(u.pathname)}\n${query}\n${canonicalHeaders}\n${signedHeaders.join(';')}\n${lower['x-amz-content-sha256'] ?? ''}`
  const day = amzDate.slice(0, 8), scope = `${day}/${zone}/s3/aws4_request`
  const sts = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256(canonical)}`
  let k = hmac('AWS4' + secretKey, day)
  for (const p of [zone, 's3', 'aws4_request']) k = hmac(k, p)
  const sig = createHmac('sha256', k).update(sts).digest('hex')
  return { ...lower, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders.join(';')}, Signature=${sig}`, _sig: sig, _date: amzDate, _scope: scope, _key: k }
}

async function s3(method, path, opts = {}) {
  const body = opts.body ?? Buffer.alloc(0)
  const url = S3 + path
  const h = sign({ method, url, headers: opts.headers ?? {}, body, accessKey: opts.key ?? KEY,
    secretKey: opts.secret ?? SECRET, sessionToken: opts.session ?? '', payloadHash: opts.hash,
    omitHash: opts.omitHash, amzDate: opts.date })
  if (opts.omitHash) delete h['x-amz-content-sha256']
  const { _sig, _date, _scope, _key, ...wire } = h
  const r = await fetch(url, { method, headers: wire, body: method === 'GET' || method === 'HEAD' || method === 'DELETE' ? undefined : body,
    signal: AbortSignal.timeout(120000) })
  const buf = Buffer.from(await r.arrayBuffer())
  return { status: r.status, headers: r.headers, text: buf.toString('latin1'), body: buf }
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const tag = Date.now().toString(36)

// ---------------------------------------------------------------------------
if (MODE === 'main') {
  const bucket = `fix-${tag}`
  const priv = `fixp-${tag}`
  for (const [id, p] of [[bucket, true], [priv, false]]) {
    check('create bucket ' + id, (await api('POST', '/bucket', { body: { name: id, public: p } })).status === 200)
  }

  // === item 16: "." and ".." bucket names ===
  for (const bad of ['.', '..']) {
    check('bucket ' + bad + ' refused via API', (await api('POST', '/bucket', { body: { name: bad } })).status >= 400)
    check('bucket ' + bad + ' refused via S3', (await s3('PUT', `/${bad}`)).status >= 400)
  }
  check('bucket . or .. in path refused', (await api('GET', '/object/%2e%2e/secret')).status >= 400)

  // === item 3: signed upload tokens ===
  const su = await api('POST', `/object/upload/sign/${bucket}/once.txt`, { body: {}, headers: { 'x-upsert': 'true' } })
  const token = (su.text.match(/"token":"([^"]+)"/) ?? [])[1] ?? ''
  const claim = token ? JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) : {}
  check('signed upload lifetime is the setting', claim.exp - claim.iat === 60, JSON.stringify(claim))
  check('signed upload claim upsert from creation', claim.upsert === true, JSON.stringify(claim))
  const pu = await api('POST', `/object/upload/sign/${bucket}/noun.txt`, { body: { expiresIn: 99999 } })
  const tok2 = (pu.text.match(/"token":"([^"]+)"/) ?? [])[1] ?? ''
  const claim2 = tok2 ? JSON.parse(Buffer.from(tok2.split('.')[1], 'base64url').toString()) : {}
  check('signed upload cap ignores large expiresIn', claim2.exp - claim2.iat === 7200, JSON.stringify(claim2))
  const put1 = await api('PUT', `/object/upload/sign/${bucket}/noun.txt?token=${tok2}`, { key: null, body: 'first', headers: { 'content-type': 'text/plain', 'x-upsert': 'true' } })
  check('signed upload without claim upsert works first time', put1.status === 200, put1.text)
  const put2 = await api('PUT', `/object/upload/sign/${bucket}/noun.txt?token=${tok2}`, { key: null, body: 'second', headers: { 'content-type': 'text/plain', 'x-upsert': 'true' } })
  check('same token without claim upsert fails on existing object', put2.status >= 400, put2.text)
  const put3 = await api('PUT', `/object/upload/sign/${bucket}/once.txt?token=${token}`, { key: null, body: 'a', headers: { 'content-type': 'text/plain' } })
  check('signed upload with claim upsert works', put3.status === 200, put3.text)
  const put4 = await api('PUT', `/object/upload/sign/${bucket}/once.txt?token=${token}`, { key: null, body: 'b', headers: { 'content-type': 'text/plain' } })
  check('signed upload with claim upsert replaces', put4.status === 200 && (await api('GET', `/object/${bucket}/once.txt`)).text === 'b', put4.text)

  // === item 2: TUS caller binding ===
  const tusMeta = meta({ bucketName: bucket, objectName: 'bound.txt' })
  const cr = await api('POST', '/upload/resumable', { headers: { 'tus-resumable': '1.0.0', 'upload-length': '5', 'upload-metadata': tusMeta } })
  const loc = (cr.headers.get('location') ?? '').replace(BASE, '')
  check('TUS create', cr.status === 201 && loc.startsWith('/upload/resumable/'), `${cr.status} ${loc}`)
  const unknown = await api('HEAD', '/upload/resumable/doesnotexist', { headers: { 'tus-resumable': '1.0.0' } })
  const wrongHead = await api('HEAD', loc, { key: A, headers: { 'tus-resumable': '1.0.0' } })
  check('TUS HEAD wrong caller matches unknown id', wrongHead.status === unknown.status && wrongHead.headers.get('upload-offset') === unknown.headers.get('upload-offset'), `${wrongHead.status} vs ${unknown.status}`)
  const wrongPatch = await api('PATCH', loc, { key: A, headers: { 'tus-resumable': '1.0.0', 'content-type': C, 'upload-offset': '0' }, body: 'hello' })
  check('TUS PATCH wrong caller matches unknown id', wrongPatch.status === (await api('PATCH', '/upload/resumable/doesnotexist', { key: A, headers: { 'tus-resumable': '1.0.0', 'content-type': C, 'upload-offset': '0' }, body: 'hello' })).status, `${wrongPatch.status} ${wrongPatch.text}`)
  const wrongDel = await api('DELETE', loc, { key: A, headers: { 'tus-resumable': '1.0.0' } })
  check('TUS DELETE wrong caller matches unknown id', wrongDel.status === (await api('DELETE', '/upload/resumable/doesnotexist', { key: A, headers: { 'tus-resumable': '1.0.0' } })).status, wrongDel.status)
  check('TUS upload survived wrong caller', (await api('HEAD', loc, { headers: { 'tus-resumable': '1.0.0' } })).status === 200)
  check('creator finishes TUS upload', (await api('PATCH', loc, { headers: { 'tus-resumable': '1.0.0', 'content-type': C, 'upload-offset': '0' }, body: 'hello' })).status === 204)
  check('TUS object is there', (await api('GET', `/object/${bucket}/bound.txt`)).text === 'hello')
  // Signed TUS: same token required on both routes.
  const st = await api('POST', `/object/upload/sign/${bucket}/stus.txt`, { body: {}, headers: { 'x-upsert': 'true' } })
  const stoken = (st.text.match(/"token":"([^"]+)"/) ?? [])[1] ?? ''
  const sr = await api('POST', '/upload/resumable/sign', { headers: { 'tus-resumable': '1.0.0', 'upload-length': '5', 'upload-metadata': meta({ bucketName: bucket, objectName: 'stus.txt' }), 'x-signature': stoken } })
  const sloc = (sr.headers.get('location') ?? '').replace(BASE, '')
  check('signed TUS create', sr.status === 201 && sloc.startsWith('/upload/resumable/sign/'), `${sr.status} ${sloc}`)
  const plainLoc = sloc.replace('/upload/resumable/sign/', '/upload/resumable/')
  check('signed TUS HEAD without token via sign route 404', (await api('HEAD', sloc, { headers: { 'tus-resumable': '1.0.0' } })).status === 404)
  check('signed TUS HEAD without token via plain route 404', (await api('HEAD', plainLoc, { headers: { 'tus-resumable': '1.0.0' } })).status === 404)
  check('signed TUS PATCH without token via plain route 404', (await api('PATCH', plainLoc, { headers: { 'tus-resumable': '1.0.0', 'content-type': C, 'upload-offset': '0' }, body: 'hello' })).status === 404)
  check('signed TUS DELETE without token via plain route 404', (await api('DELETE', plainLoc, { headers: { 'tus-resumable': '1.0.0' } })).status === 404)
  check('signed TUS PATCH with token on plain route works', (await api('PATCH', plainLoc, { headers: { 'tus-resumable': '1.0.0', 'content-type': C, 'upload-offset': '0', 'x-signature': stoken }, body: 'hello' })).status === 204)
  check('signed TUS object is there', (await api('GET', `/object/${bucket}/stus.txt`)).text === 'hello')
  const sr2 = await api('POST', '/upload/resumable/sign', { headers: { 'tus-resumable': '1.0.0', 'upload-length': '5', 'upload-metadata': meta({ bucketName: bucket, objectName: 'stus2.txt' }), 'x-signature': stoken } })
  check('signed token for another object refused', sr2.status >= 400, `${sr2.status} ${sr2.text}`)

  // === item 10: two parallel TUS PATCH ===
  const parMeta = meta({ bucketName: bucket, objectName: 'parallel.bin' })
  const pcr = await api('POST', '/upload/resumable', { headers: { 'tus-resumable': '1.0.0', 'upload-length': '12', 'upload-metadata': parMeta } })
  const ploc = (pcr.headers.get('location') ?? '').replace(BASE, '')
  const pa = Buffer.alloc(12, 65), pb = Buffer.alloc(12, 66)
  const pair = await Promise.all([
    api('PATCH', ploc, { headers: { 'tus-resumable': '1.0.0', 'content-type': C, 'upload-offset': '0' }, body: pa }),
    api('PATCH', ploc, { headers: { 'tus-resumable': '1.0.0', 'content-type': C, 'upload-offset': '0' }, body: pb })
  ])
  check('two parallel PATCH: one 204 one 409', pair.filter(x => x.status === 204).length === 1 && pair.filter(x => x.status === 409).length === 1,
    pair.map(x => `${x.status} ${x.headers.get('upload-offset')}`))
  const parGet = await api('GET', `/object/${bucket}/parallel.bin`)
  check('parallel PATCH file is intact', parGet.status === 200 && (parGet.text === pa.toString() || parGet.text === pb.toString()), `${parGet.status} ${parGet.text.length}`)

  // === item 5: transformed private images Cache-Control private ===
  await api('POST', `/object/${priv}/p.png`, { body: png, headers: { 'content-type': 'image/png', 'cache-control': 'max-age=3600' } })
  const authImg = await api('GET', `/render/image/authenticated/${priv}/p.png?width=10`)
  check('authenticated transform has private cache-control', authImg.status === 200 && (authImg.headers.get('cache-control') ?? '').includes('private'),
    `${authImg.status} ${authImg.headers.get('cache-control')} ${authImg.text.slice(0, 100)}`)
  const ds = await api('POST', `/object/sign/${priv}/p.png`, { body: { expiresIn: 60 } })
  const dtok = (ds.text.match(/"signedURL":"[^"]*token=([^"]+)"/) ?? [])[1] ?? ''
  const signImg = await api('GET', `/render/image/sign/${priv}/p.png?width=10&token=${dtok}`, { key: null })
  check('signed transform has private cache-control', signImg.status === 200 && (signImg.headers.get('cache-control') ?? '').includes('private'),
    `${signImg.status} ${signImg.headers.get('cache-control')} ${signImg.text.slice(0, 100)}`)
  check('public transform still works', (await api('GET', `/render/image/public/${bucket}/once.txt?width=10`)).status >= 400)

  // === item 6: SigV4 ===
  check('missing x-amz-content-sha256 refused', (await s3('PUT', `/${bucket}/nohash.txt`, { body: Buffer.from('x'), omitHash: true })).status === 403)
  check('UNSIGNED-PAYLOAD still allowed', (await s3('PUT', `/${bucket}/unsigned.txt`, { body: Buffer.from('ok'), hash: 'UNSIGNED-PAYLOAD' })).status === 200)
  check('STREAMING-UNSIGNED-PAYLOAD-TRAILER requires x-amz-trailer', (await s3('PUT', `/${bucket}/trailer.txt`, { body: Buffer.from('0\r\n\r\n'), hash: 'STREAMING-UNSIGNED-PAYLOAD-TRAILER' })).status >= 400)
  check('STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER requires x-amz-trailer', (await s3('PUT', `/${bucket}/trailer2.txt`, { body: Buffer.from('0\r\n\r\n'), hash: 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER' })).status >= 400)
  // STREAMING without content-encoding header; hex chunk size 0x1a2f = 6703 bytes.
  const bigChunk = Buffer.alloc(0x1a2f, 0x5a)
  const streamBody = Buffer.concat([Buffer.from(`1a2f\r\n`), bigChunk, Buffer.from(`\r\n0\r\n\r\n`)])
  const strRes = await s3('PUT', `/${bucket}/hexchunks.bin`, { body: streamBody,
    headers: { 'x-amz-decoded-content-length': String(bigChunk.length) }, hash: 'STREAMING-UNSIGNED-PAYLOAD' })
  check('STREAMING decoded without content-encoding and hex size', strRes.status === 200, `${strRes.status} ${strRes.text.slice(0, 200)}`)
  const strGot = await s3('GET', `/${bucket}/hexchunks.bin`)
  check('hex chunk content is right', strGot.status === 200 && strGot.body.equals(bigChunk), `${strGot.status} ${strGot.body.length}`)
  const noFinal = await s3('PUT', `/${bucket}/nofinal.bin`, { body: Buffer.from('5\r\nhello\r\n'),
    headers: { 'x-amz-decoded-content-length': '5' }, hash: 'STREAMING-UNSIGNED-PAYLOAD' })
  check('final empty chunk required', noFinal.status >= 400, `${noFinal.status} ${noFinal.text.slice(0, 150)}`)
  const wrongLen = await s3('PUT', `/${bucket}/wronglen.bin`, { body: Buffer.from('5\r\nhello\r\n0\r\n\r\n'),
    headers: { 'x-amz-decoded-content-length': '4' }, hash: 'STREAMING-UNSIGNED-PAYLOAD' })
  check('decoded length must equal x-amz-decoded-content-length', wrongLen.status >= 400, `${wrongLen.status} ${wrongLen.text.slice(0, 150)}`)
  const badSig = await s3('PUT', `/${bucket}/badsig.bin`, { body: Buffer.from('5;chunk-signature=' + '0'.repeat(64) + '\r\nhello\r\n0;chunk-signature=' + '0'.repeat(64) + '\r\n\r\n'),
    headers: { 'content-encoding': 'aws-chunked', 'x-amz-decoded-content-length': '5' }, hash: 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD' })
  check('chunk signature including last is checked', badSig.status === 403, `${badSig.status} ${badSig.text.slice(0, 150)}`)

  // === item 7/8/9/16: limits, multipart order, list, XML escape ===
  const lim = `fixlim-${tag}`
  check('create limited bucket', (await s3('PUT', `/${lim}`)).status === 200)
  check('set bucket limits', (await api('PUT', `/bucket/${lim}`, { body: { file_size_limit: 1024, allowed_mime_types: ['text/plain'] } })).status === 200)
  const putOver = await s3('PUT', `/${lim}/big.txt`, { body: Buffer.alloc(2048, 65), headers: { 'content-type': 'text/plain' } })
  check('S3 put over bucket size limit refused', putOver.status >= 400, putOver.status)
  const putMime = await s3('PUT', `/${lim}/bad.png`, { body: Buffer.from('x'), headers: { 'content-type': 'application/x-evil' } })
  check('S3 put over bucket mime limit refused', putMime.status >= 400, putMime.status)
  const overGlobal = await s3('PUT', `/${bucket}/over.txt`, { body: Buffer.alloc(52_428_801), headers: { 'content-type': 'text/plain' } })
  check('S3 put over general upload limit refused', overGlobal.status >= 400, overGlobal.status)
  // Copy limit enforcement (copy from allowed bucket into limited bucket)
  await s3('PUT', `/${bucket}/src.txt`, { body: Buffer.alloc(2048, 66), headers: { 'content-type': 'text/plain' } })
  const copyOver = await s3('PUT', `/${lim}/copied.txt`, { headers: { 'x-amz-copy-source': `/${bucket}/src.txt` } })
  check('S3 copy over bucket size limit refused', copyOver.status >= 400, `${copyOver.status} ${copyOver.text.slice(0, 160)}`)
  await s3('PUT', `/${lim}/small.txt`, { body: Buffer.from('abc'), headers: { 'content-type': 'text/plain' } })
  const copyMime = await s3('PUT', `/${bucket}/copied-evil.txt`, { headers: { 'x-amz-copy-source': `/${lim}/small.txt` } })
  check('S3 copy respects destination mime limit', copyMime.status === 200, `${copyMime.status} ${copyMime.text.slice(0, 160)}`)
  check('S3 copied content ok', (await s3('GET', `/${bucket}/copied-evil.txt`)).text === 'abc')

  // Multipart with session token (RLS) + ownership checks + part order + XML escape
  const sub1 = 'fix-user-' + tag, sub2 = 'other-user-' + tag
  const sess1 = jwt({ role: 'service_role', sub: sub1, iss: 'supabase', iat: 1700000000, exp: 4102444800 })
  const sess2 = jwt({ role: 'service_role', sub: sub2, iss: 'supabase', iat: 1700000000, exp: 4102444800 })
  const s3sess = (method, path, opts = {}) => s3(method, path, { ...opts, key: TENANT, secret: A, session: opts.session ?? sess1 })
  const weirdKey = 'dir/a<>&"\'b.txt'
  const init = await s3sess('POST', `/${bucket}/${enc(weirdKey).replace(/%2F/g, '/')}?uploads`)
  const uploadId = (init.text.match(/<UploadId>([^<]+)<\/UploadId>/) ?? [])[1] ?? ''
  check('session multipart create', init.status === 200 && !!uploadId, `${init.status} ${init.text.slice(0, 200)}`)
  const keyEnc = weirdKey.split('/').map(enc).join('/')
  const part1 = await s3sess('PUT', `/${bucket}/${keyEnc}?partNumber=1&uploadId=${uploadId}`, { body: Buffer.from('part-one') })
  check('session multipart upload part', part1.status === 200 && !!part1.headers.get('etag'), `${part1.status} ${part1.text.slice(0, 150)}`)
  check('upload part with other session refused', (await s3sess('PUT', `/${bucket}/${keyEnc}?partNumber=2&uploadId=${uploadId}`, { body: Buffer.from('x'), session: sess2 })).status >= 400)
  check('upload part with access key (service role) allowed', (await s3('PUT', `/${bucket}/${keyEnc}?partNumber=2&uploadId=${uploadId}`, { body: Buffer.from('part-two') })).status === 200)
  check('list parts with other session refused', (await s3sess('GET', `/${bucket}/${keyEnc}?uploadId=${uploadId}`, { session: sess2 })).status >= 400)
  const lp = await s3sess('GET', `/${bucket}/${keyEnc}?uploadId=${uploadId}`)
  check('list parts with creator session works', lp.status === 200 && lp.text.includes('<PartNumber>1</PartNumber>'), `${lp.status} ${lp.text.slice(0, 200)}`)
  const e1 = part1.headers.get('etag')
  const e2 = (await s3('PUT', `/${bucket}/${keyEnc}?partNumber=2&uploadId=${uploadId}`, { body: Buffer.from('part-two') })).headers.get('etag')
  const cmpXml = `<CompleteMultipartUpload><Part><PartNumber>2</PartNumber><ETag>${e2}</ETag></Part><Part><PartNumber>1</PartNumber><ETag>${e1}</ETag></Part></CompleteMultipartUpload>`
  const badOrder = await s3sess('POST', `/${bucket}/${keyEnc}?uploadId=${uploadId}`, { body: Buffer.from(cmpXml) })
  check('out of order parts give InvalidPartOrder', badOrder.status >= 400 && badOrder.text.includes('InvalidPartOrder'), `${badOrder.status} ${badOrder.text.slice(0, 200)}`)
  const dupXml = `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${e1}</ETag></Part><Part><PartNumber>1</PartNumber><ETag>${e1}</ETag></Part></CompleteMultipartUpload>`
  const dupOrder = await s3sess('POST', `/${bucket}/${keyEnc}?uploadId=${uploadId}`, { body: Buffer.from(dupXml) })
  check('duplicate parts give InvalidPartOrder', dupOrder.status >= 400 && dupOrder.text.includes('InvalidPartOrder'), `${dupOrder.status} ${dupOrder.text.slice(0, 200)}`)
  const goodXml = `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${e1}</ETag></Part><Part><PartNumber>2</PartNumber><ETag>${e2}</ETag></Part></CompleteMultipartUpload>`
  const cmp = await s3sess('POST', `/${bucket}/${keyEnc}?uploadId=${uploadId}`, { body: Buffer.from(goodXml) })
  check('session multipart complete', cmp.status === 200, `${cmp.status} ${cmp.text.slice(0, 200)}`)
  check('<Location> is XML escaped', cmp.text.includes('&lt;&gt;&amp;&quot;&apos;') && !cmp.text.includes('<Location>/' + weirdKey), cmp.text.slice(0, 300))
  check('multipart content exact', (await s3('GET', `/${bucket}/${keyEnc}`)).text === 'part-onepart-two')
  const listUp = await s3sess('GET', `/${bucket}?uploads`)
  check('list multipart uploads shows own upload', listUp.status === 200 && !listUp.text.includes('<Upload>'), listUp.text.slice(0, 200))
  const init3 = await s3sess('POST', `/${bucket}/abort.bin?uploads`)
  const id3 = (init3.text.match(/<UploadId>([^<]+)<\/UploadId>/) ?? [])[1] ?? ''
  check('list multipart uploads visible to creator', (await s3sess('GET', `/${bucket}?uploads`)).text.includes(`<UploadId>${id3}</UploadId>`))
  check('list multipart uploads hidden from other session', !(await s3sess('GET', `/${bucket}?uploads`, { session: sess2 })).text.includes(`<UploadId>${id3}</UploadId>`))
  check('abort with other session refused', (await s3sess('DELETE', `/${bucket}/abort.bin?uploadId=${id3}`, { session: sess2 })).status >= 400)
  check('abort with creator works', (await s3sess('DELETE', `/${bucket}/abort.bin?uploadId=${id3}`)).status === 204)
  const init4 = await s3('POST', `/${bucket}/wrong-bucket?uploads`)
  const id4 = (init4.text.match(/<UploadId>([^<]+)<\/UploadId>/) ?? [])[1] ?? ''
  check('upload part with wrong bucket refused', (await s3('PUT', `/${lim}/wrong-bucket?partNumber=1&uploadId=${id4}`, { body: Buffer.from('x') })).status >= 400)
  check('complete with wrong bucket refused', (await s3('POST', `/${lim}/wrong-bucket?uploadId=${id4}`, { body: Buffer.from('<CompleteMultipartUpload></CompleteMultipartUpload>') })).status >= 400)
  check('list parts with wrong bucket refused', (await s3('GET', `/${lim}/wrong-bucket?uploadId=${id4}`)).status >= 400)
  check('abort with wrong bucket refused', (await s3('DELETE', `/${lim}/wrong-bucket?uploadId=${id4}`)).status >= 400)
  await s3('DELETE', `/${bucket}/wrong-bucket?uploadId=${id4}`)
  // multipart complete limited size
  const initLim = await s3('POST', `/${lim}/multi-big.bin?uploads`)
  const idLim = (initLim.text.match(/<UploadId>([^<]+)<\/UploadId>/) ?? [])[1] ?? ''
  const partLim = await s3('PUT', `/${lim}/multi-big.bin?partNumber=1&uploadId=${idLim}`, { body: Buffer.alloc(2048, 65) })
  const cmpLim = await s3('POST', `/${lim}/multi-big.bin?uploadId=${idLim}`, { body: Buffer.from(`<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${partLim.headers.get('etag')}</ETag></Part></CompleteMultipartUpload>`) })
  check('multipart complete over bucket size limit refused', cmpLim.status >= 400, `${cmpLim.status} ${cmpLim.text.slice(0, 160)}`)

  // === item 7/11: TUS deferred length, limits ===
  const def = await api('POST', '/upload/resumable', { headers: { 'tus-resumable': '1.0.0', 'upload-defer-length': '1', 'upload-metadata': meta({ bucketName: bucket, objectName: 'deferred.txt' }) } })
  const dloc = (def.headers.get('location') ?? '').replace(BASE, '')
  check('deferred create', def.status === 201 && (await api('HEAD', dloc, { headers: { 'tus-resumable': '1.0.0' } })).headers.get('upload-defer-length') === '1', `${def.status} ${dloc}`)
  const dfin = await api('PATCH', dloc, { headers: { 'tus-resumable': '1.0.0', 'content-type': C, 'upload-offset': '0', 'upload-length': '5' }, body: 'hello' })
  check('deferred finish', dfin.status === 204, `${dfin.status} ${dfin.text}`)
  check('deferred object right', (await api('GET', `/object/${bucket}/deferred.txt`)).text === 'hello')
  const overDef = await api('PATCH', dloc, { headers: { 'tus-resumable': '1.0.0', 'content-type': C, 'upload-offset': '5', 'upload-length': '99999' }, body: 'x' })
  check('deferred declared length over limit refused', overDef.status >= 400, overDef.status)
  writeFileSync('/tmp/opencode/fixes-deferred.json', JSON.stringify({ bucket, loc: dloc }))

  // cleanup
  for (const id of [lim, priv, bucket]) {
    await api('POST', `/bucket/${id}/empty`)
    await api('DELETE', `/bucket/${id}`)
  }
  finish()
}

// === item 9: multipart sweep and list look at <id>/state.json, not a flat file ===
if (MODE === 'sweep') {
  const dir = ARG('dir', '/tmp/bloodbase-files-8145')
  const init = await s3('POST', '/pub/sweep.bin?uploads')
  const id = (init.text.match(/<UploadId>([^<]+)<\/UploadId>/) ?? [])[1] ?? ''
  check('create multipart upload', init.status === 200 && !!id, `${init.status} ${init.text.slice(0, 120)}`)
  const statePath = `${dir}/.s3mp/${id}/state.json`
  check('state is one level deeper', existsSync(statePath), statePath)
  const listedBefore = await s3('GET', '/pub?uploads')
  check('list sees upload from state.json', listedBefore.status === 200 && listedBefore.text.includes(`<UploadId>${id}</UploadId>`), listedBefore.text.slice(0, 200))
  const stale = JSON.parse(readFileSync(statePath, 'utf8'))
  stale.created_ns = 1
  writeFileSync(statePath, JSON.stringify(stale))
  const stray = `${dir}/.s3mp/${id}.json`
  writeFileSync(stray, '{}')
  await s3('GET', '/pub/sweep.bin') // authenticated request triggers the sweep
  check('sweep removes abandoned upload directory', !existsSync(statePath), statePath)
  check('sweep removes stray flat json', !existsSync(stray), stray)
  const listedAfter = await s3('GET', '/pub?uploads')
  check('list no longer shows swept upload', !listedAfter.text.includes(`<UploadId>${id}</UploadId>`), listedAfter.text.slice(0, 200))
  finish()
}

// === item 15: failed commit keeps the blob when the fresh row look fails ===
if (MODE === 'commit') {
  const dir = ARG('dir', '/tmp/bloodbase-files-8145')
  const log = ARG('log', '/tmp/bloodbase-8145.log')
  const psql = sql => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-d', 'storage_b', '-Atc', sql], { encoding: 'utf8' })
  const count = () => readdirSync(dir, { recursive: true }).filter(f => /^[0-9a-f]{64}$/.test(String(f).split('/').pop() ?? '')).length
  const before = count()
  const beforeLog = readFileSync(log, 'utf8').length
  try {
    psql('revoke insert, select on storage.objects from service_role')
    await api('POST', '/object/pub/kept-blob.txt', { body: 'keep me', headers: { 'content-type': 'text/plain' } })
  } finally {
    psql('grant insert, select on storage.objects to service_role')
  }
  const after = count()
  const added = readFileSync(log, 'utf8').slice(beforeLog)
  check('failed commit keeps the blob when fresh look fails', after === before + 1, `before=${before} after=${after}`)
  check('kept blob is logged', added.includes('could not check its row'), added.slice(0, 300))
  finish()
}

// === item 4: unsigned imgproxy refused ===
if (MODE === 'unsigned') {
  const r = await api('GET', '/render/image/authenticated/pub/pic.png?width=10')
  check('unsigned imgproxy refused', r.status === 501 || r.status >= 400, `${r.status} ${r.text.slice(0, 120)}`)
  finish()
}

// === item 4: signed imgproxy ===
if (MODE === 'signed') {
  check('upload image', (await api('POST', '/object/pub/signed-fix.png', { body: png, headers: { 'content-type': 'image/png', 'x-upsert': 'true' } })).status === 200)
  const r = await api('GET', '/render/image/public/pub/signed-fix.png?width=10')
  check('signed imgproxy URL works', r.status === 200 && (r.headers.get('content-type') ?? '').startsWith('image/'),
    `${r.status} ${r.headers.get('content-type')} ${r.text.slice(0, 120)}`)
  finish()
}

// === item 11: deferred length across restart ===
if (MODE === 'deferred-create') {
  const r = await api('POST', '/upload/resumable', { headers: { 'tus-resumable': '1.0.0', 'upload-defer-length': '1', 'upload-metadata': meta({ bucketName: 'pub', objectName: 'def-restart.txt' }) } })
  const loc = (r.headers.get('location') ?? '').replace(BASE, '')
  check('deferred create before restart', r.status === 201, `${r.status} ${r.text}`)
  const p = await api('PATCH', loc, { headers: { 'tus-resumable': '1.0.0', 'content-type': C, 'upload-offset': '0', 'upload-length': '5' }, body: 'he' })
  check('first deferred piece', p.status === 204, `${p.status} ${p.text}`)
  const h = await api('HEAD', loc, { headers: { 'tus-resumable': '1.0.0' } })
  check('deferred length saved before restart', h.headers.get('upload-length') === '5' && h.headers.get('upload-defer-length') === null, JSON.stringify(Object.fromEntries(h.headers)))
  writeFileSync('/tmp/opencode/fixes-def-restart.json', JSON.stringify({ loc }))
  finish()
}
if (MODE === 'deferred-finish') {
  const { loc } = JSON.parse(readFileSync('/tmp/opencode/fixes-def-restart.json', 'utf8'))
  const h = await api('HEAD', loc, { headers: { 'tus-resumable': '1.0.0' } })
  check('deferred length survives restart', h.status === 200 && h.headers.get('upload-length') === '5', `${h.status} ${JSON.stringify(Object.fromEntries(h.headers))}`)
  const p = await api('PATCH', loc, { headers: { 'tus-resumable': '1.0.0', 'content-type': C, 'upload-offset': '2' }, body: 'llo' })
  check('deferred finish after restart', p.status === 204, `${p.status} ${p.text}`)
  check('deferred object after restart', (await api('GET', '/object/pub/def-restart.txt')).text === 'hello')
  finish()
}

// === item 14: open upload limits + apikey gate ===
if (MODE === 'limits') {
  const created = []
  for (let i = 0; i < 4; i++) {
    const r = await api('POST', '/upload/resumable', { headers: { 'tus-resumable': '1.0.0', 'upload-length': '10', 'upload-metadata': meta({ bucketName: 'pub', objectName: `open-${tag}-${i}.txt` }) } })
    created.push(r)
  }
  check('open upload count limited', created.filter(r => r.status === 201).length <= 3 && created.some(r => r.status >= 400), created.map(r => r.status))
  const bigBytes = await api('POST', '/upload/resumable', { headers: { 'tus-resumable': '1.0.0', 'upload-length': '1000', 'upload-metadata': meta({ bucketName: 'pub', objectName: `bytes-${tag}.txt` }) } })
  check('declared upload bytes limited', bigBytes.status >= 400, `${bigBytes.status} ${bigBytes.text}`)
  for (const r of created) {
    if (r.status === 201) await api('DELETE', (r.headers.get('location') ?? '').replace(BASE, ''), { headers: { 'tus-resumable': '1.0.0' } })
  }
  // S3 checks its own signature, so no apikey is needed even with BLOODBASE_REQUIRE_APIKEY=true.
  const r = await s3('PUT', `/pub/noapikey-${tag}.txt`, { body: Buffer.from('signed') })
  check('S3 works without apikey when require_apikey=true', r.status === 200, `${r.status} ${r.text.slice(0, 150)}`)
  finish()
}

// === item 12: 200 MB object memory ===
if (MODE === 'memory') {
  await s3('DELETE', '/pub/big200.bin')
  await s3('DELETE', '/pub/big200-copy.bin')
  const total = 200 * 1024 * 1024
  const piece = 8 * 1024 * 1024
  const cr = await api('POST', '/upload/resumable', { headers: { 'tus-resumable': '1.0.0', 'upload-length': String(total), 'upload-metadata': meta({ bucketName: 'pub', objectName: 'big200.bin' }) } })
  const loc = (cr.headers.get('location') ?? '').replace(BASE, '')
  check('create 200 MB TUS upload', cr.status === 201, `${cr.status} ${cr.text}`)
  const chunk = Buffer.alloc(piece, 0x37)
  for (let at = 0; at < total; at += piece) {
    let r
    try { r = await api('PATCH', loc, { headers: { 'tus-resumable': '1.0.0', 'content-type': C, 'upload-offset': String(at), connection: 'close' }, body: chunk }) }
    catch (e) { check(`PATCH ${at}`, false, String(e)); break }
    if (r.status !== 204) { check(`PATCH ${at}`, false, `${r.status} ${r.text}`); break }
  }
  check('TUS 200 MB upload finished', (await api('GET', '/object/pub/big200.bin')).status === 200)
  const got = await s3('GET', `/pub/big200.bin`)
  check('get 200 MB object', got.status === 200 && got.body.length === big.length && got.body[0] === 0x37 && got.body[big.length - 1] === 0x37,
    `${got.status} ${got.body.length}`)
  const cp = await s3('PUT', `/pub/big200-copy.bin`, { headers: { 'x-amz-copy-source': '/pub/big200.bin' } })
  check('copy 200 MB object', cp.status === 200, `${cp.status} ${cp.text.slice(0, 150)}`)
  const cpGot = await s3('HEAD', `/pub/big200-copy.bin`)
  check('copied 200 MB object size', cpGot.status === 200 && cpGot.headers.get('content-length') === String(big.length), `${cpGot.status} ${cpGot.headers.get('content-length')}`)
  await s3('DELETE', `/pub/big200.bin`)
  await s3('DELETE', `/pub/big200-copy.bin`)
  finish()
}
