// Shared by the realtime test scripts: keys, tokens and a raw WebSocket client over node:net.
import net from 'node:net'
import http from 'node:http'
import crypto from 'node:crypto'
import { execSync } from 'node:child_process'

export const SECRET = 'reallyreallyreallyreallyverysafe'
const dockerKey = (name) => { try { return execSync(`docker exec bloodbase-dev-storage printenv ${name}`, { encoding: 'utf8' }).trim() } catch { return '' } }
export const ANON_KEY = process.env.ANON_KEY || dockerKey('ANON_KEY')
export const SERVICE_KEY = process.env.SERVICE_KEY || dockerKey('SERVICE_KEY')
if (!ANON_KEY) { console.error('ANON_KEY not found'); process.exit(2) }

export const sleep = ms => new Promise(r => setTimeout(r, ms))
const b64 = x => Buffer.from(x).toString('base64url')
export function token(role, sub, expOffset = 3600, nowOverride) {
  const now = nowOverride ?? Math.floor(Date.now() / 1000)
  const payload = { role, iss: 'supabase', iat: now, exp: now + expOffset }
  if (sub) payload.sub = sub
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = b64(JSON.stringify(payload))
  return head + '.' + body + '.' + crypto.createHmac('sha256', SECRET).update(head + '.' + body).digest('base64url')
}

// ---- raw WebSocket client -------------------------------------------------------------------
export function maskedFrame(opcode, payload, opts = {}) {
  const b = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const fin = opts.fin ?? true
  const mask = opts.mask ?? true
  const rsv = opts.rsv ?? 0
  const declared = opts.declared ?? b.length
  const first = (fin ? 0x80 : 0) | (rsv << 4) | opcode
  let header
  if (declared < 126) header = Buffer.from([first, (mask ? 0x80 : 0) | declared])
  else if (declared <= 65535) { header = Buffer.alloc(4); header[0] = first; header[1] = (mask ? 0x80 : 0) | 126; header.writeUInt16BE(declared, 2) }
  else { header = Buffer.alloc(10); header[0] = first; header[1] = (mask ? 0x80 : 0) | 127; header.writeBigUInt64BE(BigInt(declared), 2) }
  if (!mask) return Buffer.concat([header, b])
  const key = crypto.randomBytes(4)
  const out = Buffer.from(b)
  for (let i = 0; i < out.length; i++) out[i] ^= key[i % 4]
  return Buffer.concat([header, key, out])
}

