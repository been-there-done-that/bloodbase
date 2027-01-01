// CAPTCHA protection for sign-in and sign-up, against a local siteverify stand-in.
// Starts its own stand-in on 8601 and Bloodbase on 8600 (POSTGRES_DB=captcha_w).
// Build once: blood build -o /tmp/bloodbase-8600
// Run: node tests/captcha.mjs
// Needs @supabase/supabase-js in /tmp/bb-jsref (as tests/js_reference does).
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { createClient } from './js_reference/deps.mjs'

const PORT = 8600
const STANDIN_PORT = 8601
const BASE = `http://127.0.0.1:${PORT}/auth/v1`
const HEALTH = `http://127.0.0.1:${PORT}/health`
const DB = process.env.POSTGRES_DB || 'captcha_w'
const SECRET = 'reallyreallyreallyreallyverysafe'
const CAPTCHA_SECRET = 'test-captcha-secret'
const PUB_KEY = 'sb_publishable_abcdefghijklmnopqrstuvwx'
const SVC_KEY = 'sb_secret_abcdefghijklmnopqrstuvwx'
const BIN = process.env.AUTH_BIN || '/tmp/bloodbase-8600'

let passed = 0, failed = 0
const check = (name, ok, detail = '') => {
  if (ok) passed++
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).slice(0, 400) : ''}`) }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const nowS = () => Math.floor(Date.now() / 1000)
const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url')
const hs = payload => {
  const i = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`
  return `${i}.${crypto.createHmac('sha256', SECRET).update(i).digest('base64url')}`
}
const svc = hs({ role: 'service_role', aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 })
const userJwt = hs({ role: 'authenticated', aud: 'authenticated', sub: '00000000-0000-0000-0000-000000000001', iat: nowS(), exp: nowS() + 3600 })
const runTag = Date.now().toString(36)
let tag = 0
const email = label => `captcha.${runTag}.${label.replace(/[^a-z0-9]/gi, '')}.${++tag}@example.com`
const token = label => `ok-${runTag}-${label}-${++tag}`

let addrSeq = 0
async function call(method, p, body, extra = {}, ms = 20000) {
  const headers = {
    'X-Forwarded-For': `10.9.${Math.floor(addrSeq / 250)}.${++addrSeq % 250 + 1}`,
    ...extra
  }
  if (body !== undefined) headers['content-type'] = 'application/json'
  try {
    const r = await fetch(BASE + p, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual', signal: AbortSignal.timeout(ms)
    })
    const text = await r.text()
    let json
    try { json = JSON.parse(text) } catch { json = null }
    return { status: r.status, json, text }
  } catch (e) { return { status: 0, json: null, text: String(e) } }
}

const captchaBody = (cap, fields = {}) => {
  const body = { ...fields }
  if (cap !== undefined) body.gotrue_meta_security = { captcha_token: cap }
  return body
}

// --- local stand-in for POST /siteverify ----------------------------------
const standin = {
  mode: 'normal',
  delayMs: 0,
  seen: [],
  used: new Set(),
  openSockets: new Set(),
  timers: new Set()
}

function standinAnswer(req, res, rec) {
  const mode = standin.mode
  const send = (status, body, headers = {}) => {
    try { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(body) } catch {}
  }
  if (mode === 'never') return
  if (mode === 'close') { req.socket.destroy(); return }
  const go = () => {
    if (mode === 'huge') return send(200, '{"success":true,"pad":"' + 'X'.repeat(200_000) + '"}')
    if (mode === 'malformed') return send(200, 'PROVIDER_LEAK_MARKER{not json')
    if (mode === 'status500') return send(500, 'PROVIDER_LEAK_MARKER upstream error')
    if (mode === 'redirect') return send(302, '', { location: 'http://127.0.0.1:8609/elsewhere' })
    if (mode === 'no_success') return send(200, '{}')
    if (mode === 'bad_codes') return send(200, '{"success":false,"error-codes":"nope"}')
    if (mode !== 'normal') return send(200, '{"success":true}')
    const value = rec.response || ''
    if (standin.used.has(value)) {
      return send(200, JSON.stringify({ success: false, 'error-codes': ['timeout-or-duplicate'] }))
    }
    if (value.startsWith('bad-')) {
      return send(200, JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }))
    }
    if (value.startsWith('refused-')) {
      return send(200, JSON.stringify({ success: false, 'error-codes': ['invalid-input-response', 'bad-request'] }))
    }
    standin.used.add(value)
    send(200, JSON.stringify({ success: true, 'error-codes': [] }))
  }
  if (mode === 'slow') {
    const t = setTimeout(go, standin.delayMs)
    standin.timers.add(t)
    res.on('close', () => { clearTimeout(t); standin.timers.delete(t) })
  } else go()
}

