// Streaming Edge Function uploads, WebSocket proxying, limits, memory and /metrics.
// Starts a fake runtime (HTTP + WebSocket) on 8157 and Bloodbase nodes on 8156/8158/8159.
// Kills only the processes it starts.
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { spawn } from 'node:child_process'

const ROOT = new URL('..', import.meta.url).pathname
const SECRET = 'reallyreallyreallyreallyverysafe'
const PUB = 'sb_publishable_streamteststreamtest'
const SEC = 'sb_secret_streamteststreamtest'
const b64 = (x) => Buffer.from(x).toString('base64url')
const jwt = (payload) => {
  const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const p = b64(JSON.stringify(payload))
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`
}
const nowS = () => Math.floor(Date.now() / 1000)
const anon = () => jwt({ role: 'anon', iss: 'supabase', aud: 'authenticated', iat: nowS() - 10, exp: nowS() + 3600 })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const state = { sinkLens: [], hits: {}, watchFirst: 0, watchEnd: 0, floodBytes: 0 }

function wsFrame(opcode, payload, fin = true) {
  const n = payload.length
  const head = n < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, n]) :
    n <= 0xffff ? Buffer.from([(fin ? 0x80 : 0) | opcode, 126, n >> 8, n & 255]) : (() => {
      const b = Buffer.alloc(10); b[0] = (fin ? 0x80 : 0) | opcode; b[1] = 127; b.writeBigUInt64BE(BigInt(n), 2); return b
    })()
  return Buffer.concat([head, payload])
}

function parseFrames(buf, onFrame) {
  let at = 0
  while (buf.length - at >= 2) {
    const b0 = buf[at], b1 = buf[at + 1]
    const fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, masked = (b1 & 0x80) !== 0
    let len = b1 & 0x7f, p = at + 2
    if (len === 126) { if (buf.length - p < 2) break; len = buf.readUInt16BE(p); p += 2 }
    else if (len === 127) { if (buf.length - p < 8) break; len = Number(buf.readBigUInt64BE(p)); p += 8 }
    let mask = null
    if (masked) { if (buf.length - p < 4) break; mask = buf.subarray(p, p + 4); p += 4 }
    if (buf.length - p < len) break
    const payload = Buffer.from(buf.subarray(p, p + len))
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
    at = p + len
    onFrame({ fin, op, masked, payload })
  }
  return buf.subarray(at)
}

const fake = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  state.hits[u.pathname] = (state.hits[u.pathname] || 0) + 1
  if (u.pathname.endsWith('/early')) {
    res.writeHead(413, { 'content-type': 'application/json' })
    res.end('{"code":"early"}')
    return
  }
  if (u.pathname.endsWith('/vanish')) {
    req.socket.destroy()
    return
  }
  if (u.pathname.endsWith('/sink')) {
    let n = 0
    req.on('data', (c) => { n += c.length })
    req.on('end', () => {
      state.sinkLens.push(n)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ len: n }))
    })
    return
  }
  if (u.pathname.endsWith('/hop')) {
    req.on('data', () => {})
    req.on('end', () => {
      res.writeHead(200, {
        'content-type': 'application/json',
        connection: 'keep-alive',
        'keep-alive': 'timeout=5',
        'proxy-authenticate': 'Basic realm="x"',
        'proxy-authorization': 'Basic zz',
        upgrade: 'websocket',
        'x-hop': 'kept',
      })
      res.end('{"hop":true}')
    })
    return
  }
  if (u.pathname.endsWith('/bad101')) {
    req.socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    return
  }
  if (u.pathname.endsWith('/bad200')) {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('not an upgrade')
    return
  }
  if (u.pathname.endsWith('/hold')) {
    const t = setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"held":true}')
    }, 600)
    res.on('close', () => clearTimeout(t))
    req.resume()
    return
  }
  if (u.pathname.endsWith('/streamslow')) {
    req.resume()
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    res.write('data: 0\n\n')
    let n = 0
    const t = setInterval(() => {
      n++
      if (n > 6) { clearInterval(t); res.end(); return }
      res.write(`data: ${n}\n\n`)
    }, 200)
    res.on('close', () => clearInterval(t))
    return
  }
  if (u.pathname.endsWith('/watch')) {
    let n = 0
    req.on('data', (c) => { if (state.watchFirst === 0) state.watchFirst = Date.now(); n += c.length })
    req.on('end', () => {
      state.watchEnd = Date.now()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ len: n }))
    })
    return
  }
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    res.writeHead(200, { 'content-type': 'application/json', 'x-runtime': 'fake' })
    res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body_len: body.length }))
  })
})

fake.on('upgrade', (req, sock, head) => {
  const u = new URL(req.url, 'http://x')
  if (u.pathname.endsWith('/bad200')) {
    sock.write('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 13\r\nConnection: close\r\n\r\nnot an upgrade')
    sock.end()
    return
  }
  state.hits['ws:' + u.pathname] = (state.hits['ws:' + u.pathname] || 0) + 1
  const key = req.headers['sec-websocket-key']
  if (!key) { sock.destroy(); return }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  const protos = (req.headers['sec-websocket-protocol'] || '').split(',').map((s) => s.trim()).filter(Boolean)
  let resp = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n`
  if (protos.length) resp += `Sec-WebSocket-Protocol: ${protos[0]}\r\n`
  resp += '\r\n'
  sock.write(resp)
  if (head && head.length) handle(parseFrames(head, onFrame))
  let buf = Buffer.alloc(0)
  let closed = false
  function onFrame(f) {
    if (closed) return
    if (f.op === 0x9) { sock.write(wsFrame(0xa, f.payload)); return }
    if (f.op === 0x8) {
      sock.write(wsFrame(0x8, f.payload))
      closed = true
      setTimeout(() => sock.end(), 20)
      return
    }
    if (f.op === 0x1 || f.op === 0x2) {
      if (u.pathname.endsWith('/flood')) return
      sock.write(wsFrame(f.op, f.payload))
    }
  }
  function handle(rest) {
    buf = rest
    buf = parseFrames(buf, onFrame)
  }
  sock.on('data', (d) => { if (closed) return; buf = Buffer.concat([buf, d]); const r = parseFrames(buf, onFrame); buf = r })
  sock.on('error', () => {})
  if (u.pathname.endsWith('/meta')) {
    const info = { url: req.url, headers: req.headers }
    sock.write(wsFrame(0x1, Buffer.from(JSON.stringify(info))))
  }
  if (u.pathname.endsWith('/flood')) {
    const chunk = Buffer.alloc(65536, 0x5a)
    let sent = 0, paused = false
    const writeMore = () => {
      if (closed || sock.destroyed) return
      while (sent < 64 * 1024 * 1024) {
        sent += chunk.length
        const ok = sock.write(wsFrame(0x2, chunk))
        if (!ok) { paused = true; sock.once('drain', () => { paused = false; writeMore() }); return }
      }
    }
    writeMore()
  }
})

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
}