export class RawWS {
  constructor(server, { vsn = '1.0.0', key = ANON_KEY, path } = {}) {
    this.server = server
    this.vsn = vsn
    this.key = key
    this.path = path ?? server.wsPath
    this.messages = []
    this.rawMessages = []
    this.closed = null
    this.buf = Buffer.alloc(0)
    this.handshook = false
    this.socket = null
    this.frag = null
    this.onMessage = null
  }
  normalize(parsed) {
    if (Array.isArray(parsed)) { const [join_ref, ref, topic, event, payload] = parsed; return { join_ref, ref, topic, event, payload } }
    return parsed
  }
  connect() {
    return new Promise((resolve, reject) => {
      const q = `apikey=${encodeURIComponent(this.key)}&vsn=${encodeURIComponent(this.vsn)}`
      const target = `${this.path}?${q}`
      const socket = net.connect(this.server.port, '127.0.0.1', () => {
        socket.write(`GET ${target} HTTP/1.1\r\nHost: realtime-dev.localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`)
      })
      this.socket = socket
      socket.on('error', e => { if (!this.handshook) reject(e) })
      socket.on('close', () => {
        this.closed = this.closed ?? { code: 1006 }
        if (this.onClose) this.onClose(this.closed)
      })
      socket.on('data', chunk => {
        this.buf = Buffer.concat([this.buf, chunk])
        if (!this.handshook) {
          const end = this.buf.indexOf('\r\n\r\n')
          if (end < 0) return
          const head = this.buf.slice(0, end).toString('latin1')
          const rest = this.buf.slice(end + 4)
          const lines = head.split('\r\n')
          const status = + (lines[0].split(' ')[1] || 0)
          const headers = {}
          for (const line of lines.slice(1)) { const i = line.indexOf(':'); if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim() }
          this.handshook = true
          if (status !== 101) {
            this.response = { status, headers, body: '' }
            this.buf = rest
            const cl = +(headers['content-length'] || 0)
            const finish = () => { resolve(this) }
            if (rest.length >= cl && cl > 0) { this.response.body = rest.slice(0, cl).toString(); socket.destroy(); finish() }
            else if (cl === 0) { socket.destroy(); finish() }
            else { socket.once('data', d => { this.response.body = Buffer.concat([rest, d]).slice(0, cl).toString(); socket.destroy(); finish() }) }
            return
          }
          this.response = { status, headers }
          this.buf = rest
          resolve(this)
        }
        this.drain()
      })
    })
  }
  drain() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0], b1 = this.buf[1]
      let len = b1 & 0x7f, at = 2
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); at = 4 }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); at = 10 }
      if (this.buf.length < at + len) return
      const payload = this.buf.slice(at, at + len)
      const opcode = b0 & 0x0f
      const fin = (b0 & 0x80) !== 0
      this.buf = this.buf.slice(at + len)
      if (opcode === 8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
        this.closed = { code }
        this.socket.end()
      } else if (opcode === 9) {
        this.socket.write(maskedFrame(10, payload))
      } else if (opcode === 10) {
        // pong
      } else if (opcode === 1 || opcode === 2) {
        if (!fin) { this.frag = { opcode, parts: [payload] }; continue }
        this.handlePayload(opcode, payload)
      } else if (opcode === 0 && this.frag) {
        this.frag.parts.push(payload)
        if (fin) { const f = this.frag; this.frag = null; this.handlePayload(f.opcode, Buffer.concat(f.parts)) }
      }
    }
  }
  handlePayload(opcode, payload) {
    if (opcode === 1) {
      const text = payload.toString()
      let parsed
      try { parsed = JSON.parse(text) } catch { this.rawMessages.push(text); return }
      const norm = this.normalize(parsed)
      this.messages.push(norm)
      this.rawMessages.push(parsed)
      if (this.onMessage) this.onMessage(norm, parsed)
    } else {
      const bin = { binary: payload.toString('hex') }
      this.messages.push(bin)
      this.rawMessages.push(bin)
      if (this.onMessage) this.onMessage(bin, bin)
    }
  }
  sendText(obj) { this.socket.write(maskedFrame(1, Buffer.from(JSON.stringify(obj)))) }
  sendRaw(buf) { this.socket.write(buf) }
  sendBinary(buf) { this.socket.write(maskedFrame(2, buf)) }
  sendFrame(opcode, payload, opts) { this.socket.write(maskedFrame(opcode, payload, opts)) }
  terminate() { if (this.socket) this.socket.destroy() }
  v1(ref, topic, event, payload) { return { topic, event, payload, ref: ref === undefined ? null : ref } }
  v2(joinRef, ref, topic, event, payload) { return [joinRef ?? null, ref ?? null, topic, event, payload] }
  push(ref, topic, event, payload) { this.sendText(this.vsn === '2.0.0' ? this.v2(null, ref, topic, event, payload) : this.v1(ref, topic, event, payload)) }
}

export function binaryPush(kind, joinRef, ref, topic, userEvent, payload, encoding = 1) {
  const enc = new TextEncoder()
  const jr = enc.encode(joinRef ?? ''), rf = enc.encode(ref ?? ''), tp = enc.encode(topic)
  const ev = enc.encode(userEvent), md = enc.encode('')
  const body = encoding === 1 ? enc.encode(JSON.stringify(payload)) : payload
  const out = new Uint8Array(7 + jr.length + rf.length + tp.length + ev.length + md.length + body.length)
  let o = 0
  out[o++] = kind; out[o++] = jr.length; out[o++] = rf.length; out[o++] = tp.length; out[o++] = ev.length; out[o++] = md.length; out[o++] = encoding
  out.set(jr, o); o += jr.length; out.set(rf, o); o += rf.length; out.set(tp, o); o += tp.length; out.set(ev, o); o += ev.length; out.set(md, o); o += md.length
  out.set(body, o)
  return Buffer.from(out)
}

export function httpRequest(server, method, path, body, headers = {}) {
  return new Promise(resolve => {
    const payload = body === undefined ? null : (typeof body === 'string' ? Buffer.from(body) : Buffer.from(JSON.stringify(body)))
    const h = { Host: 'realtime-dev.localhost', ...headers }
    if (payload) h['Content-Length'] = payload.length
    const req = http.request({ host: '127.0.0.1', port: server.port, method, path, headers: h, timeout: 8000 }, res => {
      const parts = []
      res.on('data', d => parts.push(d)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString() }))
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', e => resolve({ status: 'error ' + e.message, headers: {}, body: '' }))
    if (payload) req.write(payload)
    req.end()
  })
}

export async function waitFor(pred, timeout = 4000, step = 20) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (pred()) return true
    await sleep(step)
  }
  return pred()
}

