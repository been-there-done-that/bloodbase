// S3 protocol checks with an AWS SigV4 signer verified against AWS's published examples.
//   node tests/storage_s3.mjs [port] [--official]
import { createHmac, createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'

process.on('unhandledRejection', e => { console.error('REJ', e.stack); process.exit(1) })
process.on('uncaughtException', e => { console.error('EXC', String(e), e && e.stack, e && e.code); process.exit(1) })
const PORT = Number(process.argv[2] ?? 8145)
const OFFICIAL = process.argv.includes('--official')
const ROOT = OFFICIAL ? 'http://127.0.0.1:8133' : `http://127.0.0.1:${PORT}`
const PREFIX = OFFICIAL ? '/s3' : '/storage/v1/s3'
const BASE = ROOT + PREFIX
const ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjQxMDI0NDQ4MDB9.zsvbgjCvppxRZ28PhMPOiSUqXB40umlOfinFuYMcxEc'
const SVC = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.G3qXKTgldC9g7Uk6qu-EEtLT_Tf_Jz3FcEy-LaGCxu0'
const KEY = 'devkey', SECRET = 'devsecret', REGION = 'local', TENANT = 'stub'
const sha256 = b => createHash('sha256').update(b).digest('hex')
const md5 = b => createHash('md5').update(b).digest('hex')
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const uri = p => p.split('/').map(enc).join('/')
const hmac = (k, s) => createHmac('sha256', k).update(s).digest()
const b64u = o => Buffer.from(JSON.stringify(o)).toString('base64url')
const signJwt = payload => {
  const h = b64u({ alg: 'HS256', typ: 'JWT' }), p = b64u(payload)
  return `${h}.${p}.${createHmac('sha256', 'reallyreallyreallyreallyverysafe').update(`${h}.${p}`).digest('base64url')}`
}

let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 350))) }

function sign({ method, url, headers = {}, body = Buffer.alloc(0), accessKey = KEY, secretKey = SECRET,
  zone = REGION, sessionToken = '', payloadHash, amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '') }) {
  const u = new URL(url)
  const h = { host: u.host, 'x-amz-date': amzDate, ...headers }
  if (payloadHash !== undefined) h['x-amz-content-sha256'] = payloadHash
  else h['x-amz-content-sha256'] = body.length ? sha256(body) : 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  if (sessionToken) h['x-amz-security-token'] = sessionToken
  const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v).trim()]))
  const signedHeaders = Object.keys(lower).sort()
  const canonicalHeaders = signedHeaders.map(k => `${k}:${lower[k].replace(/\s+/g, ' ')}\n`).join('')
  const query = [...u.searchParams.entries()].map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
    .map(([k, v]) => `${k}=${v}`).join('&')
  const canonical = `${method}\n${uri(u.pathname)}\n${query}\n${canonicalHeaders}\n${signedHeaders.join(';')}\n${lower['x-amz-content-sha256']}`
  const day = amzDate.slice(0, 8)
  const scope = `${day}/${zone}/s3/aws4_request`
  const sts = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256(canonical)}`
  let k = hmac('AWS4' + secretKey, day)
  for (const p of [zone, 's3', 'aws4_request']) k = hmac(k, p)
  const sig = createHmac('sha256', k).update(sts).digest('hex')
  return { ...lower, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders.join(';')}, Signature=${sig}`, _sig: sig, _date: amzDate, _scope: scope, _key: k }
}

