// S3 streaming trailers (sigv4-streaming-trailers) and x-amz-checksum-* verification.
//   node tests/storage_checksums.mjs [port]
import { createHmac, createHash } from 'node:crypto'

const PORT = Number(process.argv[2] ?? 8145)
const BASE = `http://127.0.0.1:${PORT}/storage/v1/s3`
const KEY = 'devkey', SECRET = 'devsecret', ZONE = 'local'
const sha = b => createHash('sha256').update(b).digest('hex')
const hmac = (k, s) => createHmac('sha256', k).update(s).digest()
const b64 = b => Buffer.from(b).toString('base64')
const EMPTY = sha('')
const crc64nvme = data => {
  let crc = 0xffffffffffffffffn
  for (const byte of data) {
    crc ^= BigInt(byte)
    for (let i = 0; i < 8; i++) crc = (crc & 1n) ? ((crc >> 1n) ^ 0x9a6c9329ac4bc9b5n) : (crc >> 1n)
  }
  return (crc ^ 0xffffffffffffffffn) & 0xffffffffffffffffn
}
const checksum = (alg, data) => {
  switch (alg) {
    case 'crc32': {
      let c = 0xffffffff
      for (const byte of data) { c ^= byte; for (let i = 0; i < 8; i++) c = (c & 1) ? ((c >>> 1) ^ 0xedb88320) : (c >>> 1) }
      const v = (c ^ 0xffffffff) >>> 0
      return b64([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255])
    }
    case 'crc32c': {
      // CRC32C Castagnoli, reflected 0x82f63b78
      let c = 0xffffffff
      for (const byte of data) { c ^= byte; for (let i = 0; i < 8; i++) c = (c & 1) ? ((c >>> 1) ^ 0x82f63b78) : (c >>> 1) }
      const v = (c ^ 0xffffffff) >>> 0
      return b64([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255])
    }
    case 'crc64nvme': { const v = crc64nvme(data); const out = []; for (let i = 7; i >= 0; i--) out.push(Number((v >> BigInt(8 * i)) & 255n)); return b64(out) }
    case 'sha1': return b64(createHash('sha1').update(data).digest())
    case 'sha256': return b64(createHash('sha256').update(data).digest())
  }
}

let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 260))) }

function sign({ method, path, headers, body = '', payloadHash }) {
  const h = { host: `127.0.0.1:${PORT}`, 'x-amz-date': new Date().toISOString().replace(/[:-]|\.\d{3}/g, ''), ...headers, 'x-amz-content-sha256': payloadHash }
  const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v).trim()]))
  const names = Object.keys(lower).sort()
  const canon = names.map(k => `${k}:${lower[k]}\n`).join('')
  const day = lower['x-amz-date'].slice(0, 8), scope = `${day}/${ZONE}/s3/aws4_request`
  const sts = `AWS4-HMAC-SHA256\n${lower['x-amz-date']}\n${scope}\n${sha(`${method}\n/storage/v1/s3${path}\n\n${canon}\n${names.join(';')}\n${payloadHash}`)}`
  let k = hmac('AWS4' + SECRET, day)
  for (const p of [ZONE, 's3', 'aws4_request']) k = hmac(k, p)
  const sig = createHmac('sha256', k).update(sts).digest('hex')
  const out = { ...lower, authorization: `AWS4-HMAC-SHA256 Credential=${KEY}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}` }
  out._key = k
  out._date = lower['x-amz-date']
  out._scope = scope
  return out
}

const clean = h => Object.fromEntries(Object.entries(h).filter(([k]) => !k.startsWith('_')))
const call = async (method, path, headers = {}, body = '') => {
  const r = await fetch(BASE + path, { method, headers: clean(headers), body: method === 'GET' || method === 'HEAD' ? undefined : body, signal: AbortSignal.timeout(20000) })
  return { status: r.status, headers: r.headers, text: await r.text() }
}

const B = 'chk-sdk'
const createXml = '<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>local</LocationConstraint></CreateBucketConfiguration>'
await call('PUT', `/${B}`, sign({ method: 'PUT', path: `/${B}`, headers: {}, payloadHash: sha(createXml) }), createXml)