const procs = []
async function startBlood(port, env) {
  const args = ['tools/dev.sh', String(port), ...Object.entries(env).map(([k, v]) => `${k}=${v}`)]
  const child = spawn('sh', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
  let err = ''
  child.stderr.on('data', (d) => { err += d })
  const pid = await new Promise((resolve, reject) => {
    let out = ''
    const timer = setTimeout(() => reject(new Error(`dev.sh ${port} timed out: ${err}`)), 40000)
    child.stdout.on('data', (d) => {
      out += d
      const m = out.trim().match(/^(\d+)$/)
      if (m) { clearTimeout(timer); resolve(Number(m[1])) }
    })
    child.once('exit', (code) => { if (code !== 0) { clearTimeout(timer); reject(new Error(`dev.sh ${port} exited ${code}: ${err}`)) } })
  })
  procs.push(pid)
  return pid
}
async function stopBlood(pid, port) {
  if (!pid) return
  try { process.kill(pid, 'SIGTERM') } catch {}
  const i = procs.indexOf(pid)
  if (i >= 0) procs.splice(i, 1)
  for (let n = 0; n < 60; n++) {
    try { await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(100) }); await sleep(50) }
    catch { return }
  }
}

let ok = 0, bad = 0
const check = (name, pass, detail = '') => {
  if (pass) ok++
  else { bad++; console.log('FAIL', name, typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400)) }
}
const call = async (port, path, { method = 'GET', token, key, headers = {}, body } = {}) => {
  const h = { ...headers }
  if (token) h.authorization = `Bearer ${token}`
  if (key) h.apikey = key
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: h, body, signal: AbortSignal.timeout(15000) })
  const text = await r.text()
  let data; try { data = JSON.parse(text) } catch { data = text }
  return { status: r.status, headers: r.headers, text, data }
}
const rssKb = (pid) => {
  try {
    const m = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)\s+kB/)
    return m ? Number(m[1]) : 0
  } catch { return 0 }
}
const rawRequest = (port, text, timeoutMs = 5000) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1')
  const chunks = []
  const timer = setTimeout(() => { s.destroy(); resolve(Buffer.concat(chunks).toString('latin1')) }, timeoutMs)
  s.on('connect', () => s.write(text))
  s.on('data', (d) => chunks.push(d))
  s.on('close', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('latin1')) })
  s.on('error', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('latin1')) })
})

