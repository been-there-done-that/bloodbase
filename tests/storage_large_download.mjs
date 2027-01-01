// Downloads above http.WorkerPool's old 64 MB reply limit now stream with Content-Length;
// HEAD and ranges stay correct. Needs a server with FILE_SIZE_LIMIT >= 70 MiB.
//   node tests/storage_large_download.mjs [port]
import { createHmac, createHash } from 'node:crypto'

const PORT = Number(process.argv[2] ?? 8145)
const BASE = `http://127.0.0.1:${PORT}/storage/v1`
const S3 = `${BASE}/s3`
const KEY = 'devkey', SECRET = 'devsecret', ZONE = 'local'
const SVC = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.G3qXKTgldC9g7Uk6qu-EEtLT_Tf_Jz3FcEy-LaGCxu0'
const sha = b => createHash('sha256').update(b).digest('hex')
const md5 = b => createHash('md5').update(b).digest('hex')
const hmac = (k, s) => createHmac('sha256', k).update(s).digest()
const enc = s => encodeURIComponent(s)
let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 260))) }

function sign({ method, path, headers = {}, body = '', payloadHash }) {
  const h = { host: `127.0.0.1:${PORT}`, 'x-amz-date': new Date().toISOString().replace(/[:-]|\.\d{3}/g, ''), ...headers }
  const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v).trim()]))
  lower['x-amz-content-sha256'] = payloadHash ?? sha(body)
  const names = Object.keys(lower).sort()
  const canon = names.map(k => `${k}:${lower[k]}\n`).join('')
  const day = lower['x-amz-date'].slice(0, 8), scope = `${day}/${ZONE}/s3/aws4_request`
  const qpos = path.indexOf('?')
  const pure = qpos < 0 ? path : path.slice(0, qpos)
  const query = qpos < 0 ? '' : path.slice(qpos + 1).split('&').filter(x => x).map(x => {
    const i = x.indexOf('=')
    return i < 0 ? `${enc(x)}=` : `${enc(x.slice(0, i))}=${enc(x.slice(i + 1))}`
  }).sort().join('&')
  const sts = `AWS4-HMAC-SHA256\n${lower['x-amz-date']}\n${scope}\n${sha(`${method}\n/storage/v1/s3${pure}\n${query}\n${canon}\n${names.join(';')}\n${lower['x-amz-content-sha256']}`)}`
  let k = hmac('AWS4' + SECRET, day)
  for (const p of [ZONE, 's3', 'aws4_request']) k = hmac(k, p)
  const sig = createHmac('sha256', k).update(sts).digest('hex')
  const out = { ...lower, authorization: `AWS4-HMAC-SHA256 Credential=${KEY}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}` }
  out._key = k; out._date = lower['x-amz-date']; out._scope = scope
  return out
}
const clean = h => Object.fromEntries(Object.entries(h).filter(([k]) => !k.startsWith('_')))
const call = async (method, path, headers = {}, body) => {
  const r = await fetch(S3 + path, { method, headers: clean(headers), body: method === 'GET' || method === 'HEAD' ? undefined : body, signal: AbortSignal.timeout(120000) })
  return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) }
}

const B = `bigdl-${Date.now().toString(36)}`
const XML = '<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>local</LocationConstraint></CreateBucketConfiguration>'
await call('PUT', `/${B}`, sign({ method: 'PUT', path: `/${B}`, body: XML }), XML)
const part = Buffer.alloc(22 * 1024 * 1024, 0x51)
const init = await call('POST', `/${B}/big.bin?uploads`, sign({ method: 'POST', path: `/${B}/big.bin?uploads`, payloadHash: 'UNSIGNED-PAYLOAD' }))
const id = (init.body.toString().match(/<UploadId>([^<]+)<\/UploadId>/) ?? [])[1]
const etags = []
for (let n = 1; n <= 3; n++) {
  const p = `/${B}/big.bin?partNumber=${n}&uploadId=${id}`
  const r = await call('PUT', p, sign({ method: 'PUT', path: p, body: part }), part)
  etags.push(`<Part><PartNumber>${n}</PartNumber><ETag>${r.headers.get('etag')}</ETag></Part>`)
}
const donePath = `/${B}/big.bin?uploadId=${id}`
const doneBody = `<CompleteMultipartUpload>${etags.join('')}</CompleteMultipartUpload>`
const done = await call('POST', donePath, sign({ method: 'POST', path: donePath, body: doneBody }), doneBody)
check('66 MiB multipart object created', done.status === 200, done.status + ' ' + done.body.toString().slice(0, 200))

const head = await call('HEAD', `/${B}/big.bin`, sign({ method: 'HEAD', path: `/${B}/big.bin`, payloadHash: 'UNSIGNED-PAYLOAD' }))
check('HEAD keeps declared Content-Length', head.status === 200 && head.headers.get('content-length') === String(part.length * 3), head.status + ' ' + head.headers.get('content-length'))

const full = await call('GET', `/${B}/big.bin`, sign({ method: 'GET', path: `/${B}/big.bin`, payloadHash: 'UNSIGNED-PAYLOAD' }))
check('full S3 GET above 64 MB streams with Content-Length', full.status === 200 && full.headers.get('content-length') === String(part.length * 3) && full.body.length === part.length * 3 && full.body[0] === 0x51 && full.body[full.body.length - 1] === 0x51, full.status + ' ' + full.body.length)
const rest = await fetch(`${BASE}/object/${B}/big.bin`, { headers: { apikey: SVC, authorization: `Bearer ${SVC}` } })
const restBody = Buffer.from(await rest.arrayBuffer())
check('REST full GET above 64 MB streams with Content-Length', rest.status === 200 && rest.headers.get('content-length') === String(part.length * 3) && restBody.length === part.length * 3 && restBody[0] === 0x51, rest.status + ' ' + restBody.length)

const rangePath = `/${B}/big.bin`
const range = await call('GET', rangePath, sign({ method: 'GET', path: rangePath, headers: { range: 'bytes=0-1023' }, payloadHash: 'UNSIGNED-PAYLOAD' }))
check('range GET works', range.status === 206 && range.body.equals(part.subarray(0, 1024)), range.status + ' ' + range.body.length)
const largeRange = await call('GET', rangePath, sign({ method: 'GET', path: rangePath, headers: { range: 'bytes=0-62914559' }, payloadHash: 'UNSIGNED-PAYLOAD' }))
check('60 MiB range works', largeRange.status === 206 && largeRange.body.length === 60 * 1024 * 1024, largeRange.status + ' ' + largeRange.body.length)

const del = await call('DELETE', `/${B}/big.bin`, sign({ method: 'DELETE', path: `/${B}/big.bin`, payloadHash: 'UNSIGNED-PAYLOAD' }))
await call('DELETE', `/${B}`, sign({ method: 'DELETE', path: `/${B}`, payloadHash: 'UNSIGNED-PAYLOAD' }))
console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
