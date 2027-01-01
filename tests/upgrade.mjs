// Upgrade test: an existing installation seeded by an older program is taken over by a new
// one, then both run together, then the old one takes the upgraded database back.
//   node tests/upgrade.mjs <new program> [<old program>]
// Needs the dev PostgreSQL stack (`sh tools/stack.sh db` or `up`). Uses ports 8630-8639 and
// databases named up_<pid>, and removes everything it created when it finishes.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const NEW_BIN = process.argv[2] && path.resolve(process.argv[2])
const OLD_ARG = process.argv[3] && path.resolve(process.argv[3])
const PORTS = { old: 8630, next: 8631, rollOld: 8632, rollNext: 8633, smtp: 8634, hook: 8635 }
const SECRET = 'reallyreallyreallyreallyverysafe'
const PG_CONTAINER = process.env.BLOODBASE_UPGRADE_PG_CONTAINER || 'bloodbase-dev-db'
const CACHE = process.env.BLOODBASE_UPGRADE_CACHE || path.join(os.homedir(), '.cache', 'bloodbase-upgrade')
const DB = `up_${process.pid}`
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodbase-upgrade-'))
const STORAGE = path.join(WORK, 'storage')
const DEV_ENV = Object.fromEntries(fs.readFileSync(path.join(ROOT, 'tools/dev.env'), 'utf8')
  .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#') && l.includes('='))
  .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
const PG = {
  host: DEV_ENV.POSTGRES_HOST || '127.0.0.1',
  port: DEV_ENV.POSTGRES_PORT || '5455',
  password: DEV_ENV.POSTGRES_PASSWORD || 'spec',
}
const ERROR_LINE = /\b(error|failed|failure|cannot|could not|trap|panic|fatal|exception)\b/i

const sleep = ms => new Promise(r => setTimeout(r, ms))
let passed = 0, failed = 0
const detailOf = d => d ? '  ' + String(d).replace(/\s+/g, ' ').slice(0, 450) : ''
const check = (name, ok, detail = '') => {
  ok ? passed++ : failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : detailOf(detail)}`)
}
const warn = (name, detail = '') => console.log(`WARN ${name}${detailOf(detail)}`)
const setPhase = name => console.log(`--- ${name} ---`)
async function waitFor(fn, ms = 5000, step = 80) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() >= end) return null
    await sleep(step)
  }
}
const b64 = x => Buffer.from(x).toString('base64url')
function jwt(role, sub) {
  const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const p = b64(JSON.stringify({ role, iss: 'supabase', aud: 'authenticated', iat: 1700000000, exp: 4102444800, ...(sub ? { sub } : {}) }))
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`
}
const SVC = jwt('service_role'), ANON = jwt('anon')
const hash = b => crypto.createHash('sha256').update(b).digest('hex')
const serviceHeaders = extra => ({ apikey: SVC, authorization: `Bearer ${SVC}`, ...extra })
const authHeaders = (token, extra = {}) => ({ apikey: ANON, authorization: `Bearer ${token}`, ...extra })
const baseOf = port => `http://127.0.0.1:${port}`

async function call(base, method, urlPath, body, headers = {}) {
  const h = { ...headers }
  let payload = body
  if (payload !== undefined && payload !== null && !(payload instanceof Buffer) && typeof payload !== 'string') {
    h['content-type'] = 'application/json'
    payload = JSON.stringify(payload)
  }
  const r = await fetch(base + urlPath, { method, headers: h, body: payload, redirect: 'manual', signal: AbortSignal.timeout(12000) })
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* not JSON */ }
  return { status: r.status, json, text, headers: r.headers }
}
function ps(sqlText) {
  const r = spawnSync('psql', ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', PG.host, '-p', PG.port, '-U', 'postgres', '-d', DB], {
    input: sqlText.trimEnd() + '\n', encoding: 'utf8', env: { ...process.env, PGPASSWORD: PG.password }, maxBuffer: 16 << 20,
  })
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'psql failed').trim())
  return r.stdout.trim()
}
const pgCmd = (cmd, extra = []) => spawnSync(cmd, ['-h', PG.host, '-p', PG.port, '-U', 'postgres', ...extra, DB],
  { encoding: 'utf8', env: { ...process.env, PGPASSWORD: PG.password } })

// ---- PostgreSQL log windows -----------------------------------------------------------------
// Docker's live `-f --since` catch-up can lag on a busy PostgreSQL log, so compare bounded
// snapshots instead: first the old program's window, then each window of the new one.
const stamp = ms => new Date(ms).toISOString().slice(0, 19) + 'Z'
function pgErrorsBetween(fromMs, toMs) {
  const r = spawnSync('docker', ['logs', '--since', stamp(fromMs - 2000), '--until', stamp(toMs + 1000), PG_CONTAINER],
    { encoding: 'utf8', maxBuffer: 64 << 20 })
  const out = []
  for (const line of `${r.stderr || ''}\n${r.stdout || ''}`.split('\n')) {
    const m = / (ERROR|FATAL|PANIC): (.*)$/.exec(line)
    if (m && line.includes(`@${DB} `)) out.push(`${m[1]}: ${m[2]}`)
  }
  return out
}
function extras(seen, allowed) {
  const left = new Map()
  for (const x of allowed) left.set(x, (left.get(x) || 0) + 1)
  const out = []
  for (const x of seen) {
    const n = left.get(x) || 0
    if (n > 0) left.set(x, n - 1)
    else out.push(x)
  }
  return out
}

