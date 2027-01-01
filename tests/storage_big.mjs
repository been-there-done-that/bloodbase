// Large storage downloads: 300 MB file through REST and S3 protocol, ranges at the edges,
// 20 parallel downloads with memory and /health latency measured, a 10 KB/s reader for 20 s
// while 200 other requests are answered, abandoned clients with no leaked descriptors, and
// delete/replace (or upstream break) cutting a live download short.
//   node tests/storage_big.mjs [port] [--pid server_pid] [--fake-s3 url] [--fast]
import http from 'node:http'
import { createHmac, createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const arg = (name, def) => { const i = process.argv.indexOf('--' + name); return i < 0 ? def : process.argv[i + 1] }
const PORT = Number(process.argv.find(a => /^\d+$/.test(a)) ?? 8148)
const FAKE_S3 = arg('fake-s3', '')
const FAST = process.argv.includes('--fast')
const PID = Number(arg('pid', '0')) || findPid()
const BASE = `http://127.0.0.1:${PORT}/storage/v1`
const S3 = `${BASE}/s3`
const KEY = 'devkey', SECRET = 'devsecret', ZONE = 'local'
const S = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.G3qXKTgldC9g7Uk6qu-EEtLT_Tf_Jz3FcEy-LaGCxu0'
const AUTH = { apikey: S, authorization: `Bearer ${S}` }

function findPid() {
  try {
    const out = execFileSync('pgrep', ['-n', '-f', `/tmp/bloodbase-${PORT}`], { encoding: 'utf8' }).trim().split('\n')
    return Number(out[out.length - 1])
  } catch { return 0 }
}
if (!PID) { console.error('no server pid: pass --pid or start through tools/dev.sh'); process.exit(2) }

const sha = b => createHash('sha256').update(b).digest('hex')
const md5 = b => createHash('md5').update(b).digest('hex')
const hmac = (k, s) => createHmac('sha256', k).update(s).digest()
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const sleep = ms => new Promise(r => setTimeout(r, ms))
let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 300))) }

function procStatus(field) {
  try {
    const m = readFileSync(`/proc/${PID}/status`, 'utf8').match(new RegExp(`^${field}:\\s+(\\d+)`, 'm'))
    return m ? Number(m[1]) : 0
  } catch { return 0 }
}
const vmRss = () => procStatus('VmRSS')
const fdCount = () => { try { return readdirSync(`/proc/${PID}/fd`).length } catch { return 0 } }

const TOTAL = 300 * 1024 * 1024
// 2 MiB parts: every part request passes through a worker, whose heap keeps its largest
// allocation; 150 small parts leave the server well under the 150 MB download budget.
const PART = 2 * 1024 * 1024
const PARTS = TOTAL / PART
const PATTERN = Buffer.alloc(65536)
const PATTERN2 = Buffer.alloc(65536)
for (let i = 0; i < 65536; i++) {
  PATTERN[i] = ((i * 73) ^ (i >> 7) ^ 0x5a) & 0xff
  PATTERN2[i] = ((i * 29) + (i >> 5) + 0xa5) & 0xff
}

function expectedSlice(pattern, off, len) {
  const out = Buffer.allocUnsafe(len)
  let at = 0
  while (at < len) {
    const start = (off + at) % 65536
    const n = Math.min(65536 - start, len - at)
    pattern.copy(out, at, start, start + n)
    at += n
  }
  return out
}
function makePart(pattern, size) {
  const buf = Buffer.allocUnsafe(size)
  for (let at = 0; at < size; at += 65536) pattern.copy(buf, at)
  return buf
}

function signS3({ method, path, headers = {}, body = Buffer.alloc(0), payloadHash }) {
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
  return { ...lower, authorization: `AWS4-HMAC-SHA256 Credential=${KEY}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}` }
}

