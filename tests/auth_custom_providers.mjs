// Custom OAuth/OIDC providers admin API, PKCE sign-in with a fake provider in node, and attacks.
// Usage: AUTH_BASE=http://127.0.0.1:8192/auth/v1 node tests/auth_custom_providers.mjs
import crypto from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import os from 'node:os'

const PORT = Number(process.env.AUTH_PORT || 8192)
const BIN = process.env.AUTH_BIN || ''
const DB = process.env.POSTGRES_DB || 'auth_b'
const SECRET = 'reallyreallyreallyreallyverysafe'
let BASE = process.env.AUTH_BASE || process.argv[2] || `http://127.0.0.1:${PORT}/auth/v1`
const SERVICE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.G3qXKTgldC9g7Uk6qu-EEtLT_Tf_Jz3FcEy-LaGCxu0'
const ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjQxMDI0NDQ4MDB9.zsvbgjCvppxRZ28PhMPOiSUqXB40umlOfinFuYMcxEc'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const pgHost = process.env.POSTGRES_HOST || '127.0.0.1'
const pgPort = process.env.POSTGRES_PORT || '5455'
const pgPassword = process.env.POSTGRES_PASSWORD || 'spec'
const pgEnv = { ...process.env, PGPASSWORD: pgPassword }
function psql(db, sql) {
  return execFileSync('psql', ['-h', pgHost, '-p', pgPort, '-U', 'supabase_admin', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAt', '-c', sql], { env: pgEnv, encoding: 'utf8', maxBuffer: 64 << 20 })
}
function baseEnv(db, port, extra = {}) {
  return {
    PATH: process.env.PATH, HOME: process.env.HOME,
    POSTGRES_HOST: pgHost, POSTGRES_PORT: pgPort, POSTGRES_DB: db, POSTGRES_PASSWORD: pgPassword,
    JWT_SECRET: SECRET, BLOODBASE_PORT: String(port), BLOODBASE_WORKERS: '4',
    BLOODBASE_SUPERVISE: 'false', BLOODBASE_REQUIRE_APIKEY: 'false',
    SITE_URL: 'http://localhost:3000', SUPABASE_PUBLIC_URL: `http://127.0.0.1:${port}`,
    ...extra,
  }
}
async function waitHealth(port, ms = 8000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) return true } catch {}
    await sleep(100)
  }
  return false
}
async function withServer(port, db, extra, fn) {
  let err = ''
  const srv = spawn(BIN, [], { env: baseEnv(db, port, extra), stdio: ['ignore', 'ignore', 'pipe'] })
  srv.stderr.on('data', d => { err += d })
  try {
    if (!await waitHealth(port)) throw new Error(`server did not start: ${err.slice(0, 400)}`)
    return await fn(srv)
  } finally {
    if (srv.exitCode === null) {
      srv.kill('SIGTERM')
      await Promise.race([new Promise(r => srv.once('exit', r)), sleep(3000)])
      if (srv.exitCode === null) srv.kill('SIGKILL')
    }
  }
}
let mainServer = null
if (BIN) {
  let err = ''
  mainServer = spawn(BIN, [], { env: baseEnv(DB, PORT, { BLOODBASE_ALLOW_PRIVATE_PROVIDER_ADDRESSES: 'true' }), stdio: ['ignore', 'ignore', 'pipe'] })
  mainServer.stderr.on('data', d => { err += d })
  if (!await waitHealth(PORT)) { console.error(`server did not start: ${err.slice(0, 400)}`); process.exit(1) }
  BASE = `http://127.0.0.1:${PORT}/auth/v1`
}
process.on('exit', () => { if (mainServer && mainServer.exitCode === null) mainServer.kill('SIGKILL') })

let passed = 0, failed = 0
const createdUsers = []
function check(name, cond, detail = '') {
  if (cond) { passed++ }
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + detail : ''}`) }
}
function section(name) { console.log(`-- ${name}`) }

async function api(method, path, body, token = SERVICE_KEY) {
  const headers = {}
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (token) headers.authorization = `Bearer ${token}`
  const r = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' })
  const text = await r.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = text }
  return { status: r.status, body: parsed, text, location: r.headers.get('location') || '' }
}

const b64url = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url')
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const freePort = () => new Promise(resolve => {
  const srv = net.createServer()
  srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) })
})

const fakePort = await freePort()
const fakeBase = `http://127.0.0.1:${fakePort}`
const sinkPort = await freePort()
let sinkHits = 0
const sink = http.createServer((req, res) => { sinkHits++; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}') })
await new Promise(r => sink.listen(sinkPort, '127.0.0.1', r))
function privateAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(i.address)) return i.address
    }
  }
  return ''
}
const privAddr = privateAddress()
let privHits = 0
let privServer = null
let privPort = 0
let privateSinkUrl = ''
if (privAddr) {
  privServer = net.createServer(sock => { privHits++; sock.destroy() })
  await new Promise(resolve => privServer.listen(0, privAddr, resolve))
  privPort = privServer.address().port
  privateSinkUrl = `https://${privAddr}:${privPort}/sink`
}
let hugeSent = 0

let hangDiscovery = false
let hangJwks = false
let jwksHits = 0
let discoveryHits = 0
const hungResponses = new Set()
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const rsaPub = rsa.publicKey.export({ format: 'jwk' })
const pubPem = rsa.publicKey.export({ type: 'spki', format: 'pem' })
let current = { email: '', sub: '', verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600, nonce: '' }

function sign(payload) {
  const header = { alg: current.alg, typ: 'JWT', kid: 'k1' }
  const input = `${b64url(header)}.${b64url(payload)}`
  if (current.alg === 'none') return `${input}.`
  if (current.alg === 'HS256') {
    const sig = crypto.createHmac('sha256', pubPem).update(input).digest('base64url')
    return `${input}.${sig}`
  }
  const sig = crypto.sign('sha256', Buffer.from(input), rsa.privateKey).toString('base64url')
  return `${input}.${sig}`
}

const fake = http.createServer((req, res) => {
  const u = new URL(req.url, fakeBase)
  const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
  if (u.pathname === '/.well-known/openid-configuration') {
    discoveryHits++
    if (hangDiscovery) { hungResponses.add(res); return }
    return send(200, {
      issuer: fakeBase,
      authorization_endpoint: `${fakeBase}/authorize`,
      token_endpoint: `${fakeBase}/token`,
      userinfo_endpoint: `${fakeBase}/userinfo`,
      jwks_uri: `${fakeBase}/jwks`,
    })
  }
  if (u.pathname === '/jwks' || u.pathname === '/jwks-hang') {
    jwksHits++
    if (hangJwks) { hungResponses.add(res); return }
    return send(200, { keys: [{ ...rsaPub, kid: 'k1', alg: 'RS256', use: 'sig' }] })
  }
  if (u.pathname === '/userinfo') {
    const body = { sub: current.sub, email: current.email, name: 'Custom User' }
    if (current.userinfo_email_verified !== undefined) body.email_verified = current.userinfo_email_verified
    else body.email_verified = current.verified
    if (current.userinfo_verified !== undefined) body.verified = current.userinfo_verified
    if (current.userinfo_extra && typeof current.userinfo_extra === 'object') Object.assign(body, current.userinfo_extra)
    return send(200, body)
  }
  if (u.pathname === '/redirect') {
    res.writeHead(302, { location: `http://127.0.0.1:${sinkPort}/sink` })
    res.end()
    return
  }
  if (u.pathname === '/redirect-private') {
    res.writeHead(302, { location: privateSinkUrl || `https://192.0.2.1/sink` })
    res.end()
    return
  }
  if (u.pathname === '/huge') {
    hugeSent = 0
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(100 * 1024 * 1024) })
    const chunk = Buffer.alloc(64 * 1024, 0x20)
    let left = 1600
    const pump = async () => {
      while (left > 0 && !res.destroyed && !res.writableEnded) {
        left--
        try {
          res.write(chunk)
          hugeSent += chunk.length
          await new Promise(r => { res.once('close', r); setImmediate(r) })
        } catch { break }
      }
      try { res.end() } catch {}
    }
    pump()
    return
  }
  if (u.pathname === '/token' && req.method === 'POST') {
    let body = ''
    req.on('data', d => body += d)
    req.on('end', () => { try {
      const params = new URLSearchParams(body)
      const code = params.get('code') || ''
      const now = Math.floor(Date.now() / 1000)
      if (code === 'redirect') {
        res.writeHead(302, { location: `http://127.0.0.1:${sinkPort}/sink` })
        res.end()
        return
      }
      if (code === 'userinfo') {
        return send(200, { access_token: 'at-userinfo', token_type: 'bearer' })
      }
      const payload = {
        iss: current.iss, sub: current.sub, aud: current.aud,
        exp: now + current.expOffset, iat: now, nonce: current.nonce,
        email: current.email, email_verified: current.verified, name: 'Custom User',
      }
      if (current.id_extra && typeof current.id_extra === 'object') Object.assign(payload, current.id_extra)
      const id_token = sign(payload)
      send(200, { access_token: `provider-access-${code}`, refresh_token: `provider-refresh-${code}`, id_token, token_type: 'bearer' })
    } catch (e) { console.error('fake token error', e); try { send(500, { error: String(e) }) } catch {} } })
    return
  }
  send(404, { error: 'not_found' })
})
await new Promise(r => fake.listen(fakePort, '127.0.0.1', r))