// ---- servers --------------------------------------------------------------------------------
const servers = []
function envFor(port, extra = {}) {
  return {
    ...process.env,
    POSTGRES_HOST: PG.host, POSTGRES_PORT: PG.port, POSTGRES_DB: DB, POSTGRES_PASSWORD: PG.password,
    POSTGRES_USER: 'postgres', JWT_SECRET: SECRET, BLOODBASE_PORT: String(port), BLOODBASE_WORKERS: '4',
    BLOODBASE_SETUP: 'true', BLOODBASE_SUPERVISE: 'false', BLOODBASE_REQUIRE_APIKEY: 'false',
    BLOODBASE_STORAGE_DIR: STORAGE, PGRST_DB_SCHEMAS: 'public,supabase_functions',
    PGRST_DB_ANON_ROLE: 'anon', PGRST_DB_PRE_REQUEST: '', PGRST_DB_EXTRA_SEARCH_PATH: 'public,extensions',
    PGRST_DB_TX_END: 'commit', ENABLE_ANONYMOUS_USERS: 'true', BLOODBASE_QUEUES: 'true',
    BLOODBASE_QUEUES_API: 'true', BLOODBASE_CRON: 'true', BLOODBASE_WEBHOOKS: 'true',
    BLOODBASE_SHARED_LIMITS: 'true', GOTRUE_SAML_ENABLED: 'true',
    GOTRUE_SAML_EXTERNAL_URL: `${baseOf(PORTS.old)}/auth/v1`,
    DASHBOARD_USERNAME: 'owner', DASHBOARD_PASSWORD: 'correct-horse-battery',
    SITE_URL: 'http://localhost:3000', SUPABASE_PUBLIC_URL: baseOf(PORTS.old),
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(PORTS.smtp), SMTP_ADMIN_EMAIL: 'noreply@example.com',
    SMTP_SENDER_NAME: 'Bloodbase',
    ...extra,
  }
}
async function startServer(label, bin, port, extra = {}) {
  const logPath = path.join(WORK, `${label}.log`), fd = fs.openSync(logPath, 'w')
  const proc = spawn(bin, [], { env: envFor(port, extra), stdio: ['ignore', fd, fd] })
  fs.closeSync(fd)
  const srv = { label, port, proc, logPath, base: baseOf(port) }
  servers.push(srv)
  const ok = await waitFor(async () => {
    if (proc.exitCode !== null) return true
    try { return (await fetch(srv.base + '/health', { signal: AbortSignal.timeout(400) })).ok } catch { return false }
  }, 12000, 60)
  if (proc.exitCode !== null || !ok) throw new Error(`${label} did not start: ${fs.readFileSync(logPath, 'utf8').slice(0, 700)}`)
  await sleep(350) // let background schema tasks settle so the baseline is comparable
  return srv
}
async function stopServer(srv) {
  if (!srv || srv.proc.exitCode !== null) return
  const done = new Promise(r => srv.proc.once('close', r))
  srv.proc.kill('SIGTERM')
  await Promise.race([done, sleep(2500)])
  if (srv.proc.exitCode === null) { srv.proc.kill('SIGKILL'); await Promise.race([done, sleep(1000)]) }
}
const errorLines = srv => (fs.existsSync(srv.logPath) ? fs.readFileSync(srv.logPath, 'utf8') : '')
  .split('\n').filter(l => ERROR_LINE.test(l)).map(l => l.trim())
const extraLogErrors = (srv, allowed) => extras(errorLines(srv), allowed)
async function dashboardLogin(base) {
  const r = await call(base, 'POST', '/api/login', { username: 'owner', password: 'correct-horse-battery' }, { 'x-bloodbase': '1' })
  const cookies = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [r.headers.get('set-cookie') || '']
  return (cookies.find(c => c.startsWith('bb_session=')) || '').split(';')[0].split('=')[1] || ''
}
const dash = (base, cookie, p) => call(base, 'GET', p, undefined, { cookie: `bb_session=${cookie}`, 'x-bloodbase': '1' })

// ---- local SMTP stand-in and webhook receiver -----------------------------------------------
const mails = []
let smtpServer = null
async function startSmtp() {
  smtpServer = net.createServer(sock => {
    let buf = '', data = false, lines = []
    sock.write('220 sink.local ESMTP\r\n')
    sock.on('error', () => {})
    sock.on('data', d => {
      buf += d.toString('utf8')
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2)
        if (data) {
          if (line === '.') { data = false; mails.push(lines.join('\n')); lines = []; sock.write('250 ok\r\n') }
          else lines.push(line.startsWith('..') ? line.slice(1) : line)
        } else if (/^EHLO/i.test(line)) sock.write('250-sink.local\r\n250 OK\r\n')
        else if (/^DATA/i.test(line)) { data = true; sock.write('354 go\r\n') }
        else if (/^QUIT/i.test(line)) sock.end('221 bye\r\n')
        else sock.write('250 ok\r\n')
      }
    })
  })
  await new Promise(resolve => smtpServer.listen(PORTS.smtp, '127.0.0.1', resolve))
}
async function mailedToken(email, type) {
  return (await waitFor(() => {
    for (const m of mails) if (m.toLowerCase().includes(email.toLowerCase())) {
      const hit = m.match(new RegExp(`verify\\?token=([A-Za-z0-9_-]+)&(?:amp;)?type=${type}`))
      if (hit) return hit[1]
    }
    return null
  }, 5000, 60)) || ''
}
const verifyTokens = location => {
  const q = new URLSearchParams(location.includes('#') ? location.slice(location.indexOf('#') + 1) : location)
  return { access: q.get('access_token') || '', refresh: q.get('refresh_token') || '' }
}