function unsignedTrailer(key, data, alg, value, extra = {}) {
  const body = Buffer.concat([
    Buffer.from(`${(data.length).toString(16)}\r\n`),
    data, Buffer.from('\r\n0\r\n'),
    Buffer.from(`x-amz-checksum-${alg}:${value}\r\n\r\n`)
  ])
  const hdr = sign({
    method: 'PUT', path: `/${B}/${key}`,
    headers: {
      'content-encoding': 'aws-chunked',
      'x-amz-decoded-content-length': String(data.length),
      'x-amz-trailer': `x-amz-checksum-${alg}`,
      'content-type': 'application/octet-stream',
      ...extra
    },
    payloadHash: 'STREAMING-UNSIGNED-PAYLOAD-TRAILER'
  })
  return call('PUT', `/${B}/${key}`, hdr, body)
}

const data = Buffer.from('trailer payload 1234567890')
for (const alg of ['crc32', 'crc32c', 'crc64nvme', 'sha1', 'sha256']) {
  const key = `tr-${alg}`
  const r = await unsignedTrailer(key, data, alg, checksum(alg, data))
  check(`trailer ${alg} accepted`, r.status === 200, r.status + ' ' + r.text)
  const g = await call('GET', `/${B}/${key}`, sign({ method: 'GET', path: `/${B}/${key}`, headers: {}, payloadHash: 'UNSIGNED-PAYLOAD' }))
  check(`trailer ${alg} bytes exact`, g.status === 200 && g.text === data.toString(), g.status + ' ' + g.text)
}

let r = await unsignedTrailer('bad-crc', data, 'crc32', checksum('crc32', Buffer.from('wrong')))
check('wrong trailer checksum is BadDigest', r.status === 400 && r.text.includes('<Code>BadDigest</Code>'), r.status + ' ' + r.text)
r = await call('GET', `/${B}/bad-crc`, sign({ method: 'GET', path: `/${B}/bad-crc`, headers: {}, payloadHash: 'UNSIGNED-PAYLOAD' }))
check('nothing stored after BadDigest', r.status === 404, r.status + ' ' + r.text)

r = await call('PUT', `/${B}/unlisted`, sign({
  method: 'PUT', path: `/${B}/unlisted`,
  headers: { 'content-encoding': 'aws-chunked', 'x-amz-decoded-content-length': String(data.length), 'x-amz-trailer': 'x-amz-checksum-sha256' },
  payloadHash: 'STREAMING-UNSIGNED-PAYLOAD-TRAILER'
}), Buffer.concat([Buffer.from(`${data.length.toString(16)}\r\n`), data, Buffer.from(`\r\n0\r\nx-amz-checksum-crc32:${checksum('crc32', data)}\r\n\r\n`)]))
check('trailer not named in x-amz-trailer refused', r.status >= 400, r.status + ' ' + r.text)

r = await call('PUT', `/${B}/no-final`, sign({
  method: 'PUT', path: `/${B}/no-final`,
  headers: { 'content-encoding': 'aws-chunked', 'x-amz-decoded-content-length': '5', 'x-amz-trailer': 'x-amz-checksum-crc32' },
  payloadHash: 'STREAMING-UNSIGNED-PAYLOAD-TRAILER'
}), Buffer.from(`5\r\nhello\r\nx-amz-checksum-crc32:${checksum('crc32', Buffer.from('hello'))}\r\n\r\n`))
check('final empty chunk required', r.status >= 400, r.status + ' ' + r.text)

r = await call('PUT', `/${B}/wrong-len`, sign({
  method: 'PUT', path: `/${B}/wrong-len`,
  headers: { 'content-encoding': 'aws-chunked', 'x-amz-decoded-content-length': '9', 'x-amz-trailer': 'x-amz-checksum-crc32' },
  payloadHash: 'STREAMING-UNSIGNED-PAYLOAD-TRAILER'
}), Buffer.from(`5\r\nhello\r\n0\r\nx-amz-checksum-crc32:${checksum('crc32', Buffer.from('hello'))}\r\n\r\n`))
check('decoded length must be exact', r.status >= 400, r.status + ' ' + r.text)

