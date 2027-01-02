// Web3 sign-in (Solana + Ethereum) against the built program given as the only argument.
// Drops and recreates web3_w on every run. Compares >=30 requests with the official server on 8729.
// Run: node tests/web3.mjs <program>
import crypto from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import http from 'node:http'

const BIN = process.argv[2]
if (!BIN || process.argv.length !== 3) {
  console.error('usage: node tests/web3.mjs <program>')
  process.exit(2)
}
const PORT = 8720
const HOOK_PORT = 8721
const BASE = `http://127.0.0.1:${PORT}/auth/v1`
const REF = 'http://127.0.0.1:8729'
const DB = 'web3_w'
const SECRET = 'reallyreallyreallyreallyverysafe'
const SITE_URL = 'http://localhost:3000'
const ALLOW = 'http://localhost:3000,http://127.0.0.1:8729'
const PUB_KEY = 'sb_publishable_abcdefghijklmnopqrstuvwx'
const SVC_KEY = 'sb_secret_abcdefghijklmnopqrstuvwx'

let passed = 0, failed = 0
const check = (name, ok, detail = '') => {
  if (ok) passed++
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).slice(0, 400) : ''}`) }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const nowS = () => Math.floor(Date.now() / 1000)
const iso = s => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url')
const hs = payload => {
  const i = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`
  return `${i}.${crypto.createHmac('sha256', SECRET).update(i).digest('base64url')}`
}
const svc = hs({ role: 'service_role', aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 })

// --------------------------- Keccak-256 -----------------------------------
const A = new Array(25).fill(0n)
const RC = [0x0000000000000001n,0x0000000000008082n,0x800000000000808an,0x8000000080008000n,0x000000000000808bn,0x0000000080000001n,0x8000000080008081n,0x8000000000008009n,0x000000000000008an,0x0000000000000088n,0x0000000080008009n,0x000000008000000an,0x000000008000808bn,0x800000000000008bn,0x8000000000008089n,0x8000000000008003n,0x8000000000008002n,0x8000000000000080n,0x000000000000800an,0x800000008000000an,0x8000000080008081n,0x8000000000008080n,0x0000000080000001n,0x8000000080008008n]
const R = [[0,36,3,41,18],[1,44,10,45,2],[62,6,43,15,61],[28,55,25,21,56],[27,20,39,8,14]]
const M = 0xffffffffffffffffn
const rotl = (x, n) => n === 0 ? x : (((x << BigInt(n)) | (x >> BigInt(64 - n))) & M)
function absorb (b) {
  const lanes = new Array(25)
  for (let i = 0; i < 25; i++) lanes[i] = (i * 8 + 8 <= b.length ? b.readBigUInt64LE(i * 8) : 0n) ^ A[i]
  for (const rc of RC) {
    const C = [], D = []
    for (let x = 0; x < 5; x++) C[x] = lanes[x] ^ lanes[x + 5] ^ lanes[x + 10] ^ lanes[x + 15] ^ lanes[x + 20]
    for (let x = 0; x < 5; x++) D[x] = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1)
    for (let i = 0; i < 25; i++) lanes[i] ^= D[i % 5]
    const B = new Array(25)
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(lanes[x + 5 * y], R[x][y])
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) lanes[x + 5 * y] = B[x + 5 * y] ^ ((~B[(x + 1) % 5 + 5 * y] & M) & B[(x + 2) % 5 + 5 * y])
    lanes[0] ^= rc
  }
  for (let i = 0; i < 25; i++) A[i] = lanes[i]
}
function keccak256 (buf) {
  A.fill(0n)
  const rate = 136
  let b = Buffer.concat([Buffer.from(buf), Buffer.from([0x01])])
  const len = Math.ceil(b.length / rate) * rate
  const z = Buffer.alloc(len); b.copy(z); b = z
  b[b.length - 1] |= 0x80
  for (let off = 0; off < b.length; off += rate) absorb(b.subarray(off, off + rate))
  const out = Buffer.alloc(32)
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(A[i], i * 8)
  return out
}

