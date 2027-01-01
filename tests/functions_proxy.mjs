// Edge Functions proxy checks against a fake runtime on loopback.
// Starts Bloodbase on 8156/8158/8159 and the fake runtime on 8157; kills only its own pids.
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'

const ROOT = new URL('..', import.meta.url).pathname
const SECRET = 'reallyreallyreallyreallyverysafe'
const PUB = 'sb_publishable_testtesttesttesttesttest'
const SEC = 'sb_secret_testtesttesttesttesttest'
const b64 = (x) => Buffer.from(x).toString('base64url')
const jwt = (payload, secret = SECRET) => {
  const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const p = b64(JSON.stringify(payload))
  return `${h}.${p}.${crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')}`
}
const nowS = () => Math.floor(Date.now() / 1000)
const anon = () => jwt({ role: 'anon', iss: 'supabase', aud: 'authenticated', iat: nowS() - 10, exp: nowS() + 3600 })
const expired = () => jwt({ role: 'anon', iat: 1700000000, exp: 1700000100 })

const state = {
  hits: 0, preoptions: 0, hangStarted: 0, hangClosed: 0, redirectHits: 0, slowHits: 0, streamHits: 0,
  echoHits: 0, uploadLens: [], paths: []
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', () => resolve(Buffer.concat(chunks)))
  })
}

const fake = http.createServer(async (req, res) => {
  state.hits++
  state.paths.push(req.url)
  const u = new URL(req.url, 'http://x')
  const fn = u.pathname.split('/')[1] || ''
  if (req.method === 'OPTIONS') {
    state.preoptions++
    await readBody(req)
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, x-client-info, apikey, content-type',
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'x-preflight': 'yes',
    })
    res.end()
    return
  }
  if (fn === 'hang') {
    state.hangStarted++
    res.on('close', () => { if (!res.writableEnded) state.hangClosed++ })
    return
  }
  if (fn === 'stream') {
    state.streamHits++
    await readBody(req)
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    res.write('data: one\n\n')
    const t = setTimeout(() => { res.write('data: two\n\n'); res.end() }, 600)
    res.on('close', () => clearTimeout(t))
    return
  }
  if (fn === 'redirect') {
    state.redirectHits++
    await readBody(req)
    res.writeHead(302, { location: 'https://example.com/target?x=1', 'content-type': 'text/plain' })
    res.end('moved')
    return
  }
  if (fn === 'slow') {
    state.slowHits++
    await readBody(req)
    const t = setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, slow: true }))
    }, 350)
    res.on('close', () => clearTimeout(t))
    return
  }
  const body = await readBody(req)
  if (fn === 'cookies') {
    res.writeHead(200, {
      'content-type': 'application/json',
      'set-cookie': ['a=1; Path=/', 'b=2; Path=/; HttpOnly'],
      'x-multi': ['one', 'two'],
    })
    res.end(JSON.stringify({ ok: true }))
    return
  }
  if (fn === 'echo') {
    state.echoHits++
    if (u.pathname.includes('/upload')) state.uploadLens.push(body.length)
  }
  res.writeHead(200, { 'content-type': 'application/json', 'x-runtime': 'fake' })
  res.end(JSON.stringify({
    method: req.method,
    url: req.url,
    headers: req.headers,
    body_base64: body.toString('base64'),
    body_len: body.length,
  }))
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
    const timer = setTimeout(() => reject(new Error(`dev.sh ${port} timed out: ${err}`)), 30000)
    child.stdout.on('data', (d) => {
      out += d
      const m = out.trim().match(/^(\d+)$/)
      if (m) { clearTimeout(timer); resolve(Number(m[1])) }
    })
    child.once('exit', (code) => {
      if (code !== 0) { clearTimeout(timer); reject(new Error(`dev.sh ${port} exited ${code}: ${err}`)) }
    })
  })
  procs.push(pid)
  return pid
}

async function stopBlood(pid, port) {
  if (!pid) return
  try { process.kill(pid, 'SIGTERM') } catch {}
  const i = procs.indexOf(pid)
  if (i >= 0) procs.splice(i, 1)
  for (let n = 0; n < 40; n++) {
    try { await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(100) }); await new Promise((r) => setTimeout(r, 50)) }
    catch { return }
  }
}

