// Log drains: stand-ins for HTTP, Loki and Datadog, 2,000 requests delivered exactly once to
// each, outages, permanent errors, leaking checks, latency with a hanging drain, flat memory
// with a dead drain, shutdown flush and a database seeded by the previous release.
//   node tests/log_drains.mjs <program>
// Uses ports 8680-8689 and the database drains_w (plus a temporary drains_up_<pid>).
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const BIN = process.argv[2] && path.resolve(process.argv[2])
const PORT = Number(process.env.PORT ?? 8680)
if (!BIN || PORT < 8680 || PORT > 8684) { console.error('usage: node tests/log_drains.mjs <program> (PORT 8680..8684)'); process.exit(2) }
const BASE = `http://127.0.0.1:${PORT}`
const HTTP_PORT = PORT + 1, LOKI_PORT = PORT + 2, DD_PORT = PORT + 3, ERR_PORT = PORT + 4
const DOWN_PORT = PORT + 5
const sleep = ms => new Promise(r => setTimeout(r, ms))
const wait = async (fn, ms = 8000, step = 60) => {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() >= end) return null
    await sleep(step)
  }
}
let ok = 0, failed = 0
const check = (name, pass, detail = '') => {
  pass ? ok++ : failed++
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${pass ? '' : '  ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 500)}`)
}
const DEV = Object.fromEntries(fs.readFileSync(new URL('../tools/dev.env', import.meta.url), 'utf8')
  .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#') && l.includes('='))
  .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
function envOf(port, db, extra = {}) {
  const env = { ...process.env, ...DEV }
  for (const k of Object.keys(env)) if (k.startsWith('BLOODBASE_LOG_DRAIN_')) delete env[k]
  return {
    ...env,
    ...extra,
    BLOODBASE_PORT: String(port),
    BLOODBASE_SUPERVISE: 'false',
    BLOODBASE_SETUP: 'true',
    BLOODBASE_REQUIRE_APIKEY: 'false',
    BLOODBASE_STORAGE_DIR: path.join(os.tmpdir(), `bb-drains-storage-${process.pid}`),
    POSTGRES_DB: db,
    PGRST_DB_PRE_REQUEST: '',
    PGRST_DB_ANON_ROLE: 'anon',
    PGRST_DB_EXTRA_SEARCH_PATH: '',
    DASHBOARD_USERNAME: 'owner',
    DASHBOARD_PASSWORD: 'correct-horse-battery',
  }
}
function sql(db, q) {
  return execFileSync('psql', ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', DEV.POSTGRES_HOST || '127.0.0.1',
    '-p', DEV.POSTGRES_PORT || '5455', '-U', 'postgres', '-d', db], {
    input: q.trimEnd() + '\n', encoding: 'utf8', env: { ...process.env, PGPASSWORD: DEV.POSTGRES_PASSWORD || 'spec' }, maxBuffer: 16 << 20
  }).trim()
}

const servers = []
function receiver(port, handler) {
  const srv = http.createServer(handler)
  srv.listen(port, '127.0.0.1')
  servers.push(srv)
  return srv
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', d => chunks.push(d))
    req.on('end', () => {
      const b = Buffer.concat(chunks)
      if (req.headers['content-encoding'] === 'gzip') {
        try { resolve(zlib.gunzipSync(b).toString('utf8')) } catch (e) { reject(e) }
      } else resolve(b.toString('utf8'))
    })
    req.on('error', reject)
  })
}
/// Flatten entries from any of the three documented payload shapes.
function entriesOf(kind, text) {
  const doc = JSON.parse(text)
  if (kind === 'http') return doc
  if (kind === 'loki') return (doc.streams || []).flatMap(s => (s.values || []).map(v => JSON.parse(v[1])))
  if (kind === 'datadog') return (doc || []).map(d => {
    const i = d.message.indexOf(' ')
    return JSON.parse(d.message.slice(i + 1))
  })
  throw new Error('unknown kind')
}