const hookHits = []
let hookServer = null
async function startHook() {
  hookServer = http.createServer((req, res) => {
    let body = ''
    req.on('data', d => { body += d })
    req.on('end', () => {
      hookHits.push({ path: req.url, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  await new Promise(resolve => hookServer.listen(PORTS.hook, '127.0.0.1', resolve))
}

// ---- minimal WebSocket client (Phoenix v1 frames) --------------------------------------------
function maskedFrame(opcode, payload) {
  const b = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  let header
  if (b.length < 126) header = Buffer.from([0x80 | opcode, 0x80 | b.length])
  else if (b.length <= 65535) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(b.length, 2) }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(b.length), 2) }
  const key = crypto.randomBytes(4), out = Buffer.from(b)
  for (let i = 0; i < out.length; i++) out[i] ^= key[i % 4]
  return Buffer.concat([header, key, out])
}
async function openRealtime(port) {
  const sock = net.connect(port, '127.0.0.1')
  await new Promise((resolve, reject) => { sock.once('connect', resolve); sock.once('error', reject) })
  sock.write(`GET /realtime/v1/socket/websocket?apikey=${encodeURIComponent(SVC)}&vsn=1.0.0 HTTP/1.1\r\nHost: realtime-dev.localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`)
  const messages = []
  let buf = Buffer.alloc(0), handshook = false
  await new Promise((resolve, reject) => {
    sock.on('error', reject)
    sock.on('data', chunk => {
      buf = Buffer.concat([buf, chunk])
      if (!handshook) {
        const end = buf.indexOf('\r\n\r\n')
        if (end < 0) return
        if (!buf.slice(0, end).toString('latin1').startsWith('HTTP/1.1 101')) return reject(new Error('websocket handshake failed'))
        buf = buf.slice(end + 4); handshook = true; resolve()
      }
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f
        let len = buf[1] & 0x7f, at = 2
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4 }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10 }
        if (buf.length < at + len) return
        const payload = buf.slice(at, at + len); buf = buf.slice(at + len)
        if (op === 1) { try { messages.push(JSON.parse(payload.toString())) } catch { /* ignore */ } }
      }
    })
  })
  return { messages, send(obj) { sock.write(maskedFrame(1, Buffer.from(JSON.stringify(obj)))) }, close() { sock.destroy() } }
}

// ---- release selection and download ----------------------------------------------------------
async function fetchRetry(url, tries = 5) {
  let wait = 5000
  for (let n = 1; ; n++) {
    try {
      // The pipeline's token, for the list only: without one GitHub often refuses shared machines.
      const auth = process.env.GITHUB_TOKEN && url.startsWith('https://api.github.com/') ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}
      const r = await fetch(url, { headers: { 'User-Agent': 'bloodbase-upgrade-test', Accept: 'application/vnd.github+json', ...auth } })
      if (r.ok) return Buffer.from(await r.arrayBuffer())
      throw new Error(`HTTP ${r.status}`)
    } catch (e) {
      if (n >= tries) throw new Error(`download failed after ${n} tries: ${url}: ${e.message}`)
      console.log(`retry: try ${n} failed (${e.message}), again in ${wait / 1000} s`)
      await sleep(wait); wait = Math.min(wait * 2, 40000)
    }
  }
}
const versionOf = s => {
  const m = /(?:^|\s|v)(\d+)\.(\d+)\.(\d+)(?:[-.]|$)/.exec(String(s).trim())
  return m ? m.slice(1, 4).map(Number) : null
}
const cmpVersion = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2])
async function oldRelease(newBin) {
  const version = versionOf(spawnSync(newBin, ['--version'], { encoding: 'utf8' }).stdout)
  if (!version) throw new Error(`cannot read the version of ${newBin}`)
  const releases = JSON.parse((await fetchRetry('https://api.github.com/repos/been-there-done-that/bloodbase/releases?per_page=100')).toString('utf8'))
  const asset = `bloodbase-linux-${process.arch === 'arm64' ? 'arm64' : 'amd64'}.tar.gz`
  const eligible = releases.filter(r => !r.draft).map(r => ({ r, v: versionOf(r.tag_name) }))
    .filter(x => x.v && cmpVersion(x.v, version) <= 0 && x.r.assets.some(a => a.name === asset))
    .sort((a, b) => cmpVersion(b.v, a.v))
  if (!eligible.length) throw new Error(`no published release at or below ${version.join('.')} with ${asset}`)
  const tag = eligible[0].r.tag_name, bin = path.join(CACHE, tag, 'bloodbase')
  if (fs.existsSync(bin) && fs.statSync(bin).mode & 0o111) return { bin, tag }
  fs.mkdirSync(CACHE, { recursive: true })
  const base = `https://github.com/been-there-done-that/bloodbase/releases/download/${tag}`
  const archive = path.join(CACHE, `${tag}-${asset}`), sums = path.join(CACHE, `${tag}-SHA256SUMS`)
  fs.writeFileSync(archive, await fetchRetry(`${base}/${asset}`))
  fs.writeFileSync(sums, await fetchRetry(`${base}/SHA256SUMS`))
  const want = fs.readFileSync(sums, 'utf8').split('\n').find(l => l.endsWith(`  ${asset}`))?.trim().split(/\s+/)[0]
  if (!want || want !== hash(fs.readFileSync(archive))) throw new Error(`SHA256 mismatch for ${tag}/${asset}`)
  const dir = path.join(CACHE, tag)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const tar = spawnSync('tar', ['-xzf', archive, '-C', dir], { encoding: 'utf8' })
  if (tar.status !== 0 || !fs.existsSync(bin)) throw new Error(`unpack failed: ${tar.stderr}`)
  fs.chmodSync(bin, 0o755)
  return { bin, tag }
}