function presign({ method, path, accessKey = KEY, secretKey = SECRET, zone = REGION, sessionToken = '', expires = 3600,
  amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '') }) {
  const u = new URL(BASE + path)
  const day = amzDate.slice(0, 8)
  const scope = `${day}/${zone}/s3/aws4_request`
  u.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256')
  u.searchParams.set('X-Amz-Credential', `${accessKey}/${scope}`)
  u.searchParams.set('X-Amz-Date', amzDate)
  u.searchParams.set('X-Amz-Expires', String(expires))
  u.searchParams.set('X-Amz-SignedHeaders', 'host')
  if (sessionToken) u.searchParams.set('X-Amz-Security-Token', sessionToken)
  const query = [...u.searchParams.entries()].map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0).map(([k, v]) => `${k}=${v}`).join('&')
  const canonical = `${method}\n${uri(u.pathname)}\n${query}\nhost:${u.host}\n\nhost\nUNSIGNED-PAYLOAD`
  const sts = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256(canonical)}`
  let k = hmac('AWS4' + secretKey, day)
  for (const p of [zone, 's3', 'aws4_request']) k = hmac(k, p)
  u.searchParams.set('X-Amz-Signature', createHmac('sha256', k).update(sts).digest('hex'))
  return u.toString()
}

// AWS published example: Signature Calculations for the Authorization Header (GET object).
{
  const h = sign({ method: 'GET', url: 'https://examplebucket.s3.amazonaws.com/test.txt', headers: { range: 'bytes=0-9' },
    accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', zone: 'us-east-1',
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', amzDate: '20130524T000000Z' })
  check('signer matches AWS published example',
    h.authorization.endsWith('Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41'), h.authorization)
}

async function call(method, path, opts = {}) {
  const body = opts.body ?? Buffer.alloc(0)
  const url = BASE + path
  const h = sign({ method, url, headers: opts.headers ?? {}, body, accessKey: opts.key ?? KEY,
    secretKey: opts.secret ?? SECRET, sessionToken: opts.session ?? '', payloadHash: opts.hash, amzDate: opts.date })
  const { _sig, _date, _scope, _key, ...wire } = h
  const r = await fetch(url, { method, headers: wire, body: method === 'GET' || method === 'HEAD' || method === 'DELETE' ? undefined : body,
    signal: AbortSignal.timeout(120000) })
  const text = await r.text()
  return { status: r.status, headers: r.headers, text }
}

// aws-chunked body with valid per-chunk signatures (STREAMING-AWS4-HMAC-SHA256-PAYLOAD).
function awsChunked({ method, path, data, chunkSize = 4 }) {
  const url = BASE + path
  const h = sign({ method, url, headers: { 'content-encoding': 'aws-chunked', 'x-amz-decoded-content-length': String(data.length) },
    payloadHash: 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD' })
  let prev = h._sig
  const parts = []
  for (let at = 0; at < data.length; at += chunkSize) {
    const chunk = data.subarray(at, Math.min(data.length, at + chunkSize))
    const text = `AWS4-HMAC-SHA256-PAYLOAD\n${h._date}\n${h._scope}\n${prev}\n${'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'}\n${sha256(chunk)}`
    prev = createHmac('sha256', h._key).update(text).digest('hex')
    parts.push(Buffer.from(`${chunk.length.toString(16)};chunk-signature=${prev}\r\n`))
    parts.push(Buffer.from(chunk), Buffer.from('\r\n'))
  }
  const finalText = `AWS4-HMAC-SHA256-PAYLOAD\n${h._date}\n${h._scope}\n${prev}\n${'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'}\n${sha256(Buffer.alloc(0))}`
  const last = createHmac('sha256', h._key).update(finalText).digest('hex')
  parts.push(Buffer.from(`0;chunk-signature=${last}\r\n\r\n`))
  const { _sig, _date, _scope, _key, ...wire } = h
  return { headers: wire, body: Buffer.concat(parts) }
}

const tag = Date.now().toString(36)
const bucket = 's3-' + tag

check('create bucket', (await call('PUT', `/${bucket}`)).status === 200)
check('head bucket', (await call('HEAD', `/${bucket}`)).status === 200)
const listed = await call('GET', '')
check('list buckets', listed.status === 200 && listed.text.includes(`<Name>${bucket}</Name>`), listed.text.slice(0, 200))
check('put object', (await call('PUT', `/${bucket}/dir/a.txt`, { body: Buffer.from('hello world'), headers: { 'content-type': 'text/plain' } })).status === 200)
const got = await call('GET', `/${bucket}/dir/a.txt`)
check('get object', got.status === 200 && got.text === 'hello world' && got.headers.get('etag') === `"${md5(Buffer.from('hello world'))}"`, `${got.status} ${got.text} ${got.headers.get('etag')}`)
check('head object', (await call('HEAD', `/${bucket}/dir/a.txt`)).status === 200)
const range = await call('GET', `/${bucket}/dir/a.txt`, { headers: { range: 'bytes=0-4' } })
check('get object range', range.status === 206 && range.text === 'hello', `${range.status} ${range.text}`)
check('unsigned payload PUT', (await call('PUT', `/${bucket}/unsigned.txt`, { body: Buffer.from('unsigned'), hash: 'UNSIGNED-PAYLOAD' })).status === 200)
check('get unsigned payload', (await call('GET', `/${bucket}/unsigned.txt`)).text === 'unsigned')
const chunked = awsChunked({ method: 'PUT', path: `/${bucket}/chunked.txt`, data: Buffer.from('aws chunked body!') })
const cr = await fetch(BASE + `/${bucket}/chunked.txt`, { method: 'PUT', headers: chunked.headers, body: chunked.body })
check('aws-chunked PUT', cr.status === 200, `${cr.status} ${await cr.text()}`)
check('aws-chunked content', (await call('GET', `/${bucket}/chunked.txt`)).text === 'aws chunked body!')
const ps = presign({ method: 'GET', path: `/${bucket}/dir/a.txt` })
const pgr = await fetch(ps)
check('presigned GET', pgr.status === 200 && (await pgr.text()) === 'hello world')
const psPut = presign({ method: 'PUT', path: `/${bucket}/presigned.txt` })
const ppr = await fetch(psPut, { method: 'PUT', body: Buffer.from('sent by presigned url') })
check('presigned PUT', ppr.status === 200, `${ppr.status} ${await ppr.text()}`)
check('presigned content', (await call('GET', `/${bucket}/presigned.txt`)).text === 'sent by presigned url')
const expired = presign({ method: 'GET', path: `/${bucket}/dir/a.txt`, expires: 1,
  amzDate: new Date(Date.now() - 3600_000).toISOString().replace(/[:-]|\.\d{3}/g, '') })
check('expired presigned refused', (await fetch(expired)).status === 403)
const copy = await call('PUT', `/${bucket}/copied.txt`, { headers: { 'x-amz-copy-source': `/${bucket}/dir/a.txt` } })
check('copy object', copy.status === 200 && copy.text.includes('<CopyObjectResult'), `${copy.status} ${copy.text}`)
check('copied content', (await call('GET', `/${bucket}/copied.txt`)).text === 'hello world')
const v1 = await call('GET', `/${bucket}?prefix=dir/&delimiter=/`)
check('ListObjects v1', v1.status === 200 && v1.text.includes('<Key>dir/a.txt</Key>'), v1.text.slice(0, 350))
const v2 = await call('GET', `/${bucket}?list-type=2&delimiter=/`)
check('ListObjectsV2', v2.status === 200 && v2.text.includes('<CommonPrefixes>') && v2.text.includes('<KeyCount>'), v2.text.slice(0, 350))
const del = await call('POST', `/${bucket}?delete`, { body: Buffer.from('<Delete><Object><Key>copied.txt</Key></Object><Object><Key>unsigned.txt</Key></Object></Delete>') })
check('DeleteObjects', del.status === 200 && del.text.includes('<Deleted><Key>copied.txt</Key></Deleted>'), del.text.slice(0, 300))
check('deleted object gone', (await call('GET', `/${bucket}/copied.txt`)).status === 404)
// Multipart upload.
const init = await call('POST', `/${bucket}/multi.bin?uploads`)
const uploadId = (init.text.match(/<UploadId>([^<]+)<\/UploadId>/) ?? [])[1] ?? ''
check('CreateMultipartUpload', init.status === 200 && !!uploadId, `${init.status} ${init.text}`)
const p1 = Buffer.from('0123456789')
const p2 = Buffer.from('abcdefghij')
const r1 = await call('PUT', `/${bucket}/multi.bin?partNumber=1&uploadId=${uploadId}`, { body: p1 })
const r2 = await call('PUT', `/${bucket}/multi.bin?partNumber=2&uploadId=${uploadId}`, { body: p2 })
check('UploadPart 1', r1.status === 200 && !!r1.headers.get('etag'), `${r1.status} ${r1.text}`)
check('UploadPart 2', r2.status === 200 && !!r2.headers.get('etag'), `${r2.status} ${r2.text}`)
const lp = await call('GET', `/${bucket}/multi.bin?uploadId=${uploadId}`)
check('ListParts', lp.status === 200 && lp.text.includes('<PartNumber>1</PartNumber>') && lp.text.includes('<PartNumber>2</PartNumber>'), lp.text.slice(0, 350))
const complete = await call('POST', `/${bucket}/multi.bin?uploadId=${uploadId}`, {
  body: Buffer.from(`<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${r1.headers.get('etag')}</ETag></Part><Part><PartNumber>2</PartNumber><ETag>${r2.headers.get('etag')}</ETag></Part></CompleteMultipartUpload>`) })
check('CompleteMultipartUpload', complete.status === 200 && complete.text.includes('<ETag>'), `${complete.status} ${complete.text}`)
check('multipart content', (await call('GET', `/${bucket}/multi.bin`)).text === '0123456789abcdefghij')
const init2 = await call('POST', `/${bucket}/abort.bin?uploads`)
const id2 = (init2.text.match(/<UploadId>([^<]+)<\/UploadId>/) ?? [])[1] ?? ''
check('AbortMultipartUpload', (await call('DELETE', `/${bucket}/abort.bin?uploadId=${id2}`)).status === 204)
// Session token (RLS-scoped JWT).
const session = OFFICIAL ? '' : signJwt({ role: 'service_role', iss: 'supabase', iat: 1700000000, exp: 4102444800 })
if (!OFFICIAL) {
  check('session token PUT', (await call('PUT', `/${bucket}/sess.txt`, {
    body: Buffer.from('session'), key: TENANT, secret: ANON, session })).status === 200)
  check('session token GET', (await call('GET', `/${bucket}/sess.txt`, { key: TENANT, secret: ANON, session })).text === 'session')
  const ended = signJwt({ role: 'service_role', iss: 'supabase', iat: 1700000000, exp: Math.floor(Date.now() / 1000) - 120 })
  check('a session token that ended two minutes ago is refused', (await call('GET', `/${bucket}/sess.txt`, { key: TENANT, secret: ANON, session: ended })).status === 403)
  check('a session token signed with another secret is refused', (await call('GET', `/${bucket}/sess.txt`, { key: TENANT, secret: ANON, session: session.slice(0, -3) + (session.endsWith('AAA') ? 'BBB' : 'AAA') })).status === 403)
}
// Hostile signatures and keys.
check('signature for another host', (await call('GET', `/${bucket}/dir/a.txt`, {
  headers: { host: 'evil.example.com' } })).status === 403)
check('wrong secret', (await call('GET', `/${bucket}/dir/a.txt`, { secret: 'wrong' })).status === 403)
check('clock skew over 15 minutes', (await call('GET', `/${bucket}/dir/a.txt`, {
  date: new Date(Date.now() - 3600_000).toISOString().replace(/[:-]|\.\d{3}/g, '') })).status === 403)
check('altered body with signed hash', (await call('PUT', `/${bucket}/tamper.txt`, {
  body: Buffer.from('signed body'), hash: sha256(Buffer.from('other body')) })).status === 403)
check('path traversal in key', (await call('GET', `/${bucket}/%2e%2e/%2e%2e/etc/passwd`)).status >= 400)
check('nonexistent object', (await call('GET', `/${bucket}/nope.txt`)).status === 404)
check('nonexistent bucket', (await call('HEAD', '/no-such-bucket')).status === 404)
check('delete object', (await call('DELETE', `/${bucket}/dir/a.txt`)).status === 204)
for (const k of ['multi.bin', 'presigned.txt', 'sess.txt', 'chunked.txt']) await call('DELETE', `/${bucket}/${k}`)
check('delete empty bucket', (await call('DELETE', `/${bucket}`)).status === 204)

console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
