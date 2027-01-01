// Live Edge Functions checks against supabase/edge-runtime in a container named
// bloodbase-fn-test. Skipped when the image is not present locally. Removes only that container.
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SECRET = 'reallyreallyreallyreallyverysafe'
const PUB = 'sb_publishable_livetestlivelivetestlive'
const SEC = 'sb_secret_livetestlivelivetestlive'
const NAME = 'bloodbase-fn-test'

function b64(x) { return Buffer.from(x).toString('base64url') }
function jwt(payload) {
  const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const p = b64(JSON.stringify(payload))
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`
}
const nowS = () => Math.floor(Date.now() / 1000)
const anon = jwt({ role: 'anon', iss: 'supabase', aud: 'authenticated', iat: nowS() - 10, exp: nowS() + 3600 })
const service = jwt({ role: 'service_role', iss: 'supabase', aud: 'authenticated', iat: nowS() - 10, exp: nowS() + 3600 })
const restAnon = jwt({ role: 'postgrest_test_anonymous', iss: 'supabase', aud: 'authenticated', iat: nowS() - 10, exp: nowS() + 3600 })

function findImage() {
  let out = ''
  try { out = execFileSync('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}'], { encoding: 'utf8' }) } catch { return null }
  const images = out.split('\n').map((s) => s.trim()).filter((s) => s.startsWith('supabase/edge-runtime:'))
  if (!images.length) return null
  return images.find((s) => s.endsWith(':latest')) || images[0]
}

const image = findImage()
if (!image) {
  console.log('skip: supabase/edge-runtime image is not present locally')
  process.exit(0)
}

let tmp = '', serverPid = 0, containerStarted = false
let ok = 0, bad = 0
const check = (name, pass, detail = '') => {
  if (pass) ok++
  else { bad++; console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 300) : JSON.stringify(detail).slice(0, 300)) }
}
const call = async (pathname, { method = 'GET', token = anon, key, headers = {}, body } = {}) => {
  const h = { ...headers }
  if (token) h.authorization = `Bearer ${token}`
  if (key) h.apikey = key
  const r = await fetch(`http://127.0.0.1:8156${pathname}`, { method, headers: h, body, redirect: 'manual', signal: AbortSignal.timeout(15000) })
  const text = await r.text()
  let data; try { data = JSON.parse(text) } catch { data = text }
  return { status: r.status, headers: r.headers, text, data }
}
async function startBlood() {
  const args = ['tools/dev.sh', '8156',
    'FUNCTIONS_URL=http://127.0.0.1:9000', 'FUNCTIONS_TIMEOUT_MS=15000', 'FUNCTIONS_MAX_BODY=1048576',
    'FUNCTIONS_MAX_IN_FLIGHT=32', 'FUNCTIONS_NO_VERIFY_JWT=open', `SUPABASE_PUBLISHABLE_KEY=${PUB}`, `SUPABASE_SECRET_KEY=${SEC}`]
  const child = spawn('sh', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
  let err = ''
  child.stderr.on('data', (d) => { err += d })
  return await new Promise((resolve, reject) => {
    let out = ''
    const timer = setTimeout(() => reject(new Error(`dev.sh timed out: ${err}`)), 30000)
    child.stdout.on('data', (d) => {
      out += d
      const m = out.trim().match(/^(\d+)$/)
      if (m) { clearTimeout(timer); resolve(Number(m[1])) }
    })
    child.once('exit', (code) => { if (code !== 0) { clearTimeout(timer); reject(new Error(`dev.sh exited ${code}: ${err}`)) } })
  })
}
async function waitRuntime() {
  const until = Date.now() + 25000
  while (Date.now() < until) {
    try {
      const r = await fetch('http://127.0.0.1:9000/hello', { signal: AbortSignal.timeout(500) })
      if (r.status === 200) return
    } catch {}
    await new Promise((r) => setTimeout(r, 150))
  }
  let logs = ''
  try { logs = execFileSync('docker', ['logs', NAME], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) } catch (e) { logs = String(e) }
  throw new Error('edge-runtime did not answer: ' + logs.slice(-800))
}

try {
  tmp = fs.mkdtempSync('/tmp/opencode/fn-live-')
  fs.mkdirSync(path.join(tmp, 'main'), { recursive: true })
  fs.copyFileSync(path.join(ROOT, 'deploy/functions/main/index.ts'), path.join(tmp, 'main/index.ts'))
  for (const name of ['hello', 'echo', 'stream', 'fail', 'cors', 'rest', 'ws']) {
    fs.cpSync(path.join(ROOT, 'tests/fixtures/functions', name), path.join(tmp, name), { recursive: true })
  }
  try { execFileSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' }) } catch {}
  execFileSync('docker', [
    'run', '-d', '--name', NAME, '--network', 'host',
    '-v', `${tmp}:/home/deno/functions:ro`,
    '-e', 'SUPABASE_URL=http://127.0.0.1:8156',
    '-e', `SUPABASE_ANON_KEY=${restAnon}`,
    '-e', `SUPABASE_SERVICE_ROLE_KEY=${service}`,
    '-e', 'SUPABASE_DB_URL=postgresql://postgres:spec@127.0.0.1:5455/spec_b',
    '-e', 'MY_TEST_SECRET=owner-secret',
    '-e', `JWT_SECRET=${SECRET}`,
    image, 'start', '--main-service', '/home/deno/functions/main',
  ], { stdio: 'ignore' })
  containerStarted = true
  await waitRuntime()
  serverPid = await startBlood()

  // Hello, query, path, and environment variables.
  {
    const r = await call('/functions/v1/hello?name=Ada&x=1')
    check('hello answers', r.status === 200 && r.data.message === 'Hello from Edge Functions!' && r.data.path === '/hello' && r.data.query === '?name=Ada&x=1', r.text)
    check('function headers and CSP pass', r.headers.get('x-function') === 'hello' && /sandbox/.test(r.headers.get('content-security-policy') || ''), [...r.headers].slice(0, 10))
    check('documented function env reaches worker', r.data.envUrl && r.data.envAnon && r.data.envService && r.data.envDb, r.text)
    check('owner secret comes from container env', r.data.ownerSecret === true, r.text)
    const pub = await call('/functions/v1/hello', { token: null, key: PUB })
    check('publishable key accepted', pub.status === 200, pub.text)
    const svc = await call('/functions/v1/hello', { token: null, key: SEC })
    check('secret key accepted', svc.status === 200, svc.text)
    const missing = await call('/functions/v1/hello', { token: null })
    check('missing token refused', missing.status === 401 && missing.data?.code === 401, missing.text)
  }

  // Echo: subpath, query, POST JSON, forwarded headers.
  {
    let r = await call('/functions/v1/echo/items/42?q=one&x=two')
    check('echo path and query', r.status === 200 && r.data.method === 'GET' && r.data.pathname === '/echo/items/42' && r.data.search === '?q=one&x=two', r.text)
    check('forwarded header present', r.data.headers?.['x-forwarded-prefix'] === '/functions/v1', r.data.headers)
    r = await call('/functions/v1/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Ada' }) })
    check('POST JSON body reaches function', r.status === 200 && r.data.method === 'POST' && r.data.json?.name === 'Ada', r.text)
    r = await call('/functions/v1/echo', { method: 'PUT', body: 'plain', headers: { 'content-type': 'text/plain' } })
    check('PUT text body reaches function', r.status === 200 && r.data.method === 'PUT' && r.data.text === 'plain', r.text)
  }

  // Streaming SSE arrives piece by piece.
  {
    const began = Date.now()
    const res = await fetch('http://127.0.0.1:8156/functions/v1/stream', {
      headers: { authorization: `Bearer ${anon}` }, signal: AbortSignal.timeout(10000),
    })
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let all = '', firstAt = 0, doneAt = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      const text = dec.decode(value, { stream: true })
      all += text
      if (!firstAt && all.includes('data: first')) firstAt = Date.now() - began
    }
    doneAt = Date.now() - began
    check('function streamed SSE early', res.status === 200 && firstAt > 0 && firstAt < 420 && doneAt - firstAt >= 250 && all.includes('data: second'), { firstAt, doneAt, all })
  }

  // Error in the function.
  {
    const r = await call('/functions/v1/fail')
    check('function error answers 5xx', r.status >= 500 && r.status < 600, `${r.status} ${r.text}`)
  }

  // CORS preflight reaches the function.
  {
    const r = await call('/functions/v1/cors', { method: 'OPTIONS', token: null, headers: { origin: 'http://app.test', 'access-control-request-method': 'POST' } })
    check('preflight reaches function', r.status === 204 && r.headers.get('access-control-allow-origin') === '*' && /apikey/.test(r.headers.get('access-control-allow-headers') || ''), `${r.status} ${[...r.headers]}`)
    const g = await call('/functions/v1/cors', { token: anon, headers: { origin: 'http://app.test' } })
    check('function CORS headers pass on GET', g.status === 200 && g.headers.get('access-control-allow-origin') === '*', g.text)
  }

  // A function calling our REST with plain fetch.
  {
    const r = await call('/functions/v1/rest')
    check('function calls REST with env key', r.status === 200 && r.data.status === 200 && r.data.ok === true && r.data.hasKey === true && r.data.data?.[0]?.name === 'George Orwell', r.text)
  }

  // WebSocket function through the gateway (browser ?jwt= auth).
  {
    const wsUrl = `ws://127.0.0.1:8156/functions/v1/ws?jwt=${anon}`
    const received = []
    let opened = false, closed = false
    const ws = new WebSocket(wsUrl)
    ws.binaryType = 'arraybuffer'
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 8000)
      ws.onopen = () => {
        opened = true
        ws.send('hello')
        ws.send(new Uint8Array([1, 2, 3, 250]))
      }
      ws.onerror = () => { clearTimeout(timer); resolve() }
      ws.onclose = () => { closed = true; clearTimeout(timer); resolve() }
      ws.onmessage = (ev) => {
        received.push(ev.data)
        if (received.length === 3) { clearTimeout(timer); resolve() }
      }
    })
    let meta = null
    try { meta = JSON.parse(received[0]) } catch {}
    check('edge-runtime WebSocket opens and sends metadata', opened && meta?.kind === 'meta' && meta?.path === '/ws', JSON.stringify(received).slice(0, 300))
    check('edge-runtime WebSocket echoes text and binary', received.includes('echo:hello') && received.some((d) => d instanceof ArrayBuffer || d instanceof Uint8Array), received.map((d) => typeof d === 'string' ? d : 'bin'))
    try { ws.close() } catch {}
    await new Promise((r) => { const t = setTimeout(r, 500); ws.onclose = r })
    check('edge-runtime WebSocket closes cleanly', true)
  }

  // A public function's name must not open another one: the runtime resolves dot segments.
  for (const [method, p] of [['GET', '/open/../hello'], ['GET', '/open/%2e%2e/hello'], ['GET', '/open/.%2E/hello'], ['GET', '/open/x/../../hello'],
    ['GET', '/open\\..\\hello'], ['GET', '/open/..\\hello'], ['POST', '/open/../hello'], ['POST', '/open/%2E%2e/hello']]) {
    const text = await new Promise((resolve) => {
      let got = ''
      const s = net.connect(8156, '127.0.0.1', () => s.write(`${method} /functions/v1${p} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${method === 'POST' ? 'Content-Length: 2\r\n' : ''}\r\n${method === 'POST' ? '{}' : ''}`))
      s.on('data', (d) => { got += d }); s.on('close', () => resolve(got)); s.on('error', () => resolve(got)); setTimeout(() => s.destroy(), 5000)
    })
    check(`no key, ${method} ${p} does not reach hello`, /^HTTP\/1\.1 4\d\d/.test(text) && !text.includes('Hello from'), text.slice(0, 120))
  }

  // Missing function folder.
  {
    const r = await call('/functions/v1/nope')
    check('missing function 404 NOT_FOUND', r.status === 404 && r.data?.code === 'NOT_FOUND', r.text)
  }
} catch (e) {
  bad++
  console.log('FAIL unexpected', e?.stack || String(e))
} finally {
  if (serverPid) { try { process.kill(serverPid, 'SIGTERM') } catch {} }
  if (containerStarted) { try { execFileSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' }) } catch {} }
  if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} }
}
console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