// ---------------------- secp256k1 via node:crypto ECDH ---------------------
const P = (1n << 256n) - 0x1000003d1n
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const G = { x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n }
const mod = (a, m = P) => ((a % m) + m) % m
const powmod = (a, e, m = P) => { let r = 1n; a = mod(a, m); while (e > 0n) { if (e & 1n) r = mod(r * a, m); a = mod(a * a, m); e >>= 1n } return r }
function add (a, b) {
  if (a === null) return b
  if (b === null) return a
  if (a.x === b.x && mod(a.y + b.y) !== 0n) {
    const l = mod(3n * a.x * a.x * powmod(2n * a.y, P - 2n))
    const x = mod(l * l - 2n * a.x)
    return { x, y: mod(l * (a.x - x) - a.y) }
  }
  if (a.x === b.x) return null
  const l = mod((b.y - a.y) * powmod(b.x - a.x, P - 2n))
  const x = mod(l * l - a.x - b.x)
  return { x, y: mod(l * (a.x - x) - a.y) }
}
function mul (k, p = G) {
  let r = null, q = p
  for (let i = 0n; i < 256n; i++) { if ((k >> i) & 1n) r = add(r, q); q = add(q, q) }
  return r
}
function ethAddr (pub) {
  const h = keccak256(pub.subarray(1))
  const low = h.subarray(12).toString('hex')
  const hash = keccak256(Buffer.from(low)).toString('hex')
  let out = '0x'
  for (let i = 0; i < 40; i++) out += parseInt(hash[i], 16) >= 8 ? low[i].toUpperCase() : low[i]
  return out
}
function ethKey (priv) {
  const hex = priv.toString(16).padStart(64, '0')
  const ecdh = crypto.createECDH('secp256k1')
  ecdh.setPrivateKey(Buffer.from(hex, 'hex'))
  return { priv, pub: ecdh.getPublicKey(), address: ethAddr(ecdh.getPublicKey()) }
}
function signEth (msg, priv) {
  const digest = keccak256(Buffer.from(`\x19Ethereum Signed Message:\n${Buffer.byteLength(msg)}${msg}`))
  const z = BigInt('0x' + digest.toString('hex'))
  for (let c = 0n; c < 1000n; c++) {
    const k = BigInt('0x' + crypto.createHash('sha256').update(Buffer.concat([digest, Buffer.from(c.toString())])).digest('hex')) % N
    if (k === 0n) continue
    const R = mul(k)
    if (R === null) continue
    const r = R.x % N
    if (r === 0n) continue
    let s = mod((z + r * priv) * powmod(k, N - 2n, N), N)
    if (s === 0n) continue
    let v = Number(R.y & 1n) + 27
    if (s > N / 2n) { s = N - s; v = 55 - v }
    return '0x' + r.toString(16).padStart(64, '0') + s.toString(16).padStart(64, '0') + v.toString(16).padStart(2, '0')
  }
  throw new Error('no signature')
}

// ---------------------- Solana Ed25519 via node:crypto ---------------------
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function base58 (buf) {
  let n = BigInt('0x' + buf.toString('hex')), out = ''
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n }
  for (const b of buf) { if (b === 0) out = '1' + out; else break }
  return out
}
function solKey () {
  const kp = crypto.generateKeyPairSync('ed25519')
  const pub = kp.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
  const seed = kp.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32)
  const sk = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' })
  return { pub, sk, address: base58(pub) }
}
function signSol (msg, sk) {
  return crypto.sign(null, Buffer.from(msg), sk).toString('base64')
}

