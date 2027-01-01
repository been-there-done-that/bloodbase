// GOTRUE_JWT_KEYS: ES256 and RS256 signing, verification with all keys, public jwks.json,
// and rejection of alg confusion. Starts its own server; build first: blood build -o /tmp/bloodbase-8143
// Usage: AUTH_BIN=/tmp/bloodbase-8143 node tests/auth_jwt_keys.mjs
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const BIN = process.env.AUTH_BIN || '/tmp/bloodbase-8143';
const PORT = Number(process.env.AUTH_PORT || 8143);
const DB = process.env.POSTGRES_DB || 'auth_b';
const SECRET = 'reallyreallyreallyreallyverysafe';
const b64u = x => Buffer.from(x).toString('base64url');
const jb64 = x => Buffer.from(JSON.stringify(x)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

function genEC(kid) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  return {
    priv: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, kid, alg: 'ES256', use: 'sig', key_ops: ['sign', 'verify'] },
    pub: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, kid, alg: 'ES256', use: 'sig', key_ops: ['verify'] },
    privateKey, publicKey
  };
}
function genRSA(kid) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = privateKey.export({ format: 'jwk' });
  return {
    priv: { kty: 'RSA', n: jwk.n, e: jwk.e, d: jwk.d, p: jwk.p, q: jwk.q, dp: jwk.dp, dq: jwk.dq, qi: jwk.qi, kid, alg: 'RS256', use: 'sig', key_ops: ['sign', 'verify'] },
    pub: { kty: 'RSA', n: jwk.n, e: jwk.e, kid, alg: 'RS256', use: 'sig', key_ops: ['verify'] },
    privateKey, publicKey
  };
}
function signManual(priv, payload, kid = null) {
  const key = crypto.createPrivateKey({ key: priv, format: 'jwk' });
  const h = jb64({ alg: priv.alg, typ: 'JWT', kid: kid ?? priv.kid });
  const p = jb64(payload);
  const data = `${h}.${p}`;
  const sig = priv.alg === 'ES256'
    ? crypto.sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
    : crypto.sign('RSA-SHA256', Buffer.from(data), key).toString('base64url');
  return `${data}.${sig}`;
}
function signHS(payload, secret) {
  const h = jb64({ alg: 'HS256', typ: 'JWT' });
  const p = jb64(payload);
  return `${h}.${p}.${crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')}`;
}
function verifyWith(tok, jwk) {
  const [h, p, s] = tok.split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url'));
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = header.alg === 'ES256'
    ? crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))
    : crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'));
  return { header, ok };
}
async function waitHealth() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/health`); if (r.ok) return true; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}
async function call(method, path, body, token) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual'
  });
  const text = await r.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: r.status, body: parsed };
}

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) passed++;
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).slice(0, 240) : ''}`); }
}