// ---- shared fixtures -------------------------------------------------------------------------
const BIG = Buffer.alloc(7 * 1024 * 1024)
for (let i = 0; i < BIG.length; i++) BIG[i] = (i * 31 + 7) % 251
const BIG_HASH = hash(BIG)
const HALF = Math.floor(BIG.length / 2)
const TUS_META = Object.entries({ bucketName: 'up_files', objectName: 'resumed.bin', contentType: 'application/octet-stream' })
  .map(([k, v]) => `${k} ${Buffer.from(v).toString('base64')}`).join(',')
const TUS_HEADERS = { apikey: SVC, authorization: `Bearer ${SVC}`, 'tus-resumable': '1.0.0' }
const OLD_USER = { email: 'up-old@example.com', password: 'secret-password-1' }
const NEW_USER = { email: 'up-new@example.com', password: 'secret-password-2' }

const dashboardReads = userId => [
  '/api/session', '/api/meta', '/api/schemas', '/api/tables?schema=public', '/api/table?schema=public&table=up_notes', '/api/users/list', `/api/users/factors?id=${userId}`,
  '/api/auth-config', '/api/settings/general', '/api/settings/api-keys', '/api/settings/jwt', '/api/settings/log-drains', '/api/integrations',
  '/api/database/webhooks', '/api/database/cron', '/api/database/queues', '/api/database/tables', '/api/database/functions', '/api/database/triggers',
  '/api/database/event-triggers', '/api/database/types', '/api/database/extensions', '/api/database/indexes', '/api/database/publications',
  '/api/database/roles', '/api/database/settings', '/api/database/migrations', '/api/database/graph?schema=public', '/api/policies/list?schema=public',
  '/api/sql/snippets', '/api/sql/history', '/api/sql/running', '/api/storage/bucket', '/api/storage/bucket/up_files',
  '/api/functions/list', '/api/functions/secrets', '/api/advisors/security', '/api/advisors/performance', '/api/logs/list', '/api/logs/queries',
  '/api/observability/metrics?minutes=60', '/api/observability/query-performance', '/api/api-page',
  '/api/editor/tables?schema=public', '/api/editor/types', '/api/editor/users', '/api/database/queues/messages?name=up_q&kind=waiting',
]

async function verifyFactor(base, access, factorId, secret) {
  for (const offset of [-1, 0, 1]) {
    const ch = await call(base, 'POST', `/auth/v1/factors/${factorId}/challenge`, {}, authHeaders(access))
    if (ch.status !== 200) return ch
    const v = await call(base, 'POST', `/auth/v1/factors/${factorId}/verify`,
      { challenge_id: ch.json?.id, code: await totp(secret, offset) }, authHeaders(access))
    if (v.status === 200) return v
  }
  return { status: 422, text: 'TOTP challenge failed at all three time steps' }
}
async function seedHook(base, label, value) {
  const ready = await waitFor(() => ps("select to_regprocedure('supabase_functions.http_request()') is not null") === 't', 6000)
  if (!ready) { console.log(`skip ${label}: webhook (not in this version)`); return false }
  ps(`create trigger up_wh_trg after insert on public.up_wh for each row execute function supabase_functions.http_request('http://127.0.0.1:${PORTS.hook}/up', 'POST', '{}', '{}', '2000')`)
  const before = hookHits.length
  ps(`insert into public.up_wh values (${value}, 'up webhook ${value}')`)
  const ok = await waitFor(() => hookHits.slice(before).some(h => h.path === '/up' && h.body.includes(`up webhook ${value}`)), 6000)
  check(`${label}: webhook fires`, !!ok)
  return !!ok
}
async function seedCron(label) {
  if (ps("select to_regclass('cron.job') is not null") !== 't') { console.log(`skip ${label}: scheduled jobs (not in this version)`); return false }
  ps("select cron.schedule('up_job', '1 seconds', 'insert into public.up_cron_runs default values')")
  const ok = await waitFor(() => Number(ps('select count(*) from public.up_cron_runs')) >= 2, 6000)
  check(`${label}: scheduled job runs`, !!ok)
  return !!ok
}
async function totp(secret, offset = 0) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0, v = 0
  const bytes = []
  for (const c of secret) {
    v = ((v << 5) | alphabet.indexOf(c)) & 0xffffff; bits += 5
    if (bits >= 8) { bytes.push((v >>> (bits - 8)) & 255); bits -= 8 }
  }
  const c = Buffer.alloc(8)
  c.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset))
  const h = crypto.createHmac('sha1', Buffer.from(bytes)).update(c).digest()
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1000000).padStart(6, '0')
}