let ok = 0, bad = 0
const check = (name, pass, detail = '') => {
  if (pass) ok++
  else { bad++; console.log('FAIL', name, typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 300)) }
}
const call = async (port, path, { method = 'GET', token, key, headers = {}, body, rawPath = false } = {}) => {
  const h = { ...headers }
  if (token) h.authorization = `Bearer ${token}`
  if (key) h.apikey = key
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: h, body, redirect: 'manual', signal: AbortSignal.timeout(10000),
  })
  const text = await r.text()
  let data; try { data = JSON.parse(text) } catch { data = text }
  return { status: r.status, headers: r.headers, text, data }
}
const rawHttp = (port, raw, timeoutMs = 8000) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1')
  const chunks = []
  const timer = setTimeout(() => { s.destroy(); resolve(Buffer.concat(chunks).toString('latin1')) }, timeoutMs)
  s.on('connect', () => s.write(raw))
  s.on('data', (d) => chunks.push(d))
  s.on('close', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('latin1')) })
  s.on('error', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('latin1')) })
})
const statusOf = (raw) => Number((raw.match(/^HTTP\/1\.[01]\s+(\d+)/) || [])[1] || 0)
const decodeChunked = (text) => {
  const i = text.indexOf('\r\n\r\n')
  if (i < 0) return ''
  const rest = text.slice(i + 4)
  if (!/transfer-encoding:\s*chunked/i.test(text.slice(0, i))) return rest
  let out = Buffer.alloc(0), at = 0
  while (at < rest.length) {
    const ls = rest.indexOf('\r\n', at)
    if (ls < 0) break
    const n = parseInt(rest.slice(at, ls).split(';')[0], 16)
    if (!Number.isFinite(n) || n === 0) break
    out = Buffer.concat([out, Buffer.from(rest.slice(ls + 2, ls + 2 + n), 'latin1')])
    at = ls + 2 + n + 2
  }
  return out.toString('utf8')
}