// ---------------------------- message builders ----------------------------
function siwe (o = {}) {
  const t = nowS()
  const i = iso(t)
  return [
    `${o.domain ?? 'localhost'} wants you to sign in with your Ethereum account:`,
    o.address ?? VEC_ETH.address,
    '',
    o.statement === undefined ? 'I accept the Terms of Service' : o.statement,
    '',
    'URI: ' + (o.uri ?? `${SITE_URL}/login`),
    'Version: ' + (o.version ?? '1'),
    ...(o.chainId === undefined ? ['Chain ID: 1'] : o.chainId === '' ? [] : ['Chain ID: ' + o.chainId]),
    ...(o.nonce === undefined ? ['Nonce: abc12345'] : o.nonce === '' ? [] : ['Nonce: ' + o.nonce]),
    ...(o.iat === undefined ? ['Issued At: ' + i] : o.iat === '' ? [] : ['Issued At: ' + o.iat]),
    ...(o.exp === undefined ? [] : ['Expiration Time: ' + o.exp]),
    ...(o.nbf === undefined ? [] : ['Not Before: ' + o.nbf]),
    ...(o.resources === undefined ? [] : ['Resources:', ...o.resources.map(r => '- ' + r)])
  ].join('\n')
}
function siws (o = {}) {
  const i = iso(nowS())
  return [
    `${o.domain ?? 'localhost'} wants you to sign in with your Solana account:`,
    o.address ?? VEC_SOL.address,
    '',
    o.statement === undefined ? 'I accept the Terms of Service' : o.statement,
    '',
    'URI: ' + (o.uri ?? `${SITE_URL}/login`),
    'Version: ' + (o.version ?? '1'),
    ...(o.chainId === undefined ? [] : ['Chain ID: ' + o.chainId]),
    ...(o.nonce === undefined ? ['Nonce: abc12345'] : o.nonce === '' ? [] : ['Nonce: ' + o.nonce]),
    ...(o.iat === undefined ? ['Issued At: ' + i] : o.iat === '' ? [] : ['Issued At: ' + o.iat]),
    ...(o.exp === undefined ? [] : ['Expiration Time: ' + o.exp]),
    ...(o.nbf === undefined ? [] : ['Not Before: ' + o.nbf]),
    ...(o.resources === undefined ? [] : ['Resources:', ...o.resources.map(r => '- ' + r)])
  ].join('\n')
}

// Published/known wallet vectors: private key 1 -> EIP-55 0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf
const VEC_ETH = ethKey(1n)
const VEC_SOL = solKey()

let addrSeq = 0
function hdr (ip) { return { 'Content-Type': 'application/json', 'X-Forwarded-For': ip ?? `10.11.${Math.floor(addrSeq / 200)}.${++addrSeq % 200 + 1}` } }
async function post (url, body, extra = {}) {
  const r = await fetch(url, { method: 'POST', headers: { ...hdr(), ...extra }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) })
  const t = await r.text()
  let j = null
  try { j = JSON.parse(t) } catch {}
  return { status: r.status, code: r.headers.get('x-sb-error-code') || '', json: j, text: t, headers: r.headers }
}
const grant = (body, extra) => post(`${BASE}/token?grant_type=web3`, body, extra)
const refGrant = (body) => post(`${REF}/token?grant_type=web3`, body)

function claims (j) {
  if (!j?.access_token) return null
  try { return JSON.parse(Buffer.from(j.access_token.split('.')[1], 'base64url').toString()) } catch { return null }
}
function canonical (v) {
  if (v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map(canonical)
  const o = {}
  for (const k of Object.keys(v).sort()) o[k] = canonical(v[k])
  return o
}
function norm (r) {
  if (r.status === 200 && r.json?.access_token) {
    const c = claims(r.json)
    return { status: 200, sub: c?.user_metadata?.sub, claims: canonical(c?.user_metadata?.custom_claims), amr: c?.amr?.map(a => a.method), app: canonical(c?.app_metadata) }
  }
  return { status: r.status, code: r.code || r.json?.error_code || (r.json?.error ? 'invalid_grant' : ''), msg: r.json?.error_description || r.json?.msg || '', error: r.json?.error || '' }
}

// --------------------------- local hook stand-in --------------------------
let hookMode = 'allow'
const standin = http.createServer((req, res) => {
  let body = ''
  req.on('data', d => { body += d })
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/siteverify') {
      res.end(JSON.stringify({ success: hookMode !== 'captcha-fail', 'error-codes': hookMode === 'captcha-fail' ? ['invalid-input-response'] : [] }))
      return
    }
    if (req.url === '/before') {
      if (hookMode === 'before-deny') { res.statusCode = 403; res.end(JSON.stringify({ error: { message: 'wallet refused', http_code: 403 } })) }
      else res.end('{}')
      return
    }
    if (req.url === '/access') {
      let claims = {}
      try { claims = JSON.parse(body).claims ?? {} } catch {}
      res.end(JSON.stringify({ claims: { ...claims, custom_claim: 'web3-token-hook' } }))
      return
    }
    res.statusCode = 404; res.end('{}')
  })
})