// ---- main ------------------------------------------------------------------------------------
let newBin = NEW_BIN, oldBin = OLD_ARG
async function run() {
  if (!newBin || !fs.existsSync(newBin)) throw new Error('usage: node tests/upgrade.mjs <new program> [<old program>]')
  let oldTag
  if (!oldBin) { const found = await oldRelease(newBin); oldBin = found.bin; oldTag = found.tag }
  else oldTag = path.basename(oldBin)
  console.log(`old: ${oldTag}  new: ${path.basename(newBin)}  database: ${DB}`)
  const t0 = Date.now()
  fs.mkdirSync(STORAGE, { recursive: true })
  await startSmtp(); await startHook()
  const created = pgCmd('createdb', ['-U', 'postgres', DB])
  if (created.status !== 0) throw new Error(`createdb failed: ${created.stderr}`)

  // ---- phase 2: old program, everything switched on -----------------------------------------
  setPhase('old program: seed an existing installation')
  let old = await startServer('old', oldBin, PORTS.old)
  check('old: starts with all local features enabled', (await call(old.base, 'GET', '/health')).status === 200)
  const anonUser = await call(old.base, 'POST', '/auth/v1/signup', {}, { apikey: ANON })
  check('old: anonymous user', anonUser.status === 200 && anonUser.json?.user?.is_anonymous === true, anonUser.text)
  const su = await call(old.base, 'POST', '/auth/v1/signup', OLD_USER, { apikey: ANON })
  const confirmTok = await mailedToken(OLD_USER.email, 'signup')
  check('old: sign-up sends one-time mail', su.status === 200 && !su.json?.access_token && !!confirmTok, su.text)
  const confirmed = await call(old.base, 'GET', `/auth/v1/verify?token=${encodeURIComponent(confirmTok)}&type=signup`)
  const userTokens = verifyTokens(confirmed.headers.get('location') || '')
  check('old: mailed link confirms the user', confirmed.status === 303 && !!userTokens.access && !!userTokens.refresh, confirmed.status)
  const refreshed = await call(old.base, 'POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: userTokens.refresh }, { apikey: ANON })
  check('old: refresh token works', refreshed.status === 200 && !!refreshed.json?.access_token, refreshed.text)
  let savedAccess = userTokens.access, savedRefresh = ''
  const userId = JSON.parse(Buffer.from(savedAccess.split('.')[1], 'base64url').toString()).sub || ''
  const enroll = await call(old.base, 'POST', '/auth/v1/factors', { factor_type: 'totp', friendly_name: 'up-2fa' }, authHeaders(savedAccess))
  const factorId = enroll.json?.id || '', factorSecret = enroll.json?.totp?.secret || ''
  const factorVerify = await verifyFactor(old.base, savedAccess, factorId, factorSecret)
  check('old: second factor enrolled and verified', enroll.status === 200 && !!factorSecret && factorVerify.status === 200 && factorVerify.json?.access_token, factorVerify.text)

  ps(`
    create table public.up_notes (id bigserial primary key, owner uuid not null, body text not null);
    alter table public.up_notes enable row level security;
    create policy up_own on public.up_notes for all to authenticated using (auth.uid() = owner) with check (auth.uid() = owner);
    grant select, insert on public.up_notes to authenticated;
    create table public.up_events (id bigserial primary key, body text not null);
    alter table public.up_events enable row level security;
    create policy up_rt_read on public.up_events for select to anon, authenticated using (true);
    grant select, insert on public.up_events to anon, authenticated, service_role;
    alter publication supabase_realtime add table public.up_events;
    create table public.up_cron_runs (id bigserial primary key, at timestamptz not null default now());
    create table public.up_wh (id int primary key, body text);` )
  const row = await call(old.base, 'POST', '/rest/v1/up_notes', { owner: userId, body: 'up row' }, authHeaders(savedAccess, { prefer: 'return=representation' }))
  const anonRows = await call(old.base, 'GET', '/rest/v1/up_notes', undefined, { apikey: ANON })
  check('old: table with row security and a row', row.status === 201 && row.json?.[0]?.body === 'up row' && anonRows.status === 200 && anonRows.json?.length === 0, `${row.status} ${row.text} / ${anonRows.status}`)
  check('old: realtime policy', ps("select count(*) from pg_policies where schemaname='public' and tablename='up_events' and policyname='up_rt_read'") === '1')

  const bucket = await call(old.base, 'POST', '/storage/v1/bucket', { name: 'up_files', public: true }, serviceHeaders())
  const put = await call(old.base, 'POST', '/storage/v1/object/up_files/big.bin', BIG, serviceHeaders({ 'content-type': 'application/octet-stream' }))
  const got = await fetch(`${old.base}/storage/v1/object/public/up_files/big.bin`)
  check('old: 7 MB file stored', bucket.status === 200 && put.status === 200 && hash(Buffer.from(await got.arrayBuffer())) === BIG_HASH, `${bucket.status} ${put.status} ${put.text.slice(0, 120)}`)
  const begun = await call(old.base, 'POST', '/storage/v1/upload/resumable', undefined, { ...TUS_HEADERS, 'upload-length': String(BIG.length), 'upload-metadata': TUS_META })
  const tusPath = begun.status === 201 ? new URL(begun.headers.get('location'), old.base).pathname : ''
  const firstPiece = tusPath ? await call(old.base, 'PATCH', tusPath, BIG.subarray(0, HALF), { ...TUS_HEADERS, 'upload-offset': '0', 'content-type': 'application/offset+octet-stream' }) : { status: 0 }
  check('old: unfinished resumable upload left at half', begun.status === 201 && firstPiece.status === 204, `${begun.status} ${firstPiece.status} ${begun.text.slice(0, 120)}`)

  const oldCookie = await dashboardLogin(old.base)
  const logQueries = await dash(old.base, oldCookie, '/api/logs/queries')
  check('old: dashboard reads saved log queries', logQueries.status === 200, logQueries.text)
  const saved = await call(old.base, 'POST', '/api/sql/save', { name: 'up_saved', body: 'select 7 as answer' }, { cookie: `bb_session=${oldCookie}`, 'x-bloodbase': '1' })
  check('old: saved SQL query', saved.status === 200 && !!saved.json?.id, saved.text)
  const snippetId = saved.json?.id || ''

  const seeded = { hook: await seedHook(old.base, 'old', 1), cron: await seedCron('old'), queue: false }
  if (ps("select exists (select 1 from pg_namespace where nspname = 'pgmq')") === 't') {
    ps("select pgmq.create('up_q')")
    const qSend = await call(old.base, 'POST', '/rest/v1/rpc/send', { queue_name: 'up_q', message: { from: 'old' }, sleep_seconds: 0 }, serviceHeaders({ 'accept-profile': 'pgmq_public' }))
    seeded.queue = qSend.status === 200 && Array.isArray(qSend.json)
    check('old: queues API sends a message', seeded.queue, `${qSend.status} ${qSend.text}`)
  } else console.log('skip old: queues API (not in this version)')

  const finalLogin = await call(old.base, 'POST', '/auth/v1/token?grant_type=password', OLD_USER, { apikey: ANON })
  savedAccess = finalLogin.json?.access_token || savedAccess
  savedRefresh = finalLogin.json?.refresh_token || ''
  check('old: sign-in leaves an unused refresh token', finalLogin.status === 200 && !!savedRefresh, finalLogin.text)

  const baselineLog = errorLines(old)
  const tOldEnd = Date.now()
  const baselinePg = pgErrorsBetween(t0, tOldEnd)
  const cronBefore = Number(ps('select count(*) from public.up_cron_runs'))
  await stopServer(old)
  old = null

  // ---- phase 3: new program on the same database and storage folder --------------------------
  setPhase('new program: upgraded installation')
  let next = await startServer('next', newBin, PORTS.next)
  check('new: starts on the old database', (await call(next.base, 'GET', '/health')).status === 200)
  const me = await call(next.base, 'GET', '/auth/v1/user', undefined, authHeaders(savedAccess))
  check('new: old access token works', me.status === 200 && me.json?.email === OLD_USER.email, me.text)
  const ref = await call(next.base, 'POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: savedRefresh }, { apikey: ANON })
  check('new: old refresh token works', ref.status === 200 && !!ref.json?.access_token, ref.text)
  const signin = await call(next.base, 'POST', '/auth/v1/token?grant_type=password', OLD_USER, { apikey: ANON })
  check('new: sign-in', signin.status === 200 && !!signin.json?.access_token, signin.text)
  const su2 = await call(next.base, 'POST', '/auth/v1/signup', NEW_USER, { apikey: ANON })
  check('new: sign-up with a mail sent', su2.status === 200 && !su2.json?.access_token && !!(await mailedToken(NEW_USER.email, 'signup')), su2.text)
  const recover = await call(next.base, 'POST', '/auth/v1/recover', { email: OLD_USER.email }, { apikey: ANON })
  const recTok = await mailedToken(OLD_USER.email, 'recovery')
  const recVer = recTok ? await call(next.base, 'GET', `/auth/v1/verify?token=${encodeURIComponent(recTok)}&type=recovery`) : { status: 0 }
  check('new: recovery', recover.status === 200 && !!recTok && recVer.status === 303 && !!verifyTokens(recVer.headers.get('location') || '').access, `${recover.status} ${recVer.status}`)
  const magic = await call(next.base, 'POST', '/auth/v1/otp', { email: OLD_USER.email }, { apikey: ANON })
  const magTok = await mailedToken(OLD_USER.email, 'magiclink')
  const magVer = magTok ? await call(next.base, 'GET', `/auth/v1/verify?token=${encodeURIComponent(magTok)}&type=magiclink`) : { status: 0 }
  check('new: magic link', magic.status === 200 && !!magTok && magVer.status === 303 && !!verifyTokens(magVer.headers.get('location') || '').access, `${magic.status} ${magVer.status}`)
  const v2 = await verifyFactor(next.base, savedAccess, factorId, factorSecret)
  check('new: second factor', v2.status === 200 && v2.json?.access_token, `${v2.status} ${v2.text.slice(0, 150)}`)
  const rows = await call(next.base, 'GET', '/rest/v1/up_notes', undefined, authHeaders(savedAccess))
  const rls = await call(next.base, 'GET', '/rest/v1/up_notes', undefined, { apikey: ANON })
  check('new: rows and policies', rows.status === 200 && rows.json?.[0]?.body === 'up row' && rls.status === 200 && rls.json?.length === 0, `${rows.status} ${rows.text} / ${rls.status}`)
  check('new: realtime policy still present', ps("select count(*) from pg_policies where schemaname='public' and tablename='up_events' and policyname='up_rt_read'") === '1')
  const fileAgain = await fetch(`${next.base}/storage/v1/object/public/up_files/big.bin`)
  const fileBytes = Buffer.from(await fileAgain.arrayBuffer())
  check('new: 7 MB file reads back byte for byte', fileAgain.status === 200 && hash(fileBytes) === BIG_HASH, `${fileAgain.status} ${fileBytes.length}`)
  const offset = (await call(next.base, 'HEAD', tusPath, undefined, TUS_HEADERS)).headers.get('upload-offset')
  const rest = await call(next.base, 'PATCH', tusPath, BIG.subarray(HALF),
    { ...TUS_HEADERS, 'upload-offset': String(HALF), 'content-type': 'application/offset+octet-stream' })
  const resumed = await fetch(`${next.base}/storage/v1/object/public/up_files/resumed.bin`)
  const resumedBytes = Buffer.from(await resumed.arrayBuffer())
  check('new: unfinished upload continues byte for byte', offset === String(HALF) && rest.status === 204 && resumed.status === 200 && hash(resumedBytes) === BIG_HASH,
    `offset ${offset}, patch ${rest.status} ${rest.text.slice(0, 120)}, file ${resumed.status} ${resumedBytes.length}`)
  const nextCookie = await dashboardLogin(next.base)
  const snippet = await dash(next.base, nextCookie, `/api/sql/snippet?id=${encodeURIComponent(snippetId)}`)
  check('new: saved SQL query survives', snippet.status === 200 && snippet.json?.body === 'select 7 as answer', `${snippet.status} ${snippet.text.slice(0, 160)}`)
  if (seeded.cron) {
    const moved = await waitFor(() => Number(ps('select count(*) from public.up_cron_runs')) > cronBefore, 6000)
    check('new: scheduled job keeps running', !!moved, ps('select count(*) from public.up_cron_runs'))
  } else await seedCron('new')
  if (!seeded.queue) {
    ps("select pgmq.create('up_q')")
    await call(next.base, 'POST', '/rest/v1/rpc/send', { queue_name: 'up_q', message: { from: 'old' }, sleep_seconds: 0 }, serviceHeaders({ 'accept-profile': 'pgmq_public' }))
  }
  const qRead = await call(next.base, 'POST', '/rest/v1/rpc/read', { queue_name: 'up_q', sleep_seconds: 0, n: 10 }, serviceHeaders({ 'accept-profile': 'pgmq_public' }))
  check('new: queue messages are readable', qRead.status === 200 && Array.isArray(qRead.json) && qRead.json.some(m => m.message?.from === 'old'), qRead.text)
  if (seeded.hook) {
    const before = hookHits.length
    ps("insert into public.up_wh values (2, 'up webhook after')")
    check('new: webhook fires', !!(await waitFor(() => hookHits.slice(before).some(h => h.path === '/up' && h.body.includes('up webhook after')), 6000)))
  } else await seedHook(next.base, 'new', 2)
  const saml = await call(next.base, 'GET', '/auth/v1/settings'), meta = await call(next.base, 'GET', '/auth/v1/sso/saml/metadata')
  check('new: SAML starts from settings', saml.status === 200 && saml.json?.saml_enabled === true && meta.status === 200, `${saml.status} ${meta.status}`)

  let ws = null
  try {
    ws = await openRealtime(PORTS.next)
    ws.send({ topic: 'realtime:up_rt', event: 'phx_join', ref: '1',
      payload: { config: { postgres_changes: [{ event: 'INSERT', schema: 'public', table: 'up_events' }] }, access_token: SVC } })
    const joined = await waitFor(() => ws.messages.some(m => m.event === 'phx_reply' && m.ref === '1' && m.payload?.status === 'ok')
      && ws.messages.some(m => m.event === 'system' && /Subscribed to PostgreSQL/i.test(m.payload?.message || '')), 6000)
    await sleep(300)
    const marker = 'up-rt-' + process.pid
    if (joined) await call(next.base, 'POST', '/rest/v1/up_events', { body: marker }, serviceHeaders({ prefer: 'return=representation' }))
    const seen = joined && await waitFor(() => ws.messages.some(m => m.event === 'postgres_changes' && m.payload?.data?.record?.body === marker), 7000, 80)
    check('new: postgres_changes subscription gets an insert', !!seen, JSON.stringify(ws.messages).slice(0, 350))
  } catch (e) { check('new: postgres_changes subscription gets an insert', false, e.message) }
  finally { if (ws) ws.close() }
  let readOk = 0
  const reads = dashboardReads(userId)
  for (const p of reads) {
    const r = await dash(next.base, nextCookie, p)
    check(`new: dashboard ${p}`, r.status === 200, `${r.status} ${r.text.slice(0, 120)}`)
    if (r.status === 200) readOk++
  }
  const nextLogs = extraLogErrors(next, baselineLog), tNextEnd = Date.now()
  check('new: no error line in server log beyond old start', nextLogs.length === 0, nextLogs.join(' | '))
  const nextPg = pgErrorsBetween(tOldEnd, tNextEnd), pgExtra = extras(nextPg, baselinePg)
  check('new: no new error line in PostgreSQL log', pgExtra.length === 0, pgExtra.join(' | '))
  check('new: dashboard page reading routes all answered', readOk === reads.length, `${readOk}/${reads.length}`)

  // ---- phase 4: rolling update --------------------------------------------------------------
  setPhase('rolling update: old and new at once for 10 s')
  const freshSignin = await call(next.base, 'POST', '/auth/v1/token?grant_type=password', OLD_USER, { apikey: ANON })
  const freshAccess = freshSignin.json?.access_token || savedAccess
  let rollOld = await startServer('roll-old', oldBin, PORTS.rollOld)
  let rollNext = await startServer('roll-next', newBin, PORTS.rollNext)
  const both = await Promise.all([rollOld, rollNext].map(s => call(s.base, 'GET', '/health')))
  check('rolling: both answer', both[0].status === 200 && both[1].status === 200, both.map(r => r.status).join('/'))
  const mix = [
    ['GET', '/rest/v1/up_notes', undefined, authHeaders(freshAccess)], ['GET', '/storage/v1/object/public/up_files/big.bin', undefined, {}],
    ['GET', '/auth/v1/settings', undefined, { apikey: ANON }], ['GET', '/api/session', undefined, { cookie: `bb_session=${oldCookie}`, 'x-bloodbase': '1' }],
    ['GET', '/auth/v1/user', undefined, authHeaders(freshAccess)],
  ]
  if (seeded.queue) mix.push(['POST', '/rest/v1/rpc/read', { queue_name: 'up_q', sleep_seconds: 0, n: 1 }, serviceHeaders({ 'accept-profile': 'pgmq_public' })])
  const mixBad = [], end = Date.now() + 10_000
  let n = 0
  while (Date.now() < end) {
    const srv = n % 2 ? rollNext : rollOld
    const [method, p, body, headers] = mix[n++ % mix.length]
    const bin = p.includes('big.bin')
    const r = bin ? await fetch(srv.base + p, { headers, signal: AbortSignal.timeout(12000) })
      : await call(srv.base, method, p, body, headers)
    const got = bin ? Buffer.from(await r.arrayBuffer()) : null
    if (r.status !== 200 || (got && hash(got) !== BIG_HASH)) mixBad.push(`${srv.label} ${method} ${p}: ${r.status}`)
    await sleep(60)
  }
  check(`rolling: ${n} mixed requests answered on both`, mixBad.length === 0, mixBad.slice(0, 4).join(' | '))
  const rollLogs = [...extraLogErrors(rollOld, baselineLog), ...extraLogErrors(rollNext, baselineLog)]
  check('rolling: no error line in either server log beyond old start', rollLogs.length === 0, rollLogs.join(' | '))
  const pgExtraRoll = extras(pgErrorsBetween(tNextEnd, Date.now()), baselinePg.concat(nextPg))
  check('rolling: no new error line in PostgreSQL log', pgExtraRoll.length === 0, pgExtraRoll.join(' | '))
  for (const s of [rollOld, rollNext, next]) await stopServer(s)

  // ---- phase 5: back to the old program -----------------------------------------------------
  setPhase('rollback: old program on the upgraded database')
  let back = null
  try {
    back = await startServer('back', oldBin, PORTS.old)
    const backAuth = await call(back.base, 'POST', '/auth/v1/token?grant_type=password', OLD_USER, { apikey: ANON })
    const backRows = await call(back.base, 'GET', '/rest/v1/up_notes', undefined, authHeaders(backAuth.json?.access_token || savedAccess))
    const backFile = await fetch(`${back.base}/storage/v1/object/public/up_files/big.bin`)
    const backBytes = Buffer.from(await backFile.arrayBuffer())
    const ok = backAuth.status === 200 && backRows.status === 200 && backRows.json?.[0]?.body === 'up row'
      && backFile.status === 200 && hash(backBytes) === BIG_HASH
    if (ok) check('rollback: sign-in, rows and files work', true)
    else warn('rollback: sign-in, rows and files still work', `${backAuth.status} ${backRows.status} ${backFile.status}`)
  } catch (e) { warn('rollback: sign-in, rows and files still work', e.message) }
  await stopServer(back)
  console.log(`${passed} passed, ${failed} failed (${((Date.now() - t0) / 1000).toFixed(1)} s)`)
}

let fatal = ''
try { await run() } catch (e) {
  fatal = `${e.message}\n${e.stack || ''}`
  check('the upgrade test ran to its end', false, e.message)
  console.log(`${passed} passed, ${failed} failed`)
} finally {
  for (const s of servers) await stopServer(s)
  if (smtpServer) await new Promise(r => smtpServer.close(r))
  if (hookServer) await new Promise(r => hookServer.close(r))
  const drop = pgCmd('dropdb', ['--if-exists', '--force', '-U', 'postgres'])
  if (drop.status !== 0) console.log(`clean-up: could not drop ${DB}: ${drop.stderr.trim()}`)
  fs.rmSync(WORK, { recursive: true, force: true })
}
if (fatal) console.error(fatal)
process.exit(failed ? 1 : 0)