async function runCase(name, signer, verifier) {
  const oct = { kty: 'oct', k: b64u(SECRET), alg: 'HS256', kid: 'legacy-oct', use: 'sig', key_ops: ['verify'] };
  const keys = [signer.priv, verifier.pub, oct];
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    POSTGRES_HOST: process.env.POSTGRES_HOST || '127.0.0.1',
    POSTGRES_PORT: process.env.POSTGRES_PORT || '5455',
    POSTGRES_DB: DB, POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD || 'spec',
    JWT_SECRET: SECRET, BLOODBASE_PORT: String(PORT), BLOODBASE_REQUIRE_APIKEY: 'false',
    BLOODBASE_SUPERVISE: 'false', ENABLE_ANONYMOUS_USERS: 'true',
    GOTRUE_JWT_KEYS: JSON.stringify(keys)
  };
  const srv = spawn(BIN, [], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  srv.stderr.on('data', d => { err += d; });
  try {
    if (!await waitHealth()) { check(`${name} starts`, false, err); return; }
    const email = `jwk${name.toLowerCase()}${Date.now()}@example.com`;
    const su = await call('POST', '/auth/v1/signup', { email, password: 'secret123' });
    check(`${name} signup issues token`, su.status === 200 && !!su.body.access_token, JSON.stringify(su.body).slice(0, 200));
    const tok = su.body?.access_token || '';
    const sig = verifyWith(tok, signer.pub);
    check(`${name} header alg and kid`, sig.header.alg === signer.priv.alg && sig.header.kid === signer.priv.kid, JSON.stringify(sig.header));
    check(`${name} signature verifies`, sig.ok);
    const user = await call('GET', '/auth/v1/user', undefined, tok);
    check(`${name} auth user accepts token`, user.status === 200 && user.body.email === email, JSON.stringify(user.body).slice(0, 160));
    const rest = await call('GET', '/rest/v1/', undefined, tok);
    check(`${name} REST accepts token`, rest.status !== 401, rest.status);
    const jwks = await call('GET', '/auth/v1/.well-known/jwks.json');
    const list = jwks.body?.keys || [];
    check(`${name} jwks lists both public keys`, jwks.status === 200 && list.length === 2 &&
      list.some(k => k.kid === signer.priv.kid) && list.some(k => k.kid === verifier.pub.kid), JSON.stringify(list));
    check(`${name} jwks hides private and symmetric fields`,
      list.every(k => !('d' in k) && !('k' in k) && !('p' in k) && !('q' in k) && k.kty !== 'oct'), JSON.stringify(list));
    const oldToken = signManual(verifier.priv, { role: 'service_role', aud: 'authenticated', exp: now() + 600, iat: now() });
    const adminOld = await call('GET', '/auth/v1/admin/users?per_page=1', undefined, oldToken);
    check(`${name} verify-only key accepted`, adminOld.status === 200, adminOld.status);
    const legacy = signHS({ role: 'service_role', aud: 'authenticated', exp: now() + 600, iat: now() }, SECRET);
    const adminLegacy = await call('GET', '/auth/v1/admin/users?per_page=1', undefined, legacy);
    check(`${name} legacy HS256 accepted`, adminLegacy.status === 200, adminLegacy.status);
    const forged = signHS({ role: 'service_role', exp: now() + 600 }, JSON.stringify(signer.pub));
    check(`${name} HS256 with public key text refused at auth`, [401, 403].includes((await call('GET', '/auth/v1/admin/users', undefined, forged)).status));
    check(`${name} HS256 with public key text refused at REST`, (await call('GET', '/rest/v1/', undefined, forged)).status === 401);
    const none = `${jb64({ alg: 'none', typ: 'JWT' })}.${jb64({ role: 'service_role', exp: now() + 600 })}.`;
    check(`${name} alg none refused`, [401, 403].includes((await call('GET', '/auth/v1/admin/users', undefined, none)).status));
    const wrongKid = signManual(signer.priv, { role: 'service_role', aud: 'authenticated', exp: now() + 600, iat: now() }, 'wrong-kid');
    check(`${name} wrong kid refused at auth`, [401, 403].includes((await call('GET', '/auth/v1/admin/users', undefined, wrongKid)).status));
    check(`${name} wrong kid refused at REST`, (await call('GET', '/rest/v1/', undefined, wrongKid)).status === 401);
    const tampered = tok.slice(0, -4) + 'AAAA';
    check(`${name} tampered token refused`, [401, 403].includes((await call('GET', '/auth/v1/user', undefined, tampered)).status));
  } finally {
    srv.kill('SIGTERM');
    await new Promise(r => { const t = setTimeout(() => { srv.kill('SIGKILL'); r(); }, 3000); srv.once('exit', () => { clearTimeout(t); r(); }); });
  }
}

const ec = genEC('ec-1');
const rsa = genRSA('rsa-1');
await runCase('ES256', ec, rsa);
// RSA keys verify (above) but never sign: a set whose signing key is RSA stops the start.
{
  const srv = spawn(BIN, [], { env: { PATH: process.env.PATH, HOME: process.env.HOME, POSTGRES_HOST: process.env.POSTGRES_HOST || '127.0.0.1',
    POSTGRES_PORT: process.env.POSTGRES_PORT || '5455', POSTGRES_DB: DB, POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD || 'spec',
    JWT_SECRET: SECRET, BLOODBASE_PORT: String(PORT), BLOODBASE_SUPERVISE: 'false', GOTRUE_JWT_KEYS: JSON.stringify([rsa.priv, ec.pub]) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  const code = await new Promise(r => { const t = setTimeout(() => { srv.kill('SIGKILL'); r('still running'); }, 5000); srv.once('exit', c => { clearTimeout(t); r(c); }); });
  check('RSA signing key stops the start', code !== 0 && code !== 'still running', code);
  check('the message names GOTRUE_JWT_KEYS', out.includes('GOTRUE_JWT_KEYS'), out);
  check('the message holds no private key', !out.includes(rsa.priv.d), 'private key printed');
}
console.log(`${passed}/${passed + failed} passing`);
process.exit(failed ? 1 : 0);