// ------------------------------ server ------------------------------------
let server = null, serverLog = ''
function freshDb () {
  const env = { ...process.env, PGPASSWORD: 'spec' }
  execFileSync('psql', ['-h', '127.0.0.1', '-p', '5455', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
    '-c', `drop database if exists ${DB} with (force)`, '-c', `create database ${DB} template template1 owner postgres`], { env, stdio: 'pipe' })
  execFileSync('psql', ['-h', '127.0.0.1', '-p', '5455', '-U', 'supabase_admin', '-d', DB, '-v', 'ON_ERROR_STOP=1',
    '-c', 'create schema auth authorization supabase_admin', '-c', 'create schema extensions authorization postgres',
    '-c', 'grant usage on schema extensions to supabase_auth_admin', '-c', 'grant all on schema auth to supabase_auth_admin'],
    { env, stdio: 'pipe' })
}
function envFor (extra = {}) {
  return {
    PATH: process.env.PATH, HOME: process.env.HOME,
    POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '5455', POSTGRES_DB: DB, POSTGRES_PASSWORD: 'spec',
    JWT_SECRET: SECRET, BLOODBASE_PORT: String(PORT), BLOODBASE_WORKERS: '16',
    BLOODBASE_SUPERVISE: 'false', BLOODBASE_REQUIRE_APIKEY: 'false', BLOODBASE_SETUP: 'false',
    SITE_URL, ADDITIONAL_REDIRECT_URLS: ALLOW, SUPABASE_PUBLIC_URL: `http://127.0.0.1:${PORT}`,
    SUPABASE_PUBLISHABLE_KEY: PUB_KEY, SUPABASE_SECRET_KEY: SVC_KEY, RATE_LIMIT_HEADER: 'X-Forwarded-For',
    GOTRUE_RATE_LIMIT_WEB3: '0',
    ...extra
  }
}
async function busy (p = PORT) {
  try { await fetch(`http://127.0.0.1:${p}/health`, { signal: AbortSignal.timeout(250) }); return true } catch { return false }
}
async function start (extra = {}) {
  if (await busy()) throw new Error(`port ${PORT} is in use`)
  serverLog = ''
  server = spawn(BIN, [], { env: envFor(extra), stdio: ['ignore', 'pipe', 'pipe'] })
  server.stderr.on('data', d => { serverLog += d })
  server.stdout.on('data', d => { serverLog += d })
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw new Error(`server exited: ${serverLog.slice(-800)}`)
    if (await busy()) return
    await sleep(100)
  }
  throw new Error(`server did not start: ${serverLog.slice(-800)}`)
}
async function stop () {
  if (!server) return
  const s = server; server = null
  if (s.exitCode === null) {
    s.kill('SIGTERM')
    await new Promise(r => { const t = setTimeout(() => { s.kill('SIGKILL'); r() }, 2000); s.once('exit', () => { clearTimeout(t); r() }) })
  }
}
process.on('exit', () => { if (server && server.exitCode === null) server.kill('SIGKILL') })