const providerBody = (identifier, extra = {}) => ({
  provider_type: 'oidc', identifier, name: 'Test', client_id: 'cid', client_secret: 'very-secret-value',
  issuer: fakeBase, scopes: ['openid', 'email'], ...extra,
})

async function makeChallenge() {
  const verifier = crypto.randomBytes(32).toString('base64url')
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

async function startFlow(provider, redirectTo = 'http://localhost:3000/cb') {
  const { verifier, challenge } = await makeChallenge()
  const r = await api('GET', `/authorize?provider=${encodeURIComponent(provider)}&redirect_to=${encodeURIComponent(redirectTo)}&code_challenge=${challenge}&code_challenge_method=s256`, undefined, null)
  if (r.status !== 302) return { r, verifier }
  const loc = new URL(r.location)
  current.nonce = loc.searchParams.get('nonce') || ''
  return { r, loc, state: loc.searchParams.get('state') || '', verifier, challenge }
}

async function runSignIn(code, provider = 'custom:test') {
  const flow = await startFlow(provider)
  if (!flow.state) return { flow }
  const cb = await api('GET', `/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(flow.state)}`, undefined, null)
  if (!cb.location.includes('code=') || cb.location.includes('error=')) return { flow, cb }
  const u = new URL(cb.location)
  const authCode = u.searchParams.get('code') || ''
  const tok = await api('POST', '/token?grant_type=pkce', { auth_code: authCode, code_verifier: flow.verifier }, null)
  return { flow, cb, tok }
}

try {
  section('admin five calls and service role')
  for (const id of ['custom:test', 'custom:other', 'custom:redir', 'custom:huge', 'custom:priv', 'custom:tokredir']) {
    await api('DELETE', `/admin/custom-providers/${id}`)
  }
  for (const [label, token] of [['missing key', null], ['anon key', ANON_KEY]]) {
    const r = await api('GET', '/admin/custom-providers', undefined, token)
    check(`${label} refused`, token === null ? (r.status === 401 && r.body.error_code === 'no_authorization') : (r.status === 403 && r.body.error_code === 'not_admin'), `${r.status} ${r.text.slice(0, 120)}`)
  }
  const bad = await api('POST', '/admin/custom-providers', providerBody('test'))
  check('identifier prefix validated', bad.status === 400 && bad.body.error_code === 'validation_failed' && bad.body.msg.includes("must start with 'custom:' prefix"), JSON.stringify(bad.body))

  const created = await api('POST', '/admin/custom-providers', providerBody('custom:test'))
  check('createProvider returns 201 without secret', created.status === 201 && uuid.test(created.body.id || '') && created.body.identifier === 'custom:test' && created.body.client_secret === undefined && !created.text.includes('very-secret-value'), `${created.status} ${created.text.slice(0, 200)}`)
  const list = await api('GET', '/admin/custom-providers')
  check('listProviders lists it without secret', list.status === 200 && Array.isArray(list.body.providers) && list.body.providers.some(p => p.identifier === 'custom:test') && !list.text.includes('very-secret-value'), list.text.slice(0, 200))
  const got = await api('GET', '/admin/custom-providers/custom:test')
  check('getProvider returns it without secret', got.status === 200 && got.body.identifier === 'custom:test' && got.body.client_secret === undefined && !got.text.includes('very-secret-value'), got.text.slice(0, 200))
  const updated = await api('PUT', '/admin/custom-providers/custom:test', { name: 'Test Two' })
  check('updateProvider returns changed row', updated.status === 200 && updated.body.name === 'Test Two' && updated.body.client_secret === undefined, JSON.stringify(updated.body).slice(0, 200))
  const deletedMissing = await api('DELETE', '/admin/custom-providers/custom:missing')
  check('deleteProvider missing is 404', deletedMissing.status === 404 && deletedMissing.body.error_code === 'custom_provider_not_found', deletedMissing.text)
  // second provider for the other-provider state attack
  const other = await api('POST', '/admin/custom-providers', providerBody('custom:other'))
  check('second provider created', other.status === 201, other.text.slice(0, 200))

  section('sign-in with PKCE')
  current = Object.assign(current, { email: `cp${Date.now()}@example.com`, sub: `sub${Date.now()}`, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600 })
  const flow = await startFlow('custom:test')
  check('authorize redirects to provider', flow.r.status === 302 && flow.loc && flow.loc.origin + flow.loc.pathname === `${fakeBase}/authorize` && flow.loc.searchParams.get('client_id') === 'cid' && !!flow.loc.searchParams.get('code_challenge') && flow.loc.searchParams.get('code_challenge_method') === 'S256' && flow.state.length > 10 && current.nonce.length > 10, flow.r.location)
  const cbCall = await api('GET', `/callback?code=good&state=${encodeURIComponent(flow.state)}`, undefined, null)
  check('callback issues auth code redirect', cbCall.status === 303 && cbCall.location.startsWith('http://localhost:3000/cb') && cbCall.location.includes('code='), cbCall.location.slice(0, 200))
  const issued = new URL(cbCall.location).searchParams.get('code') || ''
  const tok = await api('POST', '/token?grant_type=pkce', { auth_code: issued, code_verifier: flow.verifier }, null)
  check('PKCE exchange returns session', tok.status === 200 && typeof tok.body.access_token === 'string' && tok.body.access_token.split('.').length === 3 && typeof tok.body.refresh_token === 'string' && tok.body.user?.email === current.email, `${tok.status} ${JSON.stringify(tok.body).slice(0, 200)}`)
  if (tok.body?.user?.id) createdUsers.push(tok.body.user.id)
  const user = await api('GET', '/user', undefined, tok.body.access_token)
  check('session user has custom identity verified', user.status === 200 && user.body.identities?.some(i => i.provider === 'custom:test' && i.identity_data?.email_verified === true) && (user.body.app_metadata?.providers || []).includes('custom:test'), JSON.stringify(user.body?.identities))
  const replay = await api('GET', `/callback?code=good&state=${encodeURIComponent(flow.state)}`, undefined, null)
  check('replayed state rejected', replay.status === 303 && replay.location.includes('error_code=') && new URL(replay.location).searchParams.get('code') === null, replay.location.slice(0, 200))

  section('attacks')
  const tampered = flow.state.replace('custom:test', 'custom:other')
  const otherState = await api('GET', `/callback?code=good&state=${encodeURIComponent(tampered)}`, undefined, null)
  check('state of another provider rejected', otherState.status === 303 && otherState.location.includes('bad_oauth_state') && !new URL(otherState.location).searchParams.has('code'), otherState.location.slice(0, 200))

  const attack = async (label, changes, expectReject = true) => {
    current = Object.assign(current, { email: `a${Math.random().toString(36).slice(2)}@example.com`, sub: `asub${Math.random().toString(36).slice(2)}`, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600 }, changes)
    const res = await runSignIn('good')
    const cb = res.cb
    if (!expectReject) {
      const ok = res.tok && res.tok.status === 200 && !!res.tok.body.access_token && res.tok.body.user?.email === current.email
      if (res.tok?.body?.user?.id) createdUsers.push(res.tok.body.user.id)
      check(label, ok, JSON.stringify(res.tok?.body || res.cb?.location).slice(0, 220))
      return res
    }
    check(label, cb && cb.status === 303 && cb.location.includes('error') && !new URL(cb.location).searchParams.has('code') && !cb.location.includes('access_token='), cb ? cb.location.slice(0, 220) : JSON.stringify(res.flow?.r?.status))
    return res
  }
  await attack('positive control signs in through the same helper', {}, false)
  await attack('wrong issuer rejected', { iss: 'https://evil.example' })
  await attack('wrong audience rejected', { aud: 'someone-else' })
  await attack('alg none rejected', { alg: 'none' })
  await attack('HS256 with public key rejected', { alg: 'HS256' })
  await attack('expired token rejected', { expOffset: -100 })

  section('unverified email of an existing user')
  const existingEmail = `existing${Date.now()}@example.com`
  const adminUser = await api('POST', '/admin/users', { email: existingEmail, password: 'secret123', email_confirm: true })
  if (adminUser.body?.id) createdUsers.push(adminUser.body.id)
  check('existing user created', adminUser.status === 200 && adminUser.body.id, adminUser.text.slice(0, 200))
  current = Object.assign(current, { email: existingEmail, sub: `unverified${Date.now()}`, verified: false, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600 })
  const unv = await runSignIn('good')
  check('unverified email does not sign into existing user', unv.cb && unv.cb.status === 303 && unv.cb.location.includes('email_not_confirmed') && !new URL(unv.cb.location).searchParams.has('code'), unv.cb ? unv.cb.location.slice(0, 220) : 'no callback')
  const existingAfter = await api('GET', `/admin/users/${adminUser.body.id}`)
  check('existing user not linked', !(existingAfter.body.identities || []).some(i => i.provider === 'custom:test'), JSON.stringify(existingAfter.body.identities))

  section('redirects, size and private addresses')
  sinkHits = 0
  privHits = 0
  const redir = await api('POST', '/admin/custom-providers', providerBody('custom:redir', { discovery_url: `${fakeBase}/redirect` }))
  check('discovery redirect is refused', redir.status === 400 && redir.body.error_code === 'validation_failed' && sinkHits === 0, `${redir.status} ${redir.text.slice(0, 160)} hits=${sinkHits}`)
  const privredir = await api('POST', '/admin/custom-providers', providerBody('custom:privredir', { discovery_url: `${fakeBase}/redirect-private` }))
  check('redirect to a private address is refused without a connection', privredir.status === 400 && privredir.body.error_code === 'validation_failed' && privHits === 0, `${privredir.status} ${privredir.text.slice(0, 160)} privHits=${privHits} addr=${privAddr}`)
  const huge = await api('POST', '/admin/custom-providers', providerBody('custom:huge', { discovery_url: `${fakeBase}/huge` }))
  await sleep(150)
  console.log(`100 MB discovery answer: fake wrote ${hugeSent} bytes of 104857600 before refusal`)
  check('100 MB discovery answer is refused after reading far less than 100 MB', huge.status === 400 && huge.body.error_code === 'validation_failed' && hugeSent < 8 * 1024 * 1024, `${huge.status} ${huge.text.slice(0, 160)} sent=${hugeSent}`)
  // token endpoint redirect during sign-in is not followed
  sinkHits = 0
  const redirOauth = await api('POST', '/admin/custom-providers', {
    provider_type: 'oauth2', identifier: 'custom:tokredir', name: 'TokRedir', client_id: 'cid', client_secret: 'sec',
    authorization_url: `${fakeBase}/authorize`, token_url: `${fakeBase}/redirect`, userinfo_url: `${fakeBase}/userinfo`,
  })
  check('oauth2 loopback provider created', redirOauth.status === 201, redirOauth.text.slice(0, 200))
  const rf = await startFlow('custom:tokredir')
  const rcb = await api('GET', `/callback?code=good&state=${encodeURIComponent(rf.state)}`, undefined, null)
  check('token redirect is not followed', rcb.status === 303 && rcb.location.includes('error') && sinkHits === 0, `${rcb.location.slice(0, 180)} hits=${sinkHits}`)
  // IPv6 forms of loopback and a domain starting with 127. are not loopback
  const v6 = await api('POST', '/admin/custom-providers', {
    provider_type: 'oauth2', identifier: 'custom:ipv6', name: 'Ipv6', client_id: 'cid', client_secret: 'sec',
    authorization_url: 'http://[::1]:9000/auth', token_url: 'http://[0:0:0:0:0:0:0:1]:9000/token', userinfo_url: 'http://[::ffff:127.0.0.1]:9000/userinfo',
  })
  check('IPv6 loopback forms are accepted for http when enabled', v6.status === 201, `${v6.status} ${v6.text.slice(0, 180)}`)
  const evilHost = await api('POST', '/admin/custom-providers', {
    provider_type: 'oauth2', identifier: 'custom:evilhost', name: 'EvilHost', client_id: 'cid', client_secret: 'sec',
    authorization_url: 'http://127.evil.example/auth', token_url: 'http://127.evil.example/token', userinfo_url: 'http://127.evil.example/userinfo',
  })
  check('127.evil.example is not loopback', evilHost.status === 400 && evilHost.body.error_code === 'validation_failed', `${evilHost.status} ${evilHost.text.slice(0, 180)}`)
  await api('DELETE', '/admin/custom-providers/custom:ipv6')
  // Strict server: private address refusal with a real listener, metadata address, and http only when allowed
  const strictPort = await freePort()
  await withServer(strictPort, DB, {}, async () => {
    const sbase = `http://127.0.0.1:${strictPort}/auth/v1`
    const sapi = async (method, p, body) => {
      const headers = { authorization: `Bearer ${SERVICE_KEY}` }
      if (body !== undefined) headers['content-type'] = 'application/json'
      const r = await fetch(sbase + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' })
      const text = await r.text()
      let parsed; try { parsed = JSON.parse(text) } catch { parsed = text }
      return { status: r.status, body: parsed, text }
    }
    privHits = 0
    const priv = await sapi('POST', '/admin/custom-providers', providerBody('custom:priv', { issuer: `https://${privAddr}`, discovery_url: `https://${privAddr}:${privPort}/.well-known/openid-configuration` }))
    check('private discovery address is refused', priv.status === 400 && priv.body.error_code === 'validation_failed', `${priv.status} ${priv.text.slice(0, 160)}`)
    check('private listener received NO connection', privAddr !== '' && privHits === 0, `addr=${privAddr} port=${privPort} privHits=${privHits}`)
    const metaT0 = performance.now()
    const metadata = await sapi('POST', '/admin/custom-providers', providerBody('custom:meta', { issuer: 'https://169.254.169.254', discovery_url: 'https://169.254.169.254/latest/meta-data/' }))
    const metaMs = performance.now() - metaT0
    check('metadata address 169.254.169.254 is refused quickly', metadata.status === 400 && metadata.body.error_code === 'validation_failed' && metaMs < 1000, `${metadata.status} ${metaMs.toFixed(1)}ms ${metadata.text.slice(0, 140)}`)
    const noHttp = await sapi('POST', '/admin/custom-providers', providerBody('custom:nohttp'))
    check('http loopback is refused when the setting is off', noHttp.status === 400 && noHttp.body.error_code === 'validation_failed' && /HTTPS/i.test(noHttp.body.msg || ''), `${noHttp.status} ${noHttp.text.slice(0, 180)}`)
  })

  section('acceptable_client_ids')
  await api('DELETE', '/admin/custom-providers/custom:aud')
  const audProvider = await api('POST', '/admin/custom-providers', providerBody('custom:aud', { acceptable_client_ids: ['ok-client', 'second-client'] }))
  check('provider accepts acceptable_client_ids', audProvider.status === 201 && Array.isArray(audProvider.body.acceptable_client_ids) && audProvider.body.acceptable_client_ids.includes('ok-client'), audProvider.text.slice(0, 200))
  current = Object.assign(current, { email: `audok${Date.now()}@example.com`, sub: `audok${Date.now()}`, verified: true, alg: 'RS256', iss: fakeBase, aud: 'ok-client', expOffset: 3600 })
  const audOk = await runSignIn('good', 'custom:aud')
  check('audience listed in acceptable_client_ids is accepted', audOk.tok && audOk.tok.status === 200 && audOk.tok.body.user?.email === current.email, audOk.cb ? audOk.cb.location.slice(0, 220) : JSON.stringify(audOk.tok?.body).slice(0, 200))
  if (audOk.tok?.body?.user?.id) createdUsers.push(audOk.tok.body.user.id)
  current = Object.assign(current, { email: `audbad${Date.now()}@example.com`, sub: `audbad${Date.now()}`, verified: true, alg: 'RS256', iss: fakeBase, aud: 'not-allowed', expOffset: 3600 })
  const audBad = await runSignIn('good', 'custom:aud')
  check('audience outside acceptable_client_ids is refused', audBad.cb && audBad.cb.status === 303 && audBad.cb.location.includes('error_code=validation_failed') && !new URL(audBad.cb.location).searchParams.has('code'), audBad.cb ? audBad.cb.location.slice(0, 220) : 'no callback')
  await api('DELETE', '/admin/custom-providers/custom:aud')

  section('hanging providers, failed fetch cache and timing')
  await api('DELETE', '/admin/custom-providers/custom:hangd')
  const hangd = await api('POST', '/admin/custom-providers', providerBody('custom:hangd'))
  check('hanging discovery provider created', hangd.status === 201, hangd.text.slice(0, 160))
  psql(DB, `update auth.custom_oauth_providers set cached_discovery = null where identifier = 'custom:hangd'`)
  const pwEmail = `hangpw${Date.now()}@example.com`
  const pwUser = await api('POST', '/admin/users', { email: pwEmail, password: 'secret123', email_confirm: true })
  if (pwUser.body?.id) createdUsers.push(pwUser.body.id)
  check('user for timing password login created', pwUser.status === 200, pwUser.text.slice(0, 160))
  hangDiscovery = true
  discoveryHits = 0
  jwksHits = 0
  const dummyId = sign({ iss: fakeBase, sub: 'hangs', aud: 'cid', exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000), email: 'h@s.example', email_verified: true })
  const fortyNine = Array.from({ length: 49 }, () => api('POST', '/token?grant_type=id_token', { provider: 'custom:hangd', id_token: dummyId }, null))
  const owner = api('POST', '/token?grant_type=id_token', { provider: 'custom:hangd', id_token: dummyId }, null)
  const allFifty = Promise.all([...fortyNine, owner])
  await sleep(150)
  const healthT0 = performance.now()
  const healthDuring = await fetch(`http://127.0.0.1:${PORT}/health`)
  const healthMs = performance.now() - healthT0
  const loginT0 = performance.now()
  const loginDuring = await fetch(BASE + '/token?grant_type=password', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: pwEmail, password: 'secret123' }),
  })
  const loginDuringBody = await loginDuring.text()
  const loginMs = performance.now() - loginT0
  console.log(`timing while 50 token requests hang: health ${healthMs.toFixed(1)} ms, password login ${loginMs.toFixed(1)} ms`)
  check('health stays under 100 ms while 50 token requests hang', healthDuring.status === 200 && healthMs < 100, `${healthMs.toFixed(1)}ms ${healthDuring.status}`)
  check('password login stays under 100 ms while 50 token requests hang', loginDuring.status === 200 && loginMs < 100, `${loginMs.toFixed(1)}ms ${loginDuring.status} ${loginDuringBody.slice(0, 120)}`)
  await allFifty
  check('only one discovery fetch goes out for the hanging provider', discoveryHits === 1, `discoveryHits=${discoveryHits}`)
  const cachedT0 = performance.now()
  const cachedAgain = await api('POST', '/token?grant_type=id_token', { provider: 'custom:hangd', id_token: dummyId }, null)
  const cachedMs = performance.now() - cachedT0
  check('failed discovery is remembered so no second fetch goes out', discoveryHits === 1 && cachedAgain.status === 500 && cachedMs < 100, `hits=${discoveryHits} ${cachedAgain.status} ${cachedMs.toFixed(1)}ms`)
  hangDiscovery = false

  await api('DELETE', '/admin/custom-providers/custom:hangk')
  const hangk = await api('POST', '/admin/custom-providers', providerBody('custom:hangk'))
  check('hanging keys provider created', hangk.status === 201, hangk.text.slice(0, 160))
  psql(DB, `update auth.custom_oauth_providers set cached_discovery = jsonb_set(cached_discovery, '{jwks_uri}', to_jsonb('${fakeBase}/jwks-hang'::text)) where identifier = 'custom:hangk'`)
  hangJwks = true
  jwksHits = 0
  const k1 = await api('POST', '/token?grant_type=id_token', { provider: 'custom:hangk', id_token: dummyId }, null)
  const k2T0 = performance.now()
  const k2 = await api('POST', '/token?grant_type=id_token', { provider: 'custom:hangk', id_token: dummyId }, null)
  const k2Ms = performance.now() - k2T0
  check('failed key fetch is remembered so no second fetch goes out', jwksHits === 1 && k1.status === 400 && k2.status === 400 && k2Ms < 100, `hits=${jwksHits} ${k1.status} ${k2.status} ${k2Ms.toFixed(1)}ms`)
  hangJwks = false
  for (const r of hungResponses) { try { r.destroy() } catch {} }
  hungResponses.clear()
  await api('DELETE', '/admin/custom-providers/custom:hangd')
  await api('DELETE', '/admin/custom-providers/custom:hangk')

  section('email trust for custom providers')
  await api('DELETE', '/admin/custom-providers/custom:emailty')
  const emailProvider = await api('POST', '/admin/custom-providers', {
    provider_type: 'oauth2', identifier: 'custom:emailty', name: 'EmailTy', client_id: 'cid', client_secret: 'sec',
    authorization_url: `${fakeBase}/authorize`, token_url: `${fakeBase}/token`, userinfo_url: `${fakeBase}/userinfo`,
  })
  check('oauth2 email trust provider created', emailProvider.status === 201, emailProvider.text.slice(0, 160))
  const linkEmail = `emailty-known${Date.now()}@example.com`
  const known = await api('POST', '/admin/users', { email: linkEmail, password: 'secret123', email_confirm: true })
  if (known.body?.id) createdUsers.push(known.body.id)
  check('confirmed user for email trust created', known.status === 200 && !!known.body.id, known.text.slice(0, 160))
  current = Object.assign(current, {
    email: linkEmail, sub: `ty-verified${Date.now()}`, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600,
    userinfo_email_verified: true, userinfo_verified: false,
  })
  const tyOk = await runSignIn('userinfo', 'custom:emailty')
  check('email_verified true links a confirmed existing user', tyOk.tok && tyOk.tok.status === 200 && tyOk.tok.body.user?.id === known.body.id, JSON.stringify(tyOk.tok?.body).slice(0, 220))
  if (tyOk.tok?.body?.user?.id && tyOk.tok.body.user.id !== known.body.id) createdUsers.push(tyOk.tok.body.user.id)
  const linkEmailText = `emailty-text${Date.now()}@example.com`
  const knownText = await api('POST', '/admin/users', { email: linkEmailText, password: 'secret123', email_confirm: true })
  if (knownText.body?.id) createdUsers.push(knownText.body.id)
  current = Object.assign(current, {
    email: linkEmailText, sub: `ty-text${Date.now()}`, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600,
    userinfo_email_verified: 'true', userinfo_verified: false,
  })
  const tyText = await runSignIn('userinfo', 'custom:emailty')
  check('email_verified as the text true is accepted', tyText.tok && tyText.tok.status === 200 && tyText.tok.body.user?.id === knownText.body.id, JSON.stringify(tyText.tok?.body).slice(0, 220))
  if (tyText.tok?.body?.user?.id && tyText.tok.body.user.id !== knownText.body.id) createdUsers.push(tyText.tok.body.user.id)
  const noLinkEmail = `emailty-unverified${Date.now()}@example.com`
  const knownNo = await api('POST', '/admin/users', { email: noLinkEmail, password: 'secret123', email_confirm: true })
  if (knownNo.body?.id) createdUsers.push(knownNo.body.id)
  current = Object.assign(current, {
    email: noLinkEmail, sub: `ty-unverified${Date.now()}`, verified: false, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600,
    userinfo_email_verified: false, userinfo_verified: true,
  })
  const tyBad = await runSignIn('userinfo', 'custom:emailty')
  check('verified field does not count as email_verified for a custom provider', tyBad.cb && tyBad.cb.status === 303 && tyBad.cb.location.includes('email_not_confirmed') && !new URL(tyBad.cb.location).searchParams.has('code'), tyBad.cb ? tyBad.cb.location.slice(0, 220) : 'no callback')
  const knownNoAfter = await api('GET', `/admin/users/${knownNo.body.id}`)
  check('unverified custom email does not link the confirmed existing user', !(knownNoAfter.body.identities || []).some(i => i.provider === 'custom:emailty'), JSON.stringify(knownNoAfter.body.identities))
  const knownAfter = await api('GET', `/admin/users/${known.body.id}`)
  check('verified custom email linked the identity', (knownAfter.body.identities || []).some(i => i.provider === 'custom:emailty'), JSON.stringify(knownAfter.body.identities))
  current.userinfo_email_verified = undefined
  current.userinfo_verified = undefined
  await api('DELETE', '/admin/custom-providers/custom:emailty')

  section('delete and host changes')
  await api('DELETE', '/admin/custom-providers/custom:del')
  const delCreate = await api('POST', '/admin/custom-providers', providerBody('custom:del'))
  check('provider for delete test created', delCreate.status === 201, delCreate.text.slice(0, 160))
  const oldSub = `delsub${Date.now()}`
  const oldEmailExpected = `delold${Date.now()}@example.com`
  current = Object.assign(current, { email: oldEmailExpected, sub: oldSub, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600 })
  const d1 = await runSignIn('good', 'custom:del')
  const oldUserId = d1.tok?.body?.user?.id || ''
  check('delete test first sign in', !!oldUserId, JSON.stringify(d1.tok?.body).slice(0, 200))
  const delR = await api('DELETE', '/admin/custom-providers/custom:del')
  check('delete provider returns 204', delR.status === 204, `${delR.status} ${delR.text.slice(0, 100)}`)
  if (oldUserId) {
    const ids = Number(psql(DB, `select count(*) from auth.identities where provider = 'custom:del'`).trim())
    const users = Number(psql(DB, `select count(*) from auth.users where id = '${oldUserId}'::uuid`).trim())
    check('deleting a provider removes its identities and keeps the user', ids === 0 && users === 1, `identities=${ids} users=${users}`)
  }
  await api('POST', '/admin/custom-providers', providerBody('custom:del'))
  current = Object.assign(current, { email: `delnew${Date.now()}@example.com`, sub: oldSub, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600 })
  const d2 = await runSignIn('good', 'custom:del')
  const newUserId = d2.tok?.body?.user?.id || ''
  check('recreated provider with the same identifier does not sign in to the old account', !!newUserId && newUserId !== oldUserId, `old=${oldUserId} new=${newUserId}`)
  if (newUserId) createdUsers.push(newUserId)
  if (oldUserId) {
    createdUsers.push(oldUserId)
    const oldEmail = psql(DB, `select coalesce(email, '') from auth.users where id = '${oldUserId}'::uuid`).trim()
    check('old account keeps its own email', oldEmail === oldEmailExpected, oldEmail)
  }
  await api('DELETE', '/admin/custom-providers/custom:del')

  // What decides who the users are is fixed once somebody has signed in, and free before.
  const signedIn = id => { const u = psql(DB, `insert into auth.users (id, email) values (gen_random_uuid(), 'zz-${Date.now()}-${Math.random()}@example.com') returning id`).trim(); createdUsers.push(u)
    psql(DB, `insert into auth.identities (provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at) values ('s1', '${u}', '{"sub":"s1"}', '${id}', now(), now(), now())`) }
  const refused = r => r.status === 400 && r.body.error_code === 'validation_failed' && /delete the provider and create it again/.test(r.body.msg || '')
  const oauth2 = { provider_type: 'oauth2', authorization_url: `${fakeBase}/authorize`, token_url: `${fakeBase}/token`, userinfo_url: `${fakeBase}/userinfo` }
  for (const [id, body, changes] of [
    ['custom:host', providerBody('custom:host'), [['issuer on another host', { issuer: `http://localhost:${fakePort}` }], ['issuer with another path', { issuer: `${fakeBase}/tenant-b` }], ['issuer with a slash added', { issuer: `${fakeBase}/` }], ['type', oauth2]]],
    ['custom:host2', { ...oauth2, identifier: 'custom:host2', name: 'Host2', client_id: 'cid', client_secret: 'sec' }, [['token host', { token_url: `http://localhost:${fakePort}/token` }], ['token path', { token_url: `${fakeBase}/b/token` }],
      ['userinfo host', { userinfo_url: `http://localhost:${fakePort}/userinfo` }], ['userinfo path', { userinfo_url: `${fakeBase}/b/userinfo` }], ['type', { provider_type: 'oidc', issuer: fakeBase }]]]]) {
    await api('DELETE', '/admin/custom-providers/' + id)
    const made = await api('POST', '/admin/custom-providers', body); check(`${id} created`, made.status === 201, made.text.slice(0, 160))
    if (id === 'custom:host2') { const free = await api('PUT', '/admin/custom-providers/' + id, { token_url: `${fakeBase}/token-v2` }); check('before the first sign-in the token URL can change', free.status === 200 && free.body.token_url === `${fakeBase}/token-v2`, free.text.slice(0, 180)) }
    signedIn(id)
    const before = psql(DB, `select row(provider_type, issuer, token_url, userinfo_url)::text from auth.custom_oauth_providers where identifier = '${id}'`)
    for (const [what, change] of changes) { const r = await api('PUT', '/admin/custom-providers/' + id, change)
      // An issuer whose discovery does not match is refused earlier, with its own message.
      check(`${id}: after a sign-in a changed ${what} is refused`, refused(r) || (/issuer/.test(what) && r.status === 400), `${r.status} ${r.text.slice(0, 200)}`) }
    for (const field of id === 'custom:host' ? ['issuer'] : ['token_url', 'userinfo_url']) { const r = await api('PUT', '/admin/custom-providers/' + id, { [field]: '' }); check(`${id}: after a sign-in ${field} cannot be cleared`, r.status === 400, `${r.status} ${r.text.slice(0, 160)}`) }
    check(`${id}: nothing was changed`, psql(DB, `select row(provider_type, issuer, token_url, userinfo_url)::text from auth.custom_oauth_providers where identifier = '${id}'`) === before)
    const name = await api('PUT', '/admin/custom-providers/' + id, { name: 'Renamed', client_secret: 'sec2' }); check(`${id}: name and secret can still change`, name.status === 200, name.text.slice(0, 160))
    await api('DELETE', '/admin/custom-providers/' + id)
  }

  section('authorization_params')
  const authpBase = { ...oauth2, identifier: 'custom:authp', name: 'AuthP', client_id: 'cid', client_secret: 'sec', scopes: ['openid', 'email'] }
  for (const name of ['client_id', 'redirect_uri', 'response_type', 'state', 'nonce', 'scope', 'code_challenge', 'code_challenge_method', 'response_mode', 'client_secret', 'code_verifier']) {
    await api('DELETE', '/admin/custom-providers/custom:authp')
    const r = await api('POST', '/admin/custom-providers', { ...authpBase, authorization_params: { [name]: 'evil' } })
    check(`authorization_params refuses reserved ${name}`, r.status === 400 && r.body.error_code === 'validation_failed' && /reserved/i.test(r.body.msg || ''), `${r.status} ${r.text.slice(0, 160)}`)
  }
  const tooMany = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`p${i}`, 'v']))
  await api('DELETE', '/admin/custom-providers/custom:authp')
  const tm = await api('POST', '/admin/custom-providers', { ...authpBase, authorization_params: tooMany })
  check('authorization_params refuses more than 20 entries', tm.status === 400 && tm.body.error_code === 'validation_failed', `${tm.status} ${tm.text.slice(0, 160)}`)
  await api('DELETE', '/admin/custom-providers/custom:authp')
  const tooBig = await api('POST', '/admin/custom-providers', { ...authpBase, authorization_params: { big: 'x'.repeat(2200) } })
  check('authorization_params refuses more than 2 KB', tooBig.status === 400 && tooBig.body.error_code === 'validation_failed', `${tooBig.status} ${tooBig.text.slice(0, 160)}`)
  await api('DELETE', '/admin/custom-providers/custom:authp')
  const nonString = await api('POST', '/admin/custom-providers', { ...authpBase, authorization_params: { n: 5 } })
  check('authorization_params refuses a non-string value', nonString.status === 400 && nonString.body.error_code === 'validation_failed', `${nonString.status} ${nonString.text.slice(0, 160)}`)
  await api('DELETE', '/admin/custom-providers/custom:authp')
  const nonObj = await api('POST', '/admin/custom-providers', { ...authpBase, authorization_params: ['x'] })
  check('authorization_params refuses a non-object', nonObj.status === 400 && nonObj.body.error_code === 'validation_failed', `${nonObj.status} ${nonObj.text.slice(0, 160)}`)
  await api('DELETE', '/admin/custom-providers/custom:authp')
  const apCreate = await api('POST', '/admin/custom-providers', { ...authpBase, authorization_params: { prompt: 'consent', login_hint: 'a b&c=d/e?f', 'sp ace': 'v&x=1', utf: 'é' } })
  check('authorization_params stores encoded extras', apCreate.status === 201 && apCreate.body.authorization_params?.prompt === 'consent' && apCreate.body.authorization_params?.login_hint === 'a b&c=d/e?f', `${apCreate.status} ${apCreate.text.slice(0, 200)}`)
  const apFlow = await startFlow('custom:authp')
  const apLoc = apFlow.loc?.toString() || ''
  const apParams = apFlow.loc?.searchParams
  check('authorize redirect carries extra parameters', apFlow.r.status === 302 && apParams?.get('prompt') === 'consent' && apParams?.get('login_hint') === 'a b&c=d/e?f' && apParams?.get('sp ace') === 'v&x=1' && apParams?.get('utf') === 'é', apLoc.slice(0, 320))
  check('extra parameter names and values are encoded', apLoc.includes('sp%20ace=v%26x%3D1') || apLoc.includes('sp+ace=v%26x%3D1'), apLoc.slice(0, 320))
  check('extra parameters do not repeat reserved parameters', ['client_id', 'redirect_uri', 'response_type', 'state', 'nonce', 'code_challenge', 'code_challenge_method', 'scope'].every(k => apParams?.getAll(k).length === 1), apLoc.slice(0, 320))
  const apUpdate = await api('PUT', '/admin/custom-providers/custom:authp', { authorization_params: { prompt: 'select' } })
  check('authorization_params can be updated', apUpdate.status === 200 && apUpdate.body.authorization_params?.prompt === 'select' && apUpdate.body.authorization_params?.login_hint === undefined, apUpdate.text.slice(0, 180))
  const apFlow2 = await startFlow('custom:authp')
  check('updated authorization_params replace the old ones', apFlow2.loc?.searchParams?.get('prompt') === 'select' && !apFlow2.loc?.searchParams?.has('login_hint'), apFlow2.r.location.slice(0, 240))
  // Changing them after use keeps sign-in working and never duplicates managed parameters.
  current = Object.assign(current, { email: `authp${Date.now()}@example.com`, sub: `authp${Date.now()}`, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600 })
  const apSign = await runSignIn('userinfo', 'custom:authp')
  check('sign-in still works after changing authorization_params', apSign.tok?.status === 200 && !!apSign.tok.body?.user?.id, JSON.stringify(apSign.tok?.body || apSign.cb?.location || '').slice(0, 200))
  if (apSign.tok?.body?.user?.id) createdUsers.push(apSign.tok.body.user.id)
  psql(DB, `update auth.custom_oauth_providers set authorization_params = '{"client_id":"evil","scope":"openid admin","state":"evil","prompt":"login"}'::jsonb where identifier = 'custom:authp'`)
  const apFlow3 = await startFlow('custom:authp')
  check('stored tampered params cannot replace reserved ones', apFlow3.r.status === 302 && apFlow3.loc?.searchParams?.get('client_id') === 'cid' && apFlow3.loc?.searchParams?.get('scope') === 'openid email' && apFlow3.loc?.searchParams?.getAll('state').length === 1 && apFlow3.loc?.searchParams?.get('prompt') === 'login', apFlow3.r.location.slice(0, 300))
  await api('DELETE', '/admin/custom-providers/custom:authp')

  section('attribute_mapping')
  const mapBase = { ...oauth2, identifier: 'custom:map', name: 'Map', client_id: 'cid', client_secret: 'sec', scopes: ['openid', 'email'] }
  for (const target of ['sub', 'email_verified', 'phone_verified', 'role', 'app_metadata', 'id', 'aud']) {
    await api('DELETE', '/admin/custom-providers/custom:map')
    const r = await api('POST', '/admin/custom-providers', { ...mapBase, attribute_mapping: { [target]: 'claim' } })
    check(`attribute_mapping refuses protected field ${target}`, r.status === 400 && r.body.error_code === 'validation_failed' && /protected system field/.test(r.body.msg || ''), `${r.status} ${r.text.slice(0, 170)}`)
  }
  await api('DELETE', '/admin/custom-providers/custom:map')
  const mapBadVal = await api('POST', '/admin/custom-providers', { ...mapBase, attribute_mapping: { name: 5 } })
  check('attribute_mapping refuses a non-string claim name', mapBadVal.status === 400 && mapBadVal.body.error_code === 'validation_failed', `${mapBadVal.status} ${mapBadVal.text.slice(0, 160)}`)
  await api('DELETE', '/admin/custom-providers/custom:map')
  const mapBadObj = await api('POST', '/admin/custom-providers', { ...mapBase, attribute_mapping: ['name'] })
  check('attribute_mapping refuses a non-object', mapBadObj.status === 400 && mapBadObj.body.error_code === 'validation_failed', `${mapBadObj.status} ${mapBadObj.text.slice(0, 160)}`)
  await api('DELETE', '/admin/custom-providers/custom:map')
  const mapCreate = await api('POST', '/admin/custom-providers', { ...mapBase, attribute_mapping: { email: 'mail', name: 'nick', picture: 'avatar', given_name: 'given' } })
  check('attribute_mapping stores a valid map', mapCreate.status === 201 && mapCreate.body.attribute_mapping?.name === 'nick', `${mapCreate.status} ${mapCreate.text.slice(0, 200)}`)
  const mapEmail = `map${Date.now()}@example.com`
  const mapSub = `mapsub${Date.now()}`
  current = Object.assign(current, { email: mapEmail, sub: mapSub, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600, userinfo_extra: { mail: mapEmail, nick: 'Mapped Name', avatar: 'https://img/mapped.png', given: 'Given' } })
  const mapSign = await runSignIn('userinfo', 'custom:map')
  const mapUser = mapSign.tok?.body?.user
  check('mapped claims fill user fields', mapSign.tok?.status === 200 && mapUser?.email === mapEmail && mapUser?.user_metadata?.name === 'Mapped Name' && mapUser?.user_metadata?.picture === 'https://img/mapped.png' && mapUser?.user_metadata?.given_name === 'Given', JSON.stringify(mapUser || mapSign.cb?.location || '').slice(0, 300))
  if (mapUser?.id) createdUsers.push(mapUser.id)
  const mapUserFull = mapUser?.id ? await api('GET', `/admin/users/${mapUser.id}`) : { body: {} }
  check('mapped claims are in identity data too', mapUserFull.body.identities?.some(i => i.provider === 'custom:map' && i.identity_data?.name === 'Mapped Name' && i.identity_data?.picture === 'https://img/mapped.png'), JSON.stringify(mapUserFull.body.identities || []).slice(0, 260))
  // A mapped email is unverified unless the standard email and email_verified prove the same address.
  const victimEmail = `mapvictim${Date.now()}@example.com`
  const victim = await api('POST', '/admin/users', { email: victimEmail, password: 'secret123', email_confirm: true })
  if (victim.body?.id) createdUsers.push(victim.body.id)
  check('mapped-email victim user created', victim.status === 200 && !!victim.body.id, victim.text.slice(0, 160))
  current = Object.assign(current, { email: `other${Date.now()}@example.com`, sub: `mapbad${Date.now()}`, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600, userinfo_extra: { mail: victimEmail } })
  const mapBad = await runSignIn('userinfo', 'custom:map')
  check('mapped email that differs from the proven standard email is refused', mapBad.cb && mapBad.cb.status === 303 && mapBad.cb.location.includes('email_not_confirmed') && !new URL(mapBad.cb.location).searchParams.has('code'), mapBad.cb ? mapBad.cb.location.slice(0, 220) : 'no callback')
  const victimAfter = await api('GET', `/admin/users/${victim.body.id}`)
  check('unproven mapped email does not link the victim account', !(victimAfter.body.identities || []).some(i => i.provider === 'custom:map'), JSON.stringify(victimAfter.body.identities || []).slice(0, 220))
  // When standard claims prove the same mapped address, it is verified.
  const victimEmail2 = `mapvictim2${Date.now()}@example.com`
  const victim2 = await api('POST', '/admin/users', { email: victimEmail2, password: 'secret123', email_confirm: true })
  if (victim2.body?.id) createdUsers.push(victim2.body.id)
  current = Object.assign(current, { email: victimEmail2, sub: `mapgood${Date.now()}`, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600, userinfo_extra: { mail: victimEmail2 } })
  const mapGood = await runSignIn('userinfo', 'custom:map')
  check('mapped email proved by standard claims signs into the verified account', mapGood.tok?.status === 200 && mapGood.tok.body?.user?.id === victim2.body?.id, JSON.stringify(mapGood.tok?.body || mapGood.cb?.location || '').slice(0, 240))
  if (mapGood.tok?.body?.user?.id && mapGood.tok.body.user.id !== victim2.body?.id) createdUsers.push(mapGood.tok.body.user.id)
  // OIDC ID token claims go through the same mapping.
  await api('DELETE', '/admin/custom-providers/custom:mapid')
  const mapIdCreate = await api('POST', '/admin/custom-providers', providerBody('custom:mapid', { attribute_mapping: { name: 'nick' } }))
  check('OIDC provider with mapping created', mapIdCreate.status === 201, mapIdCreate.text.slice(0, 170))
  current = Object.assign(current, { email: `mapid${Date.now()}@example.com`, sub: `mapidsub${Date.now()}`, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600, userinfo_extra: undefined, id_extra: { name: 'Original Name', nick: 'ID Token Nick' } })
  const mapIdSign = await runSignIn('good', 'custom:mapid')
  check('mapping applies to OIDC ID token claims', mapIdSign.tok?.status === 200 && mapIdSign.tok.body?.user?.user_metadata?.name === 'ID Token Nick', JSON.stringify(mapIdSign.tok?.body?.user || mapIdSign.cb?.location || '').slice(0, 240))
  if (mapIdSign.tok?.body?.user?.id) createdUsers.push(mapIdSign.tok.body.user.id)
  current.id_extra = undefined
  await api('DELETE', '/admin/custom-providers/custom:mapid')
  // Changing the mapping on a used provider must not move anybody into another account.
  if (mapSub) {
    psql(DB, `update auth.custom_oauth_providers set attribute_mapping = '{"sub":"uid","email":"other_mail"}'::jsonb where identifier = 'custom:map'`)
    current = Object.assign(current, { email: mapEmail, sub: mapSub, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600, userinfo_extra: { uid: `tampered${Date.now()}`, other_mail: mapEmail } })
    const mapAgain = await runSignIn('userinfo', 'custom:map')
    check('tampered sub mapping is ignored and the same subject stays in the same account', mapAgain.tok?.status === 200 && mapAgain.tok.body?.user?.id === mapUser?.id, JSON.stringify(mapAgain.tok?.body?.user || mapAgain.cb?.location || '').slice(0, 240))
    current = Object.assign(current, { email: `attacker${Date.now()}@example.com`, sub: `mapattacker${Date.now()}`, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600, userinfo_extra: { other_mail: mapEmail } })
    const mapAttack = await runSignIn('userinfo', 'custom:map')
    check('changed mapping does not let a new subject enter the mapped account', mapAttack.cb && mapAttack.cb.status === 303 && mapAttack.cb.location.includes('email_not_confirmed') && !new URL(mapAttack.cb.location).searchParams.has('code'), mapAttack.cb ? mapAttack.cb.location.slice(0, 220) : 'no callback')
    if (mapUser?.id) {
      const after = await api('GET', `/admin/users/${mapUser.id}`)
      const providerIds = (after.body.identities || []).filter(i => i.provider === 'custom:map').map(i => i.identity_data?.sub)
      check('no extra identity was attached to the mapped account', providerIds.length === 1 && providerIds[0] === mapSub, JSON.stringify(providerIds))
    }
  }
  current.userinfo_extra = undefined
  await api('DELETE', '/admin/custom-providers/custom:map')

  section('email_optional')
  await api('DELETE', '/admin/custom-providers/custom:mailopt')
  const noMailBase = { ...oauth2, identifier: 'custom:mailopt', name: 'NoMail', client_id: 'cid', client_secret: 'sec', scopes: ['openid', 'email'] }
  const noMailCreate = await api('POST', '/admin/custom-providers', noMailBase)
  check('email_optional provider created with it off by default', noMailCreate.status === 201 && noMailCreate.body.email_optional === false, noMailCreate.text.slice(0, 180))
  const noMailSubA = `nomailA${Date.now()}`
  const noMailSubB = `nomailB${Date.now()}`
  const refusal = r => {
    if (!r || r.status !== 303) return false
    const u = new URL(r.location)
    return u.searchParams.get('error') === 'server_error' && u.searchParams.get('error_code') === 'unexpected_failure' && u.searchParams.get('error_description') === 'Error getting user email from external provider' && !u.searchParams.has('code')
  }
  current = Object.assign(current, { email: '', sub: noMailSubA, verified: false, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600, userinfo_extra: undefined })
  const noMailOff = await runSignIn('userinfo', 'custom:mailopt')
  check('missing email is refused with the official error when email_optional is off', refusal(noMailOff.cb), noMailOff.cb ? noMailOff.cb.location.slice(0, 260) : 'no callback')
  const optOn = await api('PUT', '/admin/custom-providers/custom:mailopt', { email_optional: true })
  check('email_optional can be turned on', optOn.status === 200 && optOn.body.email_optional === true, optOn.text.slice(0, 180))
  current = Object.assign(current, { email: '', sub: noMailSubA, verified: false, userinfo_extra: undefined })
  const noMailA = await runSignIn('userinfo', 'custom:mailopt')
  const noMailAId = noMailA.tok?.body?.user?.id || ''
  check('a person without email signs in when email_optional is on', noMailA.tok?.status === 200 && !!noMailAId && noMailA.tok.body.user.email === '' && noMailA.tok.body.user.user_metadata?.email === undefined && noMailA.tok.body.user.user_metadata?.email_verified === false, JSON.stringify(noMailA.tok?.body?.user || noMailA.cb?.location || '').slice(0, 280))
  if (noMailAId) createdUsers.push(noMailAId)
  current = Object.assign(current, { email: '', sub: noMailSubB, verified: false, userinfo_extra: undefined })
  const noMailB = await runSignIn('userinfo', 'custom:mailopt')
  const noMailBId = noMailB.tok?.body?.user?.id || ''
  check('two people without email get different accounts', noMailB.tok?.status === 200 && !!noMailBId && noMailBId !== noMailAId && noMailB.tok.body.user.email === '', JSON.stringify(noMailB.tok?.body?.user || noMailB.cb?.location || '').slice(0, 260))
  if (noMailBId) createdUsers.push(noMailBId)
  current = Object.assign(current, { email: '', sub: noMailSubA, verified: false, userinfo_extra: undefined })
  const noMailAgain = await runSignIn('userinfo', 'custom:mailopt')
  check('the same subject without email returns to the same account', noMailAgain.tok?.status === 200 && noMailAgain.tok.body?.user?.id === noMailAId, JSON.stringify(noMailAgain.tok?.body?.user || noMailAgain.cb?.location || '').slice(0, 220))
  if (noMailAId && noMailBId) {
    const count = Number(psql(DB, `select count(*) from auth.users where (email is null or email = '') and id in ('${noMailAId}'::uuid, '${noMailBId}'::uuid)`).trim())
    check('both no-email users exist separately in the database', count === 2, String(count))
  }
  const optOff = await api('PUT', '/admin/custom-providers/custom:mailopt', { email_optional: false })
  check('email_optional can be turned off again', optOff.status === 200 && optOff.body.email_optional === false, optOff.text.slice(0, 180))
  current = Object.assign(current, { email: '', sub: noMailSubA, verified: false, userinfo_extra: undefined })
  const noMailOffAfter = await runSignIn('userinfo', 'custom:mailopt')
  check('turning email_optional off refuses even an existing no-email subject', refusal(noMailOffAfter.cb), noMailOffAfter.cb ? noMailOffAfter.cb.location.slice(0, 260) : 'no callback')
  await api('PUT', '/admin/custom-providers/custom:mailopt', { email_optional: true })
  current = Object.assign(current, { email: '', sub: noMailSubA, verified: false, userinfo_extra: undefined })
  const noMailBack = await runSignIn('userinfo', 'custom:mailopt')
  check('turning it back on returns to the same account and never another one', noMailBack.tok?.status === 200 && noMailBack.tok.body?.user?.id === noMailAId && noMailBack.tok.body.user.id !== noMailBId, JSON.stringify(noMailBack.tok?.body?.user || noMailBack.cb?.location || '').slice(0, 240))
  await api('DELETE', '/admin/custom-providers/custom:mailopt')

  section('custom_claims_allowlist')
  const claimsBase = { ...oauth2, identifier: 'custom:claims', name: 'Claims', client_id: 'cid', client_secret: 'sec', scopes: ['openid', 'email'] }
  for (const name of ['sub', 'email', 'email_verified', 'phone_verified', 'role', 'app_metadata', 'iss', 'aud', 'custom_claims', 'provider_id']) {
    await api('DELETE', '/admin/custom-providers/custom:claims')
    const r = await api('POST', '/admin/custom-providers', { ...claimsBase, custom_claims_allowlist: [name] })
    check(`custom_claims_allowlist refuses reserved name ${name}`, r.status === 400 && r.body.error_code === 'validation_failed' && /reserved/i.test(r.body.msg || ''), `${r.status} ${r.text.slice(0, 170)}`)
  }
  await api('DELETE', '/admin/custom-providers/custom:claims')
  const alBad = [
    ['empty entry', ['']],
    ['non-string entry', [1]],
    ['non-array', 'custom_x'],
    ['more than 50 entries', Array.from({ length: 51 }, (_, i) => `k${i}`)],
    ['an entry over 64 chars', ['x'.repeat(65)]],
    ['more than 2 KB total', Array.from({ length: 40 }, (_, i) => `${String(i).padStart(2, '0')}${'y'.repeat(55)}`)],
  ]
  for (const [label, value] of alBad) {
    await api('DELETE', '/admin/custom-providers/custom:claims')
    const r = await api('POST', '/admin/custom-providers', { ...claimsBase, custom_claims_allowlist: value })
    check(`custom_claims_allowlist refuses ${label}`, r.status === 400 && r.body.error_code === 'validation_failed', `${r.status} ${r.text.slice(0, 160)}`)
  }
  await api('DELETE', '/admin/custom-providers/custom:claims')
  const clCreate = await api('POST', '/admin/custom-providers', { ...claimsBase, custom_claims_allowlist: ['custom_x', 'groups', 'num', 'nested', 'name', 'missing'] })
  check('custom_claims_allowlist stores a valid list', clCreate.status === 201 && Array.isArray(clCreate.body.custom_claims_allowlist) && clCreate.body.custom_claims_allowlist.includes('groups'), clCreate.text.slice(0, 200))
  const clEmail = `claims${Date.now()}@example.com`
  const clSub = `claimsub${Date.now()}`
  current = Object.assign(current, { email: clEmail, sub: clSub, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600, userinfo_extra: { custom_x: 'hello', groups: ['a', 'b'], num: 42, nested: { a: 1 }, name: 'Claims Name', secret_claim: 'hidden', role: 'admin', app_metadata: { plan: 'evil' } } })
  const clSign = await runSignIn('userinfo', 'custom:claims')
  const clUser = clSign.tok?.body?.user
  const clId = clUser?.id || ''
  const cc = clUser?.user_metadata?.custom_claims
  check('only allowlisted provider claims become custom_claims', clSign.tok?.status === 200 && cc?.custom_x === 'hello' && JSON.stringify(cc?.groups) === '["a","b"]' && cc?.num === 42 && cc?.nested?.a === 1 && cc?.name === 'Claims Name' && cc?.secret_claim === undefined && cc?.missing === undefined, JSON.stringify(clUser || clSign.cb?.location || '').slice(0, 320))
  check('custom claims stay out of top-level metadata', clUser?.user_metadata?.custom_x === undefined && clUser?.user_metadata?.groups === undefined, JSON.stringify(clUser?.user_metadata).slice(0, 220))
  check('custom claims never enter app_metadata or role', clUser?.role === 'authenticated' && clUser?.app_metadata?.custom_x === undefined && clUser?.app_metadata?.role === undefined && clUser?.app_metadata?.plan === undefined && JSON.stringify(Object.keys(clUser?.app_metadata || {}).sort()) === '["provider","providers"]', JSON.stringify(clUser?.app_metadata).slice(0, 220))
  if (clId) createdUsers.push(clId)
  if (clId) {
    const raw = psql(DB, `select coalesce(raw_app_meta_data::text,'') || '|' || coalesce(raw_user_meta_data::text,'') from auth.users where id = '${clId}'::uuid`).trim()
    check('database app_metadata has no custom claims and user_metadata keeps them nested', !raw.split('|')[0].includes('custom_x') && raw.split('|')[0].includes('"providers"') && raw.split('|')[1].includes('"custom_claims"') && !raw.split('|')[1].includes('secret_claim'), raw.slice(0, 240))
    const idRow = await api('GET', '/user', undefined, clSign.tok.body.access_token)
    check('identity_data carries the same custom_claims', idRow.body.identities?.some(i => i.provider === 'custom:claims' && i.identity_data?.custom_claims?.custom_x === 'hello' && i.identity_data?.secret_claim === undefined), JSON.stringify(idRow.body.identities || []).slice(0, 260))
  }
  const clAppBefore = JSON.stringify(clUser?.app_metadata || {})
  const clUp = await api('PUT', '/admin/custom-providers/custom:claims', { custom_claims_allowlist: ['groups'] })
  check('custom_claims_allowlist can be updated', clUp.status === 200 && JSON.stringify(clUp.body.custom_claims_allowlist) === '["groups"]', clUp.text.slice(0, 180))
  current = Object.assign(current, { email: clEmail, sub: clSub, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600, userinfo_extra: { groups: ['g2'], custom_x: 'old', secret_claim: 'hidden' } })
  const clAgain = await runSignIn('userinfo', 'custom:claims')
  const clUser2 = clAgain.tok?.body?.user
  check('changing the allowlist keeps the same account and replaces custom_claims', clAgain.tok?.status === 200 && clUser2?.id === clId && JSON.stringify(clUser2?.user_metadata?.custom_claims) === '{"groups":["g2"]}', JSON.stringify(clUser2 || clAgain.cb?.location || '').slice(0, 280))
  check('changing the allowlist does not change app_metadata or role', clUser2?.role === 'authenticated' && JSON.stringify(clUser2?.app_metadata || {}) === clAppBefore && JSON.stringify(Object.keys(clUser2?.app_metadata || {}).sort()) === '["provider","providers"]', JSON.stringify(clUser2?.app_metadata).slice(0, 220))
  await api('PUT', '/admin/custom-providers/custom:claims', { custom_claims_allowlist: [] })
  current = Object.assign(current, { email: clEmail, sub: clSub, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600, userinfo_extra: { custom_x: 'old', groups: ['g3'] } })
  const clCleared = await runSignIn('userinfo', 'custom:claims')
  check('an empty allowlist removes the old custom_claims', clCleared.tok?.status === 200 && clCleared.tok.body?.user?.id === clId && clCleared.tok.body.user.user_metadata?.custom_claims === undefined, JSON.stringify(clCleared.tok?.body?.user || clCleared.cb?.location || '').slice(0, 260))
  if (clId) {
    const raw2 = psql(DB, `select coalesce((raw_user_meta_data->'custom_claims')::text, '') from auth.users where id = '${clId}'::uuid`).trim()
    check('removed custom_claims are deleted from the stored user metadata', raw2 === '', raw2)
  }
  await api('DELETE', '/admin/custom-providers/custom:claims')
  // OIDC ID token claims are copied by the same allowlist.
  await api('DELETE', '/admin/custom-providers/custom:claimsid')
  const clIdCreate = await api('POST', '/admin/custom-providers', providerBody('custom:claimsid', { custom_claims_allowlist: ['custom_oidc'] }))
  check('OIDC provider with an allowlist created', clIdCreate.status === 201, clIdCreate.text.slice(0, 170))
  current = Object.assign(current, { email: `claimsid${Date.now()}@example.com`, sub: `claimidsub${Date.now()}`, verified: true, alg: 'RS256', iss: fakeBase, aud: 'cid', expOffset: 3600, userinfo_extra: undefined, id_extra: { custom_oidc: 'from-id-token', other_claim: 'hidden' } })
  const clIdSign = await runSignIn('good', 'custom:claimsid')
  const clIdUser = clIdSign.tok?.body?.user
  check('OIDC ID token allowlisted claims become custom_claims', clIdSign.tok?.status === 200 && clIdUser?.user_metadata?.custom_claims?.custom_oidc === 'from-id-token' && clIdUser?.user_metadata?.custom_claims?.other_claim === undefined && clIdUser?.app_metadata?.custom_oidc === undefined, JSON.stringify(clIdUser || clIdSign.cb?.location || '').slice(0, 280))
  if (clIdUser?.id) createdUsers.push(clIdUser.id)
  current.id_extra = undefined
  current.userinfo_extra = undefined
  await api('DELETE', '/admin/custom-providers/custom:claimsid')

  section('cleanup')
  for (const id of ['custom:test', 'custom:other', 'custom:tokredir', 'custom:redir', 'custom:privredir', 'custom:huge', 'custom:priv', 'custom:meta', 'custom:nohttp']) {
    const d = await api('DELETE', `/admin/custom-providers/${id}`)
    if (id === 'custom:test' || id === 'custom:other') check(`delete ${id}`, d.status === 204 && d.text === '', `${d.status} ${d.text.slice(0, 100)}`)
  }
  for (const id of createdUsers) await api('DELETE', `/admin/users/${id}`)

  if (BIN) {
    section('schema migration for existing installations')
    const scratch = 'auth_scratch_providers'
    psql('postgres', `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${scratch}' and pid <> pg_backend_pid()`)
    psql('postgres', `drop database if exists ${scratch}`)
    psql('postgres', `create database ${scratch} owner postgres`)
    const dump = execFileSync('pg_dump', ['-h', pgHost, '-p', pgPort, '-U', 'supabase_admin', '-d', DB, '--schema=auth', '--schema-only'], { env: pgEnv, encoding: 'utf8', maxBuffer: 64 << 20 })
    execFileSync('psql', ['-h', pgHost, '-p', pgPort, '-U', 'supabase_admin', '-d', scratch, '-v', 'ON_ERROR_STOP=1', '-qAt'], { env: pgEnv, input: dump, maxBuffer: 64 << 20 })
    psql(scratch, `insert into auth.schema_migrations(version) values ('bloodbase_auth_20270101_passkeys') on conflict do nothing; delete from auth.schema_migrations where version not in ('bloodbase_auth_20270101_passkeys'); drop table auth.custom_oauth_providers cascade;`)
    const scrapPort = await freePort()
    try {
      await withServer(scrapPort, scratch, {}, async () => {
        const login = await fetch(`http://127.0.0.1:${scrapPort}/auth/v1/token?grant_type=password`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'nobody@example.com', password: 'wrongpassword' }),
        })
        check('first login request answers', login.status === 400, String(login.status))
        const table = psql(scratch, `select coalesce(to_regclass('auth.custom_oauth_providers')::text, '')`).trim()
        check('old installation gets custom_oauth_providers at first login', table === 'custom_oauth_providers', table)
        const marker = Number(psql(scratch, `select count(*) from auth.schema_migrations where version = 'bloodbase_auth_20270101_providers'`).trim())
        check('new schema version recorded', marker === 1, String(marker))
        const rls = psql(scratch, `select relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'auth' and c.relname = 'custom_oauth_providers'`).trim()
        check('custom_oauth_providers has row level security', rls === 't', rls)
        const grants = psql(scratch, `select has_table_privilege('anon', 'auth.custom_oauth_providers', 'select')::text || ',' || has_table_privilege('authenticated', 'auth.custom_oauth_providers', 'select')::text`).trim()
        check('anon and authenticated have no rights on custom_oauth_providers', grants === 'false,false', grants)
      })
    } finally {
      psql('postgres', `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${scratch}' and pid <> pg_backend_pid()`)
      psql('postgres', `drop database if exists ${scratch}`)
    }
    const scratch2 = 'auth_scratch_constraints'
    psql('postgres', `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${scratch2}' and pid <> pg_backend_pid()`)
    psql('postgres', `drop database if exists ${scratch2}`)
    psql('postgres', `create database ${scratch2} owner postgres`)
    try {
      const dump2 = execFileSync('pg_dump', ['-h', pgHost, '-p', pgPort, '-U', 'supabase_admin', '-d', DB, '--schema=auth', '--schema-only'], { env: pgEnv, encoding: 'utf8', maxBuffer: 64 << 20 })
      execFileSync('psql', ['-h', pgHost, '-p', pgPort, '-U', 'supabase_admin', '-d', scratch2, '-v', 'ON_ERROR_STOP=1', '-qAt'], { env: pgEnv, input: dump2, maxBuffer: 64 << 20 })
      psql(scratch2, `create table if not exists auth.custom_oauth_providers (id uuid default gen_random_uuid() not null, provider_type text not null, identifier text not null, name text not null, client_id text not null, client_secret text not null, acceptable_client_ids text[] default '{}'::text[] not null, scopes text[] default '{}'::text[] not null, pkce_enabled boolean default true not null, attribute_mapping jsonb default '{}'::jsonb not null, authorization_params jsonb default '{}'::jsonb not null, enabled boolean default true not null, email_optional boolean default false not null, issuer text, discovery_url text, skip_nonce_check boolean default false not null, cached_discovery jsonb, discovery_cached_at timestamp with time zone, authorization_url text, token_url text, userinfo_url text, jwks_uri text, created_at timestamp with time zone default now() not null, updated_at timestamp with time zone default now() not null, custom_claims_allowlist text[] default '{}'::text[] not null, client_auth_method text default 'client_secret'::text not null, client_assertion_audience text, constraint custom_oauth_providers_pkey primary key (id), constraint custom_oauth_providers_identifier_key unique (identifier))`)
      for (const [n, c] of [
        ['authorization_url_https', 'authorization_url'],
        ['token_url_https', 'token_url'],
        ['userinfo_url_https', 'userinfo_url'],
        ['jwks_uri_https', 'jwks_uri'],
        ['oidc_discovery_url_https', 'discovery_url'],
        ['oidc_issuer_https', 'issuer'],
      ]) {
        psql(scratch2, `alter table auth.custom_oauth_providers add constraint custom_oauth_providers_${n} check ((${c} is null) or (${c} like 'https://%'))`)
      }
      psql(scratch2, `delete from auth.schema_migrations where version not in ('bloodbase_auth_20270101_passkeys')`)
      const scrapPort2 = await freePort()
      await withServer(scrapPort2, scratch2, {}, async () => {
        const login = await fetch(`http://127.0.0.1:${scrapPort2}/auth/v1/token?grant_type=password`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'nobody@example.com', password: 'wrongpassword' }),
        })
        check('old constraints installation answers login', login.status === 400, String(login.status))
        const left = Number(psql(scratch2, `select count(*) from pg_constraint where conrelid = 'auth.custom_oauth_providers'::regclass and conname like '%_https'`).trim())
        check('https constraints are decided by the schema change, not a request', left === 0, `left=${left}`)
      })
    } finally {
      psql('postgres', `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${scratch2}' and pid <> pg_backend_pid()`)
      psql('postgres', `drop database if exists ${scratch2}`)
    }
  }
} finally {
  await new Promise(r => fake.close(r))
  await new Promise(r => sink.close(r))
  if (privServer) await new Promise(r => privServer.close(r))
  if (mainServer && mainServer.exitCode === null) {
    mainServer.kill('SIGTERM')
    await Promise.race([new Promise(r => mainServer.once('exit', r)), sleep(3000)])
    if (mainServer.exitCode === null) mainServer.kill('SIGKILL')
  }
}

console.log(`${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
