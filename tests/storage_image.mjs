// Image transformation checks, comparing with the official server when --official is passed.
//   node tests/storage_image.mjs [port] [--official]
import { deflateSync } from 'node:zlib'
import { createHmac } from 'node:crypto'

const PORT = Number(process.argv[2] ?? 8145)
const OFFICIAL = process.argv.includes('--official')
const ROOT = OFFICIAL ? 'http://127.0.0.1:8133' : `http://127.0.0.1:${PORT}/storage/v1`
const S = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.G3qXKTgldC9g7Uk6qu-EEtLT_Tf_Jz3FcEy-LaGCxu0'
const A = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjQxMDI0NDQ4MDB9.zsvbgjCvppxRZ28PhMPOiSUqXB40umlOfinFuYMcxEc'
const tag = Date.now().toString(36)
const bucket = 'img-' + tag
let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 300))) }

function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) {
    c ^= b
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const t = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])))
  return Buffer.concat([len, t, data, crc])
}
// A 64x40 RGB PNG with a simple gradient: compressible, real pixels for imgproxy.
function makePng(w = 64, h = 40) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  const rows = []
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3)
    for (let x = 0; x < w; x++) {
      row[1 + x * 3] = (x * 4 + y) % 256
      row[2 + x * 3] = (y * 6 + x) % 256
      row[3 + x * 3] = (x * y) % 256
    }
    rows.push(row)
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))])
}

const req = async (method, path, { key = S, headers = {}, body = null } = {}) => {
  const h = { ...(key ? { apikey: key, authorization: `Bearer ${key}` } : {}), ...headers }
  if (body !== null && typeof body !== 'string' && !Buffer.isBuffer(body)) {
    body = JSON.stringify(body); h['content-type'] = 'application/json'
  }
  const r = await fetch(ROOT + path, { method, headers: h, body, signal: AbortSignal.timeout(60000) })
  const raw = Buffer.from(await r.arrayBuffer())
  return { status: r.status, headers: r.headers, body: raw, text: raw.toString('utf8') }
}

const png = makePng()
check('create bucket', (await req('POST', '/bucket', { body: { name: bucket, public: true } })).status === 200)
check('upload png', (await req('POST', `/object/${bucket}/pic.png`, { body: png, headers: { 'content-type': 'image/png' } })).status === 200)
check('upload text', (await req('POST', `/object/${bucket}/note.txt`, { body: 'not an image', headers: { 'content-type': 'text/plain' } })).status === 200)

const variants = [
  'width=20&height=20&resize=cover',
  'width=20&height=20&resize=contain',
  'width=20&height=20&resize=fill',
  'width=20&height=20&format=webp&quality=75',
  'width=20&height=20&format=origin&quality=80'
]
for (const q of variants) {
  const r = await req('GET', `/render/image/authenticated/${bucket}/pic.png?${q}`)
  check('transform ' + q, r.status === 200 && r.body.length > 0 && (r.headers.get('content-type') ?? '').startsWith('image/'),
    `${r.status} ${r.headers.get('content-type')} ${r.body.length} ${r.text.slice(0, 120)}`)
}
check('public render without key', (await req('GET', `/render/image/public/${bucket}/pic.png?width=10`, { key: null })).status === 200)
check('sign render without key', (await req('GET', `/render/image/sign/${bucket}/pic.png?width=10`, { key: null })).status === 400)
const signed = await req('POST', `/object/sign/${bucket}/pic.png`, { body: { expiresIn: 60 } })
const token = new URLSearchParams((JSON.parse(signed.text).signedURL ?? '').split('?')[1] ?? '').get('token') ?? ''
check('sign render with token', (await req('GET', `/render/image/sign/${bucket}/pic.png?width=10&token=${token}`, { key: null })).status === 200)
check('sign render wrong token path', (await req('GET', `/render/image/sign/${bucket}/note.txt?width=10&token=${token}`, { key: null })).status >= 400)
// Hostile picture bombs and bad parameters.
for (const q of [
  'width=99999999999999999999&height=99999999999999999999',
  'width=3001&height=3001',
  'width=100000&height=100',
  'width=-10',
  'quality=999',
  'quality=abc',
  'resize=bomb',
  'format=../../etc/passwd'
]) {
  const r = await req('GET', `/render/image/authenticated/${bucket}/pic.png?${q}`)
  if (!OFFICIAL) check('hostile ' + q, r.status >= 400 && r.status < 500, `${r.status} ${r.text.slice(0, 120)}`)
}
check('non-image file refused', (await req('GET', `/render/image/authenticated/${bucket}/note.txt?width=10`)).status >= 400)
check('missing object', (await req('GET', `/render/image/authenticated/${bucket}/absent.png?width=10`)).status >= 400)
await req('POST', `/bucket/${bucket}/empty`)
check('delete bucket', (await req('DELETE', `/bucket/${bucket}`)).status === 200)

console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
