// OAuth 2.1 / OpenID Connect server: security, end-to-end flow, and comparison with the
// running official server at 127.0.0.1:8137. Starts its own Bloodbase servers on 8700-8709.
// Usage: blood build -o /tmp/bloodbase-8700 && node tests/oauth_server.mjs
import crypto from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'

const BIN = process.argv[2] || process.env.OAUTH_BIN || '/tmp/bloodbase-8700'
const PORT = 8700
const U = `http://127.0.0.1:${PORT}`
const AUTH = `${U}/auth/v1`
const OFFICIAL = 'http://127.0.0.1:8137'
const DB = 'oauths_w'
const SECRET = 'reallyreallyreallyreallyverysafe'
const SITE = 'http://localhost:3000'
const REDIR = `${SITE}/callback`
const b64u = x => Buffer.from(x).toString('base64url')
const jb64 = x => b64u(JSON.stringify(x))
const sha = s => b64u(crypto.createHash('sha256').update(s).digest())
const verifier = 'A'.repeat(43)
const challenge = sha(verifier)
const b64Basic = (id, sec) => 'Basic ' + Buffer.from(`${id}:${sec}`).toString('base64')
const now = () => Math.floor(Date.now() / 1000)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const unique = p => `${p}${Date.now()}${crypto.randomBytes(3).toString('hex')}`

function genEC(kid) {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = privateKey.export({ format: 'jwk' })
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, kid, alg: 'ES256', use: 'sig', key_ops: ['sign', 'verify'] }
}
const EC_KEY = genEC('ref-es')

function signHS(payload, secret = SECRET) {
  const h = jb64({ alg: 'HS256', typ: 'JWT' }), p = jb64(payload)
  return `${h}.${p}.${crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')}`
}
const SERVICE_KEY = signHS({ role: 'service_role', iss: 'supabase', iat: now(), exp: now() + 3600 })
const ANON_KEY = signHS({ role: 'anon', iss: 'supabase', iat: now(), exp: now() + 3600 })

let passed = 0, failed = 0
function check(name, cond, detail = '') {
  if (cond) passed++
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).slice(0, 280) : ''}`) }
}
function eq(name, got, want) { check(name, got === want, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`) }

function env(port, extra = {}) {
  return {
    PATH: process.env.PATH, HOME: process.env.HOME,
    POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '5455', POSTGRES_DB: DB, POSTGRES_PASSWORD: 'spec',
    JWT_SECRET: SECRET, BLOODBASE_PORT: String(port),
    BLOODBASE_REQUIRE_APIKEY: 'false', BLOODBASE_SUPERVISE: 'false', BLOODBASE_SETUP: 'false',
    PUBLIC_URL: `http://127.0.0.1:${port}`, SUPABASE_PUBLIC_URL: `http://127.0.0.1:${port}`,
    SITE_URL: SITE, ENABLE_ANONYMOUS_USERS: 'true',
    DASHBOARD_USER: 'owner', DASHBOARD_PASSWORD: 'correct-horse-battery',
    RATE_LIMIT_HEADER: 'X-Forwarded-For',
    GOTRUE_OAUTH_SERVER_ENABLED: 'true',
    GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION: 'true',
    GOTRUE_RATE_LIMIT_TOKEN_REFRESH: '5000',
    GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH: '/oauth/consent',
    GOTRUE_JWT_KEYS: JSON.stringify([EC_KEY]),
    ...extra
  }
}
async function start(port, extra = {}) {
  const srv = spawn(BIN, [], { env: env(port, extra), stdio: ['ignore', 'ignore', 'pipe'] })
  let log = ''
  srv.stderr.on('data', d => { log += d.toString() })
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return { srv, log: () => log } } catch {}
    await sleep(100)
  }
  srv.kill('SIGTERM')
  throw new Error(`server on ${port} did not start: ${log}`)
}
async function stop(s) { if (s && s.srv && !s.srv.killed) { s.srv.kill('SIGTERM'); await sleep(150) } }

async function call(path, opts = {}, base = AUTH) {
  const r = await fetch(base + path, { redirect: 'manual', ...opts })
  const text = await r.text()
  let body
  try { body = JSON.parse(text) } catch { body = text }
  return { status: r.status, body, headers: r.headers, text }
}
const JSON_POST = (body, headers = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
const FORM_POST = (obj, headers = {}) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(obj).toString() })
const bearer = t => ({ Authorization: 'Bearer ' + t })
const admin = { Authorization: 'Bearer ' + SERVICE_KEY }

