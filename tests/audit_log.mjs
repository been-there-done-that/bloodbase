// Auth audit log: runs the same action sequence against this program and compares each entry
// field by field with the official server's saved rows (tests/audit_official.json). Also checks
// the off switch, parallel sign-ins, client address handling, grants, no secrets in entries,
// and that a retried transaction and a rolled-back transaction leave the right entries.
// Usage:
//   node tests/audit_log.mjs <program>      runs the checks on ports 8760-8769, database audit_w
//   node tests/audit_log.mjs --save-official  re-measures the official server on 8137/oauth_ref
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'

const OFFICIAL = 'http://127.0.0.1:8137'
const OFFICIAL_DB = 'oauth_ref'
const DB = 'audit_w'
const SECRET = 'reallyreallyreallyreallyverysafe'
const SITE = 'http://localhost:3000'
const REDIR = `${SITE}/cb`
const SVC = signHS({ role: 'service_role', iss: 'supabase', aud: 'authenticated', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 })
const P1 = 'Audit Pass One 1!'
const P2 = 'Audit Pass Two 2!'
const TOTP_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const SAVED = new URL('./audit_official.json', import.meta.url)

let passed = 0, failed = 0
function check(name, ok, detail = '') {
  if (ok) passed++
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).slice(0, 500) : ''}`) }
}
function b64u(v) { return Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url') }
function signHS(p) {
  const h = b64u({ alg: 'HS256', typ: 'JWT' }), body = b64u(p)
  return `${h}.${body}.${crypto.createHmac('sha256', SECRET).update(`${h}.${body}`).digest('base64url')}`
}
function jwtPayload(tok) {
  try { return JSON.parse(Buffer.from(String(tok).split('.')[1] || '', 'base64url').toString('utf8')) } catch { return {} }
}
function totp(secret, offset = 0) {
  let bits = 0, val = 0
  const out = []
  for (const ch of String(secret).replace(/=+$/, '').toUpperCase()) {
    val = (val << 5) | TOTP_ALPHABET.indexOf(ch)
    bits += 5
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8 }
  }
  const buf = Buffer.alloc(8)
  buf.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / 30) + offset))
  const h = crypto.createHmac('sha1', Buffer.from(out)).update(buf).digest()
  const o = h[h.length - 1] & 15
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0')
}
function sql(query, db = DB) {
  return execFileSync('psql', ['-h', '127.0.0.1', '-p', '5455', '-U', 'supabase_admin', '-d', db, '-tA', '-c', query], {
    env: { ...process.env, PGPASSWORD: 'spec' }, encoding: 'utf8', maxBuffer: 64 << 20
  }).trim()
}

async function makeRunner(base, db) {
  const runId = `${Date.now()}${crypto.randomBytes(3).toString('hex')}`
  const runDigits = runId.replace(/\D/g, '').slice(-7)
  const ids = new Map()
  let seen = new Set()
  if (sql("select coalesce(to_regclass('auth.audit_log_entries')::text, '')", db) !== '') {
    seen = new Set(sql('select id::text from auth.audit_log_entries', db).split('\n').filter(Boolean))
  }
  const steps = []
  const secrets = new Set([SECRET, P1, P2])
  const label = (name, value) => { if (value) ids.set(String(value), `<${name}>`) }
  const normString = (s) => {
    if (s === '00000000-0000-0000-0000-000000000000') return s
    let out = s.split(runId).join('<RUN>').split(runDigits).join('<RUN>')
    if (ids.has(out)) return ids.get(out)
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(out)) return '<uuid>'
    return out
  }
  const norm = (v) => {
    if (typeof v === 'string') return normString(v)
    if (Array.isArray(v)) return v.map(norm)
    if (v && typeof v === 'object') {
      const out = {}
      for (const k of Object.keys(v).sort()) out[k] = norm(v[k])
      return out
    }
    return v
  }
  async function call(method, p, body, token, extra = {}) {
    const headers = { ...extra }
    let payload
    if (body !== undefined) {
      if (body instanceof URLSearchParams) { headers['content-type'] = 'application/x-www-form-urlencoded'; payload = body.toString() }
      else if (typeof body === 'string') { headers['content-type'] = 'application/json'; payload = body }
      else { headers['content-type'] = 'application/json'; payload = JSON.stringify(body) }
    }
    if (token) headers.authorization = `Bearer ${token}`
    const r = await fetch(base + p, { method, headers, body: payload, redirect: 'manual' })
    const text = await r.text()
    let parsed
    try { parsed = JSON.parse(text) } catch { parsed = text }
    return { status: r.status, body: parsed, text, headers: r.headers, location: r.headers.get('location') || '' }
  }
  async function step(name, fn) {
    const r = await fn()
    const lines = sql("select id::text || E'\\t' || payload::text || E'\\t' || coalesce(ip_address,'') || E'\\t' || coalesce(instance_id::text,'') from auth.audit_log_entries order by created_at asc, id asc", db)
      .split('\n').filter(Boolean)
    const rows = []
    for (const line of lines) {
      const parts = line.split('\t')
      const id = parts[0]
      if (seen.has(id)) continue
      seen.add(id)
      const payload = JSON.parse(parts.slice(1, -2).join('\t'))
      rows.push({ payload: norm(payload), ip_address: parts[parts.length - 2], instance_id: parts[parts.length - 1] })
    }
    steps.push({ step: name, rows })
    return r
  }
  const secret = (...values) => { for (const v of values) if (typeof v === 'string' && v.length >= 6) secrets.add(v) }
  const userId = (email) => sql(`select id::text from auth.users where email = '${email.replaceAll("'", "''")}'`, db)
  return { base, db, runId, runDigits, label, call, step, steps, secrets, secret, userId, norm }
}

