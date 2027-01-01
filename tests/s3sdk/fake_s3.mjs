// Minimal S3-compatible store for tests: PUT/GET/Range/DELETE/multipart on local disk.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

const PORT = Number(process.argv[2] ?? 9191)
const ROOT = process.argv[3] ?? '/tmp/opencode/fake-s3-data'
fs.rmSync(ROOT, { recursive: true, force: true })
fs.mkdirSync(ROOT, { recursive: true })
const objects = new Map() // key -> { file, size, etag, type }
const uploads = new Map() // id -> { key, parts: [] }
let refuse = 0 // answer every GET with this status
let delay = 0 // wait this long before answering a GET
let breakAfter = -1
let breakKey = ''

const md5 = f => createHash('md5').update(fs.readFileSync(f)).digest('hex')
const keyOf = url => {
  const p = decodeURIComponent(url.pathname)
  const prefix = '/blobs/'
  if (!p.startsWith(prefix)) return ''
  return p.slice(prefix.length)
}
const xmlError = (res, status, code, message) => {
  res.writeHead(status, { 'content-type': 'application/xml' })
  res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`)
}
const bodyOf = req => new Promise(done => {
  const f = path.join(ROOT, 'tmp-' + randomUUID())
  const out = fs.createWriteStream(f)
  req.pipe(out)
  out.on('finish', () => done(f))
})
const fileSize = f => fs.statSync(f).size

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`)
    if (url.pathname === '/__refuse') { refuse = Number(url.searchParams.get('status') ?? '0'); res.end('ok'); return }
    if (refuse && req.method === 'GET') return xmlError(res, refuse, 'SlowDown', 'SECRET-BUCKET-NAME is busy')
    if (url.pathname === '/__delay') { delay = Number(url.searchParams.get('ms') ?? '0'); res.end('ok'); return }
    if (delay && req.method === 'GET') await new Promise(f => setTimeout(f, delay))
    if (url.pathname === '/__break') {
      breakAfter = Number(url.searchParams.get('after') ?? '-1')
      breakKey = url.searchParams.get('key') ?? ''
      res.writeHead(200); res.end('ok'); return
    }
    const key = keyOf(url)
    const q = url.searchParams
    if (req.method === 'PUT' && key) {
      const f = await bodyOf(req)
      const size = fileSize(f)
      let etag
      if (q.has('partNumber')) {
        etag = md5(f)
        const u = uploads.get(q.get('uploadId'))
        if (!u) { xmlError(res, 404, 'NoSuchUpload', 'no upload'); fs.rmSync(f); return }
        const n = Number(q.get('partNumber'))
        const old = u.parts.find(p => p.n === n)
        if (old) fs.rmSync(old.file)
        u.parts = u.parts.filter(p => p.n !== n)
        u.parts.push({ n, file: f, etag })
      } else {
        const id = randomUUID()
        const dest = path.join(ROOT, id)
        fs.renameSync(f, dest)
        etag = md5(dest)
        objects.set(key, { file: dest, size, etag, type: req.headers['content-type'] ?? 'application/octet-stream' })
      }
      res.writeHead(200, { etag: `"${etag}"` }); res.end(); return
    }
    if (req.method === 'POST' && key && q.has('uploads')) {
      const id = randomUUID()
      uploads.set(id, { key, parts: [] })
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(`<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>blobs</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`)
      return
    }
    if (req.method === 'POST' && key && q.has('uploadId')) {
      await bodyOf(req)
      const u = uploads.get(q.get('uploadId'))
      if (!u) { xmlError(res, 404, 'NoSuchUpload', 'no upload'); return }
      u.parts.sort((a, b) => a.n - b.n)
      const id = randomUUID()
      const dest = path.join(ROOT, id)
      const outFd = fs.openSync(dest, 'w')
      try {
        const buf = Buffer.allocUnsafe(1024 * 1024)
        for (const p of u.parts) {
          const inFd = fs.openSync(p.file, 'r')
          try {
            let n
            while ((n = fs.readSync(inFd, buf, 0, buf.length, null)) > 0) {
              fs.writeSync(outFd, buf, 0, n)
            }
          } finally { fs.closeSync(inFd) }
        }
      } finally { fs.closeSync(outFd) }
      for (const p of u.parts) fs.rmSync(p.file, { force: true })
      uploads.delete(q.get('uploadId'))
      const etag = md5(dest)
      objects.set(key, { file: dest, size: fileSize(dest), etag, type: 'application/octet-stream' })
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(`<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Key>${key}</Key><ETag>"${etag}"</ETag></CompleteMultipartUploadResult>`)
      return
    }
    if (req.method === 'DELETE' && key) {
      if (q.has('uploadId')) {
        const u = uploads.get(q.get('uploadId'))
        if (u) { for (const p of u.parts) fs.rmSync(p.file, { force: true }); uploads.delete(q.get('uploadId')) }
        res.writeHead(204); res.end(); return
      }
      const o = objects.get(key)
      if (o) { fs.rmSync(o.file, { force: true }); objects.delete(key) }
      res.writeHead(204); res.end(); return
    }
    if (req.method === 'GET' && key) {
      const o = objects.get(key)
      if (!o) { xmlError(res, 404, 'NoSuchKey', 'no key'); return }
      let start = 0, end = o.size - 1, status = 200
      const range = req.headers.range
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range)
        if (!m) { xmlError(res, 416, 'InvalidRange', 'bad range'); return }
        start = Number(m[1])
        end = m[2] === '' ? o.size - 1 : Math.min(Number(m[2]), o.size - 1)
        if (start > end || start >= o.size) { xmlError(res, 416, 'InvalidRange', 'bad range'); return }
        status = 206
      }
      const headers = { 'content-type': o.type, 'content-length': String(end - start + 1), etag: `"${o.etag}"`, 'last-modified': new Date().toUTCString(), 'accept-ranges': 'bytes' }
      if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${o.size}`
      res.writeHead(status, headers)
      const stream = fs.createReadStream(o.file, { start, end })
      const shouldBreak = breakAfter >= 0 && (breakKey === '' || breakKey === key)
      let sent = 0
      stream.on('data', d => {
        if (shouldBreak) {
          const left = breakAfter - sent
          if (left <= 0) { stream.destroy(); req.socket.destroy(); return }
          if (d.length > left) { res.write(d.subarray(0, left)); sent += left; stream.destroy(); req.socket.destroy(); return }
        }
        sent += d.length
        if (!res.write(d)) stream.pause()
      })
      res.on('drain', () => stream.resume())
      stream.on('end', () => { if (!res.destroyed) res.end() })
      stream.on('error', () => { req.socket.destroy() })
      return
    }
    xmlError(res, 400, 'BadRequest', 'unsupported ' + req.method)
  } catch (e) {
    try { xmlError(res, 500, 'InternalError', String(e)) } catch { }
  }
})
server.listen(PORT, '127.0.0.1', () => console.log(`fake s3 on ${PORT}`))