async function main () {
  await new Promise(r => standin.listen(HOOK_PORT, '127.0.0.1', r))
  freshDb()

  // 1. Off by default, /settings matches the official server.
  await start()
  const refSettings = await (await fetch(`${REF}/settings`)).text()
  const ourSettings = await (await fetch(`http://127.0.0.1:${PORT}/auth/v1/settings`)).text()
  // The reference may have other switches on, so only the names and their order are compared.
  const names = t => JSON.stringify([Object.keys(JSON.parse(t)), Object.keys(JSON.parse(t).external)])
  check('/settings has the official fields', names(ourSettings) === names(refSettings), `${ourSettings} vs ${refSettings}`)
  const m = siwe(), s = signEth(m, VEC_ETH.priv)
  const offEth = await grant({ chain: 'ethereum', message: m, signature: s })
  check('ethereum off by default', offEth.status === 400 && offEth.json?.error_code === 'web3_unsupported_chain', offEth.text.slice(0, 200))
  const ms = siws(), ss = signSol(ms, VEC_SOL.sk)
  const offSol = await grant({ chain: 'solana', message: ms, signature: ss })
  check('solana off by default', offSol.status === 400 && offSol.json?.error_code === 'web3_unsupported_chain', offSol.text.slice(0, 200))
  await stop()

  // 2. Both chains on.
  await start({ GOTRUE_EXTERNAL_WEB3_SOLANA_ENABLED: 'true', GOTRUE_EXTERNAL_WEB3_ETHEREUM_ENABLED: 'true' })
  const okEth = await grant({ chain: 'ethereum', message: m, signature: s })
  check('valid Ethereum sign-in', okEth.status === 200 && claims(okEth.json)?.user_metadata?.sub === `web3:ethereum:${VEC_ETH.address.toLowerCase()}`, okEth.text.slice(0, 300))
  check('Ethereum identity_data and amr',
    okEth.json?.user?.identities?.[0]?.provider === 'web3' &&
    okEth.json?.user?.identities?.[0]?.id === `web3:ethereum:${VEC_ETH.address.toLowerCase()}` &&
    okEth.json?.user?.identities?.[0]?.identity_data?.custom_claims?.address === VEC_ETH.address.toLowerCase() &&
    okEth.json?.user?.app_metadata?.provider === 'web3' &&
    claims(okEth.json)?.amr?.[0]?.method === 'web3',
    JSON.stringify(okEth.json?.user?.identities))
  const okSol = await grant({ chain: 'solana', message: ms, signature: ss })
  check('valid Solana sign-in', okSol.status === 200 && claims(okSol.json)?.user_metadata?.sub === `web3:solana:${VEC_SOL.address}`, okSol.text.slice(0, 300))
  check('Solana identity and network',
    okSol.json?.user?.identities?.[0]?.provider === 'web3' &&
    okSol.json?.user?.identities?.[0]?.identity_data?.custom_claims?.network === '' &&
    claims(okSol.json)?.amr?.[0]?.method === 'web3', JSON.stringify(okSol.json?.user?.identities))
  const replay = await grant({ chain: 'ethereum', message: m, signature: s })
  check('replay allowed as on official server', replay.status === 200 && replay.json?.user?.id === okEth.json?.user?.id, replay.text.slice(0, 200))

  // 3. 200 random signatures, half altered by one bit in message/r/s/v/address.
  let validOk = 0, tamperedRefused = 0
  const startT = Date.now()
  for (let i = 0; i < 200; i++) {
    const kp = i % 2 === 0 ? ethKey(BigInt('0x' + crypto.randomBytes(32).toString('hex')) % (N - 1n) + 1n) : solKey()
    const isEth = i % 2 === 0
    const nonce = `nonce-${i}-${crypto.randomBytes(4).toString('hex')}`
    const msg = isEth ? siwe({ address: kp.address, statement: `Statement ${i}`, nonce })
      : siws({ address: kp.address, statement: `Statement ${i}`, nonce })
    let sig = isEth ? signEth(msg, kp.priv) : signSol(msg, kp.sk)
    const tamper = i % 2 === 1
    let body = { chain: isEth ? 'ethereum' : 'solana', message: msg, signature: sig }
    if (tamper) {
      const what = i % 10
      if (what === 1) body.message = msg.slice(0, 10) + (msg[10] === 'a' ? 'b' : 'a') + msg.slice(11)
      else if (what === 3) {
        if (isEth) body.signature = sig.slice(0, 66) + (sig[66] === 'a' ? 'b' : 'a') + sig.slice(67)
        else {
          const raw = Buffer.from(sig, 'base64'); raw[0] ^= 1
          body.signature = raw.toString('base64')
        }
      } else if (what === 5) {
        if (isEth) body.signature = sig.slice(0, 130) + (sig[130] === '0' ? '1' : '0')
        else {
          const raw = Buffer.from(sig, 'base64'); raw[63] ^= 1
          body.signature = raw.toString('base64')
        }
      } else if (what === 7) {
        if (isEth) body.message = msg.replace(kp.address, kp.address.slice(0, 40) + (kp.address[40] === 'a' ? 'b' : 'a') + kp.address.slice(41))
        else body.message = msg.replace(kp.address, kp.address.slice(0, 3) + (kp.address[3] === 'a' ? 'b' : 'a') + kp.address.slice(4))
      } else {
        if (isEth) {
          const r = BigInt('0x' + sig.slice(2, 66))
          body.signature = '0x' + (r ^ 1n).toString(16).padStart(64, '0') + sig.slice(66)
        } else {
          const raw = Buffer.from(sig, 'base64'); raw[32] ^= 1
          body.signature = raw.toString('base64')
        }
      }
    }
    const r = await grant(body)
    if (tamper) { if (r.status === 400 || r.status === 422) tamperedRefused++ }
    else if (r.status === 200) validOk++
  }
  check('100 random valid signatures accepted', validOk === 100, `${validOk}/100 in ${Date.now() - startT} ms`)
  check('100 one-bit tampered signatures refused', tamperedRefused === 100, `${tamperedRefused}/100`)

  // 4. Message rules, each with at least one hostile case.
  const t = nowS()
  const rules = [
    ['domain lookalike', { domain: 'example.com.evil.example' }],
    ['URI lookalike', { uri: 'https://localhost:3000.evil.example/login' }],
    ['URI userinfo', { uri: 'https://user@localhost:3000/login' }],
    ['unallowed URI', { uri: 'https://example.com/login' }],
    ['version 2', { version: '2' }],
    ['iat future', { iat: iso(t + 660) }],
    ['iat too old', { iat: iso(t - 700) }],
    ['expired', { exp: iso(t - 10), iat: iso(t - 100) }],
    ['not before future', { nbf: iso(t + 60) }],
    ['duplicate field', { statement: 'x' }],
    ['chain id bad', { chainId: 'abc' }],
    ['iat missing', { iat: '' }],
    ['address too short', { address: VEC_ETH.address.slice(0, -1) }]
  ]
  for (const [name, opts] of rules) {
    let msg = siwe(opts)
    if (name === 'duplicate field') msg = msg.replace('Issued At:', `Issued At: ${iso(t)}\nIssued At:`)
    const b = { chain: 'ethereum', message: msg, signature: signEth(msg, VEC_ETH.priv) }
    const r = await grant(b)
    check(`rule: ${name}`, r.status === 400 || r.status === 422, `${r.status} ${r.text.slice(0, 200)}`)
  }
  for (const [name, msg] of [
    ['CRLF', siwe().replace(/\n/g, '\r\n')],
    ['stray line', `${siwe()}\nstray`],
    ['NUL', `${siwe()}\0`],
    ['1 MB message', 'x'.repeat(1024 * 1024)]
  ]) {
    const r = await grant({ chain: 'ethereum', message: msg, signature: signEth(msg, VEC_ETH.priv) })
    check(`rule: ${name}`, r.status === 400 || r.status === 413, `${r.status} ${r.text.slice(0, 160)}`)
  }

  // 5. Compare >=30 requests with the official server and print differences.
  const eGood = siwe({ statement: 'Comparison statement' }), eGoodSig = signEth(eGood, VEC_ETH.priv)
  const sGood = siws({ statement: 'Comparison statement' }), sGoodSig = signSol(sGood, VEC_SOL.sk)
  const compare = []
  const push = (label, chain, msg, sig, extra) => compare.push({ label, body: { chain, message: msg, signature: sig, ...extra } })
  const ec = (label, opts = {}, override = null) => {
    const msg = override ?? siwe(opts)
    push(label, 'ethereum', msg, signEth(msg, VEC_ETH.priv))
  }
  const sc = (label, opts = {}, override = null) => {
    const msg = override ?? siws(opts)
    push(label, 'solana', msg, signSol(msg, VEC_SOL.sk))
  }
  ec('eth valid', { statement: 'Comparison statement' })
  sc('sol valid', { statement: 'Comparison statement' })
  push('unknown chain', 'polygon', eGood, eGoodSig)
  push('eth no signature', 'ethereum', eGood, '')
  push('eth bad hex', 'ethereum', eGood, '0xzz')
  push('sol bad base64', 'solana', sGood, '!!!')
  push('sol hex signature', 'solana', sGood, Buffer.from(sGoodSig, 'base64').toString('hex'))
  push('eth zero sig', 'ethereum', eGood, '0x' + '00'.repeat(65))
  push('sol zero sig', 'solana', sGood, Buffer.alloc(64).toString('base64'))
  ec('eth lowercase address', { address: VEC_ETH.address.toLowerCase() })
  ec('version 2', { version: '2' })
  sc('version 2 sol', { version: '2' })
  ec('missing URI', {}, siwe().replace('URI: ', 'XURI: '))
  ec('missing Issued At', { iat: '' })
  ec('missing Chain ID', { chainId: '' })
  ec('invalid Chain ID', { chainId: 'abc' })
  ec('iat too old', { iat: iso(t - 601) })
  ec('iat -599', { iat: iso(t - 599) })
  ec('iat too far future', { iat: iso(t + 900), exp: iso(t + 1200) })
  ec('exp before iat', { exp: iso(t - 10) })
  ec('nbf future', { nbf: iso(t + 300) })
  ec('nbf past', { nbf: iso(t - 10) })
  ec('CRLF', {}, siwe().replace(/\n/g, '\r\n'))
  ec('extra line', {}, `${siwe()}\nExtra: x`)
  ec('NUL', {}, `${siwe()}\0`)
  ec('domain uppercase', { domain: 'LOCALHOST' })
  ec('domain with port', { domain: 'localhost:3000' })
  ec('unallowed URI', { uri: 'https://example.com/login' })
  ec('URI userinfo', { uri: 'https://user@localhost:3000/login' })
  ec('URI lookalike', { uri: 'https://localhost:3000.evil.example/login' })
  sc('sol Chain ID', { chainId: '1' })
  sc('sol bad address', { address: '0' })
  sc('sol resources', {}, `${siws()}\nResources:\n- https://example.com/x`)
  ec('eth resources', {}, `${siwe()}\nResources:\n- https://example.com/x`)
  let diffs = 0
  console.log(`Comparing ${compare.length} requests with the official auth server (${REF})`)
  for (const c of compare) {
    const ours = norm(await grant(c.body))
    const theirs = norm(await refGrant(c.body))
    const a = JSON.stringify(ours), b = JSON.stringify(theirs)
    if (a !== b) {
      diffs++
      console.log(`DIFF ${c.label}\n  ours:     ${a}\n  official: ${b}`)
    }
  }
  console.log(`Comparison: ${compare.length - diffs}/${compare.length} identical, ${diffs} differences`)
  check('comparison ran', compare.length >= 30)

  // 6. Signup rules: disable_signup, banned user, hooks, captcha, rate limit.
  await stop()
  await start({
    GOTRUE_EXTERNAL_WEB3_SOLANA_ENABLED: 'true', GOTRUE_EXTERNAL_WEB3_ETHEREUM_ENABLED: 'true',
    GOTRUE_SECURITY_CAPTCHA_ENABLED: 'true', GOTRUE_SECURITY_CAPTCHA_PROVIDER: 'hcaptcha',
    GOTRUE_SECURITY_CAPTCHA_SECRET: 'test-secret', BLOODBASE_CAPTCHA_VERIFY_URL: `http://127.0.0.1:${HOOK_PORT}/siteverify`,
    GOTRUE_HOOK_BEFORE_USER_CREATED_ENABLED: 'true', GOTRUE_HOOK_BEFORE_USER_CREATED_URI: `http://127.0.0.1:${HOOK_PORT}/before`,
    GOTRUE_HOOK_BEFORE_USER_CREATED_SECRETS: 'test-secret',
    GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: 'true', GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI: `http://127.0.0.1:${HOOK_PORT}/access`,
    GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_SECRETS: 'test-secret',
    GOTRUE_RATE_LIMIT_WEB3: '2'
  })
  const kp = ethKey(7n)
  const freshMsg = siwe({ address: kp.address, statement: 'Rules check' })
  const freshSig = signEth(freshMsg, kp.priv)
  const noCap = await grant({ chain: 'ethereum', message: freshMsg, signature: freshSig })
  check('captcha required on web3', noCap.status === 400 && noCap.json?.error_code === 'captcha_failed', noCap.text.slice(0, 200))
  hookMode = 'captcha-fail'
  const badCap = await grant({ chain: 'ethereum', message: freshMsg, signature: freshSig, gotrue_meta_security: { captcha_token: 'bad' } })
  check('captcha refused token', badCap.status === 400 && badCap.json?.error_code === 'captcha_failed', badCap.text.slice(0, 200))
  hookMode = 'allow'
  hookMode = 'before-deny'
  const beforeDeny = await grant({ chain: 'ethereum', message: freshMsg, signature: freshSig, gotrue_meta_security: { captcha_token: 'ok' } })
  check('before-user-created hook can refuse wallet signup', beforeDeny.status >= 400 && beforeDeny.status < 500, beforeDeny.text.slice(0, 200))
  hookMode = 'allow'
  const ip = '10.77.0.99'
  const r1 = await grant({ chain: 'ethereum', message: freshMsg, signature: freshSig, gotrue_meta_security: { captcha_token: 'ok' } }, { 'X-Forwarded-For': ip })
  const r2 = await grant({ chain: 'ethereum', message: freshMsg, signature: freshSig, gotrue_meta_security: { captcha_token: 'ok' } }, { 'X-Forwarded-For': ip })
  const r3 = await grant({ chain: 'ethereum', message: freshMsg, signature: freshSig, gotrue_meta_security: { captcha_token: 'ok' } }, { 'X-Forwarded-For': ip })
  check('web3 sign-in with captcha and access token hook', r1.status === 200 && claims(r1.json)?.custom_claim === 'web3-token-hook', r1.text.slice(0, 300))
  check('GOTRUE_RATE_LIMIT_WEB3 enforced', r1.status === 200 && r2.status === 200 && r3.status === 429, `${r1.status} ${r2.status} ${r3.status}`)
  const userId = r1.json?.user?.id
  if (userId) {
    execFileSync('psql', ['-h', '127.0.0.1', '-p', '5455', '-U', 'supabase_admin', '-d', DB, '-v', 'ON_ERROR_STOP=1',
      '-c', `update auth.users set banned_until = now() + interval '1 hour' where id = '${userId}'`], { env: { ...process.env, PGPASSWORD: 'spec' }, stdio: 'pipe' })
    const banned = await grant({ chain: 'ethereum', message: freshMsg, signature: freshSig, gotrue_meta_security: { captcha_token: 'ok' } }, { 'X-Forwarded-For': '10.77.0.98' })
    check('banned wallet refused', banned.status === 403 && banned.json?.error_code === 'user_banned', banned.text.slice(0, 200))
  }
  await stop()

  // 7. disable_signup refuses a new wallet, allows an existing identity.
  await start({ GOTRUE_EXTERNAL_WEB3_SOLANA_ENABLED: 'true', GOTRUE_EXTERNAL_WEB3_ETHEREUM_ENABLED: 'true', DISABLE_SIGNUP: 'true' })
  const newEth = ethKey(99n)
  const nm = siwe({ address: newEth.address }), ns = signEth(nm, newEth.priv)
  const noSignup = await grant({ chain: 'ethereum', message: nm, signature: ns })
  check('disable_signup refuses new wallet', noSignup.status === 422 && noSignup.json?.error_code === 'signup_disabled', noSignup.text.slice(0, 200))
  check('existing web3 identity still signs in', (await grant({ chain: 'ethereum', message: m, signature: s })).status === 200)
  await stop()
}

main().catch(e => { check('the test ran to its end', false, `${e.stack ?? e}\nSERVER LOG:\n${serverLog.slice(-1500)}`) })
  .finally(async () => { await stop(); await new Promise(r => standin.close(r)) })
  .then(() => { console.log(`${passed}/${passed + failed} web3 checks`); process.exit(failed ? 1 : 0) })