async function runScenario(R) {
  const { call, step, label, runId, runDigits, secret } = R
  const email = (tag) => `audit_${tag}_${runId}@example.com`
  const svc = SVC
  const uSignup = email('signup')
  const uRefresh = email('refresh')
  const uOtpNew = email('otpnew')
  const uConf = email('conf')
  const uMagic = email('magic')
  const uEc = email('ec')
  const uEcNew = email('ecnew')
  const uInv = email('invite')
  const uMfa = email('mfa')
  const uOauth = email('oauth')
  const phone = `+1555${runDigits}`

  const su = await step('signup', async () => {
    const r = await call('POST', '/signup', { email: uSignup, password: P1, data: { full_name: 'Audit Person' } })
    label('USER_SIGNUP', r.body?.user?.id)
    secret(r.body?.access_token, r.body?.refresh_token)
    return r
  })
  check('scenario signup 200', su.status === 200, JSON.stringify(su.body).slice(0, 200))

  const repeat = await step('signup repeated', () => call('POST', '/signup', { email: uSignup, password: P1 }))
  check('scenario repeated signup 422', repeat.status === 422, repeat.status)

  const login1 = await step('login password', async () => {
    const r = await call('POST', '/token?grant_type=password', { email: uSignup, password: P1 })
    secret(r.body?.access_token, r.body?.refresh_token)
    return r
  })
  check('scenario login 200', login1.status === 200, JSON.stringify(login1.body).slice(0, 200))
  const accessLogin = login1.body?.access_token

  await step('user modified data', () => call('PUT', '/user', { data: { note: 'changed' } }, accessLogin))

  const pwChange = await step('user updated password', () => call('PUT', '/user', { password: P2 }, accessLogin))
  secret(P2)
  check('scenario password update 200', pwChange.status === 200, pwChange.status)

  const login2 = await step('login new password', async () => {
    const r = await call('POST', '/token?grant_type=password', { email: uSignup, password: P2 })
    secret(r.body?.access_token, r.body?.refresh_token)
    return r
  })
  check('scenario login after password change 200', login2.status === 200, JSON.stringify(login2.body).slice(0, 160))

  await step('logout', () => call('POST', '/logout?scope=local', {}, login2.body?.access_token))

  await step('reauthenticate', () => call('GET', '/reauthenticate', undefined, accessLogin))

  await step('recover', () => call('POST', '/recover', { email: uSignup }))

  const refreshStart = await step('refresh signup', async () => {
    const r = await call('POST', '/signup', { email: uRefresh, password: P1 })
    label('USER_REFRESH', r.body?.user?.id)
    secret(r.body?.access_token, r.body?.refresh_token)
    return r
  })
  const ref0 = refreshStart.body?.refresh_token
  const refresh1 = await step('refresh rotate', async () => {
    const r = await call('POST', '/token?grant_type=refresh_token', { refresh_token: ref0 })
    secret(r.body?.access_token, r.body?.refresh_token)
    return r
  })
  check('scenario refresh rotate 200', refresh1.status === 200, JSON.stringify(refresh1.body).slice(0, 160))
  await step('refresh immediate reuse', async () => {
    const r = await call('POST', '/token?grant_type=refresh_token', { refresh_token: ref0 })
    secret(r.body?.access_token, r.body?.refresh_token)
    return r
  })

  await step('otp new user', async () => {
    const r = await call('POST', '/otp', { email: uOtpNew })
    label('USER_OTPNEW', R.userId(uOtpNew))
    return r
  })

  const conf = await step('admin create unconfirmed', async () => {
    const r = await call('POST', '/admin/users', { email: uConf, password: P1, email_confirm: false }, svc)
    label('USER_CONF', r.body?.id)
    return r
  })
  check('scenario admin create 200', conf.status === 200, JSON.stringify(conf.body).slice(0, 160))
  await step('resend confirmation', () => call('POST', '/resend', { type: 'signup', email: uConf }))
  await step('admin update user', () => call('PUT', `/admin/users/${conf.body?.id}`, { user_metadata: { x: 1 } }, svc))
  await step('admin delete user', () => call('DELETE', `/admin/users/${conf.body?.id}`, undefined, svc))

  const phoneUser = await step('admin create phone', async () => {
    const r = await call('POST', '/admin/users', { phone, password: P1, phone_confirm: true }, svc)
    label('USER_PHONE', r.body?.id)
    return r
  })
  check('scenario admin create phone 200', phoneUser.status === 200, JSON.stringify(phoneUser.body).slice(0, 160))
  await step('admin delete phone user', () => call('DELETE', `/admin/users/${phoneUser.body?.id}`, undefined, svc))

  const magic = await step('magic signup', async () => {
    const r = await call('POST', '/signup', { email: uMagic, password: P1, data: { full_name: 'Magic Person' } })
    label('USER_MAGIC', r.body?.user?.id)
    secret(r.body?.access_token, r.body?.refresh_token)
    return r
  })
  const magicLink = await step('generate magic link', async () => {
    const r = await call('POST', '/admin/generate_link', { type: 'magiclink', email: uMagic }, svc)
    secret(r.body?.hashed_token, r.body?.email_otp)
    return r
  })
  const magicHash = magicLink.body?.hashed_token || ''
  await step('verify magic link', () => call('GET', `/verify?token=${encodeURIComponent(magicHash)}&type=magiclink`))

  const ec = await step('email change signup', async () => {
    const r = await call('POST', '/signup', { email: uEc, password: P1 })
    label('USER_EC', r.body?.user?.id)
    secret(r.body?.access_token, r.body?.refresh_token)
    return r
  })
  const ecLink = await step('generate email change', async () => {
    const r = await call('POST', '/admin/generate_link', { type: 'email_change_current', email: uEc, new_email: uEcNew }, svc)
    secret(r.body?.hashed_token, r.body?.email_otp)
    return r
  })
  check('scenario email change link 200', ecLink.status === 200, JSON.stringify(ecLink.body).slice(0, 160))
  await step('verify email change', () => call('POST', '/verify', { type: 'email_change', email: uEc, token: ecLink.body?.email_otp }))

  const inv = await step('generate invite', async () => {
    const r = await call('POST', '/admin/generate_link', { type: 'invite', email: uInv, data: { full_name: 'Invite Person' } }, svc)
    label('USER_INV', r.body?.id)
    secret(r.body?.hashed_token, r.body?.email_otp)
    return r
  })
  check('scenario invite link 200', inv.status === 200, JSON.stringify(inv.body).slice(0, 160))
  await step('verify invite', () => call('GET', `/verify?token=${encodeURIComponent(inv.body?.hashed_token || '')}&type=invite`))

  const mfaSignup = await step('mfa signup', async () => {
    const r = await call('POST', '/signup', { email: uMfa, password: P1, data: { full_name: 'Mfa Person' } })
    label('USER_MFA', r.body?.user?.id)
    secret(r.body?.access_token, r.body?.refresh_token)
    return r
  })
  const mfaToken = mfaSignup.body?.access_token
  const enr1 = await step('mfa enroll first', async () => {
    const r = await call('POST', '/factors', { factor_type: 'totp', friendly_name: 'First' }, mfaToken)
    label('FACTOR1', r.body?.id)
    secret(r.body?.totp?.secret)
    return r
  })
  check('scenario mfa enroll 200', enr1.status === 200, JSON.stringify(enr1.body).slice(0, 160))
  const factor1 = enr1.body?.id
  const secret1 = enr1.body?.totp?.secret || ''
  const challenge1 = await step('mfa challenge', async () => {
    const r = await call('POST', `/factors/${factor1}/challenge`, {}, mfaToken)
    label('CHALLENGE1', r.body?.id)
    return r
  })
  check('scenario mfa challenge 200', challenge1.status === 200, JSON.stringify(challenge1.body).slice(0, 160))
  const verified1 = await step('mfa verify', async () => {
    const r = await call('POST', `/factors/${factor1}/verify`, { challenge_id: challenge1.body?.id, code: totp(secret1) }, mfaToken)
    const sid = jwtPayload(r.body?.access_token).session_id
    label('SESSION_MFA', sid)
    secret(r.body?.access_token, r.body?.refresh_token)
    return r
  })
  check('scenario mfa verify 200', verified1.status === 200, JSON.stringify(verified1.body).slice(0, 160))
  const mfaAal2 = verified1.body?.access_token
  await step('mfa admin update factor', () => call('PUT', `/admin/users/${mfaSignup.body?.user?.id}/factors/${factor1}`, { friendly_name: 'Renamed' }, svc))
  const enr2 = await step('mfa enroll second', async () => {
    const r = await call('POST', '/factors', { factor_type: 'totp', friendly_name: 'Second' }, mfaAal2)
    label('FACTOR2', r.body?.id)
    secret(r.body?.totp?.secret)
    return r
  })
  const factor2 = enr2.body?.id
  await step('mfa user delete unverified factor', () => call('DELETE', `/factors/${factor2}`, undefined, mfaAal2))
  await step('mfa admin delete verified factor', () => call('DELETE', `/admin/users/${mfaSignup.body?.user?.id}/factors/${factor1}`, undefined, svc))

  const reg = await step('oauth register client', async () => {
    const r = await call('POST', '/oauth/clients/register', { client_name: 'Audit App', redirect_uris: [REDIR], client_type: 'confidential' })
    label('OAUTH_CLIENT', r.body?.client_id)
    secret(r.body?.client_secret)
    return r
  })
  check('scenario oauth register 201', reg.status === 201, JSON.stringify(reg.body).slice(0, 160))
  const clientId = reg.body?.client_id
  const clientSecret = reg.body?.client_secret || ''
  const oauthSignup = await step('oauth user signup', async () => {
    const r = await call('POST', '/signup', { email: uOauth, password: P1, data: { full_name: 'OAuth Person' } })
    label('USER_OAUTH', r.body?.user?.id)
    secret(r.body?.access_token, r.body?.refresh_token)
    return r
  })
  const oauthToken = oauthSignup.body?.access_token
  const verifier = 'A'.repeat(43)
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  const authz = await step('oauth authorize', () => call('GET', `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(REDIR)}&code_challenge=${challenge}&code_challenge_method=S256&scope=email&state=st1`))
  const authorizationId = new URL(authz.location || 'http://x').searchParams.get('authorization_id') || ''
  check('scenario oauth authorize 302', authz.status === 302 && authorizationId !== '', authz.location.slice(0, 120))
  await step('oauth details', () => call('GET', `/oauth/authorizations/${authorizationId}`, undefined, oauthToken))
  const consent = await step('oauth consent', () => call('POST', `/oauth/authorizations/${authorizationId}/consent`, { action: 'approve' }, oauthToken))
  const code = consent.body?.redirect_url ? new URL(consent.body.redirect_url).searchParams.get('code') || '' : ''
  check('scenario oauth consent code', consent.status === 200 && code !== '', JSON.stringify(consent.body).slice(0, 120))
  secret(code)
  const basic = { Authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64') }
  const tokenExchange = await step('oauth token exchange', async () => {
    const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIR, code_verifier: verifier })
    const r = await call('POST', '/oauth/token', form, undefined, basic)
    secret(r.body?.access_token, r.body?.refresh_token)
    return r
  })
  check('scenario oauth token exchange 200', tokenExchange.status === 200, JSON.stringify(tokenExchange.body).slice(0, 160))
  const oauthRefresh = tokenExchange.body?.refresh_token || ''
  await step('oauth refresh', async () => {
    const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: oauthRefresh })
    const r = await call('POST', '/oauth/token', form, undefined, basic)
    secret(r.body?.access_token, r.body?.refresh_token)
    return r
  })
  await step('oauth revoke grant', () => call('DELETE', `/user/oauth/grants?client_id=${encodeURIComponent(clientId)}`, undefined, oauthToken))
  return { secrets: [...R.secrets] }
}