const proxy = http.createServer((req, res) => {
  req.socket.setMaxListeners(0)
  standin.openSockets.add(req.socket)
  req.socket.once('close', () => standin.openSockets.delete(req.socket))
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    const params = new URLSearchParams(raw)
    const rec = {
      method: req.method, url: req.url, raw,
      secret: params.get('secret'), response: params.get('response'),
      remoteip: params.get('remoteip'), contentType: req.headers['content-type']
    }
    standin.seen.push(rec)
    standinAnswer(req, res, rec)
  })
})

// --- server under test ---------------------------------------------------
let server = null, serverErr = ''
async function portBusy(p = PORT) {
  try { await fetch(`http://127.0.0.1:${p}/health`, { signal: AbortSignal.timeout(300) }); return true }
  catch { return false }
}
function baseEnv(extra = {}) {
  return {
    PATH: process.env.PATH, HOME: process.env.HOME,
    POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '5455', POSTGRES_DB: DB, POSTGRES_PASSWORD: 'spec',
    JWT_SECRET: SECRET,
    BLOODBASE_PORT: String(PORT), BLOODBASE_WORKERS: '32',
    BLOODBASE_SUPERVISE: 'false', BLOODBASE_REQUIRE_APIKEY: 'false', BLOODBASE_SETUP: 'false',
    ENABLE_ANONYMOUS_USERS: 'true',
    SITE_URL: 'http://localhost:3000', SUPABASE_PUBLIC_URL: `http://127.0.0.1:${PORT}`,
    SUPABASE_PUBLISHABLE_KEY: PUB_KEY, SUPABASE_SECRET_KEY: SVC_KEY,
    RATE_LIMIT_HEADER: 'X-Forwarded-For',
    GOTRUE_SAML_ENABLED: 'true', GOTRUE_SAML_EXTERNAL_URL: `http://127.0.0.1:${PORT}/auth/v1`,
    GOTRUE_PASSKEY_ENABLED: 'true', GOTRUE_WEBAUTHN_RP_ID: 'localhost',
    GOTRUE_WEBAUTHN_RP_DISPLAY_NAME: 'Bloodbase Test',
    GOTRUE_WEBAUTHN_RP_ORIGINS: 'http://localhost:3000',
    ...extra
  }
}
const captchaEnv = extra => baseEnv({
  GOTRUE_SECURITY_CAPTCHA_ENABLED: 'true',
  GOTRUE_SECURITY_CAPTCHA_PROVIDER: 'hcaptcha',
  GOTRUE_SECURITY_CAPTCHA_SECRET: CAPTCHA_SECRET,
  GOTRUE_SECURITY_CAPTCHA_TIMEOUT: '2s',
  BLOODBASE_CAPTCHA_VERIFY_URL: `http://127.0.0.1:${STANDIN_PORT}/siteverify`,
  ...extra
})
async function start(extra = {}) {
  if (await portBusy()) throw new Error(`port ${PORT} is in use`)
  serverErr = ''
  server = spawn(BIN, [], { env: extra.env ?? captchaEnv(extra ?? {}), stdio: ['ignore', 'pipe', 'pipe'] })
  server.stderr.on('data', d => { serverErr += d })
  server.stdout.on('data', d => { serverErr += d })
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) break
    if (await portBusy()) return true
    await sleep(100)
  }
  throw new Error(`server did not start: ${serverErr}`)
}
async function stop() {
  if (!server) return
  const s = server; server = null
  if (s.exitCode === null) {
    s.kill('SIGTERM')
    await new Promise(r => { const t = setTimeout(() => { s.kill('SIGKILL'); r() }, 3000); s.once('exit', () => { clearTimeout(t); r() }) })
  }
  for (const t of standin.timers) clearTimeout(t)
  standin.timers.clear()
  for (const sock of standin.openSockets) sock.destroy()
  standin.openSockets.clear()
}
const restart = async (env = {}) => { await stop(); await start(env) }
process.on('exit', () => { if (server && server.exitCode === null) server.kill('SIGKILL') })