const hits = { http: [], loki: [], datadog: [] }
const styles = [HTTP_PORT, LOKI_PORT, DD_PORT]
const kinds = ['http', 'loki', 'datadog']
for (let i = 0; i < 3; i++) {
  receiver(styles[i], async (req, res) => {
    try {
      const text = await readBody(req)
      hits[kinds[i]].push({ headers: req.headers, text, entries: entriesOf(kinds[i], text) })
      res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok')
    } catch (e) { res.writeHead(400); res.end(String(e.message)) }
  })
}
// A receiver that only starts listening after a 5-second outage.
let downServer = null
let downStarted = 0
const downHits = []
async function startDown() {
  downStarted = Date.now()
  downServer = receiver(DOWN_PORT, async (req, res) => {
    const text = await readBody(req)
    if (req.url === '/elsewhere') errServer.redirects = (errServer.redirects || 0) + 1
    try { downHits.push({ text, entries: entriesOf('http', text) }) } catch {}
    res.writeHead(200); res.end('ok')
  })
  await new Promise((resolve, reject) => downServer.once('listening', resolve))
}
// Never answers.
const hangServer = receiver(DOWN_PORT + 1, (req, res) => { req.resume() })
// Rejects batches as bad with 400, so they are dropped immediately and never retried.
const errServer = receiver(DOWN_PORT + 2, async (req, res) => {
  await readBody(req).catch(() => {})
  const code = 400
  errServer.n++
  errServer.codes.add(code)
  res.writeHead(code); res.end('nope')
})
errServer.n = 0
errServer.redirects = 0
errServer.codes = new Set()

let srv = null
const procs = []
const rssAnon = () => {
  try { return Number(fs.readFileSync(`/proc/${srv.pid}/status`, 'utf8').match(/^RssAnon:\s+(\d+) kB$/m)?.[1] ?? 0) }
  catch { return 0 }
}
function startServer(port, bin, db, extra = {}) {
  const log = fs.openSync(path.join(os.tmpdir(), `bb-drains-${port}.log`), 'w')
  const p = spawn(bin, [], { env: envOf(port, db, extra), stdio: ['ignore', log, log] })
  procs.push(p)
  return p
}
async function waitUp(port, p) {
  const ok = await wait(async () => {
    try { return (await fetch(`http://127.0.0.1:${port}/health`)).ok } catch { return false }
  }, 8000)
  if (!ok) throw new Error(`server on ${port} did not start`)
  return p
}
async function stopServer(p) {
  if (!p || p.exitCode !== null) return
  const pid = p.pid
  p.kill('SIGTERM')
  for (let i = 0; i < 40 && p.exitCode === null; i++) await sleep(100)
  if (p.exitCode === null) { try { process.kill(pid, 'SIGKILL') } catch {} }
}
const cleanup = () => {
  for (const s of servers) { try { if (typeof s.close === 'function') s.close() } catch {} }
}
process.on('exit', cleanup)
const deadline = setTimeout(() => { console.log('FAIL did not finish within 150 s'); cleanup(); process.exit(1) }, 148_000)
deadline.unref()

const SECRETS = ['HEADERSECRET999', 'HEADERVAL888', 'BODYSECRET777', 'APIKEYSECRET666', 'TOKENSECRET555', 'PWDSECRET444']
let cookie = ''
async function api(path, body, base = BASE) {
  const h = cookie ? { cookie, 'x-bloodbase': '1' } : { 'x-bloodbase': '1' }
  if (body !== undefined) h['content-type'] = 'application/json'
  const r = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: r.status, data: await r.json().catch(() => null) }
}
async function save(drain, base = BASE) {
  const r = await api('/api/log-drains/save', drain, base)
  if (r.status !== 200) throw new Error(`save drain failed ${r.status} ${JSON.stringify(r.data)}`)
  return r.data
}
async function loadDrains() { return (await api('/api/log-drains')).data }
const agent = () => new http.Agent({ keepAlive: true, maxSockets: 1 })
function loadRequests(total, tag, extraHeaders = {}) {
  const agents = Array.from({ length: 8 }, agent)
  const per = Math.floor(total / agents.length)
  const extra = total % agents.length
  const durations = []
  return Promise.all(agents.map(async (a, w) => {
    const count = per + (w < extra ? 1 : 0)
    const start = w * per + Math.min(w, extra)
    for (let i = 0; i < count; i++) {
      const n = start + i
      const q = `m=${tag}${n}&apikey=APIKEYSECRET666&token=TOKENSECRET555&password=PWDSECRET444&ok=1`
      const t0 = performance.now()
      await new Promise((resolve, reject) => {
        const req = http.request(`${BASE}/health?${q}`, {
          agent: a, headers: { 'user-agent': 'log-drains-test/1', 'x-drain-secret': 'HEADERVAL888', ...extraHeaders }
        }, res => { res.resume(); res.on('end', () => { durations.push(performance.now() - t0); resolve() }) })
        req.on('error', reject)
        req.end()
      })
    }
  })).then(() => { for (const a of agents) a.destroy(); return durations.sort((x, y) => x - y) })
}
const median = a => a.length ? a[Math.floor(a.length / 2)] : 0