function sortedJson(v) {
  if (Array.isArray(v)) return v.map(sortedJson)
  if (v && typeof v === 'object') {
    const out = {}
    for (const k of Object.keys(v).sort()) out[k] = sortedJson(v[k])
    return out
  }
  return v
}
function rowsEqual(a, b) { return JSON.stringify(sortedJson(a)) === JSON.stringify(sortedJson(b)) }

async function saveOfficial() {
  const R = await makeRunner(OFFICIAL, OFFICIAL_DB)
  await runScenario(R)
  const data = { source: 'official auth v2.200.0', steps: R.steps }
  fs.writeFileSync(SAVED, JSON.stringify(data, null, 2) + '\n')
  console.log(`saved ${R.steps.length} steps, ${R.steps.reduce((n, s) => n + s.rows.length, 0)} rows to tests/audit_official.json`)
}

async function startServer(bin, port, extra = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `bb-audit-${port}-`))
  const log = path.join(work, 'server.log')
  const fd = fs.openSync(log, 'w')
  const env = {
    ...process.env,
    POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '5455', POSTGRES_DB: DB, POSTGRES_PASSWORD: 'spec', POSTGRES_USER: 'postgres',
    JWT_SECRET: SECRET, BLOODBASE_PORT: String(port), BLOODBASE_WORKERS: '4', BLOODBASE_SETUP: 'true',
    BLOODBASE_SUPERVISE: 'false', BLOODBASE_REQUIRE_APIKEY: 'false', BLOODBASE_STORAGE_DIR: path.join(work, 'storage'),
    BLOODBASE_QUEUES: 'false', BLOODBASE_CRON: 'false', BLOODBASE_WEBHOOKS: 'false',
    PGRST_DB_SCHEMAS: '', PGRST_DB_PRE_REQUEST: '', PGRST_DB_TX_END: '',
    ENABLE_ANONYMOUS_USERS: 'true', RATE_LIMIT_HEADER: 'X-Real-IP',
    GOTRUE_OAUTH_SERVER_ENABLED: 'true', GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION: 'true',
    SITE_URL: SITE, SUPABASE_PUBLIC_URL: `http://127.0.0.1:${port}`,
    ...extra
  }
  const proc = spawn(bin, [], { env, stdio: ['ignore', fd, fd] })
  for (let i = 0; i < 150; i++) {
    if (proc.exitCode !== null) break
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return { proc, work, log, base: `http://127.0.0.1:${port}/auth/v1`, port } } catch {}
    await new Promise(r => setTimeout(r, 50))
  }
  const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''
  try { proc.kill('SIGKILL') } catch {}
  throw new Error(`server ${port} did not start: ${text.slice(0, 800)}`)
}
async function stopServer(s) {
  if (!s || !s.proc || s.proc.exitCode !== null) return
  const done = new Promise(r => s.proc.once('exit', r))
  s.proc.kill('SIGTERM')
  await Promise.race([done, new Promise(r => setTimeout(r, 2000))])
  if (s.proc.exitCode === null) { try { s.proc.kill('SIGKILL') } catch {} }
  try { fs.rmSync(s.work, { recursive: true, force: true }) } catch {}
}