class RawWS {
  constructor(port, path, headers = {}) {
    this.port = port; this.path = path; this.headers = headers
    this.buf = Buffer.alloc(0); this.frames = []
    this.status = 0; this.respHeaders = ''
    this.sock = null; this.closed = false
  }
  connect() {
    return new Promise((resolve, reject) => {
      const s = net.connect(this.port, '127.0.0.1')
      this.sock = s
      const key = b64(crypto.randomBytes(16))
      let raw = Buffer.alloc(0)
      let upgraded = false
      const timer = setTimeout(() => { s.destroy(); reject(new Error('ws connect timeout')) }, 6000)
      s.on('connect', () => {
        let t = `GET ${this.path} HTTP/1.1\r\nHost: 127.0.0.1:${this.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n`
        for (const [k, v] of Object.entries(this.headers)) t += `${k}: ${v}\r\n`
        t += '\r\n'
        s.write(t)
      })
      s.on('data', (d) => {
        if (upgraded) {
          this.buf = Buffer.concat([this.buf, d])
          this.buf = parseFrames(this.buf, (f) => { this.frames.push(f) })
          return
        }
        raw = Buffer.concat([raw, d])
        const i = raw.indexOf('\r\n\r\n')
        if (i < 0) return
        this.respHeaders = raw.subarray(0, i).toString('latin1')
        this.status = Number((this.respHeaders.match(/^HTTP\/1\.1\s+(\d+)/) || [])[1] || 0)
        const rest = raw.subarray(i + 4)
        upgraded = true
        clearTimeout(timer)
        this.buf = Buffer.concat([this.buf, rest])
        this.buf = parseFrames(this.buf, (f) => { this.frames.push(f) })
        resolve(this)
      })
      s.on('close', () => { this.closed = true; clearTimeout(timer); if (!upgraded) reject(new Error('ws closed before 101')) })
      s.on('error', () => { this.closed = true; clearTimeout(timer); if (!upgraded) reject(new Error('ws connect error')) })
    })
  }
  sendFrame(op, payload) {
    const mask = crypto.randomBytes(4)
    const n = payload.length
    let head
    if (n < 126) head = Buffer.from([0x80 | op, 0x80 | n])
    else if (n <= 0xffff) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 0x80 | 126; head.writeUInt16BE(n, 2) }
    else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(n), 2) }
    const body = Buffer.alloc(n)
    for (let i = 0; i < n; i++) body[i] = payload[i] ^ mask[i & 3]
    this.sock.write(Buffer.concat([head, mask, body]))
  }
  sendText(s) { this.sendFrame(0x1, Buffer.from(s)) }
  sendBinary(b) { this.sendFrame(0x2, b) }
  sendPing(b) { this.sendFrame(0x9, b) }
  sendClose(code, reason = '') {
    const p = Buffer.alloc(2 + Buffer.byteLength(reason))
    p.writeUInt16BE(code, 0); p.write(reason, 2)
    this.sendFrame(0x8, p)
  }
  async waitFrames(n, timeout = 5000) {
    const until = Date.now() + timeout
    while (this.frames.length < n && Date.now() < until) await sleep(10)
    return this.frames
  }
  close() { try { this.sock.destroy() } catch {} }
}

let mainPid = 0, idlePid = 0, limitPid = 0