try {
  await listen(fake, 8157)
  const baseEnv = {
    FUNCTIONS_URL: 'http://127.0.0.1:8157',
    FUNCTIONS_NO_VERIFY_JWT: 'open',
    FUNCTIONS_TIMEOUT_MS: '2000',
    FUNCTIONS_MAX_BODY: '100000',
    FUNCTIONS_MAX_IN_FLIGHT: '220',
    SUPABASE_PUBLISHABLE_KEY: PUB,
    SUPABASE_SECRET_KEY: SEC,
  }
  const mainPid = await startBlood(8156, baseEnv)

  // 1. URL unset answers 503 JSON and leaves the rest alone.
  const unsetPid = await startBlood(8158, { FUNCTIONS_URL: '' })
  {
    let r = await call(8158, '/functions/v1/hello', { token: anon() })
    check('unset URL 503 JSON', r.status === 503 && r.headers.get('content-type')?.includes('application/json') && /FUNCTIONS_URL/.test(r.data.message || ''), r.text)
    r = await call(8158, '/functions/v1/hello')
    check('unset URL 503 before auth', r.status === 503 && /FUNCTIONS_URL/.test(r.text), r.text)
    r = await call(8158, '/health')
    check('health works with URL unset', r.status === 200 && r.text === 'ok', r.text)
  }
  await stopBlood(unsetPid, 8158)

  // 2. Unreachable runtime answers 502 (target is a stopped localhost port in range).
  const deadPid = await startBlood(8158, { ...baseEnv, FUNCTIONS_URL: 'http://127.0.0.1:8159' })
  {
    const r = await call(8158, '/functions/v1/hello', { token: anon() })
    check('unreachable runtime 502', r.status === 502, `${r.status} ${r.text}`)
  }
  await stopBlood(deadPid, 8158)

  // 3. JWT checks.
  {
    let r = await call(8156, '/functions/v1/hello')
    check('missing token 401 documented body', r.status === 401 && r.data?.code === 401 && r.data?.message === 'Missing authorization header', r.text)
    check('missing token has CSP', /sandbox/.test(r.headers.get('content-security-policy') || ''), r.headers.get('content-security-policy'))
    r = await call(8156, '/functions/v1/hello', { token: expired() })
    check('expired token 401', r.status === 401 && r.data?.code === 401, r.text)
    r = await call(8156, '/functions/v1/hello', { token: 'not.a.jwt' })
    check('bad token 401', r.status === 401, r.text)
    r = await call(8156, '/functions/v1/hello', { headers: { authorization: 'Basic abc' } })
    check('malformed authorization 401', r.status === 401, r.text)
    r = await call(8156, '/functions/v1/hello', { token: anon() })
    check('anon JWT accepted', r.status === 200 && r.data.method === 'GET', r.text)
    r = await call(8156, '/functions/v1/hello', { key: anon() })
    check('anon JWT as apikey accepted', r.status === 200, r.text)
    r = await call(8156, '/functions/v1/hello', { key: PUB })
    check('publishable key in apikey accepted', r.status === 200, r.text)
    r = await call(8156, '/functions/v1/hello', { token: PUB })
    check('publishable key in Authorization accepted', r.status === 200, r.text)
    r = await call(8156, '/functions/v1/hello', { key: SEC })
    check('secret key in apikey accepted', r.status === 200, r.text)
    r = await call(8156, '/functions/v1/hello', { token: SEC })
    check('secret key in Authorization accepted', r.status === 200, r.text)
    r = await call(8156, '/functions/v1/hello', { key: 'sb_publishable_unknownunknownunknown' })
    check('unknown opaque key 401', r.status === 401, r.text)
    r = await call(8156, '/functions/v1/hello', { key: PUB, headers: { authorization: `Bearer ${SEC}` } })
    check('conflicting opaque keys 401', r.status === 401, r.text)
    r = await call(8156, '/functions/v1/hello', { key: PUB, headers: { authorization: `Bearer ${jwt({ role: 'anon', exp: 1 }, 'wrong-secret-wrong-secret-wrong!!')}` } })
    check('bad Authorization fails even with good apikey', r.status === 401, r.text)
    r = await call(8156, '/functions/v1/open')
    check('no-verify list skips JWT', r.status === 200, r.text)
    r = await call(8156, '/functions/v1/hello', { key: 'sb_publishable_unknownunknownunknown', headers: {} })
    check('unknown opaque key refuses before runtime', r.status === 401, r.text)
  }

  // 4. Preflight reaches the function without a token and CORS headers pass through.
  {
    const r = await call(8156, '/functions/v1/hello', { method: 'OPTIONS', headers: { origin: 'http://app.test', 'access-control-request-method': 'POST' } })
    check('OPTIONS reaches function', r.status === 204 && r.headers.get('x-preflight') === 'yes' && r.headers.get('access-control-allow-origin') === '*', `${r.status} ${r.text}`)
  }

  // 5. Gateway header filtering and forwarding, path/query/body pass unchanged.
  {
    const tok = anon()
    const before = state.hits
    const raw = `GET /functions/v1/echo/a%20b?x=1&y=%2F&z HTTP/1.1\r\n` +
      `Host: client.test:8156\r\nConnection: close, x-drop\r\nx-drop: secret\r\nKeep-Alive: timeout=5\r\n` +
      `Proxy-Authenticate: Basic\r\nProxy-Authorization: Basic z\r\nTE: trailers\r\nTrailer: X-T\r\nUpgrade: websocket\r\n` +
      `X-Forwarded-For: 6.6.6.6\r\nX-Forwarded-Host: evil.test\r\nX-Forwarded-Proto: https\r\nX-Forwarded-Prefix: /evil\r\n` +
      `sb-api-key: client-value\r\nAuthorization: Bearer ${tok}\r\nX-Keep: yes\r\nX-Multi: one\r\nX-Multi: two\r\nCookie: a=1\r\n\r\n`
    const resp = await rawHttp(8156, raw)
    const body = JSON.parse(decodeChunked(resp))
    const h = body.headers
    check('path and query unchanged', body.url === '/echo/a%20b?x=1&y=%2F&z', body.url)
    check('custom headers kept', h['x-keep'] === 'yes' && h['x-multi'] === 'one, two' && h.cookie === 'a=1', h)
    check('hop-by-hop headers stripped', !('x-drop' in h) && !('keep-alive' in h) && !('proxy-authenticate' in h) && !('proxy-authorization' in h) && !('te' in h) && !('trailer' in h) && !('upgrade' in h) && !('sb-api-key' in h), h)
    check('forwarding headers replaced', h['x-forwarded-for'] === '127.0.0.1' && h['x-forwarded-host'] === 'client.test:8156' && h['x-forwarded-proto'] === 'http' && h['x-forwarded-prefix'] === '/functions/v1', h)
    check('runtime saw request', state.hits > before)
    const b64body = body.body_base64

    // Binary body and methods.
    const bytes = Buffer.from([0, 1, 2, 3, 250, 251, 252, 253, 254, 255])
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await call(8156, '/functions/v1/echo/m', { method, token: tok, body: bytes, headers: { 'content-type': 'application/octet-stream' } })
      check(`${method} body bytes unchanged`, r.status === 200 && Buffer.from(r.data.body_base64, 'base64').equals(bytes), r.text)
    }
    const head = await rawHttp(8156, `HEAD /functions/v1/echo/h HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\nConnection: close\r\n\r\n`)
    check('HEAD routed', statusOf(head) === 200 && state.paths.at(-1) === '/echo/h', `${statusOf(head)} ${state.paths.at(-1)}`)
    check('body empty echo', b64body === '')

    // Chunked upload.
    const chunked = `POST /functions/v1/echo/upload HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n`
    const chunkResp = await rawHttp(8156, chunked)
    const chunkBody = JSON.parse(decodeChunked(chunkResp))
    check('chunked body reassembled', chunkBody.body_len === 11 && Buffer.from(chunkBody.body_base64, 'base64').toString() === 'hello world', chunkBody)
  }

  // 6. Response headers, multiple Set-Cookie and redirect passthrough.
  {
    const tok = anon()
    const resp = await rawHttp(8156, `GET /functions/v1/cookies HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\nConnection: close\r\n\r\n`)
    check('multiple Set-Cookie survive', (resp.match(/set-cookie:/gi) || []).length === 2 && resp.includes('a=1') && resp.includes('b=2'), resp.slice(0, 500))
    check('multiple x-multi survive or join', (resp.match(/x-multi:/gi) || []).length >= 1 && resp.includes('one') && resp.includes('two'), resp.slice(0, 500))
    const r = await call(8156, '/functions/v1/redirect', { token: tok })
    check('redirect goes back to client', r.status === 302 && r.headers.get('location') === 'https://example.com/target?x=1', `${r.status} ${r.headers.get('location')}`)
  }

  // 7. Upload limit.
  {
    const tok = anon()
    const small = Buffer.alloc(80000, 65)
    let r = await call(8156, '/functions/v1/echo/upload', { method: 'POST', token: tok, body: small })
    check('large upload under limit passes', r.status === 200 && r.data.body_len === 80000, r.status)
    const before = state.uploadLens.length
    const big = Buffer.alloc(120000, 66)
    let status = 0, detail = ''
    try {
      r = await call(8156, '/functions/v1/echo/upload', { method: 'POST', token: tok, body: big })
      status = r.status; detail = r.text
    } catch (e) { status = -1; detail = String(e) }
    check('upload over limit 413', status === 413, `${status} ${detail}`)
    check('over-limit upload not forwarded', state.uploadLens.length === before, state.uploadLens)
  }

  // 8. Streaming arrives piece by piece.
  {
    const tok = anon()
    const began = Date.now()
    const res = await fetch('http://127.0.0.1:8156/functions/v1/stream', { headers: { authorization: `Bearer ${tok}` }, signal: AbortSignal.timeout(5000) })
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let first = null, all = '', firstAt = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      const text = dec.decode(value, { stream: true })
      all += text
      if (first === null && text.includes('data: one')) { first = text; firstAt = Date.now() - began }
    }
    check('SSE streamed first chunk early', firstAt < 450 && all.includes('data: one') && all.includes('data: two'), { firstAt, all })
  }

  // 9. Timeout 504 and client-gone cancels upstream.
  {
    const tok = anon()
    const t0 = Date.now()
    const r = await call(8156, '/functions/v1/hang', { token: tok })
    const dt = Date.now() - t0
    check('slow runtime answers 504', r.status === 504 && dt >= 1700 && dt < 4000, `${r.status} ${dt}ms`)

    const sock = net.connect(8156, '127.0.0.1')
    sock.on('error', () => {})
    sock.write(`GET /functions/v1/hang HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\n\r\n`)
    const deadline = Date.now() + 1000
    while (state.hangStarted < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
    check('client-gone request reached runtime', state.hangStarted >= 2, state.hangStarted)
    const closedBefore = state.hangClosed
    sock.destroy()
    const wait = Date.now() + 900
    while (state.hangClosed === closedBefore && Date.now() < wait) await new Promise((r) => setTimeout(r, 20))
    check('client gone closes upstream', state.hangClosed > closedBefore, { before: closedBefore, after: state.hangClosed })
  }

  // 10. 200 parallel slow functions while /rest/v1 keeps answering.
  {
    const tok = anon()
    const jobs = Array.from({ length: 200 }, () => call(8156, '/functions/v1/slow', { token: tok }))
    await new Promise((r) => setTimeout(r, 60))
    const t0 = Date.now()
    const rest = await call(8156, '/rest/v1/authors?select=id&limit=1')
    const restMs = Date.now() - t0
    const results = await Promise.all(jobs)
    check('200 parallel functions answered', results.every((r) => r.status === 200) && state.slowHits >= 200, results.filter((r) => r.status !== 200).map((r) => r.status).slice(0, 5))
    check('REST answers during slow functions', rest.status === 200 && restMs < 1000, `${rest.status} ${restMs}ms`)
  }

  // 11. In-flight limit answers 503 above it; verify_jwt false allows calls without a token.
  const limitPid = await startBlood(8159, { ...baseEnv, FUNCTIONS_VERIFY_JWT: 'false', FUNCTIONS_MAX_IN_FLIGHT: '2', FUNCTIONS_TIMEOUT_MS: '5000' })
  {
    let r = await call(8159, '/functions/v1/hello')
    check('verify_jwt false allows no token', r.status === 200, r.text)
    r = await call(8159, '/functions/v1/hello', { key: 'sb_secret_unknownunknownunknown' })
    check('verify_jwt false still refuses unknown sb key', r.status === 401, r.text)
    const jobs = Array.from({ length: 3 }, () => call(8159, '/functions/v1/slow'))
    const results = await Promise.all(jobs)
    const statuses = results.map((r) => r.status).sort()
    check('in-flight limit sheds 503', statuses.filter((s) => s === 503).length >= 1 && statuses.filter((s) => s === 200).length >= 2, statuses)
  }
  await stopBlood(limitPid, 8159)

  // 12. Hostile names never reach the runtime and never kill the server.
  {
    const tok = anon()
    const before = state.hits
    const names = ['../x', '%2e%2e', '%00', 'a%0d%0ab', 'a'.repeat(10000)]
    for (const name of names) {
      const raw = `GET /functions/v1/${name} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\nConnection: close\r\n\r\n`
      const resp = await rawHttp(8156, raw)
      const st = statusOf(resp)
      check(`hostile name ${name.slice(0, 12)} rejected`, st >= 400 && st < 500, `${st}`)
    }
    // Literal CRLF in a request target and a header injection attempt.
    const rawCrlf = `GET /functions/v1/hello%0d%0aX-Evil:%20yes HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${tok}\r\nConnection: close\r\n\r\n`
    const crlfStatus = statusOf(await rawHttp(8156, rawCrlf))
    check('encoded CRLF name rejected', crlfStatus >= 400 && crlfStatus < 500, crlfStatus)
    check('hostile names did not reach runtime', state.hits === before, { before, after: state.hits })
    const health = await call(8156, '/health')
    check('server alive after hostile input', health.status === 200)
  }

  // 13. Closing the runtime becomes 502.
  await new Promise((resolve) => fake.close(resolve))
  fake.closeAllConnections?.()
  {
    await new Promise((r) => setTimeout(r, 150))
    const r = await call(8156, '/functions/v1/hello', { token: anon() })
    check('closed runtime 502', r.status === 502, `${r.status} ${r.text}`)
  }
  await stopBlood(mainPid, 8156)
} catch (e) {
  bad++
  console.log('FAIL unexpected', e?.stack || String(e))
} finally {
  for (const pid of procs) { try { process.kill(pid, 'SIGTERM') } catch {} }
  try { fake.closeAllConnections?.(); fake.close() } catch {}
}
console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