// Signed streaming with trailers, per AWS's sigv4-streaming-trailers example.
const signedTrailer = async (key, payload, alg, val, tamperSig = false, tamperTrailer = false) => {
  const seed = sign({
    method: 'PUT', path: `/${B}/${key}`,
    headers: {
      'content-encoding': 'aws-chunked',
      'x-amz-decoded-content-length': String(payload.length),
      'x-amz-trailer': `x-amz-checksum-${alg}`,
      'content-type': 'application/octet-stream'
    },
    payloadHash: 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER'
  })
  const prev0 = seed.authorization.split('Signature=')[1]
  const chunkSign = (prev, chunk) => {
    const text = `AWS4-HMAC-SHA256-PAYLOAD\n${seed._date}\n${seed._scope}\n${prev}\n${EMPTY}\n${sha(chunk)}`
    return createHmac('sha256', seed._key).update(text).digest('hex')
  }
  const sig1 = chunkSign(prev0, payload)
  const sig0 = chunkSign(sig1, Buffer.alloc(0))
  const canonical = `x-amz-checksum-${alg}:${val}\n`
  const trailerText = `AWS4-HMAC-SHA256-TRAILER\n${seed._date}\n${seed._scope}\n${sig0}\n${sha(canonical)}`
  const tsig = createHmac('sha256', seed._key).update(trailerText).digest('hex')
  const body = Buffer.concat([
    Buffer.from(`${payload.length.toString(16)};chunk-signature=${sig1}\r\n`), payload, Buffer.from('\r\n'),
    Buffer.from(`0;chunk-signature=${sig0}\r\n`),
    Buffer.from(`x-amz-checksum-${alg}:${tamperTrailer ? checksum(alg, Buffer.from('tamper')) : val}\r\n`),
    Buffer.from(`x-amz-trailer-signature:${tamperSig ? '0'.repeat(64) : tsig}\r\n\r\n`)
  ])
  return call('PUT', `/${B}/${key}`, seed, body)
}

r = await signedTrailer('signed-ok', data, 'crc32c', checksum('crc32c', data))
check('signed streaming trailer accepted', r.status === 200, r.status + ' ' + r.text)
r = await signedTrailer('signed-bad-sig', data, 'crc32c', checksum('crc32c', data), true)
check('signed trailer signature verified', r.status === 403 && r.text.includes('trailer signature mismatch'), r.status + ' ' + r.text)
r = await signedTrailer('signed-bad-sum', data, 'crc32c', checksum('crc32c', data), false, true)
check('signed trailer checksum verified', r.status === 400 && r.text.includes('<Code>BadDigest</Code>'), r.status + ' ' + r.text)

// Checksum in ordinary headers, without a trailer.
const plain = (key, value) => call('PUT', `/${B}/${key}`, sign({
  method: 'PUT', path: `/${B}/${key}`,
  headers: { 'x-amz-checksum-crc32': value, 'content-type': 'text/plain' },
  payloadHash: sha(data)
}), data)
r = await plain('hdr-ok', checksum('crc32', data))
check('header checksum accepted', r.status === 200, r.status + ' ' + r.text)
r = await plain('hdr-bad', checksum('crc32', Buffer.from('nope')))
check('wrong header checksum BadDigest', r.status === 400 && r.text.includes('<Code>BadDigest</Code>'), r.status + ' ' + r.text)
r = await call('GET', `/${B}/hdr-bad`, sign({ method: 'GET', path: `/${B}/hdr-bad`, headers: {}, payloadHash: 'UNSIGNED-PAYLOAD' }))
check('nothing stored after header BadDigest', r.status === 404, r.status + ' ' + r.text)

await call('DELETE', `/${B}/tr-crc32`, sign({ method: 'DELETE', path: `/${B}/tr-crc32`, headers: {}, payloadHash: 'UNSIGNED-PAYLOAD' }))
await call('DELETE', `/${B}`, sign({ method: 'DELETE', path: `/${B}`, headers: {}, payloadHash: 'UNSIGNED-PAYLOAD' }))
console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