try {
  await listen(fake, 8157)
  const baseEnv = {
    FUNCTIONS_URL: 'http://127.0.0.1:8157',
    FUNCTIONS_NO_VERIFY_JWT: 'open',
    FUNCTIONS_TIMEOUT_MS: '10000',
    FUNCTIONS_MAX_BODY: '209715200',
    FUNCTIONS_MAX_IN_FLIGHT: '256',
    SUPABASE_PUBLISHABLE_KEY: PUB,
    SUPABASE_SECRET_KEY: SEC,
    MCP_ENABLED: 'true',
  }
  mainPid = await startBlood(8156, baseEnv)
  const tok = anon()

  // 1. Manager path: body response, cookie and forwarding rules, CSP.
  {
    const r = await call(8156, '/functions/v1/open/echo?x=1&y=2', {
      method: 'POST', token: tok, body: 'hello world',
      headers: {
        'content-type': 'text/plain',
        cookie: 'bb_session=supersecret; a=1',
        'x-forwarded-for': '6.6.6.6', 'x-forwarded-host': 'evil', 'x-forwarded-proto': 'https',
        'x-real-ip': '6.6.6.6', 'cf-connecting-ip': '6.6.6.6', 'x-keep': 'yes',
      },
    })
    check('streamed body reaches runtime', r.status === 200 && r.data.body_len === 11 && r.data.url === '/open/echo?x=1&y=2', r.text.slice(0, 300))
    const h = r.data.headers || {}
    check('session cookie is stripped from streamed requests', h.cookie === 'a=1', h.cookie)
    check('forwarding headers are replaced on streamed requests', h['x-forwarded-for'] === '127.0.0.1' && h['x-forwarded-host'] === '127.0.0.1:8156' && h['x-forwarded-proto'] === 'http' && h['x-forwarded-prefix'] === '/functions/v1' && !('x-real-ip' in h) && !('cf-connecting-ip' in h), h)
    check('streamed responses carry the sandbox CSP', /sandbox/.test(r.headers.get('content-security-policy') || ''), r.headers.get('content-security-policy'))
  }

  // 2. Key check happens before a large body is read.
  {
    const before = state.hits['/fnws/big'] || 0
    const resp = await rawRequest(8156,
      `POST /functions/v1/fnws/big HTTP/1.1\r\nHost: x\r\nX-Bad: 1\r\nAuthorization: Bearer garbage\r\nContent-Length: 50000000\r\n\r\n`, 3000)
    check('bad key refused before body read', /^HTTP\/1\.1 401/.test(resp) && (state.hits['/fnws/big'] || 0) === before, resp.slice(0, 120))
  }

  // 3. Bytes are passed on as they arrive.
  {
    state.watchFirst = 0; state.watchEnd = 0
    const req = http.request({ host: '127.0.0.1', port: 8156, path: '/functions/v1/open/watch', method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-length': 100 } })
    const resp = new Promise((resolve, reject) => { req.on('response', (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(c).toString() })) }); req.on('error', reject) })
    req.write(Buffer.alloc(50, 1))
    await sleep(350)
    const firstEarly = state.watchFirst > 0 && state.watchEnd === 0
    req.end(Buffer.alloc(50, 2))
    const r = await resp
    check('function receives upload bytes before the body is complete', firstEarly && r.status === 200 && JSON.parse(r.text).len === 100, { firstEarly, r })
    check('upload chunk arrival gap proves streaming', state.watchEnd - state.watchFirst >= 200, state.watchEnd - state.watchFirst)
  }

  // 4. Runtime answers early: upload ends cleanly.
  {
    const s = net.connect(8156, '127.0.0.1')
    let raw = ''
    await new Promise((res) => s.on('connect', res))
    s.write(`POST /functions/v1/open/early HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\nContent-Length: 50000000\r\n\r\n`)
    s.write(Buffer.alloc(65536, 3))
    let closed = false
    s.on('data', (d) => { raw += d.toString('latin1') })
    s.on('close', () => { closed = true })
    const until = Date.now() + 3000
    while (!/^HTTP\/1\.1 413/.test(raw) && Date.now() < until) await sleep(20)
    while (!closed && Date.now() < until) await sleep(20)
    check('early runtime answer returns 413', /^HTTP\/1\.1 413/.test(raw), raw.slice(0, 160))
    check('early answer ends the upload and closes cleanly', closed, closed)
    try { s.destroy() } catch {}
  }

  // 5. Runtime goes away mid-upload.
  {
    const resp = await rawRequest(8156,
      `POST /functions/v1/open/vanish HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\nContent-Length: 50000000\r\n\r\n` +
      'x'.repeat(1024), 4000)
    check('vanishing runtime answers 502 or closes cleanly', /^HTTP\/1\.1 502/.test(resp) || resp.length === 0, resp.slice(0, 160))
  }

  // 5b. Expect: 100-continue is answered after checks, refusals are final.
  {
    const awaitContinue = (text, expect100, body) => new Promise((resolve) => {
      const s = net.connect(8156, '127.0.0.1')
      let raw = ''
      let sent = false
      const timer = setTimeout(() => { s.destroy(); resolve({ raw, sent, timedOut: true }) }, 2500)
      s.on('connect', () => s.write(text))
      s.on('data', (d) => {
        raw += d.toString('latin1')
        if (!sent && raw.includes('\r\n\r\n')) {
          if (raw.startsWith('HTTP/1.1 100 ')) {
            if (expect100) { s.write(body); sent = true }
            else { sent = true }
          } else { sent = true }
        }
      })
      s.on('close', () => { clearTimeout(timer); resolve({ raw, sent, timedOut: false }) })
      s.on('error', () => { clearTimeout(timer); resolve({ raw, sent, timedOut: false }) })
    })
    const body = 'hello'
    const good = await awaitContinue(`POST /functions/v1/open/sink HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\nExpect: 100-continue\r\nContent-Length: ${body.length}\r\n\r\n`, true, body)
    check('Expect 100-continue is answered before the body', !good.timedOut && /^HTTP\/1\.1 100 Continue\r\n\r\n/.test(good.raw) && /^HTTP\/1\.1 200/.test(good.raw.split('HTTP/1.1 100 Continue\r\n\r\n')[1] || ''), good.raw.slice(0, 200))
    const beforeHit = state.hits['/fnws/bigrefuse'] || 0
    const bad = await awaitContinue(`POST /functions/v1/fnws/bigrefuse HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer garbage\r\nExpect: 100-continue\r\nContent-Length: 5\r\n\r\n`, false, body)
    check('Expect refusal sends its final answer, not 100', !bad.raw.includes('100 Continue') && /^HTTP\/1\.1 401/.test(bad.raw) && (state.hits['/fnws/bigrefuse'] || 0) === beforeHit, bad.raw.slice(0, 160))
  }

  // 5c. Response headers: Connection: close and no runtime hop-by-hop headers, both paths.
  {
    for (const method of ['POST', 'GET']) {
      const r = await rawRequest(8156, `${method} /functions/v1/open/hop HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\nContent-Length: ${method === 'POST' ? 0 : 0}\r\n\r\n`, 3000)
      const head = r.split('\r\n\r\n')[0].toLowerCase()
      check(`${method} /hop has Connection: close and no hop-by-hop headers`, /^HTTP\/1\.1 200/.test(r) && /(^|\r\n)connection: close\r\n/.test(head) && !/\r\nkeep-alive:/.test(head) && !/\r\nproxy-/.test(head) && !/\r\nupgrade:/.test(head) && head.includes('x-hop: kept'), head.slice(0, 400))
    }
  }

  // 5d. A client that half-closes its writing side after the body still gets the answer.
  {
    const raw = await new Promise((resolve) => {
      const s = net.connect(8156, '127.0.0.1')
      const chunks = []
      const timer = setTimeout(() => { s.destroy(); resolve(Buffer.concat(chunks).toString('latin1')) }, 2500)
      s.on('connect', () => s.end(`POST /functions/v1/open/sink HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\nContent-Length: 5\r\n\r\nhello`))
      s.on('data', (d) => chunks.push(d))
      s.on('close', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('latin1')) })
      s.on('error', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('latin1')) })
    })
    check('half-closed client still receives the answer', /^HTTP\/1\.1 200/.test(raw) && raw.includes('"len":5'), JSON.stringify(raw.slice(0, 200)))
  }

  // 5e. Malformed runtime answers end cleanly, no hang.
  {
    const r = await rawRequest(8156, `POST /functions/v1/open/bad101 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\nContent-Length: 0\r\n\r\n`, 2000)
    check('runtime 101 on a plain request answers cleanly and closes', /^HTTP\/1\.1 5\d\d/.test(r) && !r.includes('101 Switching'), r.slice(0, 160))
    const w = new RawWS(8156, '/functions/v1/open/bad200', { authorization: `Bearer ${tok}` })
    let status = 0
    try { await w.connect(); status = w.status } catch {}
    const until = Date.now() + 1500
    while (!w.closed && Date.now() < until) await sleep(20)
    check('runtime 200 on a WebSocket request answers cleanly and closes', status === 200 && w.closed, `${status} ${w.closed}`)
    w.close()
  }

  // 6. Chunked over the limit on the small-limit node answers 413.
  limitPid = await startBlood(8159, { ...baseEnv, FUNCTIONS_MAX_BODY: '1000' })
  {
    const resp = await rawRequest(8159,
      `POST /functions/v1/open/sink HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\nTransfer-Encoding: chunked\r\n\r\n` +
      '400\r\n' + 'a'.repeat(1024) + '\r\n400\r\n' + 'b'.repeat(1024) + '\r\n0\r\n\r\n', 4000)
    check('chunked upload over FUNCTIONS_MAX_BODY answers 413', /^HTTP\/1\.1 413/.test(resp), resp.slice(0, 160))
  }
  await stopBlood(limitPid, 8159); limitPid = 0

  // 7. 20 uploads of 100 MB at once: RSS stays low and /health stays fast.
  {
    const baseline = rssKb(mainPid)
    let peak = baseline
    let maxHealth = 0
    let healthFails = 0
    let done = false
    const healthChild = spawn(process.execPath, ['-e', `
      const http=require('http'); let max=0, fails=0, stop=false;
      process.on('SIGTERM',()=>{stop=true; console.log(JSON.stringify({max,fails})); process.exit(0)});
      async function tick(){ if(stop)return; const t=Date.now();
        await new Promise((resolve)=>{ const r=http.get('http://127.0.0.1:8156/health',{timeout:2000},(res)=>{res.resume();res.on('end',resolve); if(res.statusCode!==200)fails++}); r.on('error',()=>{fails++;resolve()}); r.on('timeout',()=>{r.destroy();fails++;resolve()}); });
        max=Math.max(max,Date.now()-t); setTimeout(tick,30); }
      tick();
    `], { stdio: ['ignore', 'pipe', 'inherit'] })
    let healthOut = ''
    healthChild.stdout.on('data', (d) => { healthOut += d })
    await sleep(100)
    const uploadOne = () => new Promise((resolve, reject) => {
      const total = 100 * 1024 * 1024
      const req = http.request({ host: '127.0.0.1', port: 8156, path: '/functions/v1/open/sink', method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-length': total } }, (res) => {
        const c = []
        res.on('data', (d) => c.push(d))
        res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(c).toString())) } catch (e) { reject(e) } })
      })
      req.on('error', reject)
      const chunk = Buffer.alloc(65536, 7)
      let sent = 0
      const pump = () => {
        while (sent < total) {
          const n = Math.min(chunk.length, total - sent)
          sent += n
          if (!req.write(n === chunk.length ? chunk : chunk.subarray(0, n))) { req.once('drain', pump); return }
        }
        req.end()
      }
      pump()
    })
    const sampler = setInterval(() => { if (!done) peak = Math.max(peak, rssKb(mainPid)) }, 30)
    const jobs = Array.from({ length: 20 }, () => uploadOne())
    const results = await Promise.all(jobs)
    done = true
    clearInterval(sampler)
    healthChild.kill('SIGTERM')
    await new Promise((r) => healthChild.once('exit', r))
    try { const hs = JSON.parse(healthOut.trim().split('\n').pop()); maxHealth = hs.max; healthFails = hs.fails } catch {}
    const peakMb = peak / 1024
    check('20 concurrent 100 MB uploads pass', results.every((r) => r.len === 100 * 1024 * 1024), results.slice(0, 2))
    check('RSS stays under 150 MB during 2 GB of uploads', peakMb < 150, `${peakMb.toFixed(1)} MB, baseline ${(baseline / 1024).toFixed(1)} MB`)
    check('/health answers under 200 ms during uploads', healthFails === 0 && maxHealth < 200, `max=${maxHealth}ms fails=${healthFails}`)
    console.log(`      upload memory: baseline ${(baseline / 1024).toFixed(1)} MB peak ${peakMb.toFixed(1)} MB, /health max ${maxHealth} ms`)
  }

  // 8. WebSockets: auth, echo, binary, ping, 1 MB, close codes, metadata, slow reader.
  {
    const connect = async (path, headers = {}) => {
      const w = new RawWS(8156, path, headers)
      await w.connect()
      return w
    }
    // Header auth + text echo.
    let w = await connect('/functions/v1/fnws/ws', { authorization: `Bearer ${tok}` })
    check('websocket upgrade answers 101', w.status === 101, w.respHeaders)
    const mOpen = await call(8156, '/metrics', { key: SEC })
    const openMatch = mOpen.text.match(/^bloodbase_websocket_connections_open (\d+)$/m)
    check('/metrics counts open WebSocket connections', mOpen.status === 200 && openMatch && Number(openMatch[1]) >= 1, mOpen.text.slice(-300))
    w.sendText('hello websocket')
    let f = await w.waitFrames(1)
    check('websocket text echo', f.length >= 1 && f[0].op === 1 && f[0].payload.toString() === 'hello websocket', f)
    // Binary echo.
    w.frames = []
    const bin = crypto.randomBytes(4096)
    w.sendBinary(bin)
    f = await w.waitFrames(1)
    check('websocket binary echo', f.length >= 1 && f[0].op === 2 && f[0].payload.equals(bin), f.length)
    // Ping -> pong.
    w.frames = []
    w.sendPing(Buffer.from('pingpayload'))
    f = await w.waitFrames(1)
    check('websocket ping is relayed and answered with pong', f.length >= 1 && f[0].op === 0xa && f[0].payload.toString() === 'pingpayload', f)
    // 1 MB message.
    w.frames = []
    const big = 'm'.repeat(1024 * 1024)
    w.sendText(big)
    f = await w.waitFrames(1, 10000)
    check('websocket 1 MB message echoes whole', f.length >= 1 && f[0].op === 1 && f[0].payload.length === big.length && f[0].payload.toString() === big, f.length ? f[0].payload.length : 0)
    // Close code relay.
    w.frames = []
    w.sendClose(4001, 'bye')
    f = await w.waitFrames(1)
    const closeCode = f.length >= 1 && f[0].op === 8 && f[0].payload.length >= 2 ? f[0].payload.readUInt16BE(0) : 0
    check('websocket close code survives both ways', closeCode === 4001, closeCode)
    w.close()

    // Browser auth: ?jwt= and Sec-WebSocket-Protocol jwt-...
    w = await connect(`/functions/v1/fnws/ws?jwt=${encodeURIComponent(tok)}`, {})
    w.sendText('qjwt')
    f = await w.waitFrames(1)
    check('?jwt= authenticates a browser WebSocket', w.status === 101 && f.length >= 1 && f[0].payload.toString() === 'qjwt', w.status)
    w.close()
    w = await connect('/functions/v1/fnws/ws', { 'sec-websocket-protocol': `jwt-${tok}` })
    w.sendText('proto')
    f = await w.waitFrames(1)
    check('Sec-WebSocket-Protocol jwt- token authenticates', w.status === 101 && f.length >= 1 && f[0].payload.toString() === 'proto', w.status)
    w.close()
    // Missing token refused.
    {
      const bad = new RawWS(8156, '/functions/v1/fnws/ws', {})
      try { await bad.connect() } catch {}
      check('missing WebSocket key refused', bad.status === 401, bad.status)
      bad.close()
    }
    // Metadata: cookies stripped and forwarding replaced through the upgrade request.
    w = await connect('/functions/v1/fnws/meta', {
      authorization: `Bearer ${tok}`,
      cookie: 'bb_session=supersecret; a=1',
      'x-forwarded-for': '6.6.6.6', 'x-real-ip': '6.6.6.6', 'cf-connecting-ip': '6.6.6.6',
      'x-forwarded-host': 'evil', 'x-forwarded-proto': 'https', 'x-forwarded-prefix': '/evil',
    })
    f = await w.waitFrames(1)
    let meta = null
    try { meta = JSON.parse(f[0].payload.toString()) } catch {}
    const mh = meta?.headers || {}
    check('websocket request strips dashboard cookie', mh.cookie === 'a=1', mh.cookie)
    check('websocket request replaces forwarding headers', mh['x-forwarded-for'] === '127.0.0.1' && mh['x-forwarded-host'] === '127.0.0.1:8156' && mh['x-forwarded-proto'] === 'http' && mh['x-forwarded-prefix'] === '/functions/v1' && !('x-real-ip' in mh) && !('cf-connecting-ip' in mh), mh)
    w.close()

    // Slow reader: bounded memory while the runtime floods frames.
    const before = rssKb(mainPid)
    let peak = before
    const slow = await connect('/functions/v1/fnws/flood', { authorization: `Bearer ${tok}` })
    slow.sock.pause()
    for (let i = 0; i < 12; i++) {
      await sleep(80)
      peak = Math.max(peak, rssKb(mainPid))
    }
    const smb = peak / 1024
    check('slow WebSocket reader keeps memory bounded', smb < 150, `${smb.toFixed(1)} MB`)
    slow.close()
    await sleep(150)
    const health = await call(8156, '/health')
    check('server alive after slow reader', health.status === 200 && health.text === 'ok')
  }

  const rawStatus = (port, text) => new Promise((resolve) => {
    let got = ''
    const s = net.connect(port, '127.0.0.1', () => s.write(text))
    s.on('data', (d) => { got += d; if (got.includes('\r\n\r\n')) { s.destroy(); resolve(got) } })
    s.on('error', () => resolve(got)); s.on('close', () => resolve(got)); setTimeout(() => s.destroy(), 5000)
  })

  // 8b. WebSockets and calls each have the in-flight limit, so open sockets cannot block calls.
  limitPid = await startBlood(8159, { ...baseEnv, FUNCTIONS_MAX_IN_FLIGHT: '2', FUNCTIONS_TIMEOUT_MS: '3000' })
  {
    const w1 = new RawWS(8159, '/functions/v1/fnws/quiet', { authorization: `Bearer ${tok}` })
    await w1.connect()
    const w2 = new RawWS(8159, '/functions/v1/fnws/quiet', { authorization: `Bearer ${tok}` })
    await w2.connect()
    const beside = await call(8159, '/functions/v1/open/echo', { method: 'POST', token: tok, body: 'x' })
    check('open WebSockets leave room for calls', beside.status === 200, beside.status)
    const third = await rawStatus(8159, `GET /functions/v1/fnws/quiet HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`)
    check('a WebSocket over the limit answers 503 with Retry-After', /^HTTP\/1\.1 503/.test(third) && /retry-after: 1/i.test(third), third.slice(0, 120))
    w1.close()
    await sleep(150)
    const w4 = new RawWS(8159, '/functions/v1/fnws/quiet', { authorization: `Bearer ${tok}` })
    check('closing a WebSocket frees its place', await w4.connect().then(() => true, () => false))
    w4.close(); w2.close()
    const slow = []
    for (let i = 0; i < 2; i++) slow.push(await new Promise((resolve) => { const s = net.connect(8159, '127.0.0.1', () => { s.write(`POST /functions/v1/open/echo HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\nContent-Length: 10\r\n\r\nab`); resolve(s) }); s.on('error', () => {}) }))
    await sleep(200)
    const over = await call(8159, '/functions/v1/open/echo', { method: 'POST', token: tok, body: 'x' })
    check('a call over the limit answers 503 with Retry-After', over.status === 503 && over.headers.get('retry-after') === '1', `${over.status} ${over.headers.get('retry-after')}`)
    for (const s of slow) s.destroy()
  }
  await stopBlood(limitPid, 8159); limitPid = 0

  // 8c. Time limits: upload progress extends, slow head, streaming SSE idle gap.
  limitPid = await startBlood(8159, { ...baseEnv, FUNCTIONS_TIMEOUT_MS: '600' })
  {
    const body = Buffer.alloc(1024 * 1024, 7)
    const started = Date.now()
    const up = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: 8159, path: '/functions/v1/open/sink', method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-length': body.length } }, (res) => {
        const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(c).toString() }))
      })
      req.on('error', (e) => resolve({ status: -1, text: String(e) }))
      let sent = 0
      const timer = setInterval(() => {
        const n = Math.min(65536, body.length - sent)
        req.write(body.subarray(sent, sent + n))
        sent += n
        if (sent >= body.length) { clearInterval(timer); req.end() }
      }, 80)
    })
    check('slow upload making progress is not cut by FUNCTIONS_TIMEOUT_MS', up.status === 200 && Date.now() - started > 900, `${up.status} ${Date.now() - started}ms ${up.text.slice(0, 80)}`)
    const timedReq = (opts) => new Promise((resolve) => {
      let done = false
      const finish = (r) => { if (!done) { done = true; clearTimeout(tm); resolve(r) } }
      const req = http.request(opts, (res) => {
        const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => finish({ status: res.statusCode, text: Buffer.concat(c).toString() }))
      })
      const tm = setTimeout(() => { finish({ status: -1, text: 'client timeout' }); req.destroy() }, 4000)
      req.on('error', (e) => finish({ status: -1, text: String(e) }))
      req.end()
    })
    const sse = await timedReq({ host: '127.0.0.1', port: 8159, path: '/functions/v1/open/streamslow', method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-length': 0 } })
    check('streaming POST answer continues while bytes arrive', sse.status === 200 && sse.text.includes('data: 6'), `${sse.status} ${sse.text.slice(-80)}`)
    const getSse = await timedReq({ host: '127.0.0.1', port: 8159, path: '/functions/v1/open/streamslow', method: 'GET', headers: { authorization: `Bearer ${tok}` } })
    check('streaming GET answer continues while bytes arrive', getSse.status === 200 && getSse.text.includes('data: 6'), `${getSse.status} ${getSse.text.slice(-80)}`)
  }
  await stopBlood(limitPid, 8159); limitPid = 0

  // 8d. Function calls appear once in the request log; WebSocket query secrets never do.
  {
    const marker = 'SEKRETFN' + Date.now()
    const path = '/functions/v1/open/logme'
    const managerCall = await call(8156, path + '?q=' + marker, { method: 'POST', token: tok, body: 'x' })
    const bufferedCall = await call(8156, path + '?q=' + marker, { method: 'GET', token: tok })
    const w = new RawWS(8156, `${path}?jwt=${marker}&apikey=${marker}`, { authorization: `Bearer ${tok}` })
    await w.connect()
    w.close()
    await sleep(250)
    const rpc = await call(8156, '/mcp', { method: 'POST', key: SEC, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_logs', arguments: { service: 'functions', last_minutes: 5 } } }) })
    const content = rpc.data?.result?.content?.[0]?.text ?? ''
    const a = content.indexOf('<untrusted-data>\n'), b = content.lastIndexOf('\n</untrusted-data>')
    let page = {}
    try { page = JSON.parse(content.slice(a + 17, b)) } catch {}
    const entries = (page.entries || []).filter((e) => e.path === path)
    const postOnes = entries.filter((e) => e.method === 'POST')
    const getOnes = entries.filter((e) => e.method === 'GET' && e.status === 200)
    const wsOnes = entries.filter((e) => e.status === 101)
    check('accepted POST and GET function calls are logged once each', managerCall.status === 200 && bufferedCall.status === 200 && postOnes.length === 1 && getOnes.length === 1, `rpc=${rpc.status} ${content.slice(0, 300)} ${JSON.stringify(entries).slice(0, 300)}`)
    check('function log entries carry method, path without query, status, duration', postOnes.length === 1 && postOnes[0].status === 200 && postOnes[0].path === path && postOnes[0].duration_us >= 0 && !JSON.stringify(postOnes[0]).includes(marker), JSON.stringify(postOnes[0] || null).slice(0, 300))
    check('WebSocket function call is logged without its query secrets', wsOnes.length === 1 && wsOnes[0].query === '' && !content.includes(marker), JSON.stringify(wsOnes[0] || null).slice(0, 300))
  }

  // 8e. The manager runs beside realtime even when the database is down.
  {
    const deadDb = await startBlood(8159, { FUNCTIONS_URL: 'http://127.0.0.1:8157', FUNCTIONS_NO_VERIFY_JWT: 'open', POSTGRES_PORT: '1', BLOODBASE_SETUP: 'false', BLOODBASE_SUPERVISE: 'false' })
    const r = await call(8159, '/functions/v1/open/echo', { method: 'POST', body: 'no db', headers: { 'content-type': 'text/plain' } })
    check('function POST works while the database is down', r.status === 200 && r.data.body_len === 5, `${r.status} ${r.text.slice(0, 120)}`)
    await stopBlood(deadDb, 8159)
  }

  // 8f. Hostname resolution runs off the poll thread and tries the looked-up address.
  {
    const hostPid = await startBlood(8159, { ...baseEnv, FUNCTIONS_URL: 'http://localhost:8157' })
    const r = await call(8159, '/functions/v1/open/echo', { method: 'POST', token: tok, body: 'host' })
    check('hostname FUNCTIONS_URL resolves and connects', r.status === 200 && r.data.body_len === 4, `${r.status} ${r.text.slice(0, 120)}`)
    await stopBlood(hostPid, 8159)
  }

  // 9. Idle limit as a setting (FUNCTIONS_WS_IDLE_MS) and /metrics.
  idlePid = await startBlood(8158, { ...baseEnv, FUNCTIONS_WS_IDLE_MS: '400' })
  {
    const w = new RawWS(8158, '/functions/v1/fnws/idle', { authorization: `Bearer ${tok}` })
    await w.connect()
    const t0 = Date.now()
    const until = t0 + 2500
    while (!w.closed && Date.now() < until) await sleep(25)
    const dt = Date.now() - t0
    check('idle WebSocket closes after the idle limit setting', w.closed && dt >= 300 && dt <= 2000, `${w.closed} ${dt}ms`)
    w.close()
  }
  {
    const metrics = await call(8156, '/metrics', { key: SEC })
    check('/metrics exposes relay drops, open WebSockets and streamed downloads', metrics.status === 200 && metrics.text.includes('bloodbase_realtime_relay_dropped_total ') && metrics.text.includes('# TYPE bloodbase_websocket_connections_open gauge') && metrics.text.includes('bloodbase_streamed_downloads_open '), metrics.text.slice(0, 400))
  }
} catch (e) {
  bad++
  console.log('FAIL unexpected', e?.stack || String(e))
} finally {
  await stopBlood(mainPid, 8156)
  await stopBlood(idlePid, 8158)
  await stopBlood(limitPid, 8159)
  for (const pid of procs) { try { process.kill(pid, 'SIGTERM') } catch {} }
  try { fake.closeAllConnections?.(); fake.close() } catch {}
}
console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