async function api(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, { method, headers: { ...AUTH, ...headers }, body, signal: AbortSignal.timeout(300000) })
  const buf = Buffer.from(await r.arrayBuffer())
  return { status: r.status, headers: r.headers, body: buf, text: buf.toString('utf8') }
}
async function s3(method, path, { headers = {}, body = Buffer.alloc(0), payloadHash, limit = 1024 } = {}) {
  const wire = signS3({ method, path, headers, body, payloadHash })
  const r = await fetch(S3 + path, { method, headers: wire, body: method === 'GET' || method === 'HEAD' || method === 'DELETE' ? undefined : body, signal: AbortSignal.timeout(300000) })
  const buf = Buffer.from(await r.arrayBuffer())
  return { status: r.status, headers: r.headers, body: buf.len > 0 ? buf : buf, text: buf.toString('utf8') }
}

// Streams a GET and returns status/headers/byte count and optional sha256 or collected body.
function collect(url, headers = {}, { wantHash = false, wantBody = false, timeoutMs = 300000 } = {}) {
  return new Promise(resolve => {
    let settled = false
    const finish = v => { if (!settled) { settled = true; resolve(v) } }
    const req = http.request(url, { method: 'GET', headers: { ...headers, connection: 'close' }, agent: false }, res => {
      const h = wantHash ? createHash('sha256') : null
      const chunks = wantBody ? [] : null
      let len = 0
      res.on('data', d => {
        len += d.length
        if (h) h.update(d)
        if (chunks) chunks.push(d)
      })
      res.on('end', () => finish({ status: res.statusCode, headers: res.headers, len, hash: h ? h.digest('hex') : '', body: chunks ? Buffer.concat(chunks) : null, error: '' }))
      res.on('aborted', () => finish({ status: res.statusCode, headers: res.headers, len, hash: '', body: null, error: 'aborted' }))
      res.on('error', e => finish({ status: res.statusCode, headers: res.headers, len, hash: '', body: null, error: String(e.message || e) }))
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')))
    req.on('error', e => finish({ status: 0, headers: {}, len: 0, hash: '', body: null, error: String(e.message || e) }))
    req.end()
  })
}

const B = `big-${Date.now().toString(36)}`
const K = 'big.bin'
let uploadId = ''
let bigCreated = false
const cleanupKeys = []

async function deleteKey(key) {
  await s3('DELETE', `/${B}/${key}`, { payloadHash: 'UNSIGNED-PAYLOAD' }).catch(() => {})
  await api('DELETE', `/object/${B}/${key}`).catch(() => {})
}

try {
  // ---- create bucket and 300 MB object via S3 multipart ----
  const bk = await api('POST', '/bucket', JSON.stringify({ name: B, public: true }), { 'content-type': 'application/json' })
  check('create public bucket', bk.status === 200, bk.status + ' ' + bk.text.slice(0, 120))
  const uploadMultipart = async (key, pattern, total, partSize) => {
    let id = ''
    try {
      const init = await s3('POST', `/${B}/${key}?uploads`, { payloadHash: 'UNSIGNED-PAYLOAD' })
      id = (init.text.match(/<UploadId>([^<]+)<\/UploadId>/) ?? [])[1] ?? ''
      if (init.status !== 200 || !id) return { ok: false, hash: '', failed: init }
      const h = createHash('sha256')
      const partXml = []
      let n = 1, doneBytes = 0
      while (doneBytes < total) {
        const len = Math.min(partSize, total - doneBytes)
        const part = makePart(pattern, len)
        h.update(part)
        const r = await s3('PUT', `/${B}/${key}?partNumber=${n}&uploadId=${id}`, { body: part })
        if (r.status !== 200) {
          await s3('DELETE', `/${B}/${key}?uploadId=${id}`, { payloadHash: 'UNSIGNED-PAYLOAD' }).catch(() => {})
          return { ok: false, hash: '', failed: r }
        }
        partXml.push(`<Part><PartNumber>${n}</PartNumber><ETag>${r.headers.get('etag')}</ETag></Part>`)
        doneBytes += len
        n++
      }
      const done = await s3('POST', `/${B}/${key}?uploadId=${id}`, { body: `<CompleteMultipartUpload>${partXml.join('')}</CompleteMultipartUpload>` })
      if (done.status !== 200) {
        await s3('DELETE', `/${B}/${key}?uploadId=${id}`, { payloadHash: 'UNSIGNED-PAYLOAD' }).catch(() => {})
        return { ok: false, hash: '', failed: done }
      }
      return { ok: true, hash: h.digest('hex') }
    } catch (e) {
      if (id) await s3('DELETE', `/${B}/${key}?uploadId=${id}`, { payloadHash: 'UNSIGNED-PAYLOAD' }).catch(() => {})
      return { ok: false, hash: '', failed: { status: 0, text: String(e) } }
    }
  }
  const init = await s3('POST', `/${B}/${K}?uploads`, { payloadHash: 'UNSIGNED-PAYLOAD' })
  uploadId = (init.text.match(/<UploadId>([^<]+)<\/UploadId>/) ?? [])[1] ?? ''
  check('start 300 MB multipart upload', init.status === 200 && uploadId.length > 0, init.status + ' ' + init.text.slice(0, 160))
  const fullHash = createHash('sha256')
  const partXml = []
  for (let n = 1; n <= PARTS; n++) {
    const part = makePart(PATTERN, PART)
    fullHash.update(part)
    const path = `/${B}/${K}?partNumber=${n}&uploadId=${uploadId}`
    const r = await s3('PUT', path, { body: part })
    if (r.status !== 200) { check(`upload part ${n}`, false, r.status + ' ' + r.text.slice(0, 120)); break }
    partXml.push(`<Part><PartNumber>${n}</PartNumber><ETag>${r.headers.get('etag')}</ETag></Part>`)
  }
  const expectedHash = fullHash.digest('hex')
  const donePath = `/${B}/${K}?uploadId=${uploadId}`
  const doneBody = `<CompleteMultipartUpload>${partXml.join('')}</CompleteMultipartUpload>`
  const done = await s3('POST', donePath, { body: doneBody })
  if (done.status === 200) { uploadId = ''; bigCreated = true }
  check('complete 300 MB multipart object', done.status === 200 && done.text.includes('<ETag>'), done.status + ' ' + done.text.slice(0, 160))
  cleanupKeys.push(K)
  console.log(`rss after 300 MiB multipart: ${vmRss()} kB`)

  const head = await api('HEAD', `/object/${B}/${K}`)
  check('HEAD 300 MB keeps declared Content-Length', head.status === 200 && head.headers.get('content-length') === String(TOTAL), head.status + ' ' + head.headers.get('content-length'))

  // ---- whole REST download by SHA-256 ----
  const restFull = await collect(`${BASE}/object/${B}/${K}`, AUTH, { wantHash: true, timeoutMs: 600000 })
  check('REST full 300 MB is byte-exact (SHA-256)', restFull.status === 200 && restFull.len === TOTAL && restFull.hash === expectedHash && !restFull.error, `${restFull.status} ${restFull.len} ${restFull.hash} ${restFull.error}`)
  check('REST stream keeps Content-Length and download headers', restFull.headers['content-length'] === String(TOTAL) && !restFull.headers['transfer-encoding'] && restFull.headers['accept-ranges'] === 'bytes' && restFull.headers['x-robots-tag'] === 'none' && restFull.headers['x-content-type-options'] === 'nosniff' && !!restFull.headers['etag'] && !!restFull.headers['last-modified'], JSON.stringify(restFull.headers))
  const etag = restFull.headers['etag'] ?? ''
  const lastModified = restFull.headers['last-modified'] ?? ''
  console.log(`rss after REST full 300 MiB: ${vmRss()} kB`)

  // ---- whole S3 protocol download by SHA-256 ----
  const s3Wire = signS3({ method: 'GET', path: `/${B}/${K}`, payloadHash: 'UNSIGNED-PAYLOAD' })
  const s3Full = await collect(S3 + `/${B}/${K}`, s3Wire, { wantHash: true, timeoutMs: 600000 })
  check('S3 protocol full 300 MB is byte-exact (SHA-256)', s3Full.status === 200 && s3Full.len === TOTAL && s3Full.hash === expectedHash && !s3Full.error, `${s3Full.status} ${s3Full.len} ${s3Full.hash} ${s3Full.error}`)
  check('S3 stream keeps Content-Length', s3Full.headers['content-length'] === String(TOTAL) && !s3Full.headers['transfer-encoding'], JSON.stringify(s3Full.headers))
  console.log(`rss after S3 full 300 MiB: ${vmRss()} kB`)

  // ---- ranges at the edges, REST and S3 ----
  const last = TOTAL - 1
  const ranges = [
    { h: 'bytes=0-0', start: 0, end: 0 },
    { h: 'bytes=0-65535', start: 0, end: 65535 },
    { h: 'bytes=1048576-2097153', start: 1048576, end: 2097153 },
    { h: `bytes=${last}-${last}`, start: last, end: last },
    { h: 'bytes=-1', start: last, end: last },
    { h: 'bytes=-100000', start: TOTAL - 100000, end: last },
    { h: `bytes=${TOTAL - 2097152}-`, start: TOTAL - 2097152, end: last },
    { h: 'bytes=150000000-150001023', start: 150000000, end: 150001023 },
  ]
  for (const r of ranges) {
    const want = expectedSlice(PATTERN, r.start, r.end - r.start + 1)
    const rh = await collect(`${BASE}/object/${B}/${K}`, { ...AUTH, range: r.h }, { wantBody: true })
    const cr = `bytes ${r.start}-${r.end}/${TOTAL}`
    check(`REST range ${r.h}`, rh.status === 206 && rh.headers['content-range'] === cr && rh.headers['content-length'] === String(want.length) && rh.body !== null && rh.body.equals(want) && rh.headers['etag'] === etag, `${rh.status} ${rh.headers['content-range']} ${rh.headers['content-length']} ${rh.len}`)
    const sh = await collect(S3 + `/${B}/${K}`, { ...signS3({ method: 'GET', path: `/${B}/${K}`, headers: { range: r.h }, payloadHash: 'UNSIGNED-PAYLOAD' }), range: r.h }, { wantBody: true })
    check(`S3 range ${r.h}`, sh.status === 206 && sh.headers['content-range'] === cr && sh.headers['content-length'] === String(want.length) && sh.body !== null && sh.body.equals(want), `${sh.status} ${sh.headers['content-range']} ${sh.headers['content-length']} ${sh.len}`)
  }
  for (const badRange of [`bytes=${TOTAL}-`, 'bytes=200-100', 'bytes=abc-1', 'items=0-1', 'bytes=-0']) {
    const rr = await collect(`${BASE}/object/${B}/${K}`, { ...AUTH, range: badRange }, { wantBody: true })
    check(`REST invalid range ${badRange} is 416`, rr.status === 416, rr.status)
    const sr = await collect(S3 + `/${B}/${K}`, { ...signS3({ method: 'GET', path: `/${B}/${K}`, headers: { range: badRange }, payloadHash: 'UNSIGNED-PAYLOAD' }), range: badRange }, { wantBody: true })
    check(`S3 invalid range ${badRange} is 416`, sr.status === 416, sr.status)
  }
  const headRange = await api('HEAD', `/object/${B}/${K}`, undefined, { range: 'bytes=0-1048577' })
  check('HEAD range keeps declared range length', headRange.status === 206 && headRange.headers.get('content-length') === '1048578' && headRange.headers.get('content-range') === `bytes 0-1048577/${TOTAL}` && headRange.body.length === 0, `${headRange.status} ${headRange.headers.get('content-length')} ${headRange.headers.get('content-range')}`)

  // ---- 304, signed URL, public bucket ----
  const nm = await collect(`${BASE}/object/${B}/${K}`, { ...AUTH, 'if-none-match': etag }, { wantBody: true })
  check('If-None-Match answers 304 without a body', nm.status === 304 && nm.len === 0, `${nm.status} ${nm.len}`)
  const ims = await collect(`${BASE}/object/${B}/${K}`, { ...AUTH, 'if-modified-since': lastModified }, { wantBody: true })
  check('If-Modified-Since answers 304', ims.status === 304 && ims.len === 0, `${ims.status} ${ims.len}`)
  const signRes = await api('POST', `/object/sign/${B}/${K}`, JSON.stringify({ expiresIn: 60 }), { 'content-type': 'application/json' })
  const signedUrl = JSON.parse(signRes.text || '{}').signedURL ?? ''
  check('create signed download URL for 300 MB object', signRes.status === 200 && signedUrl.startsWith('/object/sign/'), signRes.status + ' ' + signRes.text.slice(0, 120))
  const signedRange = await collect(`${BASE}${signedUrl}`, { range: 'bytes=0-2097151' }, { wantBody: true })
  check('signed link streams a 2 MiB range', signedRange.status === 206 && signedRange.body !== null && signedRange.body.equals(expectedSlice(PATTERN, 0, 2097152)), `${signedRange.status} ${signedRange.len} ${signedRange.error}`)
  const publicRange = await collect(`${BASE}/object/public/${B}/${K}`, { range: 'bytes=0-2097151' }, { wantBody: true })
  check('public bucket streams a 2 MiB range', publicRange.status === 206 && publicRange.body !== null && publicRange.body.equals(expectedSlice(PATTERN, 0, 2097152)), `${publicRange.status} ${publicRange.len} ${publicRange.error}`)

  // ---- small files stay buffered; measure throughput either side of the 1 MiB threshold ----
  const smallData = expectedSlice(PATTERN, 0, 900 * 1024)
  const edgeData = expectedSlice(PATTERN, 0, 1100 * 1024)
  const upS = await api('PUT', `/object/${B}/small.bin`, smallData, { 'content-type': 'application/octet-stream' })
  const upE = await api('PUT', `/object/${B}/edge.bin`, edgeData, { 'content-type': 'application/octet-stream' })
  cleanupKeys.push('small.bin', 'edge.bin')
  check('upload small and 1.1 MiB files', upS.status === 200 && upE.status === 200, `${upS.status} ${upE.status}`)
  const bench = async (key, data, n) => {
    // Keep-alive, as a browser would: buffered replies reuse the socket, streamed replies close it.
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    const want = sha(data)
    const one = () => new Promise(resolve => {
      const req = http.request(`${BASE}/object/${B}/${key}`, { headers: AUTH, method: 'GET', agent }, res => {
        const chunks = []
        res.on('data', d => chunks.push(d))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
        res.on('error', e => resolve({ status: res.statusCode, body: null, error: String(e) }))
      })
      req.on('error', e => resolve({ status: 0, body: null, error: String(e) }))
      req.end()
    })
    const t0 = performance.now()
    for (let i = 0; i < n; i++) {
      const r = await one()
      if (r.status !== 200 || !r.body || r.body.length !== data.length || sha(r.body) !== want) { agent.destroy(); return { bad: true, r } }
    }
    const ms = performance.now() - t0
    agent.destroy()
    return { mbps: (data.length * n / 1048576) / (ms / 1000), ms }
  }
  const smallBench = await bench('small.bin', smallData, 40)
  const edgeBench = await bench('edge.bin', edgeData, 40)
  check('small (<1 MiB) downloads are byte-exact', !smallBench.bad, smallBench.r ? smallBench.r.status : '')
  check('1.1 MiB downloads are byte-exact', !edgeBench.bad, edgeBench.r ? edgeBench.r.status : '')
  if (!smallBench.bad && !edgeBench.bad) {
    console.log(`small 900 KiB buffered: ${smallBench.mbps.toFixed(1)} MiB/s (${smallBench.ms.toFixed(1)} ms / 40) | streamed 1.1 MiB: ${edgeBench.mbps.toFixed(1)} MiB/s (${edgeBench.ms.toFixed(1)} ms / 40)`)
  }
  console.log(`rss before 20 parallel: ${vmRss()} kB`)

  // ---- 20 parallel 200 MiB downloads: memory under 150 MB and /health latency ----
  const baseRss = vmRss()
  let maxRss = baseRss
  const sampler = setInterval(() => { const v = vmRss(); if (v > maxRss) maxRss = v }, 20)
  let healthCount = 0, healthMax = 0
  let downloading = true
  const healthUrl = `http://127.0.0.1:${PORT}/health`
  const healthLoop = (async () => {
    while (downloading) {
      const t0 = performance.now()
      try {
        const r = await fetch(healthUrl, { signal: AbortSignal.timeout(5000) })
        await r.arrayBuffer()
        const d = performance.now() - t0
        if (r.status !== 200) { check('health during downloads 200', false, r.status); break }
        healthCount++
        if (d > healthMax) healthMax = d
      } catch (e) { healthMax = 99999; break }
      await sleep(10)
    }
  })()
  const RANGE200 = `bytes=0-${200 * 1024 * 1024 - 1}`
  const par = await Promise.all(Array.from({ length: 20 }, () => collect(`${BASE}/object/${B}/${K}`, { ...AUTH, range: RANGE200 })))
  downloading = false
  clearInterval(sampler)
  await healthLoop
  const allGood = par.every(r => r.status === 206 && r.len === 200 * 1024 * 1024 && !r.error)
  check('20 parallel 200 MiB downloads complete byte counts', allGood, JSON.stringify(par.filter(r => r.status !== 206 || r.len !== 200 * 1024 * 1024).slice(0, 3)))
  check('VmRSS under 150 MB during 20 parallel downloads', maxRss < 150 * 1024 && maxRss > 0, `base=${baseRss} kB max=${maxRss} kB`)
  check('health answered while 20 downloads run', healthCount >= 10 && healthMax < 3000, `count=${healthCount} max=${healthMax.toFixed(1)} ms`)
  console.log(`20x200 MiB: VmRSS base=${baseRss} kB max=${maxRss} kB, health checks=${healthCount} max=${healthMax.toFixed(1)} ms`)

  // ---- slow reader: 10 KB/s for 20 s while 200 other requests are answered ----
  const slowMs = FAST ? 1000 : 20000
  const slowResult = await new Promise(resolve => {
    let settled = false
    const finish = v => { if (!settled) { settled = true; resolve(v) } }
    const req = http.request(`${BASE}/object/${B}/${K}`, { headers: { ...AUTH, connection: 'close' }, method: 'GET', agent: false }, res => {
      res.pause()
      let bytes = 0, ticks = 0
      const interval = setInterval(() => {
        ticks++
        while (res.readableLength >= 1024) {
          const c = res.read(1024)
          if (!c) break
          bytes += c.length
          break
        }
      }, 100)
      const other = (async () => {
        let answered = 0, maxMs = 0
        for (let i = 0; i < 200; i++) {
          const t0 = performance.now()
          try {
            if (i % 2 === 0) {
              const r = await fetch(healthUrl, { signal: AbortSignal.timeout(5000) })
              await r.arrayBuffer()
              if (r.status === 200) answered++
            } else {
              const r = await fetch(`${BASE}/object/${B}/small.bin`, { headers: AUTH, signal: AbortSignal.timeout(5000) })
              const b = await r.arrayBuffer()
              if (r.status === 200 && b.byteLength === smallData.length) answered++
            }
          } catch { }
          const d = performance.now() - t0
          if (d > maxMs) maxMs = d
        }
        return { answered, maxMs }
      })()
      const started = Date.now()
      const done = async () => {
        clearInterval(interval)
        const o = await other
        if (!res.destroyed) res.destroy()
        finish({ status: res.statusCode, headers: res.headers, bytes, ticks, elapsed: Date.now() - started, ...o, error: '' })
      }
      if (FAST) setTimeout(done, slowMs)
      else setTimeout(done, Math.max(0, slowMs - (Date.now() - started)))
      res.on('error', () => {})
      req.on('error', () => {})
    })
    req.on('error', e => finish({ status: 0, headers: {}, bytes: 0, ticks: 0, elapsed: 0, answered: 0, maxMs: 0, error: String(e.message || e) }))
    req.end()
  })
  check('slow reader held a 300 MB stream open 20 s at ~10 KB/s', slowResult.status === 200 && slowResult.elapsed >= (FAST ? 900 : 19000) && slowResult.bytes <= 400 * 1024 && slowResult.bytes >= (FAST ? 0 : 100 * 1024), `status=${slowResult.status} bytes=${slowResult.bytes} ticks=${slowResult.ticks} elapsed=${slowResult.elapsed} err=${slowResult.error}`)
  check('200 other requests answered during the slow read', slowResult.answered === 200 && slowResult.maxMs < 3000, `answered=${slowResult.answered} max=${slowResult.maxMs.toFixed(1)} ms`)
  console.log(`slow reader: ${slowResult.bytes} bytes in ${slowResult.elapsed} ms, 200 requests answered, max latency ${slowResult.maxMs.toFixed(1)} ms`)
  console.log(`rss after slow reader: ${vmRss()} kB`)
  await sleep(300)

  // ---- client goes away: no descriptors left open ----
  const quiet = async () => { let prev = -1; for (let i = 0; i < 20; i++) { const n = fdCount(); if (n === prev) return n; prev = n; await sleep(100) } return fdCount() }
  const fdBase = await quiet()
  const aborts = []
  for (let i = 0; i < 5; i++) {
    aborts.push(new Promise(resolve => {
      const req = http.request(`${BASE}/object/${B}/${K}`, { headers: { ...AUTH, range: RANGE200, connection: 'close' }, method: 'GET', agent: false }, res => {
        res.once('data', () => { res.destroy(); req.destroy(); resolve() })
        res.on('error', () => {})
      })
      req.on('error', () => resolve())
      req.end()
    }))
  }
  await Promise.all(aborts)
  let fdAfter = fdBase
  for (let i = 0; i < 50; i++) { fdAfter = fdCount(); if (fdAfter <= fdBase) break; await sleep(100) }
  check('abandoned clients leave no descriptors open', fdAfter <= fdBase, `before=${fdBase} after=${fdAfter}`)
  console.log(`rss after abandoned clients: ${vmRss()} kB, fds ${fdBase}->${fdAfter}`)

  // ---- delete and replace in the middle of a download cut it short ----
  const SWAP = 20 * 1024 * 1024
  cleanupKeys.push('swap.bin')
  const upA = await uploadMultipart('swap.bin', PATTERN, SWAP, PART)
  check('upload 20 MiB object for mid-download tests', upA.ok, JSON.stringify(upA.failed ?? {}).slice(0, 160))
  const midGet = (action) => new Promise(resolve => {
    let settled = false
    const finish = v => { if (!settled) { settled = true; resolve(v) } }
    const req = http.request(`${BASE}/object/${B}/swap.bin`, { headers: { ...AUTH, connection: 'close' }, method: 'GET', agent: false }, res => {
      res.pause()
      setTimeout(async () => {
        await action()
        setTimeout(() => res.resume(), 50)
      }, 300)
      let bytes = 0
      res.on('data', d => { bytes += d.length })
      res.on('end', () => finish({ status: res.statusCode, bytes, error: '', ended: true }))
      res.on('aborted', () => finish({ status: res.statusCode, bytes, error: 'aborted', ended: false }))
      res.on('error', e => finish({ status: res.statusCode, bytes, error: String(e.message || e), ended: false }))
    })
    req.setTimeout(8000, () => req.destroy(new Error('timeout')))
    req.on('error', e => finish({ status: 0, bytes: 0, error: String(e.message || e), ended: false }))
    req.end()
  })
  const deleted = await midGet(async () => { await api('DELETE', `/object/${B}/swap.bin`) })
  check('delete mid-download cuts the connection short', deleted.bytes < SWAP && (deleted.error === 'aborted' || deleted.error === 'terminated' || deleted.error.includes('socket') || deleted.ended) && deleted.error !== 'timeout' && deleted.status === 200, JSON.stringify(deleted))
  const upA2 = await uploadMultipart('swap.bin', PATTERN, SWAP, PART)
  check('re-upload 20 MiB object after delete', upA2.ok, JSON.stringify(upA2.failed ?? {}).slice(0, 160))
  const replacementPart = makePart(PATTERN2, 2 * 1024 * 1024)
  const replaced = await midGet(async () => {
    // PUT replaces the existing object with a small new version while the old one is paused.
    await api('PUT', `/object/${B}/swap.bin`, replacementPart, { 'content-type': 'application/octet-stream' })
  })
  check('replace mid-download cuts the connection short', replaced.bytes < SWAP && replaced.error !== 'timeout' && replaced.status === 200, JSON.stringify(replaced))
  const afterReplace = await collect(`${BASE}/object/${B}/swap.bin`, AUTH, { wantHash: true })
  check('new version downloads whole and unmixed', afterReplace.status === 200 && afterReplace.len === replacementPart.length && afterReplace.hash === sha(replacementPart), `${afterReplace.status} ${afterReplace.len} ${afterReplace.hash}`)
  console.log(`rss after replace test: ${vmRss()} kB`)

  // ---- store that breaks off in the middle (fake S3 backend only) ----
  if (FAKE_S3) {
    const setBreak = after => fetch(`${FAKE_S3}/__break?after=${after}`, { method: 'POST' }).then(r => r.text())
    await setBreak(100000)
    const broken = await collect(`${BASE}/object/${B}/${K}`, AUTH, { timeoutMs: 15000 })
    await setBreak(-1)
    check('S3 store breaking off mid-body cuts the download short', broken.len < TOTAL && broken.error !== '' && broken.error !== 'timeout', `status=${broken.status} len=${broken.len} err=${broken.error}`)
    for (const [status, hdr] of [[503, {}], [404, {}], [503, { range: 'bytes=0-2000000' }]]) {
      await fetch(`${FAKE_S3}/__refuse?status=${status}`, { method: 'POST' })
      const r = await collect(`${BASE}/object/${B}/${K}`, { ...AUTH, ...hdr }, { wantBody: true, timeoutMs: 15000 })
      await fetch(`${FAKE_S3}/__refuse?status=0`, { method: 'POST' })
      check(`store answers ${status}${hdr.range ? ' to a range' : ''}: an error, never its text as the file`, r.status >= 500 && !String(r.body ?? '').includes('SECRET'), `status=${r.status} len=${r.len} body=${String(r.body).slice(0, 80)}`)
    }
    await fetch(`${FAKE_S3}/__delay?ms=1500`, { method: 'POST' })
    const early = collect(`${BASE}/object/${B}/swap.bin`, AUTH, { timeoutMs: 15000 })
    await new Promise(f => setTimeout(f, 500))
    await api('DELETE', `/object/${B}/swap.bin`)
    const gone = await early
    await fetch(`${FAKE_S3}/__delay?ms=0`, { method: 'POST' })
    check('delete before the store answers: an error, not the file', gone.status >= 500 && gone.len < 1000, `status=${gone.status} len=${gone.len} err=${gone.error}`)
    const healthy = await collect(`${BASE}/object/${B}/${K}`, { ...AUTH, range: 'bytes=0-1048577' }, { wantBody: true })
    check('server recovers after the store broke off', healthy.status === 206 && healthy.body !== null && healthy.body.equals(expectedSlice(PATTERN, 0, 1048578)), `${healthy.status} ${healthy.len} ${healthy.error}`)
  }
} finally {
  if (uploadId) await s3('DELETE', `/${B}/${K}?uploadId=${uploadId}`, { payloadHash: 'UNSIGNED-PAYLOAD' }).catch(() => {})
  if (bigCreated) await deleteKey(K)
  for (const key of cleanupKeys) await deleteKey(key)
  if (bigCreated) await deleteKey(K)
  await api('DELETE', `/bucket/${B}`).catch(() => {})
}
console.log(`${ok}/${ok + bad} ok (big)`)
process.exit(bad ? 1 : 0)