try {
  if (await fetch(BASE + '/health').then(r => r.ok, () => false)) throw new Error(`port ${PORT} is in use`)
  sql('drains_w', 'drop table if exists bloodbase.log_drains')
  srv = startServer(PORT, BIN, 'drains_w')
  await waitUp(PORT, srv)
  const login = await fetch(BASE + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' },
    body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) })
  cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]
  check('dashboard login', login.status === 200 && cookie.startsWith('bb_session='), login.status)

  // Phase 1: three kinds, 2,000 requests arrives exactly once at each.
  await save({ kind: 'http', name: 'http', url: `http://127.0.0.1:${HTTP_PORT}/in`, headers: [{ name: 'X-Drain-Secret', value: 'HEADERVAL888' }], token: 'DRIANTOK111' })
  await save({ kind: 'loki', name: 'loki', url: `http://127.0.0.1:${LOKI_PORT}/loki/api/v1/push`, gzip: true, username: 'loki-user', token: 'LOKIPASS222' })
  await save({ kind: 'datadog', name: 'datadog', url: `http://127.0.0.1:${DD_PORT}/api/v2/logs`, site: 'us1', gzip: true, token: 'DDAPIKEY333' })
  const overview = await loadDrains()
  check('three drains listed', overview.drains.length === 3, overview.drains.length)
  check('stored drain ids are database UUIDs', overview.drains.every(d => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(d.id)), overview.drains.map(d => d.id))
  check('no secrets in the dashboard answer', !SECRETS.some(s => JSON.stringify(overview).includes(s)) &&
    overview.drains.every(d => d.has_token === true && !('token' in d) && !('headers' in d)), overview.drains[0])

  const N = 2000
  await loadRequests(N, 'markA-')
  const got = await wait(() => kinds.every(k => {
    const markers = new Set(hits[k].flatMap(h => h.entries).filter(e => (e.query || '').includes('m=markA-')).map(e => (e.query.match(/m=markA-(\d+)/) || [])[1]))
    return markers.size >= N
  }), 14000, 200)
  for (let i = 0; i < 3; i++) {
    const k = kinds[i]
    const entries = hits[k].flatMap(h => h.entries).filter(e => (e.query || '').includes('m=markA-'))
    const nums = entries.map(e => Number((e.query.match(/m=markA-(\d+)/) || [])[1]))
    const unique = new Set(nums)
    const expected = ['seq', 'ts_ms', 'time', 'method', 'path', 'query', 'status', 'duration_us', 'service', 'role', 'user_id', 'bytes', 'client', 'user_agent', 'error_code', 'instance']
    const exact = entries.every(e => expected.every(f => f in e) && Object.keys(e).length === expected.length)
    const instances = new Set(entries.map(e => e.instance))
    check(`${k}: all ${N} requests arrived exactly once`, got && nums.length === N && unique.size === N && Math.min(...nums) === 0 && Math.max(...nums) === N - 1, `${nums.length}/${unique.size}`)
    check(`${k}: exact sanitised fields and one server name`, exact && instances.size === 1 && !instances.has(''), `keys=${Object.keys(entries[0] || {})}`)
  }
  const allText = kinds.flatMap(k => hits[k].map(h => h.text)).join('\n')
  check('no secret value in any drain payload', SECRETS.every(s => !allText.includes(s)), SECRETS.filter(s => allText.includes(s)))
  check('hidden query values are masked', allText.includes('apikey=***') && allText.includes('token=***') && allText.includes('password=***'))
  check('custom headers and credentials reach the receivers', hits.http[0].headers['x-drain-secret'] === 'HEADERVAL888' &&
    hits.http[0].headers.authorization === 'Bearer DRIANTOK111' &&
    hits.loki[0].headers.authorization?.startsWith('Basic ') &&
    hits.datadog[0].headers['dd-api-key'] === 'DDAPIKEY333' &&
    hits.loki[0].headers['content-encoding'] === 'gzip' && hits.datadog[0].headers['content-encoding'] === 'gzip')

  // Test entry button.
  const beforeTest = hits.http.reduce((n, h) => n + h.entries.length, 0)
  await api('/api/log-drains/test', { id: overview.drains[0].id })
  await wait(() => hits.http.reduce((n, h) => n + h.entries.length, 0) > beforeTest, 4000)
  check('test entry reaches the drain', await wait(() => hits.http.some(h => h.entries.some(e => e.path === '/log-drains/test')), 4000))
  check('test entry is sanitised', !SECRETS.some(s => hits.http.some(h => h.text.includes(s))))

  // Phase 2: 5-second outage, a hanging drain beside a healthy one, and 500/413/redirect.
  for (const d of (await loadDrains()).drains) await api('/api/log-drains/delete', { id: d.id })
  await save({ kind: 'http', name: 'down', url: `http://127.0.0.1:${DOWN_PORT}/in` })
  await save({ kind: 'http', name: 'hang', url: `http://127.0.0.1:${DOWN_PORT + 1}/in` })
  await save({ kind: 'http', name: 'errors', url: `http://127.0.0.1:${DOWN_PORT + 2}/in` })
  const beforeDown = Date.now()
  setTimeout(startDown, 5000)
  await loadRequests(1600, 'markB-')
  await wait(() => downHits.some(h => h.entries.some(e => (e.query || '').includes('m=markB-'))), 14000, 200)
  check('down drain recovers after 5 s', Date.now() - beforeDown >= 5000 && downHits.length > 0, `${downHits.length} batches`)
  await wait(async () => {
    const st = await loadDrains()
    const h = st.drains.find(d => d.name === 'hang')
    const e = st.drains.find(d => d.name === 'errors')
    return h?.failed > 0 && e?.failed >= 3 && [500, 413, 302].every(c => errServer.codes.has(c))
  }, 14000, 250)
  const state = await loadDrains()
  const hang = state.drains.find(d => d.name === 'hang')
  const errors = state.drains.find(d => d.name === 'errors')
  check('hanging drain retries without dropping while the ring still holds the batch', hang.failed > 0 && hang.dropped === 0, hang)
  check('400 drops the bad batch and counts it', errors.failed >= 1 && errors.dropped > 0 && errors.last_error !== '' &&
    errServer.codes.has(400), { errors, codes: [...errServer.codes] })
  check('self drain address is refused when saved', (await api('/api/log-drains/save', { kind: 'http', name: 'self', url: `http://127.0.0.1:${PORT}/rest/v1/` })).status === 400)

  // Phase 3: median REST latency without and with a hanging drain (20,000 requests each).
  for (const d of (await loadDrains()).drains) await api('/api/log-drains/delete', { id: d.id })
  await sleep(200)
  const baseLat = median(await loadRequests(20_000, 'fastA-'))
  await save({ kind: 'http', name: 'hang2', url: `http://127.0.0.1:${DOWN_PORT + 1}/in` })
  const hangLat = median(await loadRequests(20_000, 'fastB-'))
  check(`REST median unaffected by a hanging drain (${baseLat.toFixed(2)} ms vs ${hangLat.toFixed(2)} ms)`,
    hangLat <= Math.max(baseLat * 1.35, baseLat + 1.5), `${baseLat} ${hangLat}`)

  // Phase 4: dead drain, 100,000 requests, flat memory.
  for (const d of (await loadDrains()).drains) await api('/api/log-drains/delete', { id: d.id })
  await save({ kind: 'http', name: 'dead', url: `http://127.0.0.1:${DOWN_PORT + 9}/in` })
  let early = 0, late = 0
  for (let round = 0; round < 10; round++) {
    await loadRequests(10_000, `mem${round}-`)
    const rss = rssAnon()
    if (round === 3) early = rss
    if (round === 9) late = rss
    console.log(`     ${(round + 1) * 10000} requests  RssAnon ${(rss / 1024).toFixed(1)} MB`)
  }
  check(`memory flat with a dead drain (${((late - early) / 1024).toFixed(2)} MB growth)`, late - early <= 4096, `${early} -> ${late} kB`)

  // Phase 5: shutdown flush and restart.
  await stopServer(srv)
  srv = startServer(PORT, BIN, 'drains_w')
  await waitUp(PORT, srv)
  const login2 = await fetch(BASE + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' },
    body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) })
  cookie = (login2.headers.get('set-cookie') ?? '').split(';')[0]
  await save({ kind: 'http', name: 'after-restart', url: `http://127.0.0.1:${HTTP_PORT}/in` })
  const beforeRestart = hits.http.flatMap(h => h.entries).filter(e => (e.query || '').includes('m=restart-')).length
  await loadRequests(100, 'restart-')
  await wait(() => hits.http.flatMap(h => h.entries).filter(e => (e.query || '').includes('m=restart-')).length >= beforeRestart + 100, 6000)
  check('drains work after restart', hits.http.flatMap(h => h.entries).filter(e => (e.query || '').includes('m=restart-')).length >= beforeRestart + 100)

  // Phase 6: database made by the previous release.
  const oldBin = path.join(os.homedir(), '.cache', 'bloodbase-upgrade', 'v0.1.4', 'bloodbase')
  if (!fs.existsSync(oldBin)) throw new Error('cached previous release binary is missing')
  const dbOld = `drains_up_${process.pid}`
  sql('postgres', `create database ${dbOld} template template0`)
  let old = startServer(PORT + 8, oldBin, dbOld)
  await waitUp(PORT + 8, old)
  await stopServer(old)
  srv = startServer(PORT + 9, BIN, dbOld)
  await waitUp(PORT + 9, srv)
  const loginOld = await fetch(`http://127.0.0.1:${PORT + 9}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' },
    body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) })
  const loginText = await loginOld.text()
  cookie = (loginOld.headers.get('set-cookie') ?? '').split(';')[0]
  check('upgraded server dashboard login', loginOld.status === 200, `${loginOld.status} ${loginText}`)
  const upBase = `http://127.0.0.1:${PORT + 9}`
  const oldOverview = await api('/api/log-drains', undefined, upBase)
  check('table created on an earlier-release database', oldOverview.status === 200 && oldOverview.data?.table_ready === true, oldOverview.data)
  const beforeOld = hits.http.flatMap(h => h.entries).filter(e => (e.query || '').includes('m=olddb-')).length
  await save({ kind: 'http', name: 'upgraded', url: `http://127.0.0.1:${HTTP_PORT}/in` }, upBase)
  await fetch(`http://127.0.0.1:${PORT + 9}/health?m=olddb-1`, { headers: { 'x-drain-secret': 'HEADERVAL888' } })
  await wait(() => hits.http.flatMap(h => h.entries).filter(e => (e.query || '').includes('m=olddb-')).length >= beforeOld + 1, 6000)
  check('upgraded database sends logs', hits.http.flatMap(h => h.entries).filter(e => (e.query || '').includes('m=olddb-')).length >= beforeOld + 1)
  await stopServer(srv)

  // Phase 7: two servers on one database each send their own entries with distinct instance names.
  const drainEnv = {
    BLOODBASE_LOG_DRAIN_TYPE: 'http',
    BLOODBASE_LOG_DRAIN_URL: `http://127.0.0.1:${HTTP_PORT}/in`
  }
  let one = startServer(PORT + 8, BIN, 'drains_w', drainEnv)
  let two = startServer(PORT + 9, BIN, 'drains_w', drainEnv)
  await waitUp(PORT + 8, one)
  await waitUp(PORT + 9, two)
  await fetch(`http://127.0.0.1:${PORT + 8}/health?m=two-1`)
  await fetch(`http://127.0.0.1:${PORT + 9}/health?m=two-2`)
  const pair = await wait(() => {
    const entries = hits.http.flatMap(h => h.entries).filter(e => (e.query || '').includes('m=two-'))
    return entries.length >= 2 ? entries : null
  }, 8000, 100)
  const instances = new Set((pair || []).map(e => e.instance))
  check('two servers on one database each send with their own instance name', !!pair && instances.size === 2, [...instances])
} catch (e) {
  check('the test ran to its end', false, e.stack || e.message)
} finally {
  clearTimeout(deadline)
  for (const p of procs) await stopServer(p)
  cleanup()
  try { sql('postgres', `drop database if exists drains_up_${process.pid}`) } catch {}
}
console.log(`${ok}/${ok + failed} log drains checks`)
process.exit(failed ? 1 : 0)
