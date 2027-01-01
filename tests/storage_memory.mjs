// Memory measurement for a 200 MB object: create via TUS, then S3 GET and copy in pieces.
//   node tests/storage_memory.mjs [port] [pid]
import { request } from 'node:http'
import { createHmac, createHash } from 'node:crypto'

const PORT = Number(process.argv[2] ?? 8145)
const PID = process.argv[3]
const BASE = `http://127.0.0.1:${PORT}/storage/v1`
const S3 = BASE + '/s3'
const S = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.G3qXKTgldC9g7Uk6qu-EEtLT_Tf_Jz3FcEy-LaGCxu0'
const KEY = 'devkey', SECRET = 'devsecret', ZONE = 'local'
const b64 = s => Buffer.from(s).toString('base64')
const meta = o => Object.entries(o).map(([k, v]) => `${k} ${b64(v)}`).join(',')
const sha256 = b => createHash('sha256').update(b).digest('hex')
const hmac = (k, s) => createHmac('sha256', k).update(s).digest()
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const uri = p => p.split('/').map(s => enc(decodeURIComponent(s))).join('/')

import { readFileSync } from 'node:fs'
const hwm = () => { try { return Number(readFileSync(`/proc/${PID}/status`, 'utf8').match(/VmHWM:\s+(\d+)/)?.[1] ?? 0) } catch { return 0 } }

function req(method, url, { headers = {}, body } = {}) {
  return new Promise((done, fail) => {
    const r = request(url, { method, headers: { ...headers, connection: 'close' }, agent: false }, res => {
      const parts = []
      res.on('data', d => parts.push(d)).on('end', () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }))
    })
    r.on('error', e => { console.log('REQ ERR', method, url, e.message); fail(e) })
    if (body !== undefined) r.end(body)
    else r.end()
  })
}
function sign(method, url, body = Buffer.alloc(0), extra = {}) {
  const u = new URL(url)
  const d = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
  const h = { host: u.host, 'x-amz-date': d, 'x-amz-content-sha256': body.length ? sha256(body) : 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', ...extra }
  const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k, String(v)]))
  const names = Object.keys(lower).sort()
  const ch = names.map(k => `${k}:${lower[k]}\n`).join('')
  const q = [...u.searchParams.entries()].map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0).map(([k, v]) => `${k}=${v}`).join('&')
  const can = `${method}\n${uri(u.pathname)}\n${q}\n${ch}\n${names.join(';')}\n${lower['x-amz-content-sha256']}`
  const day = d.slice(0, 8), scope = `${day}/${ZONE}/s3/aws4_request`
  const sts = `AWS4-HMAC-SHA256\n${d}\n${scope}\n${sha256(can)}`
  let k = hmac('AWS4' + SECRET, day)
  for (const p of [ZONE, 's3', 'aws4_request']) k = hmac(k, p)
  return { ...lower, authorization: `AWS4-HMAC-SHA256 Credential=${KEY}/${scope}, SignedHeaders=${names.join(';')}, Signature=${createHmac('sha256', k).update(sts).digest('hex')}` }
}
const s3 = (method, path, { headers = {}, body = Buffer.alloc(0) } = {}) =>
  req(method, S3 + path, { headers: sign(method, S3 + path, body, headers), body: method === 'GET' || method === 'HEAD' || method === 'DELETE' ? undefined : body })
const api = (method, path, { headers = {}, body } = {}) =>
  req(method, BASE + path, { headers: { apikey: S, authorization: 'Bearer ' + S, ...headers }, body })

let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 200))) }
console.log('start HWM', hwm(), 'kB')
await s3('DELETE', '/pub/big200.bin')
await s3('DELETE', '/pub/big200-copy.bin')
const total = 200 * 1024 * 1024, piece = 8 * 1024 * 1024
const cr = await api('POST', '/upload/resumable', { headers: { 'tus-resumable': '1.0.0', 'upload-length': String(total), 'upload-metadata': meta({ bucketName: 'pub', objectName: 'big200.bin' }) } })
check('TUS create 200 MB', cr.status === 201, `${cr.status} ${cr.body}`)
const loc = (cr.headers.location ?? '').replace(BASE, '')
const chunk = Buffer.alloc(piece, 0x37)
for (let at = 0; at < total; at += piece) {
  const r = await api('PATCH', loc, { headers: { 'tus-resumable': '1.0.0', 'content-type': 'application/offset+octet-stream', 'upload-offset': String(at) }, body: chunk })
  if (r.status !== 204) { check(`PATCH ${at}`, false, `${r.status} ${r.body}`); break }
}
console.log('after upload HWM', hwm(), 'kB')
check('200 MB object exists', (await api('HEAD', '/object/pub/big200.bin')).status === 200)
const beforeCopy = hwm()
const cp = await s3('PUT', '/pub/big200-copy.bin', { headers: { 'x-amz-copy-source': '/pub/big200.bin' } })
console.log('copy answer', cp.status, cp.body.toString().slice(0, 200))
check('copy 200 MB object', cp.status === 200, `${cp.status} ${cp.body.toString().slice(0, 160)}`)
console.log('after copy HWM', hwm(), 'kB (before', beforeCopy, ')')
const range = await s3('GET', '/pub/big200.bin', { headers: { range: 'bytes=0-8388607' } })
check('get 8 MB range of 200 MB object', range.status === 206 && range.body.length === piece && range.body[0] === 0x37, `${range.status} ${range.body.length}`)
if (process.argv.includes('--full')) {
  const got = await s3('GET', '/pub/big200.bin')
  check('get 200 MB object', got.status === 200 && got.body.length === total && got.body[0] === 0x37, `${got.status} ${got.body.length}`)
}
console.log('after get HWM', hwm(), 'kB')
await s3('DELETE', '/pub/big200.bin')
await s3('DELETE', '/pub/big200-copy.bin')
console.log(`${ok}/${ok + bad} ok (memory)`)
process.exit(bad ? 1 : 0)