async function refusesToStart(name, env, expected, secret) {
  await stop()
  const s = spawn(BIN, [], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  s.stderr.on('data', d => { out += d })
  s.stdout.on('data', d => { out += d })
  const code = await new Promise(r => { const t = setTimeout(() => { s.kill('SIGKILL'); r(-1) }, 8000); s.once('exit', c => { clearTimeout(t); r(c) }) })
  const first = out.trim().split('\n')[0] ?? ''
  check(name, code === 1 && first.includes(expected) && (!secret || !out.includes(secret)), `${code} ${first}`)
}

const refused = (r, msg) => r.status === 400 && r.json?.error_code === 'captcha_failed' && r.json?.msg === msg
const NO_TOKEN = 'captcha protection: request disallowed (no captcha_token found)'
const UNEXPECTED = r => r.status === 500 && r.json?.error_code === 'unexpected_failure' && typeof r.json?.error_id === 'string'

const ROUTES = [
  { name: 'signup', path: '/signup', body: () => ({ email: email('signup'), password: 'correct horse 1' }) },
  { name: 'anonymous signup', path: '/signup', body: () => ({}) },
  { name: 'token password', path: '/token?grant_type=password', body: () => ({ email: email('token'), password: 'correct horse 1' }) },
  { name: 'otp', path: '/otp', body: () => ({ email: email('otp') }) },
  { name: 'magiclink', path: '/magiclink', body: () => ({ email: email('magiclink') }) },
  { name: 'recover', path: '/recover', body: () => ({ email: email('recover') }) },
  { name: 'resend', path: '/resend', body: () => ({ type: 'signup', email: email('resend') }) },
  { name: 'sso', path: '/sso', body: () => ({ domain: 'example.com' }) },
  { name: 'passkey start', path: '/passkeys/authentication/options', body: () => ({}) }
]

async function main() {
  await new Promise(r => proxy.listen(STANDIN_PORT, '127.0.0.1', r))

  // 1. Configuration refusals: one clear sentence, secret never echoed.
  const noSecret = captchaEnv()
  delete noSecret.GOTRUE_SECURITY_CAPTCHA_SECRET
  await refusesToStart('enabled without a secret refuses to start', noSecret, 'GOTRUE_SECURITY_CAPTCHA_SECRET')
  const leak = 'SUPER-SECRET-MUST-NOT-APPEAR-42'
  await refusesToStart('unknown provider refuses to start',
    captchaEnv({ GOTRUE_SECURITY_CAPTCHA_PROVIDER: 'reCAPTCHA', GOTRUE_SECURITY_CAPTCHA_SECRET: leak }),
    'GOTRUE_SECURITY_CAPTCHA_PROVIDER', leak)
  await refusesToStart('non-loopback plain HTTP verify url refuses to start',
    captchaEnv({ BLOODBASE_CAPTCHA_VERIFY_URL: 'http://example.com/siteverify' }),
    'BLOODBASE_CAPTCHA_VERIFY_URL')
  await refusesToStart('invalid timeout refuses to start',
    captchaEnv({ GOTRUE_SECURITY_CAPTCHA_TIMEOUT: '0s' }),
    'GOTRUE_SECURITY_CAPTCHA_TIMEOUT')

  // 2. Disabled: nothing changes and the provider is never asked.
  await start({ env: baseEnv() })
  const before = standin.seen.length
  for (const route of ROUTES) {
    const r = await call('POST', route.path, route.body())
    check(`disabled ${route.name}`, r.json?.error_code !== 'captcha_failed', `${r.status} ${r.text.slice(0, 160)}`)
  }
  const settings = await call('GET', '/settings')
  check('disabled /settings has no captcha field',
    settings.status === 200 && !/captcha/i.test(settings.text), settings.text.slice(0, 200))
  check('disabled never asks the provider', standin.seen.length === before)

  // 3. Enabled: missing, refused, valid and replayed token on every protected route.
  await restart()
  check('enabled /settings is unchanged',
    (await call('GET', '/settings')).status === 200 && !/captcha/i.test((await call('GET', '/settings')).text))
  for (const route of ROUTES) {
    const seen0 = standin.seen.length
    const missing = await call('POST', route.path, route.body())
    check(`${route.name} without token`, refused(missing, NO_TOKEN), `${missing.status} ${missing.text.slice(0, 200)}`)
    check(`${route.name} without token does not ask provider`, standin.seen.length === seen0)

    const bad = await call('POST', route.path, captchaBody(`bad-${runTag}-${route.name}`, route.body()))
    check(`${route.name} refused token`, refused(bad, 'captcha protection: request disallowed (invalid-input-response)'),
      `${bad.status} ${bad.text.slice(0, 200)}`)

    const good = token(route.name)
    const ok = await call('POST', route.path, captchaBody(good, route.body()))
    check(`${route.name} valid token`, ok.status > 0 && ok.json?.error_code !== 'captcha_failed',
      `${ok.status} ${ok.text.slice(0, 200)}`)

    const twice = await call('POST', route.path, captchaBody(good, route.body()))
    check(`${route.name} token used twice`, refused(twice, 'captcha protection: request disallowed (timeout-or-duplicate)'),
      `${twice.status} ${twice.text.slice(0, 200)}`)
  }
  const multi = await call('POST', '/signup', captchaBody(`refused-${runTag}`, { email: email('multi'), password: 'correct horse 1' }))
  check('multiple provider codes appear in the message',
    refused(multi, 'captcha protection: request disallowed (invalid-input-response, bad-request)'),
    `${multi.status} ${multi.text.slice(0, 200)}`)

  const notCreated = email('not-created')
  const denied = await call('POST', '/signup', { email: notCreated, password: 'correct horse 1' })
  const afterward = await call('POST', '/token?grant_type=password',
    captchaBody(token('after-deny'), { email: notCreated, password: 'correct horse 1' }))
  check('a disallowed signup does not create a user',
    refused(denied, NO_TOKEN) && afterward.json?.error_code === 'invalid_credentials',
    `${denied.status} ${afterward.status} ${afterward.text.slice(0, 160)}`)

  const calls = standin.seen.filter(x => x.secret === CAPTCHA_SECRET)
  check('provider got the configured secret and a form POST',
    calls.length > 0 && calls.length === standin.seen.length &&
    calls.every(x => x.method === 'POST' && x.contentType === 'application/x-www-form-urlencoded' &&
      typeof x.response === 'string' && x.response.length > 0),
    `${calls.length}/${standin.seen.length}`)
  check('provider got remoteip when the client address is known',
    standin.seen.length > 0 && standin.seen.every(x => /^10\.9\./.test(x.remoteip ?? '')),
    standin.seen[0]?.remoteip)
  check('the secret never leaks in server output', !serverErr.includes(CAPTCHA_SECRET), serverErr.slice(0, 200))

  const noAddr = await fetch(BASE + '/signup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(captchaBody(token('no-remoteip'), { email: email('no-remoteip'), password: 'correct horse 1' }))
  })
  const lastCall = standin.seen[standin.seen.length - 1]
  check('remoteip is omitted when the client address is unknown',
    noAddr.status === 200 && lastCall.remoteip === null, `${noAddr.status} ${lastCall.remoteip}`)

  // 4. Routes and callers that need no captcha.
  const sessionEmail = email('session')
  const signup = await call('POST', '/signup', captchaBody(token('session'), { email: sessionEmail, password: 'correct horse 1' }))
  const refreshToken = signup.json?.refresh_token
  check('valid signup returns a session', !!refreshToken, `${signup.status} ${signup.text.slice(0, 200)}`)

  const beforeExempt = standin.seen.length
  const refresh = await call('POST', '/token?grant_type=refresh_token', { refresh_token: refreshToken })
  check('refresh grant needs no token', refresh.status === 200 && !!refresh.json?.access_token, refresh.text.slice(0, 200))
  for (const grant of ['pkce', 'id_token']) {
    const r = await call('POST', `/token?grant_type=${grant}`, { auth_code: 'x' })
    check(`${grant} grant needs no token`, r.json?.error_code !== 'captcha_failed', `${r.status} ${r.text.slice(0, 160)}`)
  }
  const verify = await call('POST', '/verify', {})
  check('verify needs no token', verify.json?.error_code !== 'captcha_failed', `${verify.status} ${verify.text.slice(0, 160)}`)
  const admin = await call('POST', '/admin/users', { email: email('admin') }, { authorization: `Bearer ${svc}` })
  check('admin route with service key needs no token', admin.status === 200 && !!admin.json?.id, `${admin.status} ${admin.text.slice(0, 160)}`)
  const svcSignup = await call('POST', '/signup', { email: email('svc'), password: 'correct horse 1' }, { apikey: SVC_KEY })
  check('service role key needs no token', svcSignup.status === 200 && !!svcSignup.json?.user, `${svcSignup.status} ${svcSignup.text.slice(0, 160)}`)
  const svcBearer = await call('POST', '/signup', { email: email('svc-bearer'), password: 'correct horse 1' }, { authorization: `Bearer ${svc}` })
  check('service role bearer needs no token', svcBearer.status === 200 && !!svcBearer.json?.user, `${svcBearer.status} ${svcBearer.text.slice(0, 160)}`)
  check('exempt calls never ask the provider', standin.seen.length === beforeExempt,
    `${standin.seen.length - beforeExempt} calls`)

  // A real session, or a token that says so, does not replace the captcha.
  const sessionToken = signup.json?.access_token
  for (const [who, bearer] of [['signed-in user', sessionToken], ['token of an unknown user', userJwt]]) {
    for (const [path, body] of [['/signup', { email: email('by-user'), password: 'correct horse 1' }], ['/token?grant_type=password', { email: sessionEmail, password: 'wrong' }], ['/otp', { email: sessionEmail }], ['/recover', { email: sessionEmail }]]) {
      const r = await call('POST', path, body, { authorization: `Bearer ${bearer}` })
      check(`${who} needs a token at ${path}`, r.status === 400 && r.json?.error_code === 'captcha_failed', `${r.status} ${r.text.slice(0, 160)}`)
    }
  }
  // Other spellings of a protected route never reach a password check.
  for (const path of ['/token/?grant_type=password', '//token?grant_type=password', '/./token?grant_type=password', '/%74oken?grant_type=password', '/TOKEN?grant_type=password', '/token?grant_type=%70assword', '/token?grant_type=refresh_token&grant_type=password', '/token?grant_type=password&grant_type=refresh_token', '/token?x=1;grant_type=password']) {
    const r = await call('POST', path, { email: sessionEmail, password: 'correct horse 1' })
    check(`no session without a captcha at ${path}`, !r.json?.access_token, `${r.status} ${r.text.slice(0, 160)}`)
  }

  // 5. Provider unreachable, slow, huge or answering nonsense: fail closed 500.
  for (const mode of ['slow', 'close', 'huge', 'malformed', 'status500', 'redirect', 'no_success', 'bad_codes']) {
    standin.mode = mode
    standin.delayMs = mode === 'slow' ? 2800 : 0
    const r = await call('POST', '/signup', captchaBody(token(`fail-${mode}`), { email: email(`fail-${mode}`), password: 'correct horse 1' }))
    check(`provider ${mode} fails closed`, UNEXPECTED(r), `${r.status} ${r.text.slice(0, 200)}`)
    check(`provider ${mode} leaks no answer details`,
      !/PROVIDER_LEAK_MARKER|8609|test-captcha-secret/.test(r.text), r.text.slice(0, 200))
    standin.mode = 'normal'
    standin.delayMs = 0
  }

  // 6. @supabase/supabase-js passing options.captchaToken.
  const client = createClient(`http://127.0.0.1:${PORT}`, PUB_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
  })
  const jsEmail = email('js')
  const jsPw = 'correct horse 1'
  const noCap = await client.auth.signUp({ email: jsEmail, password: jsPw })
  check('supabase-js signUp without captchaToken', noCap.error?.status === 400 && /captcha protection: request disallowed/.test(noCap.error?.message ?? ''),
    `${noCap.error?.status} ${noCap.error?.message}`)
  const jsSignup = await client.auth.signUp({ email: jsEmail, password: jsPw, options: { captchaToken: token('js-signup') } })
  check('supabase-js signUp with captchaToken', !jsSignup.error && !!jsSignup.data?.user, jsSignup.error?.message)
  const jsSignin = await client.auth.signInWithPassword({ email: jsEmail, password: jsPw, options: { captchaToken: token('js-signin') } })
  check('supabase-js signInWithPassword with captchaToken', !jsSignin.error && !!jsSignin.data?.session, jsSignin.error?.message)
  const jsOtp = await client.auth.signInWithOtp({ email: jsEmail, options: { captchaToken: token('js-otp') } })
  check('supabase-js signInWithOtp with captchaToken', !jsOtp.error, jsOtp.error?.message)
  const jsRecover = await client.auth.resetPasswordForEmail(jsEmail, { captchaToken: token('js-recover') })
  check('supabase-js resetPasswordForEmail with captchaToken', !jsRecover.error, jsRecover.error?.message)

  // 7. 50 requests at once.
  const burst = 50
  const concurrent = await Promise.all(Array.from({ length: burst }, (_, i) =>
    call('POST', '/signup', captchaBody(token(`burst-${i}`), { email: email(`burst-${i}`), password: 'correct horse 1' }))))
  check('50 concurrent valid requests all succeed',
    concurrent.every(r => r.status === 200 && !!r.json?.user),
    `${concurrent.filter(r => r.status === 200).length}/${burst}: ${concurrent.find(r => r.status !== 200)?.text.slice(0, 160)}`)
  check('the server survived the burst', await portBusy())

  // 8. Turnstile provider also asks siteverify.
  const turnSeen = standin.seen.length
  await restart()
  const turn = await call('POST', '/signup', captchaBody(token('turnstile'), { email: email('turnstile'), password: 'correct horse 1' }))
  check('turnstile provider asks siteverify',
    turn.status === 200 && standin.seen.length === turnSeen + 1, `${turn.status} ${turn.text.slice(0, 160)}`)

  // 9. Rate limits come before the captcha check.
  await restart({ GOTRUE_RATE_LIMIT_OTP: '1' })
  const fixedAddr = { 'X-Forwarded-For': '10.77.0.1' }
  const first = await call('POST', '/otp', { email: email('rl') }, fixedAddr)
  const second = await call('POST', '/otp', { email: email('rl') }, fixedAddr)
  check('rate limits run before the captcha check',
    refused(first, NO_TOKEN) && second.status === 429 && second.json?.error_code === 'over_request_rate_limit',
    `${first.status} ${second.status} ${second.text.slice(0, 160)}`)
}

main().catch(e => { check('the test ran to its end', false, e.stack ?? e) })
  .finally(async () => { await stop(); await new Promise(r => proxy.close(r)) })
  .then(() => { console.log(`${passed}/${passed + failed} captcha checks`); process.exit(failed ? 1 : 0) })