async function runChecks(bin) {
  const saved = JSON.parse(fs.readFileSync(SAVED, 'utf8'))
  spawnSync('psql', ['-h', '127.0.0.1', '-p', '5455', '-U', 'postgres', '-d', 'postgres', '-c', `drop database if exists ${DB} with (force)`], { env: { ...process.env, PGPASSWORD: 'spec' } })
  const mk = spawnSync('psql', ['-h', '127.0.0.1', '-p', '5455', '-U', 'postgres', '-d', 'postgres', '-c', `create database ${DB}`], { env: { ...process.env, PGPASSWORD: 'spec' }, encoding: 'utf8' })
  if (mk.status !== 0) throw new Error('cannot create database audit_w: ' + mk.stderr)
  const main = await startServer(bin, 8761)
  let offServer
  let hookServer
  let hookSrv
  try {
    const R = await makeRunner(main.base, DB)
    await runScenario(R)
    const actual = R.steps
    let compared = 0, mismatched = 0
    for (let i = 0; i < Math.max(actual.length, saved.steps.length); i++) {
      const a = actual[i], b = saved.steps[i]
      if (!a || !b) { check(`saved step ${i} exists`, false, `${a?.step} vs ${b?.step}`); continue }
      compared++
      // The official server records a container address for some events; this program uses
      // only the trusted rate-limit header (empty when absent), so ip_address is checked apart.
      const strip = rows => rows.map(r => ({ payload: r.payload, instance_id: r.instance_id }))
      const oursIpEmpty = a.rows.every(r => r.ip_address === '')
      if (a.step === b.step && rowsEqual(strip(a.rows), strip(b.rows)) && oursIpEmpty) passed++
      else {
        mismatched++; failed++
        console.log(`FAIL audit parity step ${a.step} (saved ${b.step})`)
        console.log('  official:', JSON.stringify(b.rows).slice(0, 900))
        console.log('  ours    :', JSON.stringify(a.rows).slice(0, 900))
      }
    }
    console.log(`audit parity: ${compared - mismatched}/${compared} steps matched field by field`)

    // No secret, token, code, password or key value appears in any entry.
    const allText = sql("select coalesce(string_agg(payload::text || ' ' || coalesce(ip_address,''), E'\\n'), '') from auth.audit_log_entries", DB)
    const usedSecrets = [...new Set([...R.secrets, P1, P2, SECRET])]
    const leaked = usedSecrets.filter(s => allText.includes(s))
    check('no password, token, code or secret appears in audit entries', leaked.length === 0, leaked.slice(0, 5).join(', '))

    // User metadata is data in JSON, never SQL text.
    const hostileEmail = `audit_hostile_${R.runId}@example.com`
    const hostileName = `Bob "x" '; drop table auth.audit_log_entries; -- <script>alert(1)</script>`
    const hostileSignup = await R.call('POST', '/signup', { email: hostileEmail, password: P1, data: { full_name: hostileName } })
    const hostilePayload = sql(`select payload::text from auth.audit_log_entries where payload->>'action'='user_signedup' and payload->>'actor_username'='${hostileEmail}' limit 1`, DB)
    let hostileParsed = null
    try { hostileParsed = JSON.parse(hostilePayload) } catch {}
    check('hostile user metadata stays JSON data and the audit table survives', hostileSignup.status === 200 && hostileParsed?.actor_name === hostileName && sql("select to_regclass('auth.audit_log_entries')::text", DB) === 'audit_log_entries', hostilePayload.slice(0, 300))

    // Unlinking a second identity writes identity_unlinked inside the transaction.
    const idEmail = `audit_unlink_${R.runId}@example.com`
    const idSignup = await R.call('POST', '/signup', { email: idEmail, password: P1 })
    const idUser = idSignup.body?.user?.id
    const idToken = idSignup.body?.access_token
    const secondIdentity = sql(`with x as (insert into auth.identities (provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at) values ('audit-sub-${R.runId}', '${idUser}', '{"sub":"audit-sub"}'::jsonb, 'google', now(), now(), now()) returning id) select id::text from x`, DB)
    const unlink = await R.call('DELETE', `/user/identities/${secondIdentity}`, undefined, idToken)
    const unlinkRow = sql(`select payload::text from auth.audit_log_entries where payload->>'action'='identity_unlinked' and payload->>'actor_id'='${idUser}' limit 1`, DB)
    let unlinkParsed = null
    try { unlinkParsed = JSON.parse(unlinkRow) } catch {}
    check('identity unlink writes identity_unlinked with provider', unlink.status === 200 && unlinkParsed?.log_type === 'user' && unlinkParsed?.traits?.provider === 'google', unlinkRow.slice(0, 300))

    // 20 parallel sign-ins leave exactly 20 login entries.
    const pEmail = `audit_parallel_${R.runId}@example.com`
    const su = await R.call('POST', '/signup', { email: pEmail, password: P1 })
    const before = Number(sql(`select count(*) from auth.audit_log_entries where payload->>'action'='login' and payload->>'actor_username'='${pEmail}'`, DB))
    const results = await Promise.all(Array.from({ length: 20 }, () => R.call('POST', '/token?grant_type=password', { email: pEmail, password: P1 })))
    const after = Number(sql(`select count(*) from auth.audit_log_entries where payload->>'action'='login' and payload->>'actor_username'='${pEmail}'`, DB))
    check('20 parallel sign-ins give 20 login entries', su.status === 200 && results.every(r => r.status === 200) && after - before === 20, `${results.map(r => r.status).join(',')} delta=${after - before}`)

    // Client address: trusted header only, last entry, never X-Forwarded-For by itself.
    const ipEmail = `audit_ip_${R.runId}@example.com`
    await R.call('POST', '/signup', { email: ipEmail, password: P1 })
    const trusted = await R.call('POST', '/token?grant_type=password', { email: ipEmail, password: P1 }, undefined, { 'X-Real-IP': '198.51.100.1, 203.0.113.9' })
    check('trusted address login works', trusted.status === 200, trusted.status)
    const ipRow = sql(`select ip_address from auth.audit_log_entries where payload->>'action'='login' and payload->>'actor_username'='${ipEmail}' order by created_at desc limit 1`, DB)
    check('ip_address uses the trusted header last address', ipRow === '203.0.113.9', ipRow)
    const untrusted = await R.call('POST', '/token?grant_type=password', { email: ipEmail, password: P1 }, undefined, { 'X-Forwarded-For': '192.0.2.77' })
    check('untrusted address login works', untrusted.status === 200, untrusted.status)
    const ipRows = sql(`select '[' || coalesce(ip_address,'') || ']' from auth.audit_log_entries where payload->>'action'='login' and payload->>'actor_username'='${ipEmail}' order by created_at desc limit 2`, DB).split('\n')
    check('X-Forwarded-For alone is ignored', ipRows[0] === '[]' && ipRows[1] === '[203.0.113.9]', JSON.stringify(ipRows))

    // Grants: anon and authenticated cannot read or write the audit table.
    const privs = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'].flatMap(p => ['anon', 'authenticated'].map(role => `${role}:${p}`))
    const badPriv = privs.filter(x => {
      const [role, p] = x.split(':')
      return sql(`select has_table_privilege('${role}', 'auth.audit_log_entries', '${p}')`, DB) === 't'
    })
    check('anon and authenticated have no privileges on auth.audit_log_entries', badPriv.length === 0, badPriv.join(','))
    check('supabase_auth_admin may insert audit rows', sql("select has_table_privilege('supabase_auth_admin', 'auth.audit_log_entries', 'INSERT')", DB) === 't')

    // GOTRUE_AUDIT_LOG_DISABLE_POSTGRES=true turns writes off.
    offServer = await startServer(bin, 8762, { GOTRUE_AUDIT_LOG_DISABLE_POSTGRES: 'true' })
    const offEmail = `audit_off_${R.runId}@example.com`
    const offCall = async (method, p, body, token, extra = {}) => {
      const headers = { ...extra }
      if (body !== undefined) headers['content-type'] = 'application/json'
      if (token) headers.authorization = 'Bearer ' + token
      const r = await fetch(offServer.base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' })
      const text = await r.text()
      let parsed; try { parsed = JSON.parse(text) } catch { parsed = text }
      return { status: r.status, body: parsed }
    }
    const beforeOff = Number(sql('select count(*) from auth.audit_log_entries', DB))
    const offSu = await offCall('POST', '/signup', { email: offEmail, password: P1 })
    const offLi = await offCall('POST', '/token?grant_type=password', { email: offEmail, password: P1 })
    await offCall('POST', '/logout', {}, offLi.body?.access_token)
    const afterOff = Number(sql('select count(*) from auth.audit_log_entries', DB))
    check('GOTRUE_AUDIT_LOG_DISABLE_POSTGRES=true writes no entries', offSu.status === 200 && offLi.status === 200 && afterOff === beforeOff, `${beforeOff} -> ${afterOff}`)

    // A retried transaction (HTTP custom access token hook pauses it) leaves one entry, and a
    // transaction rolled back by a failed hook leaves none.
    hookServer = http.createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        if (raw.includes('txrollback')) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end('{"error":"forced rollback"}')
          return
        }
        let event = {}
        try { event = JSON.parse(raw) } catch {}
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ claims: event.claims || {} }))
      })
    })
    await new Promise(r => hookServer.listen(8764, '127.0.0.1', r))
    const hookSecret = 'v1,whsec_' + Buffer.from('audit-hook-secret-0000000000000000').toString('base64')
    hookSrv = await startServer(bin, 8763, {
      GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: 'true',
      GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI: 'http://127.0.0.1:8764/hook',
      GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_SECRETS: hookSecret
    })
    const hfetch = async (method, p, body, token) => {
      const headers = {}
      if (body !== undefined) headers['content-type'] = 'application/json'
      if (token) headers.authorization = 'Bearer ' + token
      const r = await fetch(hookSrv.base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' })
      const text = await r.text()
      let parsed; try { parsed = JSON.parse(text) } catch { parsed = text }
      return { status: r.status, body: parsed, location: r.headers.get('location') || '' }
    }
    const txUser = async (tag) => {
      const email = `audit_${tag}_${R.runId}@example.com`
      const created = await hfetch('POST', '/admin/users', { email, password: P1, email_confirm: false }, SVC)
      const link = await hfetch('POST', '/admin/generate_link', { type: 'magiclink', email }, SVC)
      return { email, id: created.body?.id, hash: link.body?.hashed_token || '' }
    }
    const retryUser = await txUser('txretry')
    const retryVerify = await hfetch('GET', `/verify?token=${encodeURIComponent(retryUser.hash)}&type=magiclink`)
    const retryLogins = Number(sql(`select count(*) from auth.audit_log_entries where payload->>'action'='login' and payload->>'actor_username'='${retryUser.email}'`, DB))
    check('retried transaction writes one login entry, not two', retryVerify.status === 303 && retryVerify.location.includes('access_token=') && retryLogins === 1, `${retryVerify.status} logins=${retryLogins}`)
    const rollbackUser = await txUser('txrollback')
    await hfetch('GET', `/verify?token=${encodeURIComponent(rollbackUser.hash)}&type=magiclink`)
    const rollbackLogins = Number(sql(`select count(*) from auth.audit_log_entries where payload->>'action'='login' and payload->>'actor_username'='${rollbackUser.email}'`, DB))
    const rollbackConfirmed = sql(`select coalesce(email_confirmed_at::text,'') from auth.users where id='${rollbackUser.id}'`, DB)
    check('rolled back transaction leaves no login entry', rollbackLogins === 0 && rollbackConfirmed === '', `logins=${rollbackLogins} confirmed=${rollbackConfirmed}`)
  } finally {
    await stopServer(main)
    await stopServer(offServer)
    await stopServer(hookSrv)
    if (hookServer) try { hookServer.close() } catch {}
  }
}

if (process.argv.includes('--save-official')) {
  await saveOfficial()
} else {
  const bin = path.resolve(process.argv[2] || '')
  if (!process.argv[2] || !fs.existsSync(bin)) {
    console.log('usage: node tests/audit_log.mjs <program>')
    process.exit(2)
  }
  try {
    await runChecks(bin)
  } catch (e) {
    console.log('FAIL audit test crashed:', e.stack || e.message)
    failed++
  }
  console.log(`audit log: ${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}