function sql(q) {
  return execFileSync('psql', ['-t', '-A', 'postgresql://supabase_auth_admin:spec@127.0.0.1:5455/' + DB, '-c', q], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()
}
function sqlP(q) {
  return execFileSync('psql', ['-t', '-A', 'postgresql://postgres:spec@127.0.0.1:5455/' + DB, '-c', q], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()
}
function claimsOf(jwt) {
  return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString())
}
function b64BasicRaw(ident, sec) { return 'Basic ' + Buffer.from(`${ident}:${sec}`).toString('base64') }
function errCode(r) { return typeof r.body === 'object' && r.body ? (r.body.error_code ?? r.body.error ?? '') : '' }
function fields(r) { return typeof r.body === 'object' && r.body && !Array.isArray(r.body) ? Object.keys(r.body).sort().join(',') : '' }

async function signup(prefix = 'u', base = AUTH) {
  const email = unique(prefix) + '@example.com'
  const r = await call('/signup', JSON_POST({ email, password: 'password123456' }), base)
  return { status: r.status, email, token: r.body.access_token, refresh: r.body.refresh_token, user_id: r.body.user?.id }
}
async function register(name, redirs = [REDIR], type = 'confidential', extra = {}) {
  return call('/oauth/clients/register', JSON_POST({ client_name: name, redirect_uris: redirs, client_type: type, ...extra }))
}
async function authorize(client_id, opts = {}) {
  const q = new URLSearchParams({
    response_type: opts.response_type ?? 'code', client_id, redirect_uri: opts.redirect_uri ?? REDIR,
    code_challenge: opts.challenge ?? challenge, code_challenge_method: opts.method ?? 'S256',
    ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
    ...(opts.state !== undefined ? { state: opts.state } : { state: 'st1' }),
    ...(opts.nonce !== undefined ? { nonce: opts.nonce } : {})
  })
  return call('/oauth/authorize?' + q.toString())
}
function authId(r) { return r.headers.get('location') ? new URL(r.headers.get('location')).searchParams.get('authorization_id') : '' }
async function approve(auth_id, token, action = 'approve') {
  return call(`/oauth/authorizations/${auth_id}/consent`, JSON_POST({ action }, bearer(token)))
}
async function codeFor(client_id, userToken, scope = 'email', method = 'S256', v = verifier, opts = {}, base = AUTH) {
  const q = new URLSearchParams({
    response_type: opts.response_type ?? 'code', client_id,
    redirect_uri: opts.redirect_uri ?? REDIR,
    code_challenge: opts.challenge ?? (method === 'plain' ? v : sha(v)),
    code_challenge_method: opts.method ?? method, state: opts.state ?? 'st1'
  })
  if (scope !== undefined && scope !== null) q.set('scope', scope)
  if (opts.nonce !== undefined) q.set('nonce', opts.nonce)
  if (opts.extra) for (const [k, val] of Object.entries(opts.extra)) q.set(k, val)
  const r = await call('/oauth/authorize?' + q.toString(), {}, base)
  const id = r.headers.get('location') ? new URL(r.headers.get('location')).searchParams.get('authorization_id') : ''
  const d = await call(`/oauth/authorizations/${id}`, { headers: bearer(userToken) }, base)
  const c = d.body.redirect_url ? d : await call(`/oauth/authorizations/${id}/consent`, JSON_POST({ action: 'approve' }, bearer(userToken)), base)
  const code = c.body && c.body.redirect_url ? new URL(c.body.redirect_url).searchParams.get('code') : ''
  return { id, code, authorize: r, details: d, consent: c }
}
async function fullFlow(prefix, client_id, secret, userToken, scope = 'openid email profile', method = 'S256', v = verifier) {
  const a = await authorize(client_id, { scope, method, challenge: method === 'plain' ? v : sha(v), nonce: 'n9' })
  const id = authId(a)
  const d = await call(`/oauth/authorizations/${id}`, { headers: bearer(userToken) })
  const c = d.body.redirect_url ? d : await approve(id, userToken)
  const code = c.body.redirect_url ? new URL(c.body.redirect_url).searchParams.get('code') : ''
  const auth = secret ? { Authorization: b64Basic(client_id, secret) } : {}
  const form = { grant_type: 'authorization_code', code, redirect_uri: REDIR, code_verifier: v }
  if (!secret) form.client_id = client_id
  const t = await call('/oauth/token', FORM_POST(form, auth))
  return { a, id, d, c, code, t }
}

let server
try {
  server = await start(PORT)
  console.log(`started our server on ${PORT}`)

  // ---- standard end-to-end flow ----
  const u = await signup('flow')
  check('signup issued session', u.status === 200 && !!u.token)
  const reg = await register('E2E App')
  eq('dynamic registration 201', reg.status, 201)
  const cid = reg.body.client_id, csec = reg.body.client_secret
  check('secret is 256-bit base64url', csec.length === 43 && /^[A-Za-z0-9_-]+$/.test(csec))
  const hash = sql(`select client_secret_hash from auth.oauth_clients where id='${cid}'`)
  eq('client secret stored only as digest', hash, sha(csec))
  check('plain secret never stored', sql(`select count(*) from auth.oauth_clients where client_secret_hash='${csec}'`) === '0')

  const fl = await fullFlow('e2e', cid, csec, u.token)
  eq('authorize redirects to consent path', fl.a.status, 302)
  check('authorization id is 32 random alphanumerics', /^[a-z0-9]{32}$/.test(fl.id))
  eq('details 200', fl.d.status, 200)
  eq('details scope', fl.d.body.scope, 'openid email profile')
  eq('consent 200', fl.c.status, 200)
  check('code is at least 256 random bits', fl.code.length >= 43 && /^[A-Za-z0-9_-]+$/.test(fl.code))
  const storedCode = sql(`select authorization_code from auth.oauth_authorizations where authorization_id='${fl.id}'`)
  check('code stored only as hash', storedCode !== fl.code && !storedCode.includes(fl.code))
  eq('token exchange 200', fl.t.status, 200)
  check('token response fields', ['access_token', 'expires_in', 'id_token', 'refresh_token', 'token_type'].every(k => k in fl.t.body))
  eq('token type', fl.t.body.token_type, 'bearer')
  eq('token Cache-Control no-store', fl.t.headers.get('cache-control'), 'no-store')
  const accessClaims = JSON.parse(Buffer.from(fl.t.body.access_token.split('.')[1], 'base64url').toString())
  eq('access token client_id claim', accessClaims.client_id, cid)
  eq('access token scope claim', accessClaims.scope, 'openid email profile')
  eq('access token amr method', accessClaims.amr[0].method, 'oauth_provider/authorization_code')
  const idClaims = JSON.parse(Buffer.from(fl.t.body.id_token.split('.')[1], 'base64url').toString())
  eq('id token audience', idClaims.aud, cid)
  eq('id token email', idClaims.email, u.email)
  eq('id token nonce', idClaims.nonce, 'n9')
  const ui = await call('/oauth/userinfo', { headers: bearer(fl.t.body.access_token) })
  eq('userinfo 200', ui.status, 200)
  eq('userinfo sub', ui.body.sub, u.user_id)
  eq('userinfo email', ui.body.email, u.email)
  const cors = await call('/oauth/token', FORM_POST({ grant_type: 'bogus', client_id: cid }, { Origin: 'https://client.example' }))
  eq('CORS echoes Origin', cors.headers.get('access-control-allow-origin'), 'https://client.example')

  // ---- 1. redirect_uri exact match, no redirect on bad client or URI ----
  const badClient = await authorize('unknown-client-id')
  eq('unknown client 400', badClient.status, 400)
  eq('unknown client error_code', errCode(badClient), 'oauth_client_not_found')
  check('unknown client has no redirect', !badClient.headers.get('location'))
  const badUri = await authorize(cid, { redirect_uri: 'http://localhost:3000/evil' })
  eq('unregistered redirect_uri 400', badUri.status, 400)
  eq('unregistered redirect_uri error', errCode(badUri), 'validation_failed')
  check('unregistered redirect_uri has no redirect', !badUri.headers.get('location'))
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'https://a.example/cb#frag', 'https://a.example/cb\n']) {
    const r = await register('Bad', [bad], 'public')
    eq(`registration rejects ${JSON.stringify(bad)}`, r.status, 400)
  }
  check('registration caps redirect URIs at 10', (await register('Many', Array.from({ length: 11 }, (_, i) => `https://a${i}.example/cb`), 'public')).status === 400)
  check('registration caps client_name at 1024', (await call('/oauth/clients/register', JSON_POST({ client_name: 'A'.repeat(1025), redirect_uris: [REDIR], client_type: 'public' }))).status === 400)
  check('registration caps body size', (await call('/oauth/clients/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(70_000) })).status === 400)

  // ---- 3. redirect URI hosts are exact; web URIs only http/https ----
  for (const good of ['https://a.example/cb', 'http://localhost/cb', 'http://localhost:1234/cb', 'http://127.0.0.1/cb',
    'http://127.0.0.1:9/cb', 'http://[::1]:3000/cb', 'http://[::1]/cb', 'myapp://cb', 'myapp://host/cb',
    'com.example.app://cb', 'HTTPS://a.example/cb', 'Https://A.Example/cb', 'https://a.example/cb?x=1', 'https://a.example:443/cb']) {
    eq(`registration accepts ${good}`, (await register('Good', [good], 'public')).status, 201)
  }
  for (const bad of ['http://127.0.0.1.evil.example/cb', 'http://foo.localhost/cb', 'http://localhost./cb',
    'http://localhost@evil.example/cb', 'http://a@localhost/cb', 'http://user:pass@localhost/cb', 'http://[::1].evil/cb',
    'com.example.app:/cb', 'vbscript:msgbox(1)', 'blob:https://a.example/x', 'urn:ietf:wg:oauth:2.0:oob',
    ' https://a.example/cb', 'https://a.example/cb with space']) {
    eq(`registration rejects ${JSON.stringify(bad)}`, (await register('BadUri', [bad], 'public')).status, 400)
  }
  for (const [key, val, want] of [['client_uri', 'https://x.example', 201], ['client_uri', 'http://x.example', 201],
    ['client_uri', 'javascript:alert(1)', 400], ['client_uri', 'ftp://x.example', 400], ['logo_uri', 'https://x.example/l.png', 201],
    ['logo_uri', 'http://x.example/l.png', 201], ['logo_uri', 'data:image/png;base64,AA', 400], ['logo_uri', 'vbscript:x', 400]]) {
    eq(`registration ${key} ${val}`, (await register('WebUri', [REDIR], 'public', { [key]: val })).status, want)
  }

  // ---- 4. token_endpoint_auth_method none without client_type is a public client ----
  const mcp = await call('/oauth/clients/register', JSON_POST({ client_name: 'MCP', redirect_uris: [REDIR], token_endpoint_auth_method: 'none' }))
  eq('MCP-style registration 201', mcp.status, 201)
  eq('MCP-style client_type public', mcp.body.client_type, 'public')
  eq('MCP-style auth method none', mcp.body.token_endpoint_auth_method, 'none')
  check('MCP-style client has no secret', !('client_secret' in mcp.body))
  eq('MCP-style client stores no secret hash', sql(`select coalesce(client_secret_hash,'') from auth.oauth_clients where id='${mcp.body.client_id}'`), '')
  const mcpFlow = await fullFlow('mcp', mcp.body.client_id, '', u.token, 'email')
  eq('MCP public client exchanges without a secret', mcpFlow.t.status, 200)

  // ---- 1. authorization code expires after ten minutes ----
  const expCode = await codeFor(mcp.body.client_id, u.token, 'email')
  sql(`update auth.oauth_authorizations set created_at = now() - interval '20 minutes', expires_at = now() - interval '10 minutes' where authorization_id='${expCode.id}'`)
  const expRes = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: expCode.code, redirect_uri: REDIR, code_verifier: verifier, client_id: mcp.body.client_id }))
  eq('expired code refused with invalid_grant', errCode(expRes), 'invalid_grant')
  eq('expired code created no session', sql(`select count(*) from auth.sessions where oauth_client_id='${mcp.body.client_id}' and id in (select session_id from auth.oauth_authorizations where authorization_id='${expCode.id}' and session_id is not null)`), '0')

  // ---- 2. PKCE required, 43-128 allowed chars, plain supported ----
  const noPkce = await authorize(cid, { challenge: '', method: '' })
  eq('missing PKCE redirects with invalid_request', new URL(noPkce.headers.get('location')).searchParams.get('error'), 'invalid_request')
  const shortPkce = await authorize(cid, { challenge: 'abc' })
  check('short PKCE refused', new URL(shortPkce.headers.get('location')).searchParams.get('error_description').includes('43'))
  const pub = await register('Public PKCE', [REDIR], 'public')
  eq('public client registered', pub.status, 201)
  const pubFlow = await fullFlow('pkceplain', pub.body.client_id, '', u.token, 'email', 'plain', verifier)
  eq('plain PKCE token 200', pubFlow.t.status, 200)
  const badVer = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: fl.code, redirect_uri: REDIR, code_verifier: 'B'.repeat(43) }, { Authorization: b64Basic(cid, csec) }))
  eq('wrong verifier invalid_grant', errCode(badVer), 'invalid_grant')
  const badChars = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: fl.code, redirect_uri: REDIR, code_verifier: '!'.repeat(43) }, { Authorization: b64Basic(cid, csec) }))
  eq('invalid verifier characters invalid_grant', errCode(badChars), 'invalid_grant')

  // ---- 3. code single use even under 20 simultaneous exchanges ----
  const ra = await authorize(cid, { scope: 'email' })
  const rid = authId(ra)
  const rd = await call(`/oauth/authorizations/${rid}`, { headers: bearer(u.token) })
  const rc = rd.body.redirect_url ? rd : await approve(rid, u.token)
  const raceCode = new URL(rc.body.redirect_url).searchParams.get('code')
  check('race code issued', !!raceCode)
  const attempts = await Promise.all(Array.from({ length: 20 }, () =>
    call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: raceCode, redirect_uri: REDIR, code_verifier: verifier }, { Authorization: b64Basic(cid, csec) }))))
  eq('exactly one simultaneous exchange wins', attempts.filter(a => a.status === 200).length, 1)
  const raceWinner = attempts.find(a => a.status === 200).body.access_token
  eq('20 simultaneous exchanges leave the winner session working', (await call('/user', { headers: bearer(raceWinner) })).status, 200)
  // Reuse on a separate flow so the main flow's token stays alive for later checks.
  const reuseFlow = await fullFlow('reuse', cid, csec, u.token, 'email')
  const reuseSession = JSON.parse(Buffer.from(reuseFlow.t.body.access_token.split('.')[1], 'base64url').toString()).session_id
  const reuseToken = reuseFlow.t.body.access_token
  const raceReuse = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: reuseFlow.code, redirect_uri: REDIR, code_verifier: verifier }, { Authorization: b64Basic(cid, csec) }))
  eq('code reuse invalid_grant', errCode(raceReuse), 'invalid_grant')
  eq('immediate code reuse keeps the session working', (await call('/user', { headers: bearer(reuseToken) })).status, 200)
  eq('immediate code reuse keeps the session row', sql(`select count(*) from auth.sessions where id='${reuseSession}'`), '1')
  sql(`update auth.oauth_authorizations set approved_at = now() - interval '11 seconds' where authorization_id='${reuseFlow.id}'`)
  const lateReuse = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: reuseFlow.code, redirect_uri: REDIR, code_verifier: verifier }, { Authorization: b64Basic(cid, csec) }))
  eq('late code reuse invalid_grant', errCode(lateReuse), 'invalid_grant')
  eq('late code reuse ends its session', sql(`select count(*) from auth.sessions where id='${reuseSession}'`), '0')

  // ---- 4. client auth: wrong secret, unknown client, wrong method identical ----
  const wrongSecret = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', redirect_uri: REDIR, code_verifier: verifier }, { Authorization: b64Basic(cid, 'wrong') }))
  const wrongMethod = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', client_id: cid, client_secret: csec, redirect_uri: REDIR, code_verifier: verifier }))
  const unknown = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', client_id: '00000000-0000-4000-8000-000000000000', redirect_uri: REDIR, code_verifier: verifier }))
  eq('client auth refusals agree', `${wrongSecret.status}/${errCode(wrongSecret)}/${fields(wrongSecret)}`, `${wrongMethod.status}/${errCode(wrongMethod)}/${fields(wrongMethod)}`)
  eq('unknown client refusal agrees', `${wrongSecret.status}/${errCode(wrongSecret)}/${fields(wrongSecret)}`, `${unknown.status}/${errCode(unknown)}/${fields(unknown)}`)
  const pubWithSecret = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', client_id: pub.body.client_id, client_secret: 'abc', redirect_uri: REDIR, code_verifier: verifier }))
  eq('public client cannot use secret', errCode(pubWithSecret), 'invalid_credentials')
  check('confidential client cannot use none', (await register('BadNone', [REDIR], 'confidential', { token_endpoint_auth_method: 'none' })).status === 400)
  // Basic plus the same client_id in the form is accepted; a different id is refused.
  const bothSame = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', redirect_uri: REDIR, code_verifier: verifier, client_id: cid }, { Authorization: b64Basic(cid, csec) }))
  eq('Basic and same form client_id accepted', errCode(bothSame), 'invalid_grant')
  const bothDiff = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', redirect_uri: REDIR, code_verifier: verifier, client_id: mcp.body.client_id }, { Authorization: b64Basic(cid, csec) }))
  eq('Basic and different form client_id refused', errCode(bothDiff), 'invalid_credentials')
  // RFC 6749 2.3.1: Basic credentials are form-decoded before comparison.
  const decReg = await register('DecodedSecret', [REDIR], 'confidential')
  const specialSecret = 'a b+c%'
  sql(`update auth.oauth_clients set client_secret_hash='${sha(specialSecret)}' where id='${decReg.body.client_id}'`)
  const decAuth = await call('/oauth/token', FORM_POST({ grant_type: 'bogus' }, { Authorization: b64BasicRaw(decReg.body.client_id, 'a+b%2Bc%25') }))
  eq('form-encoded Basic secret authenticates', errCode(decAuth), 'unsupported_grant_type')
  const decBad = await call('/oauth/token', FORM_POST({ grant_type: 'bogus' }, { Authorization: b64BasicRaw(decReg.body.client_id, 'a+b+c%25') }))
  eq('wrong form-decoded Basic secret refused', errCode(decBad), 'invalid_credentials')
  // Client grant_types are respected at /oauth/token.
  const refreshOnly = await register('RefreshOnly', [REDIR], 'public', { grant_types: ['refresh_token'] })
  const roFlow = await fullFlow('refonly', refreshOnly.body.client_id, '', u.token, 'email')
  eq('authorization_code refused for refresh-only client', errCode(roFlow.t), 'unsupported_grant_type')
  eq('refresh-only refusal text', roFlow.t.body.error_description, 'Client is not allowed to use grant type: authorization_code')
  const authOnly = await register('AuthOnly', [REDIR], 'public', { grant_types: ['authorization_code'] })
  const aoFlow = await fullFlow('authonly', authOnly.body.client_id, '', u.token, 'email')
  eq('authorization_code accepted for auth-only client', aoFlow.t.status, 200)
  const aoRefresh = await call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: aoFlow.t.body.refresh_token, client_id: authOnly.body.client_id }))
  eq('refresh refused for auth-only client', errCode(aoRefresh), 'unsupported_grant_type')
  eq('refresh refusal text', aoRefresh.body.error_description, 'Client is not allowed to use grant type: refresh_token')

  // ---- 10. code lookup uses the unique index on authorization_code ----
  sql(`insert into auth.oauth_authorizations (id, authorization_id, client_id, redirect_uri, scope, status, created_at, expires_at, authorization_code)
       select gen_random_uuid(), 'ex'||i, '${mcp.body.client_id}'::uuid, '${REDIR}', 'email', 'expired'::auth.oauth_authorization_status,
              now() - interval '2 hours', now() - interval '1 hour', 'exphash'||i from generate_series(1, 100000) i`)
  sql('analyze auth.oauth_authorizations')
  const plan = sql("explain (costs off) select id::text from auth.oauth_authorizations where authorization_code = 'exphash50000' for update")
  check('EXPLAIN uses the authorization_code unique index', plan.includes('oauth_authorizations_authorization_code_key') && !plan.includes('Seq Scan'), plan.slice(0, 300))
  sql("delete from auth.oauth_authorizations where authorization_code like 'exphash%'")

  // ---- 5. authorization ownership, single decision, real user session ----
  const u2 = await signup('other')
  const cl = await register('Owner Client', [REDIR], 'public')
  const a5 = await authorize(cl.body.client_id, { scope: 'offline_access' })
  const id5 = authId(a5)
  eq('details without bearer 401', (await call(`/oauth/authorizations/${id5}`)).status, 401)
  eq('consent without bearer 401', (await call(`/oauth/authorizations/${id5}/consent`, JSON_POST({ action: 'approve' }))).status, 401)
  eq('consent with API key only 401', (await call(`/oauth/authorizations/${id5}/consent`, { method: 'POST', headers: { apikey: 'some-key', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'approve' }) })).status, 401)
  const d5a = await call(`/oauth/authorizations/${id5}`, { headers: bearer(u.token) })
  eq('first user claims details', d5a.status, 200)
  const d5b = await call(`/oauth/authorizations/${id5}`, { headers: bearer(u.token) })
  eq('same user reloads pending details 200', d5b.status, 200)
  eq('reloaded details identical', JSON.stringify(d5b.body), JSON.stringify(d5a.body))
  eq('second user details same as unknown', errCode(await call(`/oauth/authorizations/${id5}`, { headers: bearer(u2.token) })), errCode(await call('/oauth/authorizations/doesnotexist', { headers: bearer(u2.token) })))
  const anonSign = await call('/signup', JSON_POST({}))
  const anonTok = anonSign.body.access_token
  check('anonymous signup token issued', !!anonTok)
  const anonAuth = await authorize(cl.body.client_id, { scope: 'email' })
  const anonId = authId(anonAuth)
  eq('anonymous user reads details 200', (await call(`/oauth/authorizations/${anonId}`, { headers: bearer(anonTok) })).status, 200)
  eq('anonymous user consents 200', (await approve(anonId, anonTok)).status, 200)
  eq('second user consent same as unknown', errCode(await approve(id5, u2.token)), errCode(await approve('doesnotexist', u2.token)))
  const clientTokenFlow = await fullFlow('clienttok', cid, csec, u.token, 'email')
  const clientAccessToken = clientTokenFlow.t.body.access_token
  eq('client_id token cannot read consent', errCode(await call(`/oauth/authorizations/${id5}`, { headers: bearer(clientAccessToken) })), 'no_authorization')
  eq('client_id token cannot decide consent', errCode(await approve(id5, clientAccessToken)), 'no_authorization')
  eq('bad action 400', errCode(await approve(id5, u.token, 'maybe')), 'validation_failed')
  eq('deny returns access_denied', new URL((await approve(id5, u.token, 'deny')).body.redirect_url).searchParams.get('error'), 'access_denied')
  eq('second decision refused', (await approve(id5, u.token)).status, 400)
  eq('expired authorization id refused', (await call('/oauth/authorizations/doesnotexist', { headers: bearer(u.token) })).status, 404)

  // ---- 6. ID token and UserInfo metadata claims match the official server ----
  async function metaFlow(label, data, opts = {}) {
    const email = unique(label) + '@example.com'
    const su = await call('/signup', JSON_POST({ email, password: 'password123456', data: data || {} }))
    check(`metadata signup ${label}`, su.status === 200 && !!su.body.access_token, `${su.status}`)
    if (opts.phone) {
      await call(`/admin/users/${su.body.user.id}`, { ...JSON_POST({ phone: opts.phone, phone_confirm: true }, admin), method: 'PUT' })
    }
    const flow = await fullFlow(label, mcp.body.client_id, '', su.body.access_token, 'openid email profile phone', 'S256')
    const idc = flow.t.body.id_token ? claimsOf(flow.t.body.id_token) : {}
    const ui = await call('/oauth/userinfo', { headers: bearer(flow.t.body.access_token) })
    return { email, su, idc, ui: ui.body, access: claimsOf(flow.t.body.access_token), flow }
  }
  const mNone = await metaFlow('mnone', {})
  eq('id token no metadata name is email', mNone.idc.name, mNone.email)
  check('id token no metadata has no picture', !('picture' in mNone.idc))
  check('id token no metadata has no preferred_username', !('preferred_username' in mNone.idc))
  eq('id token no metadata phone_number_verified false', mNone.idc.phone_number_verified, false)
  check('id token no metadata has no phone_number', !('phone_number' in mNone.idc))
  eq('userinfo no metadata name is email', mNone.ui.name, mNone.email)
  check('userinfo no metadata has no picture/preferred', !('picture' in mNone.ui) && !('preferred_username' in mNone.ui))
  check('userinfo no metadata has no phone', !('phone' in mNone.ui) && !('phone_verified' in mNone.ui))
  check('userinfo has user_metadata object', mNone.ui.user_metadata && typeof mNone.ui.user_metadata === 'object')
  eq('userinfo user_metadata email', mNone.ui.user_metadata.email, mNone.email)
  check('id token updated_at is a number', typeof mNone.idc.updated_at === 'number' && Math.abs(mNone.idc.updated_at - now()) < 120)
  const mFull = await metaFlow('mfull', { full_name: 'Full Name' })
  eq('full_name alone does not rename', mFull.idc.name, mFull.email)
  eq('userinfo full_name stays in metadata', mFull.ui.user_metadata.full_name, 'Full Name')
  const mName = await metaFlow('mname', { name: 'Name One' })
  eq('id token name from metadata.name', mName.idc.name, 'Name One')
  eq('userinfo name from metadata.name', mName.ui.name, 'Name One')
  const mUser = await metaFlow('muser', { user_name: 'uname1' })
  eq('user_name alone does not rename', mUser.idc.name, mUser.email)
  check('user_name is not preferred_username', !('preferred_username' in mUser.ui))
  const mPref = await metaFlow('mpref', { preferred_username: 'pref1' })
  eq('id token preferred_username', mPref.idc.preferred_username, 'pref1')
  eq('userinfo preferred_username', mPref.ui.preferred_username, 'pref1')
  const mAvatar = await metaFlow('mavatar', { avatar_url: 'https://x.example/a.png' })
  eq('id token picture from avatar_url', mAvatar.idc.picture, 'https://x.example/a.png')
  eq('userinfo picture from avatar_url', mAvatar.ui.picture, 'https://x.example/a.png')
  const mPic = await metaFlow('mpic', { picture: 'https://x.example/p.png', avatar_url: 'https://x.example/a.png' })
  eq('id token picture prefers picture', mPic.idc.picture, 'https://x.example/p.png')
  eq('userinfo picture prefers picture', mPic.ui.picture, 'https://x.example/p.png')
  const hostile = { name: 123, full_name: { a: 1 }, avatar_url: ['x'], picture: true, preferred_username: 42, user_name: ['u'] }
  const mHostile = await metaFlow('mhostile', hostile)
  eq('hostile name falls back to email', mHostile.idc.name, mHostile.email)
  check('hostile picture ignored', !('picture' in mHostile.idc) && !('picture' in mHostile.ui))
  check('hostile preferred ignored', !('preferred_username' in mHostile.idc) && !('preferred_username' in mHostile.ui))
  eq('hostile metadata kept raw in userinfo', JSON.stringify(mHostile.ui.user_metadata.name), '123')
  eq('hostile userinfo metadata object value', JSON.stringify(mHostile.ui.user_metadata.full_name), '{"a":1}')
  const bigName = 'N'.repeat(10000), bigPic = 'https://x/' + 'a'.repeat(10000)
  const mBig = await metaFlow('mbig', { name: bigName, picture: bigPic })
  eq('10KB name kept whole', mBig.idc.name, bigName)
  eq('10KB picture kept whole', mBig.ui.picture, bigPic)
  eq('10KB metadata kept whole', mBig.ui.user_metadata.name.length, 10000)
  const phoneUnique = '+1555' + String(Math.floor(Math.random() * 10000000)).padStart(7, '0')
  const mPhone = await metaFlow('mphone', { name: 'Phone Person' }, { phone: phoneUnique })
  eq('id token phone_number_verified true', mPhone.idc.phone_number_verified, true)
  eq('id token phone_number without plus', mPhone.idc.phone_number, phoneUnique.slice(1))
  eq('userinfo phone_verified true', mPhone.ui.phone_verified, true)
  eq('userinfo phone without plus', mPhone.ui.phone, phoneUnique.slice(1))

  // ---- 7. OAuth access token claims: issuer, order and hook-protected claims ----
  const accessKeys = Object.keys(claimsOf(mName.flow.t.body.access_token))
  eq('access token claim order matches official', accessKeys.join(','), 'iss,sub,aud,exp,iat,email,phone,app_metadata,user_metadata,role,aal,amr,session_id,is_anonymous,client_id,scope')
  eq('access token iss is our issuer', claimsOf(mName.flow.t.body.access_token).iss, `${U}/auth/v1`)
  const ordinaryClaims = claimsOf(u.token)
  for (const k of ['sub', 'aud', 'exp', 'iat', 'email', 'phone', 'app_metadata', 'user_metadata', 'role', 'aal', 'amr', 'session_id', 'is_anonymous']) {
    check(`oauth and ordinary token both carry ${k}`, k in ordinaryClaims && k in claimsOf(mName.flow.t.body.access_token))
  }
  eq('oauth token client_id matches registered client', claimsOf(mName.flow.t.body.access_token).client_id, mcp.body.client_id)

  // ---- 8. statement counts match main for pin, refresh and GET /user ----
  sqlP('create extension if not exists pg_stat_statements')
  function statMap() {
    const out = JSON.parse(sqlP("select coalesce(json_agg(json_build_object('q',query,'c',calls)),'[]'::json) from public.pg_stat_statements where (query ilike '%auth.%' or query ilike '%extensions.crypt%') and query not ilike '%pg_stat_statements%'"))
    const m = new Map()
    for (const row of out) m.set(row.q, (m.get(row.q) || 0) + row.c)
    return m
  }
  async function counted(fn) {
    const a = statMap()
    const r = await fn()
    const b = statMap()
    let total = 0
    for (const [q, c] of b) total += c - (a.get(q) || 0)
    return { r, total }
  }
  const stmtUser = await signup('stmt')
  const stmtIn = await counted(() => call('/token?grant_type=password', JSON_POST({ email: stmtUser.email, password: 'password123456' })))
  eq('sign-in statement count equals main', stmtIn.total, 11)
  const stmtGet = await counted(() => call('/user', { headers: bearer(stmtIn.r.body.access_token) }))
  eq('GET /user statement count equals main', stmtGet.total, 3)
  const stmtRefresh = await counted(() => call('/token?grant_type=refresh_token', JSON_POST({ refresh_token: stmtIn.r.body.refresh_token })))
  eq('ordinary refresh statement count equals main', stmtRefresh.total, 10)

  // ---- 8. OAuth access token cannot change the account ----
  const oauthHdr = bearer(fl.t.body.access_token)
  for (const [name, r] of [
    ['PUT /user', await call('/user', { method: 'PUT', headers: { ...oauthHdr, 'content-type': 'application/json' }, body: JSON.stringify({ data: { x: 1 } }) })],
    ['POST /factors', await call('/factors', JSON_POST({ factor_type: 'totp', friendly_name: 'x' }, oauthHdr))],
    ['GET /factors', await call('/factors', { headers: oauthHdr })],
    ['GET /user/identities', await call('/user/identities', { headers: oauthHdr })],
    ['POST /logout', await call('/logout', JSON_POST({}, oauthHdr))],
    ['GET /user/oauth/grants', await call('/user/oauth/grants', { headers: oauthHdr })],
    ['DELETE /user/oauth/grants', await call(`/user/oauth/grants?client_id=${cid}`, { method: 'DELETE', headers: oauthHdr })]
  ]) {
    eq(`${name} refuses OAuth client token`, errCode(r), 'no_authorization')
  }
  eq('GET /user allowed for OAuth token', (await call('/user', { headers: oauthHdr })).status, 200)
  // Allowlist checked once at the start of handle_db, before every route and limits.
  const guardPending = authId(await authorize(mcp.body.client_id, { scope: 'email' }))
  const blockedCalls = [
    ['PUT /user phone', 'PUT', '/user', { phone: '+15555550100' }],
    ['PUT /user email', 'PUT', '/user', { email: unique('guard') + '@example.com' }],
    ['PUT /user password', 'PUT', '/user', { password: 'newpassword123' }],
    ['PUT /user data', 'PUT', '/user', { data: { x: 1 } }],
    ['POST /factors phone', 'POST', '/factors', { factor_type: 'phone', phone: '+15555550100' }],
    ['POST /factors totp', 'POST', '/factors', { factor_type: 'totp' }],
    ['GET /reauthenticate', 'GET', '/reauthenticate', null],
    ['GET /user/identities/authorize', 'GET', '/user/identities/authorize?provider=github', null],
    ['POST /logout', 'POST', '/logout', {}],
    ['consent', 'POST', `/oauth/authorizations/${guardPending}/consent`, { action: 'approve' }],
    ['GET grants', 'GET', '/user/oauth/grants', null],
    ['DELETE grants', 'DELETE', `/user/oauth/grants?client_id=${cid}`, null],
    ['GET passkeys', 'GET', '/passkeys', null],
    ['POST passkeys options', 'POST', '/passkeys/registration/options', {}],
    ['GET identities', 'GET', '/user/identities', null],
    ['GET callback', 'GET', '/callback?provider=github', null],
    ['GET saml', 'GET', '/sso/saml/metadata', null],
    ['GET custom providers', 'GET', '/admin/custom-providers', null]
  ]
  for (const [name, method, path, body] of blockedCalls) {
    for (const withKey of [false, true]) {
      const headers = withKey ? { ...oauthHdr, apikey: ANON_KEY } : { ...oauthHdr }
      if (body !== null) headers['content-type'] = 'application/json'
      const r = await call(path, { method, headers, body: body === null ? undefined : JSON.stringify(body) })
      eq(`${name} blocks client token${withKey ? ' with apikey' : ''}`, errCode(r), 'no_authorization')
      eq(`${name} message${withKey ? ' with apikey' : ''}`, r.body.msg, 'OAuth client access tokens are not allowed to access this endpoint')
    }
  }
  for (const [name, path, opts] of [
    ['GET /user allowed', '/user', { headers: oauthHdr }],
    ['GET /oauth/userinfo allowed', '/oauth/userinfo', { headers: oauthHdr }],
    ['GET /health allowed', '/health', { headers: oauthHdr }],
    ['GET /settings allowed', '/settings', { headers: oauthHdr }],
    ['GET jwks allowed', '/.well-known/jwks.json', { headers: oauthHdr }]
  ]) {
    const r = await call(path, opts)
    check(`${name} for client token`, r.status === 200, `${r.status} ${r.text.slice(0, 120)}`)
  }
  const allowedToken = await call('/oauth/token', FORM_POST({ grant_type: 'bogus', client_id: mcp.body.client_id }, oauthHdr))
  check('POST /oauth/token allowed for client token', allowedToken.status !== 403 && allowedToken.status !== 401, allowedToken.status)
  const allowedNormalToken = await call('/token', FORM_POST({ grant_type: 'bogus' }, oauthHdr))
  check('POST /token allowed for client token', allowedNormalToken.status !== 403 && allowedNormalToken.status !== 401, allowedNormalToken.status)
  for (const disc of ['/.well-known/oauth-authorization-server/auth/v1', '/auth/v1/.well-known/oauth-authorization-server', '/auth/v1/.well-known/openid-configuration']) {
    const r = await call(disc, { headers: oauthHdr }, U)
    eq(`discovery ${disc} allowed for client token`, r.status, 200)
  }

  // ---- 7. refresh token belongs to its client ----
  const ref = await call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: fl.t.body.refresh_token }, { Authorization: b64Basic(cid, csec) }))
  eq('oauth refresh 200', ref.status, 200)
  check('rotated refresh token', ref.body.refresh_token !== fl.t.body.refresh_token)
  const normalRef = await call('/token?grant_type=refresh_token', JSON_POST({ refresh_token: ref.body.refresh_token }))
  eq('normal /token refuses oauth refresh token', errCode(normalRef), 'invalid_client')
  const oauthNormalRef = await call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: u.refresh }, { Authorization: b64Basic(cid, csec) }))
  eq('/oauth/token refuses normal refresh token', errCode(oauthNormalRef), 'invalid_client')
  const wrongClientRef = await call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: ref.body.refresh_token, client_id: pub.body.client_id }))
  eq('other client cannot refresh', errCode(wrongClientRef), 'invalid_client')
  sql(`update auth.refresh_tokens set updated_at = now() - interval '11 seconds' where token='${fl.t.body.refresh_token}'`)
  const reuseRef = await call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: fl.t.body.refresh_token }, { Authorization: b64Basic(cid, csec) }))
  eq('reused old refresh token rejected', errCode(reuseRef), 'invalid_grant')
  const afterReuse = await call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: ref.body.refresh_token }, { Authorization: b64Basic(cid, csec) }))
  eq('refresh family revoked after reuse', errCode(afterReuse), 'invalid_grant')
  // Plain PKCE issue + refresh keeps scope, client_id and amr from the first token.
  const plainClient = await register('Plain Refresh', [REDIR], 'public')
  const prUser = await signup('plainref')
  const prFlow = await fullFlow('plainref', plainClient.body.client_id, '', prUser.token, 'email profile', 'plain', verifier)
  eq('plain PKCE exchange 200', prFlow.t.status, 200)
  const pr0 = claimsOf(prFlow.t.body.access_token)
  const prRefresh = await call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: prFlow.t.body.refresh_token, client_id: plainClient.body.client_id }))
  eq('plain flow refresh 200', prRefresh.status, 200)
  eq('plain refresh cache-control no-store', prRefresh.headers.get('cache-control'), 'no-store')
  const pr1 = claimsOf(prRefresh.body.access_token)
  eq('refresh keeps scope', pr1.scope, pr0.scope)
  eq('refresh keeps client_id', pr1.client_id, pr0.client_id)
  eq('refresh keeps amr', JSON.stringify(pr1.amr), JSON.stringify(pr0.amr))
  eq('refresh keeps amr method', pr1.amr[0].method, 'oauth_provider/authorization_code')
  // A refresh token of an ended, revoked or deleted grant answers invalid_grant.
  const lifeClient = await register('Lifecycle', [REDIR], 'public')
  const lc = lifeClient.body.client_id
  const l1 = await signup('life1')
  const lf1 = await fullFlow('life1', lc, '', l1.token, 'email')
  await call(`/user/oauth/grants?client_id=${lc}`, { method: 'DELETE', headers: bearer(l1.token) })
  eq('refresh after grant revoke invalid_grant', errCode(await call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: lf1.t.body.refresh_token, client_id: lc }))), 'invalid_grant')
  const l2 = await signup('life2')
  const lf2 = await fullFlow('life2', lc, '', l2.token, 'email')
  await call('/logout', { method: 'POST', headers: { ...bearer(l2.token), 'content-type': 'application/json' }, body: '{}' })
  eq('refresh after session ended invalid_grant', errCode(await call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: lf2.t.body.refresh_token, client_id: lc }))), 'invalid_grant')
  const l3 = await signup('life3')
  const lf3 = await fullFlow('life3', lc, '', l3.token, 'email')
  sql(`update auth.oauth_consents set revoked_at = now() where user_id='${l3.user_id}' and client_id='${lc}'`)
  eq('refresh after consent revoked invalid_grant', errCode(await call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: lf3.t.body.refresh_token, client_id: lc }))), 'invalid_grant')
  const l4 = await signup('life4')
  const lf4 = await fullFlow('life4', lc, '', l4.token, 'email')
  sql(`delete from auth.oauth_consents where user_id='${l4.user_id}' and client_id='${lc}'`)
  eq('refresh after grant deleted invalid_grant', errCode(await call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: lf4.t.body.refresh_token, client_id: lc }))), 'invalid_grant')
  const l5 = await signup('life5')
  const lf5 = await fullFlow('life5', lc, '', l5.token, 'email')
  await call(`/admin/users/${l5.user_id}`, { method: 'DELETE', headers: admin })
  eq('refresh after user deleted invalid_grant', errCode(await call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: lf5.t.body.refresh_token, client_id: lc }))), 'invalid_grant')
  const l6 = await signup('life6')
  const lf6 = await fullFlow('life6', lc, '', l6.token, 'email')
  const [simA, simB] = await Promise.all([
    call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: lf6.t.body.refresh_token, client_id: lc })),
    call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: lf6.t.body.refresh_token, client_id: lc }))
  ])
  eq('simultaneous refresh both succeed', `${simA.status}/${simB.status}`, '200/200')
  eq('simultaneous refresh same active token', simA.body.refresh_token, simB.body.refresh_token)
  eq('simultaneous refresh token works', (await call('/user', { headers: bearer(simA.body.access_token) })).status, 200)

  // ---- 8. revoke grant, delete client, ban user, scope changes ----
  const grants = await call('/user/oauth/grants', { headers: bearer(u.token) })
  eq('grants list 200', grants.status, 200)
  check('grant for client listed', grants.body.some(g => g.client.id === cid))
  const revoke = await call(`/user/oauth/grants?client_id=${cid}`, { method: 'DELETE', headers: bearer(u.token) })
  eq('revoke grant 204', revoke.status, 204)
  eq('grant removed', (await call('/user/oauth/grants', { headers: bearer(u.token) })).body.some(g => g.client.id === cid), false)
  check('userinfo for revoked grant refused', ['no_authorization', 'session_not_found'].includes(errCode(await call('/oauth/userinfo', { headers: oauthHdr }))))
  const refAfterRevoke = await call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: ref.body.refresh_token }, { Authorization: b64Basic(cid, csec) }))
  eq('refresh after revoke refused', errCode(refAfterRevoke), 'invalid_grant')
  const del = await call(`/admin/oauth/clients/${cid}`, { method: 'DELETE', headers: admin })
  eq('admin delete client 204', del.status, 204)
  eq('admin get deleted client 404', (await call(`/admin/oauth/clients/${cid}`, { headers: admin })).status, 404)
  // Same or fewer scopes do not ask for consent again; more scopes do.
  const consentClient = await register('Scope Client', [REDIR], 'public')
  const u3 = await signup('scope')
  const first = await fullFlow('scope', consentClient.body.client_id, '', u3.token, 'openid email')
  eq('initial consent 200', first.c.status, 200)
  const fewer = await authorize(consentClient.body.client_id, { scope: 'email' })
  const fewerId = authId(fewer)
  const fewerDetails = await call(`/oauth/authorizations/${fewerId}`, { headers: bearer(u3.token) })
  eq('fewer scopes skip consent UI', typeof fewerDetails.body.redirect_url, 'string')
  const more = await authorize(consentClient.body.client_id, { scope: 'openid email phone' })
  const moreId = authId(more)
  const moreDetails = await call(`/oauth/authorizations/${moreId}`, { headers: bearer(u3.token) })
  eq('more scopes ask for consent again', typeof moreDetails.body.authorization_id, 'string')
  // Ban a user: codes and OAuth sessions end at once.
  const banUser = await signup('ban')
  const banFlow = await fullFlow('ban', consentClient.body.client_id, '', banUser.token, 'email')
  const banRes = await call(`/admin/users/${banUser.user_id}`, { method: 'PUT', headers: admin, body: JSON.stringify({ ban_duration: '24h' }) })
  check('admin ban succeeded', banRes.status === 200 || banRes.status === 201, banRes.status)
  eq('ban ended oauth sessions', sql(`select count(*) from auth.sessions where user_id='${banUser.user_id}' and oauth_client_id is not null`), '0')
  eq('ban expired codes', sql(`select count(*) from auth.oauth_authorizations where user_id='${banUser.user_id}' and status in ('pending','approved')`), '0')
  eq('ban revoked consents', sql(`select count(*) from auth.oauth_consents where user_id='${banUser.user_id}' and revoked_at is null`), '0')
  // Triggers are gone; foreign keys cascade deletes even for another role (postgres/SQL editor).
  eq('oauth revocation triggers removed', sql("select count(*) from pg_trigger where tgname in ('oauth_server_user_revoke_trg','oauth_server_client_revoke_trg')"), '0')
  const delTrigUser = await signup('deltrig')
  const delTrigFlow = await fullFlow('deltrig', consentClient.body.client_id, '', delTrigUser.token, 'email')
  check('deltrig flow created session', delTrigFlow.t.status === 200)
  let pgDeleteOk = true
  sql('grant delete on auth.users to postgres')
  try { sqlP(`delete from auth.users where id='${delTrigUser.user_id}'`) } catch (e) { pgDeleteOk = false }
  check('postgres role can delete a user with OAuth rows', pgDeleteOk)
  eq('user delete cascaded oauth session', sql(`select count(*) from auth.sessions where user_id='${delTrigUser.user_id}'`), '0')
  eq('user delete cascaded oauth authorization', sql(`select count(*) from auth.oauth_authorizations where user_id='${delTrigUser.user_id}'`), '0')

  // ---- 9. scopes limited; id_token only with openid; HS256 refusal ----
  const badScope = await authorize(consentClient.body.client_id, { scope: 'openid admin' })
  eq('unsupported scope redirects invalid_request', new URL(badScope.headers.get('location')).searchParams.get('error'), 'invalid_request')
  const noOpenid = await fullFlow('noid', consentClient.body.client_id, '', u3.token, 'email')
  eq('no openid token 200', noOpenid.t.status, 200)
  check('no id_token without openid', !('id_token' in noOpenid.t.body))
  const hs = await start(8701, { GOTRUE_JWT_KEYS: '[]' })
  try {
    const hsReg = await call('/oauth/clients/register', JSON_POST({ client_name: 'HS', redirect_uris: [REDIR], client_type: 'public' }), `http://127.0.0.1:8701/auth/v1`)
    const hsBase = 'http://127.0.0.1:8701/auth/v1'
    const hsSign = await signup('hs', hsBase)
    const ha = await fetch(hsBase + `/oauth/authorize?response_type=code&client_id=${hsReg.body.client_id}&redirect_uri=${encodeURIComponent(REDIR)}&code_challenge=${challenge}&code_challenge_method=S256&scope=openid&state=s`, { redirect: 'manual' })
    const hid = new URL(ha.headers.get('location')).searchParams.get('authorization_id')
    await fetch(hsBase + `/oauth/authorizations/${hid}`, { headers: bearer(hsSign.token) })
    const hc = await fetch(hsBase + `/oauth/authorizations/${hid}/consent`, JSON_POST({ action: 'approve' }, bearer(hsSign.token)))
    const hcode = new URL((await hc.json()).redirect_url).searchParams.get('code')
    const ht = await fetch(hsBase + '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: hcode, client_id: hsReg.body.client_id, redirect_uri: REDIR, code_verifier: verifier }))
    const htb = await ht.json()
    check('HS256 with openid refuses id_token', ht.status === 400 && (htb.error_code ?? htb.error) === 'invalid_request', JSON.stringify(htb))
    const hsNoOpen = await fetch(hsBase + `/oauth/authorize?response_type=code&client_id=${hsReg.body.client_id}&redirect_uri=${encodeURIComponent(REDIR)}&code_challenge=${challenge}&code_challenge_method=S256&scope=email&state=s`, { redirect: 'manual' })
    const hid2 = new URL(hsNoOpen.headers.get('location')).searchParams.get('authorization_id')
    await fetch(hsBase + `/oauth/authorizations/${hid2}`, { headers: bearer(hsSign.token) })
    const hc2 = await fetch(hsBase + `/oauth/authorizations/${hid2}/consent`, JSON_POST({ action: 'approve' }, bearer(hsSign.token)))
    const hcode2 = new URL((await hc2.json()).redirect_url).searchParams.get('code')
    const ht2 = await fetch(hsBase + '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: hcode2, client_id: hsReg.body.client_id, redirect_uri: REDIR, code_verifier: verifier }))
    check('HS256 without openid still issues tokens', ht2.status === 200, ht2.status)
  } finally { await stop(hs) }

  // ---- 10. custom access token hook (PostgreSQL and HTTP) ----
  const pgFn = 'create or replace function auth.oauth_claims_hook(event jsonb) returns jsonb language plpgsql as $$ begin return jsonb_build_object(\'claims\', event->\'claims\' || jsonb_build_object(\'hook_method\', event->>\'authentication_method\', \'hook_client\', event->>\'user_id\')); end $$'
  execFileSync('psql', ['-q', 'postgresql://supabase_auth_admin:spec@127.0.0.1:5455/' + DB, '-c', pgFn])
  const pg = await start(8702, { GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: 'true', GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI: 'pg-functions://postgres/auth/oauth_claims_hook' })
  try {
    const hookBase = 'http://127.0.0.1:8702/auth/v1'
    const hsReg = await call('/oauth/clients/register', JSON_POST({ client_name: 'Hook', redirect_uris: [REDIR], client_type: 'public' }), hookBase)
    const hu = await signup('hook', hookBase)
    const ha = await fetch(hookBase + `/oauth/authorize?response_type=code&client_id=${hsReg.body.client_id}&redirect_uri=${encodeURIComponent(REDIR)}&code_challenge=${challenge}&code_challenge_method=S256&scope=email&state=s`, { redirect: 'manual' })
    const hid = new URL(ha.headers.get('location')).searchParams.get('authorization_id')
    await fetch(hookBase + `/oauth/authorizations/${hid}`, { headers: bearer(hu.token) })
    const hc = await fetch(hookBase + `/oauth/authorizations/${hid}/consent`, JSON_POST({ action: 'approve' }, bearer(hu.token)))
    const hcode = new URL((await hc.json()).redirect_url).searchParams.get('code')
    const ht = await fetch(hookBase + '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: hcode, client_id: hsReg.body.client_id, redirect_uri: REDIR, code_verifier: verifier }))
    const t = await ht.json()
    const claims = t.access_token ? JSON.parse(Buffer.from(t.access_token.split('.')[1], 'base64url').toString()) : {}
    eq('PG hook ran for OAuth token', claims.hook_method, 'oauth_provider/authorization_code')
    eq('PG hook saw user_id', claims.hook_client, hu.user_id)
    // Code must remain single-use even when hook_tx runs the transaction twice.
    const ht2 = await fetch(hookBase + '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: hcode, client_id: hsReg.body.client_id, redirect_uri: REDIR, code_verifier: verifier }))
    eq('code still single use with hook', errCode({ body: await ht2.json() }), 'invalid_grant')
    const hookToken = async (scope) => {
      const r = await fetch(hookBase + `/oauth/authorize?response_type=code&client_id=${hsReg.body.client_id}&redirect_uri=${encodeURIComponent(REDIR)}&code_challenge=${challenge}&code_challenge_method=S256&scope=${scope}&state=s`, { redirect: 'manual' })
      const hid = new URL(r.headers.get('location')).searchParams.get('authorization_id')
      await fetch(hookBase + `/oauth/authorizations/${hid}`, { headers: bearer(hu.token) })
      const c = await fetch(hookBase + `/oauth/authorizations/${hid}/consent`, JSON_POST({ action: 'approve' }, bearer(hu.token)))
      const code = new URL((await c.json()).redirect_url).searchParams.get('code')
      return call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code, client_id: hsReg.body.client_id, redirect_uri: REDIR, code_verifier: verifier }), hookBase)
    }
    const badHooks = [
      ["client_id", "return jsonb_build_object('claims', (event->'claims') || jsonb_build_object('client_id','00000000-0000-4000-8000-000000000000'));"],
      ["session_id", "return jsonb_build_object('claims', (event->'claims') || jsonb_build_object('session_id','00000000-0000-4000-8000-000000000000'));"],
      ["sub changed", "return jsonb_build_object('claims', (event->'claims') || jsonb_build_object('sub','00000000-0000-4000-8000-000000000000'));"],
      ["sub removed", "return jsonb_build_object('claims', (event->'claims') - 'sub');"]
    ]
    const hookScopes = ['profile', 'email', 'openid', 'phone']
    for (let hi = 0; hi < badHooks.length; hi++) {
      const [what, body] = badHooks[hi]
      execFileSync('psql', ['-q', 'postgresql://supabase_auth_admin:spec@127.0.0.1:5455/' + DB, '-c',
        `create or replace function auth.oauth_claims_hook(event jsonb) returns jsonb language plpgsql as $$ begin ${body} end $$`])
      const r = await hookToken(hookScopes[hi])
      eq(`hook cannot change or remove ${what}`, errCode(r), 'unexpected_failure')
      eq(`hook ${what} error status`, r.status, 500)
    }
    execFileSync('psql', ['-q', 'postgresql://supabase_auth_admin:spec@127.0.0.1:5455/' + DB, '-c',
      "create or replace function auth.oauth_claims_hook(event jsonb) returns jsonb language plpgsql as $$ begin return jsonb_build_object('claims', event->'claims' || jsonb_build_object('client_id','00000000-0000-4000-8000-000000000000')); end $$"])
    const addClient = await call('/signup', JSON_POST({ email: unique('addclient') + '@example.com', password: 'password123456' }), hookBase)
    eq('hook cannot add client_id to an ordinary token', errCode(addClient), 'unexpected_failure')
    execFileSync('psql', ['-q', 'postgresql://supabase_auth_admin:spec@127.0.0.1:5455/' + DB, '-c', pgFn])
  } finally { await stop(pg) }

  // HTTP custom access token hook (Standard Webhooks signed, hook_tx may run the txn twice).
  const httpHookSecret = 'whsec_' + crypto.randomBytes(24).toString('base64')
  const hookKey = Buffer.from(httpHookSecret.slice(6), 'base64')
  const seenMethods = []
  const receiver = (await import('node:http')).createServer((req, res) => {
    let raw = ''
    req.on('data', c => raw += c)
    req.on('end', () => {
      const id = req.headers['webhook-id'] || '', ts = req.headers['webhook-timestamp'] || ''
      const sigs = (req.headers['webhook-signature'] || '').split(' ').filter(Boolean)
      const want = crypto.createHmac('sha256', hookKey).update(`${id}.${ts}.${raw}`).digest('base64')
      const valid = sigs.some(s => s === `v1,${want}`)
      let payload = null
      try { payload = JSON.parse(raw) } catch {}
      seenMethods.push({ valid, method: payload?.authentication_method, client_id: payload?.claims?.client_id })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ claims: { ...payload.claims, http_hook: 'yes' } }))
    })
  })
  await new Promise(r => receiver.listen(8704, '127.0.0.1', r))
  const httpHookSrv = await start(8705, {
    GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: 'true',
    GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI: 'http://127.0.0.1:8704/hook',
    GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_SECRETS: httpHookSecret
  })
  try {
    const hb = 'http://127.0.0.1:8705/auth/v1'
    const hr = await call('/oauth/clients/register', JSON_POST({ client_name: 'HttpHook', redirect_uris: [REDIR], client_type: 'public' }), hb)
    const huu = await signup('httpsign', hb)
    const ha = await fetch(hb + `/oauth/authorize?response_type=code&client_id=${hr.body.client_id}&redirect_uri=${encodeURIComponent(REDIR)}&code_challenge=${challenge}&code_challenge_method=S256&scope=email&state=s`, { redirect: 'manual' })
    const hid = new URL(ha.headers.get('location')).searchParams.get('authorization_id')
    await fetch(hb + `/oauth/authorizations/${hid}`, { headers: bearer(huu.token) })
    const hc = await fetch(hb + `/oauth/authorizations/${hid}/consent`, JSON_POST({ action: 'approve' }, bearer(huu.token)))
    const hcode = new URL((await hc.json()).redirect_url).searchParams.get('code')
    const ht = await fetch(hb + '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: hcode, client_id: hr.body.client_id, redirect_uri: REDIR, code_verifier: verifier }))
    const t = await ht.json()
    const claims = t.access_token ? JSON.parse(Buffer.from(t.access_token.split('.')[1], 'base64url').toString()) : {}
    const oauthCall = seenMethods.find(m => m.method === 'oauth_provider/authorization_code')
    eq('HTTP hook signed request accepted', seenMethods.every(m => m.valid), true)
    check('HTTP hook saw OAuth authentication_method', !!oauthCall, JSON.stringify(seenMethods.map(m => m.method)))
    eq('HTTP hook saw client_id', oauthCall?.client_id, hr.body.client_id)
    eq('HTTP hook added claim', claims.http_hook, 'yes')
    const ht2 = await fetch(hb + '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: hcode, client_id: hr.body.client_id, redirect_uri: REDIR, code_verifier: verifier }))
    eq('code single use with HTTP hook', errCode({ body: await ht2.json() }), 'invalid_grant')
  } finally {
    await stop(httpHookSrv)
    receiver.close()
  }

  // ---- 11. rate limits and request bodies ----
  const lim = await start(8703, { GOTRUE_RATE_LIMIT_TOKEN_REFRESH: '3' })
  try {
    const limBase = 'http://127.0.0.1:8703/auth/v1'
    const addr = '203.0.113.' + (Math.floor(Math.random() * 200) + 1)
    const h = { headers: { 'X-Forwarded-For': addr } }
    const statuses = []
    for (let i = 0; i < 5; i++) {
      const r = await call(`/oauth/authorize?response_type=code&client_id=${consentClient.body.client_id}&redirect_uri=${encodeURIComponent(REDIR)}&code_challenge=${challenge}&code_challenge_method=S256`, h, limBase)
      statuses.push(r.status)
    }
    check('authorize limited per client address', statuses.includes(429), statuses.join(','))
    const tokStatuses = []
    for (let i = 0; i < 5; i++) {
      const r = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', client_id: consentClient.body.client_id, redirect_uri: REDIR, code_verifier: verifier }, h.headers), limBase)
      tokStatuses.push(r.status)
    }
    check('token limited per client address', tokStatuses.includes(429), tokStatuses.join(','))
    const regStatuses = []
    for (let i = 0; i < 5; i++) {
      const r = await call('/oauth/clients/register', JSON_POST({ client_name: 'L', redirect_uris: [REDIR], client_type: 'public' }, h.headers), limBase)
      regStatuses.push(r.status)
    }
    check('registration limited per client address', regStatuses.includes(429), regStatuses.join(','))
  } finally { await stop(lim) }

  // ---- 12. secrets stay out of logs, locations, errors and SQL history ----
  const MARK = 'SEKRET' + crypto.randomBytes(6).toString('hex')
  const M_CODE = 'LOGCODE' + crypto.randomBytes(5).toString('hex')
  const M_VER = 'LOGVER' + crypto.randomBytes(5).toString('hex')
  const M_SECRET = 'LOGSEC' + crypto.randomBytes(5).toString('hex')
  const M_TOKEN = 'LOGTOK' + crypto.randomBytes(5).toString('hex')
  const logVer = (M_VER + 'A'.repeat(60)).slice(0, 60)
  const logChallenge = sha(logVer)
  const logClient = await register('LogClient', [REDIR], 'confidential')
  const logId = logClient.body.client_id
  sql(`update auth.oauth_clients set client_secret_hash='${sha(M_SECRET)}' where id='${logId}'`)
  const logAuthQ = new URLSearchParams({ response_type: 'code', client_id: logId, redirect_uri: REDIR, code_challenge: logChallenge, code_challenge_method: 'S256', scope: 'openid email profile', state: 'st1', nonce: 'nlog' })
  const logAuthorize = await call('/oauth/authorize?' + logAuthQ.toString())
  const logAuthId = authId(logAuthorize)
  await call(`/oauth/authorizations/${logAuthId}`, { headers: bearer(u.token) })
  const logConsent = await approve(logAuthId, u.token)
  const logCode = new URL(logConsent.body.redirect_url).searchParams.get('code')
  const logToken = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: logCode, redirect_uri: REDIR, code_verifier: logVer }, { Authorization: b64Basic(logId, M_SECRET) }))
  check('marker round exchanged token', logToken.status === 200)
  const logRefresh = await call('/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: logToken.body.refresh_token }, { Authorization: b64Basic(logId, M_SECRET) }))
  check('marker round refreshed token', logRefresh.status === 200)
  const logTokenValues = [logCode, logToken.body.access_token, logToken.body.refresh_token, logToken.body.id_token,
    logRefresh.body.access_token, logRefresh.body.refresh_token, logClient.body.client_secret, csec, csec && fl.code]
  const markValues = [MARK, M_CODE, M_VER, M_SECRET, M_TOKEN]
  const hostileQ = new URLSearchParams({ response_type: 'code', client_id: cid, redirect_uri: REDIR, code_challenge: challenge, code_challenge_method: 'S256', state: 'st1',
    code: M_CODE, code_verifier: M_VER, client_secret: M_SECRET, access_token: M_TOKEN, refresh_token: M_TOKEN, id_token: M_TOKEN })
  const hostileAuth = await call('/oauth/authorize?' + hostileQ.toString(), { headers: { 'X-Forwarded-For': '198.51.100.7' } })
  const hostileLoc = hostileAuth.headers.get('location') || ''
  for (const v of [...markValues, ...logTokenValues]) {
    if (!v) continue
    if (hostileLoc.includes(v)) { check('Location header never carries secrets', false, v.slice(0, 12)); break }
  }
  const badTokDer = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: M_CODE, redirect_uri: REDIR, code_verifier: M_VER }, { Authorization: b64Basic(logId, 'bad' + M_SECRET) }))
  check('token error does not echo markers', !markValues.some(v => badTokDer.text.includes(v)))
  const badAuthDer = await call('/oauth/authorize?response_type=token&client_id=' + cid + '&redirect_uri=' + encodeURIComponent(REDIR) + '&code_challenge=' + challenge + '&code_challenge_method=S256&code=' + M_CODE + '&code_verifier=' + M_VER)
  const badAuthLoc = badAuthDer.headers.get('location') || ''
  check('authorize error Location does not echo markers', !markValues.some(v => badAuthLoc.includes(v)))
  const login = await fetch(`${U}/api/login`, JSON_POST({ username: 'owner', password: 'correct-horse-battery' }, { 'x-bloodbase': '1', origin: U }))
  const ck = (login.headers.get('set-cookie') || '').split(';')[0]
  const logs = await (await fetch(`${U}/api/logs/list?limit=2000`, { headers: { cookie: ck, 'x-bloodbase': '1' } })).text()
  const leak = (hay, values) => values.find(v => v && hay.includes(v)) || ''
  const logLeak = leak(logs, [...markValues, ...logTokenValues])
  check('request log never carries markers, codes, verifiers, secrets or tokens', !logLeak, logLeak ? logLeak.slice(0, 16) : '')
  const stderrLeak = leak(server.log(), [...markValues, ...logTokenValues])
  check('server stderr never carries markers, codes, verifiers, secrets or tokens', !stderrLeak, stderrLeak ? stderrLeak.slice(0, 16) : '')
  check('client secret never in server stderr', !server.log().includes(csec))
  check('code never in server stderr', !server.log().includes(fl.code))
  let histText = ''
  try {
    if (sqlP("select coalesce(to_regclass('bloodbase.sql_history')::text,'')") !== '') {
      histText = sqlP("select coalesce(string_agg(coalesce(body,'')||' '||coalesce(error,''),' '),'') from bloodbase.sql_history")
    }
  } catch {}
  const histLeak = leak(histText, [...markValues, ...logTokenValues])
  check('bloodbase.sql_history never carries markers or secrets', !histLeak, histLeak ? histLeak.slice(0, 16) : '')
  const statQueries = sqlP("select coalesce(string_agg(query,' '),'') from public.pg_stat_statements")
  const statLeak = leak(statQueries, [...markValues, ...logTokenValues])
  check('pg_stat_statements query text never carries secrets', !statLeak, statLeak ? statLeak.slice(0, 16) : '')

  // ---- 13. discovery ----
  for (const path of ['/.well-known/oauth-authorization-server/auth/v1', '/auth/v1/.well-known/oauth-authorization-server', '/auth/v1/.well-known/openid-configuration']) {
    const r = await call(path, {}, U)
    eq(`discovery ${path} 200`, r.status, 200)
    eq(`discovery ${path} issuer`, r.body.issuer, `http://127.0.0.1:${PORT}/auth/v1`)
    eq(`discovery ${path} authorization_endpoint`, r.body.authorization_endpoint, `http://127.0.0.1:${PORT}/auth/v1/oauth/authorize`)
  }

  // ---- admin CRUD ----
  const ac = await call('/admin/oauth/clients', JSON_POST({ client_name: 'AdminClient', redirect_uris: ['https://app.example/cb'], client_type: 'confidential' }, admin))
  eq('admin create 201', ac.status, 201)
  eq('admin create registration_type', ac.body.registration_type, 'manual')
  const aidc = ac.body.client_id
  eq('admin get 200', (await call(`/admin/oauth/clients/${aidc}`, { headers: admin })).status, 200)
  const upd = await call(`/admin/oauth/clients/${aidc}`, { ...JSON_POST({ client_name: 'Renamed' }), method: 'PUT', headers: admin })
  eq('admin update 200', upd.status, 200)
  eq('admin update name', upd.body.client_name, 'Renamed')
  const regen = await call(`/admin/oauth/clients/${aidc}/regenerate_secret`, { method: 'POST', headers: admin })
  eq('admin regenerate_secret 200', regen.status, 200)
  check('admin regenerate changed secret', regen.body.client_secret !== ac.body.client_secret)
  eq('secret hash updated', sql(`select client_secret_hash from auth.oauth_clients where id='${aidc}'`), sha(regen.body.client_secret))
  // PUT transitions: confidential -> public drops the secret; public -> confidential needs regenerate_secret.
  const uriA = 'https://app.example/a', uriB = 'https://app.example/b'
  const tr = await call('/admin/oauth/clients', JSON_POST({ client_name: 'Transitions', redirect_uris: [uriA, uriB], client_type: 'confidential' }, admin))
  eq('transition client created', tr.status, 201)
  const trId = tr.body.client_id, trSecret = tr.body.client_secret
  const updUser = await signup('upd')
  const pendingA = new URL((await call(`/oauth/authorize?response_type=code&client_id=${trId}&redirect_uri=${encodeURIComponent(uriA)}&code_challenge=${challenge}&code_challenge_method=S256&scope=email&state=s`)).headers.get('location')).searchParams.get('authorization_id')
  const pendingB = new URL((await call(`/oauth/authorize?response_type=code&client_id=${trId}&redirect_uri=${encodeURIComponent(uriB)}&code_challenge=${challenge}&code_challenge_method=S256&scope=email&state=s`)).headers.get('location')).searchParams.get('authorization_id')
  const toPub = await call(`/admin/oauth/clients/${trId}`, { ...JSON_POST({ client_type: 'public' }), method: 'PUT', headers: admin })
  eq('PUT confidential to public 200', toPub.status, 200)
  eq('PUT to public sets client_type', toPub.body.client_type, 'public')
  eq('PUT to public sets method none', toPub.body.token_endpoint_auth_method, 'none')
  eq('PUT to public clears secret hash', sql(`select coalesce(client_secret_hash,'') from auth.oauth_clients where id='${trId}'`), '')
  eq('old secret refused after public', errCode(await call('/oauth/token', FORM_POST({ grant_type: 'bogus' }, { Authorization: b64Basic(trId, trSecret) }))), 'invalid_credentials')
  const toConf = await call(`/admin/oauth/clients/${trId}`, { ...JSON_POST({ client_type: 'confidential' }), method: 'PUT', headers: admin })
  eq('PUT public to confidential 200', toConf.status, 200)
  eq('PUT to confidential sets method basic', toConf.body.token_endpoint_auth_method, 'client_secret_basic')
  eq('PUT to confidential has no secret yet', sql(`select coalesce(client_secret_hash,'') from auth.oauth_clients where id='${trId}'`), '')
  eq('confidential without new secret cannot authenticate', errCode(await call('/oauth/token', FORM_POST({ grant_type: 'bogus' }, { Authorization: b64Basic(trId, trSecret) }))), 'invalid_credentials')
  const trRegen = await call(`/admin/oauth/clients/${trId}/regenerate_secret`, { method: 'POST', headers: admin })
  eq('regenerate_secret gives new secret', trRegen.status, 200)
  check('new secret differs from old', trRegen.body.client_secret && trRegen.body.client_secret !== trSecret)
  eq('new secret authenticates', errCode(await call('/oauth/token', FORM_POST({ grant_type: 'bogus' }, { Authorization: b64Basic(trId, trRegen.body.client_secret) }))), 'unsupported_grant_type')
  // Removing a redirect address invalidates pending authorizations that use it.
  const dropB = await call(`/admin/oauth/clients/${trId}`, { ...JSON_POST({ redirect_uris: [uriA] }), method: 'PUT', headers: admin })
  eq('PUT redirect list 200', dropB.status, 200)
  eq('pending authorization with removed redirect is invalid', (await call(`/oauth/authorizations/${pendingB}`, { headers: bearer(updUser.token) })).status, 400)
  eq('pending authorization with kept redirect still valid', (await call(`/oauth/authorizations/${pendingA}`, { headers: bearer(updUser.token) })).status, 200)
  eq('removed redirect can no longer authorize', (await call(`/oauth/authorize?response_type=code&client_id=${trId}&redirect_uri=${encodeURIComponent(uriB)}&code_challenge=${challenge}&code_challenge_method=S256&scope=email&state=s`)).status, 400)
  // Admin list ignores paging like the official server (no paging headers).
  const listR = await call('/admin/oauth/clients?page=1&per_page=2', { headers: admin })
  eq('admin list paged query 200', listR.status, 200)
  eq('official list has no x-total-count', listR.headers.get('x-total-count'), null)
  eq('official list has no link header', listR.headers.get('link'), null)

  // ---- 11. old authorization rows are swept in bounded batches by authorize ----
  const sweepTag = 'sw' + crypto.randomBytes(4).toString('hex')
  sql("delete from auth.oauth_authorizations where expires_at < now() - interval '30 days'")
  const sweepUser = await signup('sweep')
  const sweepFlow = await fullFlow('sweepused', mcp.body.client_id, '', sweepUser.token, 'email')
  const usedId = sweepFlow.id
  sql(`insert into auth.oauth_authorizations (id, authorization_id, client_id, redirect_uri, scope, status, created_at, expires_at)
       select gen_random_uuid(), '${sweepTag}'||i, '${mcp.body.client_id}'::uuid, '${REDIR}', 'email', 'pending'::auth.oauth_authorization_status,
              now() - interval '101 days', now() - interval '100 days' from generate_series(1, 1100) i`)
  sql(`insert into auth.oauth_authorizations (id, authorization_id, client_id, redirect_uri, scope, status, created_at, expires_at, authorization_code, approved_at) values
       (gen_random_uuid(), '${sweepTag}keep', '${mcp.body.client_id}'::uuid, '${REDIR}', 'email', 'expired'::auth.oauth_authorization_status, now() - interval '20 minutes', now() - interval '10 minutes', 'keepcodehash', now() - interval '10 minutes'),
       (gen_random_uuid(), '${sweepTag}gone', '${mcp.body.client_id}'::uuid, '${REDIR}', 'email', 'expired'::auth.oauth_authorization_status, now() - interval '201 days', now() - interval '200 days', 'gonecodehash', now() - interval '2 hours'),
       (gen_random_uuid(), '${sweepTag}live', '${mcp.body.client_id}'::uuid, '${REDIR}', 'email', 'pending'::auth.oauth_authorization_status, now(), now() + interval '5 minutes', null, null)`)
  const sweepSrv = await start(8708)
  try {
    const sweepBase = 'http://127.0.0.1:8708/auth/v1'
    await call(`/oauth/authorize?response_type=code&client_id=${mcp.body.client_id}&redirect_uri=${encodeURIComponent(REDIR)}&code_challenge=${challenge}&code_challenge_method=S256&scope=email&state=s`, {}, sweepBase)
    const before = Number(sql(`select count(*) from auth.oauth_authorizations where authorization_id like '${sweepTag}%'`))
    const removed = 1100 - Number(sql(`select count(*) from auth.oauth_authorizations where authorization_id like '${sweepTag}%' and authorization_id not in ('${sweepTag}keep','${sweepTag}gone','${sweepTag}live')`))
    check('sweep removes at most 1000 rows', removed > 0 && removed <= 1000, `removed=${removed}`)
    check('sweep leaves the rest for later', Number(sql(`select count(*) from auth.oauth_authorizations where authorization_id like '${sweepTag}%' and authorization_id not in ('${sweepTag}keep','${sweepTag}gone','${sweepTag}live')`)) >= 100)
    eq('sweep keeps a used code row for one hour', sql(`select count(*) from auth.oauth_authorizations where authorization_id='${sweepTag}keep'`), '1')
    eq('sweep deletes a used code row older than one hour', sql(`select count(*) from auth.oauth_authorizations where authorization_id='${sweepTag}gone'`), '0')
    eq('sweep keeps an unexpired pending row', sql(`select count(*) from auth.oauth_authorizations where authorization_id='${sweepTag}live'`), '1')
    eq('sweep keeps the just-used exchange row', sql(`select count(*) from auth.oauth_authorizations where authorization_id='${usedId}'`), '1')
    await call(`/oauth/authorize?response_type=code&client_id=${mcp.body.client_id}&redirect_uri=${encodeURIComponent(REDIR)}&code_challenge=${challenge}&code_challenge_method=S256&scope=email&state=s`, {}, sweepBase)
    eq('sweep runs at most once a minute', `${before}/${Number(sql(`select count(*) from auth.oauth_authorizations where authorization_id like '${sweepTag}%'`))}`, `${before}/${before}`)
  } finally {
    await stop(sweepSrv)
    sql(`delete from auth.oauth_authorizations where authorization_id like '${sweepTag}%'`)
  }

  // ---- off by default ----
  const offSrv = await start(8706, { GOTRUE_OAUTH_SERVER_ENABLED: 'false' })
  try {
    const ob = 'http://127.0.0.1:8706'
    eq('when off, /auth/v1 discovery is 404', errCode(await call('/auth/v1/.well-known/oauth-authorization-server', {}, ob)), 'not_found')
    eq('when off, /oauth/clients/register is 404', errCode(await call('/auth/v1/oauth/clients/register', JSON_POST({}), ob)), 'not_found')
    eq('when off, /oauth/authorize is 404', errCode(await call('/auth/v1/oauth/authorize', {}, ob)), 'not_found')
    eq('when off, /user/oauth/grants is 404', errCode(await call('/auth/v1/user/oauth/grants', {}, ob)), 'not_found')
    // A client token issued earlier is still restricted while the server is switched off.
    const offFlow = await fullFlow('offguard', mcp.body.client_id, '', u.token, 'email')
    const offHdr = bearer(offFlow.t.body.access_token)
    eq('when off, client token cannot PUT /user', errCode(await call('/auth/v1/user', { ...JSON_POST({ data: { x: 1 } }), method: 'PUT', headers: { ...offHdr, 'content-type': 'application/json' } }, ob)), 'no_authorization')
    eq('when off, client token still reads /user', (await call('/auth/v1/user', { headers: offHdr }, ob)).status, 200)
  } finally { await stop(offSrv) }

  // ---- comparison with the official server ----
  function shape(r) {
    if (Array.isArray(r.body)) return '[]:' + (r.body.length ? Object.keys(r.body[0]).sort().join(',') : '')
    return fields(r)
  }
  let reqSeq = 0
  function cres(ctx, path, opts = {}, root = false) {
    const headers = { ...(opts.headers || {}), 'X-Forwarded-For': `198.18.${Math.floor(reqSeq / 250)}.${(reqSeq % 250) + 1}` }
    reqSeq++
    return call(path, { ...opts, headers }, root ? ctx.root : ctx.base)
  }
  async function makeCmpCode(ctx, clientId, scope = 'openid email profile', method = 'S256', v = verifier) {
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIR, code_challenge: method === 'plain' ? v : sha(v), code_challenge_method: method, scope, state: 'st1', nonce: 'n1' })
    const a = await cres(ctx, '/oauth/authorize?' + q.toString())
    const id = a.headers.get('location') ? new URL(a.headers.get('location')).searchParams.get('authorization_id') : ''
    const d = await cres(ctx, `/oauth/authorizations/${id}`, { headers: bearer(ctx.userToken) })
    if (d.body && d.body.redirect_url) return new URL(d.body.redirect_url).searchParams.get('code')
    const c = await cres(ctx, `/oauth/authorizations/${id}/consent`, JSON_POST({ action: 'approve' }, bearer(ctx.userToken)))
    return c.body && c.body.redirect_url ? new URL(c.body.redirect_url).searchParams.get('code') : ''
  }
  async function cmpSetup(base, root) {
    const email = unique('cmp') + '@example.com'
    const su = await call('/signup', JSON_POST({ email, password: 'password123456' }), base)
    const reg = await call('/oauth/clients/register', JSON_POST({ client_name: 'Cmp Conf', redirect_uris: [REDIR], client_type: 'confidential' }), base)
    const pub = await call('/oauth/clients/register', JSON_POST({ client_name: 'Cmp Pub', redirect_uris: [REDIR], client_type: 'public' }), base)
    const ctx = { base, root, email, userToken: su.body.access_token, refresh: su.body.refresh_token, userId: su.body.user && su.body.user.id, cid: reg.body.client_id, csec: reg.body.client_secret, pub: pub.body.client_id }
    const code = await makeCmpCode(ctx, ctx.pub)
    const tok = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code, redirect_uri: REDIR, code_verifier: verifier, client_id: ctx.pub }), base)
    ctx.clientAccess = tok.body.access_token
    ctx.clientRefresh = tok.body.refresh_token
    ctx.code = await makeCmpCode(ctx, ctx.pub)
    return ctx
  }
  const oCtx = await cmpSetup(OFFICIAL, OFFICIAL)
  const pCtx = await cmpSetup(AUTH, U)
  // metadata field-by-field comparison with the official server
  async function metaCmpFlow(ctx, data) {
    const email = unique('mcmp') + '@example.com'
    const su = await call('/signup', JSON_POST({ email, password: 'password123456', data }), ctx.base)
    const code = await makeCmpCode({ ...ctx, userToken: su.body.access_token }, ctx.pub)
    const t = await call('/oauth/token', FORM_POST({ grant_type: 'authorization_code', code, redirect_uri: REDIR, code_verifier: verifier, client_id: ctx.pub }), ctx.base)
    const ui = await call('/oauth/userinfo', { headers: bearer(t.body.access_token) }, ctx.base)
    return { email, idc: claimsOf(t.body.id_token), ui: ui.body }
  }
  const metaVariants = [
    ['none', {}], ['full_name', { full_name: 'Full Name' }], ['name', { name: 'Name One' }],
    ['user_name', { user_name: 'u1' }], ['preferred', { preferred_username: 'pref1' }],
    ['avatar', { avatar_url: 'https://x.example/a.png' }], ['picture', { picture: 'https://x.example/p.png' }],
    ['both', { name: 'N', picture: 'https://x/p', avatar_url: 'https://x/a', preferred_username: 'p' }],
    ['hostile', { name: 123, full_name: { a: 1 }, avatar_url: ['x'], picture: true, preferred_username: 42 }],
    ['big', { name: 'N'.repeat(10000), picture: 'https://x/' + 'a'.repeat(10000) }]
  ]
  for (const [label, data] of metaVariants) {
    const [o, p] = await Promise.all([metaCmpFlow(oCtx, data), metaCmpFlow(pCtx, data)])
    const norm = (v, email) => JSON.stringify(v).split(email).join('<email>')
    const keysOf = obj => Object.keys(obj).filter(k => !['sub', 'updated_at'].includes(k)).sort().join(',')
    const checks = [
      ['id keys', keysOf(o.idc) === keysOf(p.idc), `${keysOf(o.idc)} vs ${keysOf(p.idc)}`],
      ['userinfo keys', Object.keys(o.ui).sort().join(',') === Object.keys(p.ui).sort().join(','), `${Object.keys(o.ui).sort().join(',')} vs ${Object.keys(p.ui).sort().join(',')}`],
      ['id name', norm(o.idc.name, o.email) === norm(p.idc.name, p.email), `${o.idc.name} vs ${p.idc.name}`],
      ['id picture', JSON.stringify(o.idc.picture) === JSON.stringify(p.idc.picture), `${o.idc.picture} vs ${p.idc.picture}`],
      ['id preferred', JSON.stringify(o.idc.preferred_username) === JSON.stringify(p.idc.preferred_username), `${o.idc.preferred_username} vs ${p.idc.preferred_username}`],
      ['id phone verified', o.idc.phone_number_verified === p.idc.phone_number_verified, `${o.idc.phone_number_verified} vs ${p.idc.phone_number_verified}`],
      ['ui name', norm(o.ui.name, o.email) === norm(p.ui.name, p.email), `${o.ui.name} vs ${p.ui.name}`],
      ['ui picture', JSON.stringify(o.ui.picture) === JSON.stringify(p.ui.picture), `${o.ui.picture} vs ${p.ui.picture}`],
      ['ui preferred', JSON.stringify(o.ui.preferred_username) === JSON.stringify(p.ui.preferred_username), `${o.ui.preferred_username} vs ${p.ui.preferred_username}`],
      ['metadata fields', Object.keys(o.ui.user_metadata || {}).sort().join(',') === Object.keys(p.ui.user_metadata || {}).sort().join(','), `${Object.keys(o.ui.user_metadata || {}).sort().join(',')} vs ${Object.keys(p.ui.user_metadata || {}).sort().join(',')}`]
    ]
    const bad = checks.find(c => !c[1])
    check(`metadata compare ${label}`, !bad, bad ? `${bad[0]}: ${JSON.stringify(bad[2]).slice(0, 200)}` : '')
  }

  const cmpList = []
  const addCmp = (name, fn) => cmpList.push([name, fn])
  const authQ = (ctx, over = {}) => {
    const p = { response_type: 'code', client_id: ctx.cid, redirect_uri: REDIR, code_challenge: challenge, code_challenge_method: 'S256', state: 'st1', ...over }
    for (const k of Object.keys(p)) if (p[k] === undefined) delete p[k]
    return '/oauth/authorize?' + new URLSearchParams(p).toString()
  }
  addCmp('discovery root', (ctx, ours) => cres(ctx, ours ? '/.well-known/oauth-authorization-server/auth/v1' : '/.well-known/oauth-authorization-server', {}, true))
  addCmp('discovery auth well-known', (ctx) => cres(ctx, '/.well-known/oauth-authorization-server'))
  addCmp('discovery openid configuration', (ctx) => cres(ctx, '/.well-known/openid-configuration'))
  addCmp('discovery jwks', (ctx, ours) => cres(ctx, ours ? '/auth/v1/.well-known/jwks.json' : '/.well-known/jwks.json', {}, true))
  addCmp('authorize unknown client', (ctx) => cres(ctx, authQ(ctx, { client_id: 'nope' })))
  addCmp('authorize missing client_id', (ctx) => cres(ctx, authQ(ctx, { client_id: undefined })))
  addCmp('authorize empty client_id', (ctx) => cres(ctx, authQ(ctx, { client_id: '' })))
  addCmp('authorize bad redirect', (ctx) => cres(ctx, authQ(ctx, { redirect_uri: 'https://evil.example/cb' })))
  addCmp('authorize missing redirect', (ctx) => cres(ctx, authQ(ctx, { redirect_uri: undefined })))
  addCmp('authorize empty redirect', (ctx) => cres(ctx, authQ(ctx, { redirect_uri: '' })))
  addCmp('authorize javascript redirect', (ctx) => cres(ctx, authQ(ctx, { redirect_uri: 'javascript:alert(1)' })))
  addCmp('authorize missing response_type', (ctx) => cres(ctx, authQ(ctx, { response_type: undefined })))
  addCmp('authorize token response_type', (ctx) => cres(ctx, authQ(ctx, { response_type: 'token' })))
  addCmp('authorize empty response_type', (ctx) => cres(ctx, authQ(ctx, { response_type: '' })))
  addCmp('authorize missing challenge', (ctx) => cres(ctx, authQ(ctx, { code_challenge: undefined })))
  addCmp('authorize empty challenge', (ctx) => cres(ctx, authQ(ctx, { code_challenge: '' })))
  addCmp('authorize short challenge', (ctx) => cres(ctx, authQ(ctx, { code_challenge: 'abc' })))
  addCmp('authorize long challenge', (ctx) => cres(ctx, authQ(ctx, { code_challenge: 'a'.repeat(129) })))
  addCmp('authorize missing method', (ctx) => cres(ctx, authQ(ctx, { code_challenge_method: undefined })))
  addCmp('authorize bad method', (ctx) => cres(ctx, authQ(ctx, { code_challenge_method: 'MD5' })))
  addCmp('authorize lower s256 method', (ctx) => cres(ctx, authQ(ctx, { code_challenge_method: 's256' })))
  addCmp('authorize unsupported scope', (ctx) => cres(ctx, authQ(ctx, { scope: 'openid admin' })))
  addCmp('authorize empty scope', (ctx) => cres(ctx, authQ(ctx, { scope: '' })))
  addCmp('authorize state too long', (ctx) => cres(ctx, authQ(ctx, { state: 's'.repeat(4097) })))
  addCmp('authorize nonce too long', (ctx) => cres(ctx, authQ(ctx, { nonce: 'n'.repeat(256) })))
  addCmp('authorize resource too long', (ctx) => cres(ctx, authQ(ctx, { resource: 'r'.repeat(2049) })))
  addCmp('authorize valid', (ctx) => cres(ctx, authQ(ctx, {})))
  addCmp('authorize valid public', (ctx) => cres(ctx, authQ(ctx, { client_id: ctx.pub })))
  addCmp('authorize valid plain', (ctx) => cres(ctx, authQ(ctx, { code_challenge: verifier, code_challenge_method: 'plain' })))
  addCmp('token unknown client', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', client_id: '00000000-0000-4000-8000-000000000000', redirect_uri: REDIR, code_verifier: verifier })))
  addCmp('token malformed client', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', client_id: 'nope', redirect_uri: REDIR, code_verifier: verifier })))
  addCmp('token missing client', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', redirect_uri: REDIR, code_verifier: verifier })))
  addCmp('token wrong basic secret', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', redirect_uri: REDIR, code_verifier: verifier }, { Authorization: b64Basic(ctx.cid, 'wrong') })))
  addCmp('token wrong auth method', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', client_id: ctx.cid, client_secret: ctx.csec, redirect_uri: REDIR, code_verifier: verifier })))
  addCmp('token public with secret', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', client_id: ctx.pub, client_secret: 'abc', redirect_uri: REDIR, code_verifier: verifier })))
  addCmp('token missing grant_type', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ client_id: ctx.pub })))
  addCmp('token bogus grant_type', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'bogus', client_id: ctx.pub })))
  addCmp('token empty grant_type', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: '', client_id: ctx.pub })))
  addCmp('token auth code missing', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', client_id: ctx.pub, redirect_uri: REDIR, code_verifier: verifier })))
  addCmp('token auth code unknown', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'wrong', client_id: ctx.pub, redirect_uri: REDIR, code_verifier: verifier })))
  addCmp('token short verifier', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'wrong', client_id: ctx.pub, redirect_uri: REDIR, code_verifier: 'short' })))
  addCmp('token invalid verifier chars', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'wrong', client_id: ctx.pub, redirect_uri: REDIR, code_verifier: '!'.repeat(43) })))
  addCmp('token missing redirect', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'wrong', client_id: ctx.pub, code_verifier: verifier })))
  addCmp('token malformed basic', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', redirect_uri: REDIR, code_verifier: verifier }, { Authorization: 'Basic !!!' })))
  addCmp('token basic without colon', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', redirect_uri: REDIR, code_verifier: verifier }, { Authorization: 'Basic ' + Buffer.from('nocolon').toString('base64') })))
  addCmp('token basic plus same form id', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', client_id: ctx.cid, redirect_uri: REDIR, code_verifier: verifier }, { Authorization: b64Basic(ctx.cid, ctx.csec) })))
  addCmp('token basic plus different form id', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: 'x', client_id: ctx.pub, redirect_uri: REDIR, code_verifier: verifier }, { Authorization: b64Basic(ctx.cid, ctx.csec) })))
  addCmp('token refresh missing', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'refresh_token', client_id: ctx.pub })))
  addCmp('token refresh short', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: 'short', client_id: ctx.pub })))
  addCmp('token refresh unknown', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: 'abcdefghijkl', client_id: ctx.pub })))
  addCmp('token normal refresh at oauth', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: ctx.refresh, client_id: ctx.pub })))
  addCmp('token wrong client refresh', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: ctx.clientRefresh, redirect_uri: REDIR }, { Authorization: b64Basic(ctx.cid, ctx.csec) })))
  addCmp('token success exchange', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'authorization_code', code: ctx.code, client_id: ctx.pub, redirect_uri: REDIR, code_verifier: verifier })))
  addCmp('token success refresh', (ctx) => cres(ctx, '/oauth/token', FORM_POST({ grant_type: 'refresh_token', refresh_token: ctx.clientRefresh, client_id: ctx.pub })))
  addCmp('admin list no auth', (ctx) => cres(ctx, '/admin/oauth/clients'))
  addCmp('admin list service_role', (ctx) => cres(ctx, '/admin/oauth/clients', { headers: bearer(SERVICE_KEY) }))
  addCmp('admin create no auth', (ctx) => cres(ctx, '/admin/oauth/clients', JSON_POST({ client_name: 'X', redirect_uris: [REDIR] })))
  addCmp('admin create missing redirects', (ctx) => cres(ctx, '/admin/oauth/clients', JSON_POST({ client_name: 'X' }, bearer(SERVICE_KEY))))
  addCmp('admin create invalid json', (ctx) => cres(ctx, '/admin/oauth/clients', { method: 'POST', headers: { 'content-type': 'application/json', ...bearer(SERVICE_KEY) }, body: '{' }))
  addCmp('admin create bad redirect', (ctx) => cres(ctx, '/admin/oauth/clients', JSON_POST({ client_name: 'X', redirect_uris: ['javascript:alert(1)'] }, bearer(SERVICE_KEY))))
  addCmp('admin create bad client_type', (ctx) => cres(ctx, '/admin/oauth/clients', JSON_POST({ client_name: 'X', redirect_uris: [REDIR], client_type: 'weird' }, bearer(SERVICE_KEY))))
  addCmp('admin create inconsistent method', (ctx) => cres(ctx, '/admin/oauth/clients', JSON_POST({ client_name: 'X', redirect_uris: [REDIR], client_type: 'confidential', token_endpoint_auth_method: 'none' }, bearer(SERVICE_KEY))))
  addCmp('admin create javascript client_uri', (ctx) => cres(ctx, '/admin/oauth/clients', JSON_POST({ client_name: 'X', redirect_uris: [REDIR], client_uri: 'javascript:alert(1)' }, bearer(SERVICE_KEY))))
  addCmp('admin create data logo_uri', (ctx) => cres(ctx, '/admin/oauth/clients', JSON_POST({ client_name: 'X', redirect_uris: [REDIR], logo_uri: 'data:image/png;base64,AA' }, bearer(SERVICE_KEY))))
  addCmp('admin create valid', (ctx) => cres(ctx, '/admin/oauth/clients', JSON_POST({ client_name: 'CmpAdmin', redirect_uris: [REDIR], client_type: 'confidential' }, bearer(SERVICE_KEY))))
  addCmp('admin get unknown', (ctx) => cres(ctx, '/admin/oauth/clients/00000000-0000-4000-8000-000000000000', { headers: bearer(SERVICE_KEY) }))
  addCmp('admin get bad id', (ctx) => cres(ctx, '/admin/oauth/clients/nope', { headers: bearer(SERVICE_KEY) }))
  addCmp('admin put unknown', (ctx) => cres(ctx, '/admin/oauth/clients/00000000-0000-4000-8000-000000000000', { ...JSON_POST({ client_name: 'X' }, bearer(SERVICE_KEY)), method: 'PUT' }))
  addCmp('admin update name chain', async (ctx) => {
    const c = await cres(ctx, '/admin/oauth/clients', JSON_POST({ client_name: 'Chain', redirect_uris: [REDIR] }, bearer(SERVICE_KEY)))
    return cres(ctx, `/admin/oauth/clients/${c.body.client_id}`, { ...JSON_POST({ client_name: 'Renamed' }, bearer(SERVICE_KEY)), method: 'PUT' })
  })
  addCmp('admin update to public chain', async (ctx) => {
    const c = await cres(ctx, '/admin/oauth/clients', JSON_POST({ client_name: 'ChainPub', redirect_uris: [REDIR] }, bearer(SERVICE_KEY)))
    return cres(ctx, `/admin/oauth/clients/${c.body.client_id}`, { ...JSON_POST({ client_type: 'public' }, bearer(SERVICE_KEY)), method: 'PUT' })
  })
  addCmp('admin regenerate chain', async (ctx) => {
    const c = await cres(ctx, '/admin/oauth/clients', JSON_POST({ client_name: 'ChainRegen', redirect_uris: [REDIR] }, bearer(SERVICE_KEY)))
    return cres(ctx, `/admin/oauth/clients/${c.body.client_id}/regenerate_secret`, { method: 'POST', headers: bearer(SERVICE_KEY) })
  })
  addCmp('admin delete chain', async (ctx) => {
    const c = await cres(ctx, '/admin/oauth/clients', JSON_POST({ client_name: 'ChainDel', redirect_uris: [REDIR] }, bearer(SERVICE_KEY)))
    return cres(ctx, `/admin/oauth/clients/${c.body.client_id}`, { method: 'DELETE', headers: bearer(SERVICE_KEY) })
  })
  addCmp('admin delete unknown', (ctx) => cres(ctx, '/admin/oauth/clients/00000000-0000-4000-8000-000000000000', { method: 'DELETE', headers: bearer(SERVICE_KEY) }))
  addCmp('admin regenerate unknown', (ctx) => cres(ctx, '/admin/oauth/clients/00000000-0000-4000-8000-000000000000/regenerate_secret', { method: 'POST', headers: bearer(SERVICE_KEY) }))
  addCmp('registration missing redirect_uris', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public' })))
  addCmp('registration empty redirect_uris', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: [] })))
  addCmp('registration javascript', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: ['javascript:alert(1)'] })))
  addCmp('registration data', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: ['data:text/html,x'] })))
  addCmp('registration fragment', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: ['https://a.example/cb#f'] })))
  addCmp('registration newline', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: ['https://a.example/cb\n'] })))
  addCmp('registration http evil', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: ['http://evil.example/cb'] })))
  addCmp('registration 127 evil', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: ['http://127.0.0.1.evil.example/cb'] })))
  addCmp('registration foo localhost', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: ['http://foo.localhost/cb'] })))
  addCmp('registration userinfo localhost', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: ['http://a@localhost/cb'] })))
  addCmp('registration custom single slash', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: ['com.example.app:/cb'] })))
  addCmp('registration blob', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: ['blob:https://a.example/x'] })))
  addCmp('registration myapp valid', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: ['myapp://cb'] })))
  addCmp('registration upper https', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: ['HTTPS://A.Example/cb'] })))
  addCmp('registration space path', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: ['https://a.example/cb with space'] })))
  addCmp('registration too many redirects', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a${i}.example/cb`) })))
  addCmp('registration long name', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'A'.repeat(1025), client_type: 'public', redirect_uris: [REDIR] })))
  addCmp('registration bad client_type', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'weird', redirect_uris: [REDIR] })))
  addCmp('registration confidential none', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'confidential', token_endpoint_auth_method: 'none', redirect_uris: [REDIR] })))
  addCmp('registration public basic', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', token_endpoint_auth_method: 'client_secret_basic', redirect_uris: [REDIR] })))
  addCmp('registration none no client_type', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', token_endpoint_auth_method: 'none', redirect_uris: [REDIR] })))
  addCmp('registration bad grant_types', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', grant_types: ['client_credentials'], redirect_uris: [REDIR] })))
  addCmp('registration javascript client_uri', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', client_uri: 'javascript:alert(1)', redirect_uris: [REDIR] })))
  addCmp('registration data logo_uri', (ctx) => cres(ctx, '/oauth/clients/register', JSON_POST({ client_name: 'X', client_type: 'public', logo_uri: 'data:image/png;base64,AA', redirect_uris: [REDIR] })))
  addCmp('registration huge body', (ctx) => cres(ctx, '/oauth/clients/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(70000) }))
  addCmp('registration invalid json', (ctx) => cres(ctx, '/oauth/clients/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' }))
  addCmp('grants get no auth', (ctx) => cres(ctx, '/user/oauth/grants'))
  addCmp('grants get user', (ctx) => cres(ctx, '/user/oauth/grants', { headers: bearer(ctx.userToken) }))
  addCmp('grants delete no auth', (ctx) => cres(ctx, `/user/oauth/grants?client_id=${ctx.pub}`, { method: 'DELETE' }))
  addCmp('grants delete missing client', (ctx) => cres(ctx, '/user/oauth/grants', { method: 'DELETE', headers: bearer(ctx.userToken) }))
  addCmp('grants delete invalid client', (ctx) => cres(ctx, '/user/oauth/grants?client_id=nope', { method: 'DELETE', headers: bearer(ctx.userToken) }))
  addCmp('grants delete unknown client', (ctx) => cres(ctx, '/user/oauth/grants?client_id=00000000-0000-4000-8000-000000000000', { method: 'DELETE', headers: bearer(ctx.userToken) }))
  addCmp('grants get client token', (ctx) => cres(ctx, '/user/oauth/grants', { headers: bearer(ctx.clientAccess) }))
  addCmp('grants delete client token', (ctx) => cres(ctx, `/user/oauth/grants?client_id=${ctx.pub}`, { method: 'DELETE', headers: bearer(ctx.clientAccess) }))
  addCmp('user get client token', (ctx) => cres(ctx, '/user', { headers: bearer(ctx.clientAccess) }))
  addCmp('user put data client token', (ctx) => cres(ctx, '/user', { ...JSON_POST({ data: { x: 1 } }, bearer(ctx.clientAccess)), method: 'PUT' }))
  addCmp('user put phone client token', (ctx) => cres(ctx, '/user', { ...JSON_POST({ phone: '+15555550100' }, bearer(ctx.clientAccess)), method: 'PUT' }))
  addCmp('user put email client token', (ctx) => cres(ctx, '/user', { ...JSON_POST({ email: 'guard@example.com' }, bearer(ctx.clientAccess)), method: 'PUT' }))
  addCmp('user put password client token', (ctx) => cres(ctx, '/user', { ...JSON_POST({ password: 'newpassword123' }, bearer(ctx.clientAccess)), method: 'PUT' }))
  addCmp('factors totp client token', (ctx) => cres(ctx, '/factors', JSON_POST({ factor_type: 'totp' }, bearer(ctx.clientAccess))))
  addCmp('factors phone client token', (ctx) => cres(ctx, '/factors', JSON_POST({ factor_type: 'phone', phone: '+15555550100' }, bearer(ctx.clientAccess))))
  addCmp('reauthenticate client token', (ctx) => cres(ctx, '/reauthenticate', { headers: bearer(ctx.clientAccess) }))
  addCmp('identities authorize client token', (ctx) => cres(ctx, '/user/identities/authorize?provider=github', { headers: bearer(ctx.clientAccess) }))
  addCmp('logout client token', (ctx) => cres(ctx, '/logout', { method: 'POST', headers: { ...bearer(ctx.clientAccess), 'content-type': 'application/json' }, body: '{}' }))
  addCmp('passkeys client token', (ctx) => cres(ctx, '/passkeys', { headers: bearer(ctx.clientAccess) }))
  addCmp('identities list client token', (ctx) => cres(ctx, '/user/identities', { headers: bearer(ctx.clientAccess) }))
  addCmp('consent client token', (ctx) => cres(ctx, '/oauth/authorizations/unknown/consent', { method: 'POST', headers: { ...bearer(ctx.clientAccess), 'content-type': 'application/json' }, body: '{"action":"approve"}' }))
  addCmp('details no auth', (ctx) => cres(ctx, '/oauth/authorizations/unknownid'))
  addCmp('userinfo no auth', (ctx) => cres(ctx, '/oauth/userinfo'))
  addCmp('userinfo user token', (ctx) => cres(ctx, '/oauth/userinfo', { headers: bearer(ctx.userToken) }))
  addCmp('userinfo client token', (ctx) => cres(ctx, '/oauth/userinfo', { headers: bearer(ctx.clientAccess) }))

  let cmpPass = 0, cmpTotal = 0
  const cmpDiffs = []
  for (const [name, fn] of cmpList) {
    const [o, p] = await Promise.all([fn(oCtx, false), fn(pCtx, true)])
    cmpTotal++
    const ok = o.status === p.status && errCode(o) === errCode(p) && shape(o) === shape(p)
    if (ok) cmpPass++
    else cmpDiffs.push([name, `official ${o.status} ${errCode(o)} {${shape(o)}}`, `ours ${p.status} ${errCode(p)} {${shape(p)}}`])
  }
  check('comparison ran at least 60 requests against both servers', cmpTotal >= 60)
  console.log(`\nComparison score: ${cmpPass}/${cmpTotal}`)
  for (const [name, o, p] of cmpDiffs) console.log(`DIFF ${name}: ${o} | ${p}`)

  console.log(`\nOAuth server tests: ${passed} passed, ${failed} failed`)
} finally {
  await stop(server)
}
process.exit(failed ? 1 : 0)
