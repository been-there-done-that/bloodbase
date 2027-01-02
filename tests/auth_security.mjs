// Security checks against the Bloodbase auth server (default http://127.0.0.1:8143/auth/v1).
// Includes direct PostgreSQL assertions through psql when available.
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';

const BASE = process.argv[2] || 'http://127.0.0.1:8143/auth/v1';
const SECRET = 'reallyreallyreallyreallyverysafe';
const PG = {
  host: process.env.POSTGRES_HOST || '127.0.0.1',
  port: process.env.POSTGRES_PORT || '5455',
  user: process.env.POSTGRES_USER || 'postgres',
  password: process.env.POSTGRES_PASSWORD || 'spec',
  database: process.env.POSTGRES_DB || 'auth_b'
};

function sqlAs(user, query) {
  return execFileSync('psql', ['-h', PG.host, '-p', PG.port, '-U', user, '-d', PG.database, '-tA', '-c', query], {
    env: { ...process.env, PGPASSWORD: PG.password },
    encoding: 'utf8'
  }).trim();
}
function sql(query) { return sqlAs(PG.user, query); }
let hasPsql = true;
try { sql('select 1'); } catch { hasPsql = false; }

function b64url(v) { return Buffer.from(JSON.stringify(v)).toString('base64url'); }
function jwt(payload) {
  const h = b64url({ alg: 'HS256', typ: 'JWT' });
  const p = b64url(payload);
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`;
}
const nowS = () => Math.floor(Date.now() / 1000);
const svcToken = () => jwt({ role: 'service_role', aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 });
const anonToken = () => jwt({ role: 'anon', aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 });

async function call(method, path, body, token, extra = {}) {
  const headers = { ...extra };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    redirect: 'manual'
  });
  const text = await r.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: r.status, body: parsed, location: r.headers.get('location') || '' };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function b32decode(s) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, val = 0;
  const out = [];
  for (const ch of String(s).replace(/=+$/, '').toUpperCase()) {
    const idx = alpha.indexOf(ch);
    if (idx < 0) return Buffer.alloc(0);
    val = (val << 5) | idx;
    bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function totpCode(secret, offset = 0, atMs = Date.now()) {
  const key = b32decode(secret);
  const counter = Math.floor(atMs / 1000 / 30) + offset;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(buf).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0');
}
function jwtClaims(token) {
  const [h, p] = String(token || '').split('.');
  return { header: JSON.parse(Buffer.from(h, 'base64url').toString('utf8')), payload: JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) };
}

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; }
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + detail : ''}`); }
}
function section(name) { console.log(`-- ${name}`); }

const run = Date.now();
const svc = svcToken();
const mainEmail = `sec${run}@example.com`;
const pass = 'secret123';

// 1. Passwords and bcrypt
section('passwords');
const su = await call('POST', '/signup', { email: mainEmail, password: pass });
check('signup works', su.status === 200 && su.body.user.id, JSON.stringify(su.body));
const uid = su.body.user.id;
let access = su.body.access_token;
let refresh = su.body.refresh_token;
const rLong = await call('POST', '/signup', { email: `long${run}@example.com`, password: 'a'.repeat(73) });
check('refuse signup >72 bytes', rLong.status === 400 && rLong.body.error_code === 'validation_failed', JSON.stringify(rLong.body));
const r72 = await call('POST', '/signup', { email: `e72${run}@example.com`, password: 'a'.repeat(72) });
check('accept signup 72 bytes', r72.status === 200);
const rShort = await call('POST', '/signup', { email: `short${run}@example.com`, password: '123' });
check('weak password 422', rShort.status === 422 && rShort.body.error_code === 'weak_password' && rShort.body.weak_password?.reasons?.[0] === 'length');
if (hasPsql) {
  const hash = sql(`select encrypted_password from auth.users where email = '${mainEmail}'`);
  check('bcrypt hash stored', /^\$2[aby]\$10\$/.test(hash), hash.slice(0, 12));
  const verified = sql(`select extensions.crypt('${pass}', encrypted_password) = encrypted_password from auth.users where email = '${mainEmail}'`);
  check('bcrypt verifies in PostgreSQL', verified === 't', verified);
}
const wrongKnown = await call('POST', '/token?grant_type=password', { email: mainEmail, password: 'wrongpassword' });
const wrongUnknown = await call('POST', '/token?grant_type=password', { email: `ghost${run}@example.com`, password: 'wrongpassword' });
check('wrong password and unknown both invalid_credentials',
  wrongKnown.status === 400 && wrongUnknown.status === 400 &&
  wrongKnown.body.error_code === 'invalid_credentials' &&
  wrongUnknown.body.error_code === 'invalid_credentials' &&
  wrongKnown.body.msg === wrongUnknown.body.msg);
const t0 = performance.now();
await call('POST', '/token?grant_type=password', { email: `ghost2${run}@example.com`, password: 'wrongpassword' });
const tUnknown = performance.now() - t0;
const t1 = performance.now();
await call('POST', '/token?grant_type=password', { email: mainEmail, password: 'wrongpassword' });
const tKnown = performance.now() - t1;
check('unknown email still runs a bcrypt work factor', tUnknown >= 5, `tUnknown=${tUnknown.toFixed(1)}ms tKnown=${tKnown.toFixed(1)}ms`);
const loginLong = await call('POST', '/token?grant_type=password', { email: `e72${run}@example.com`, password: 'a'.repeat(73) });
check('refuse login >72 bytes', loginLong.status === 400 && loginLong.body.error_code === 'invalid_credentials');

// 2. JWT claims and HS256 signature
section('tokens');
const [jh, jp, js] = String(access).split('.');
const header = JSON.parse(Buffer.from(jh, 'base64url').toString('utf8'));
const claims = JSON.parse(Buffer.from(jp, 'base64url').toString('utf8'));
check('JWT header HS256 JWT', header.alg === 'HS256' && header.typ === 'JWT');
check('JWT signature verifies', crypto.createHmac('sha256', SECRET).update(`${jh}.${jp}`).digest('base64url') === js);
for (const k of ['sub', 'aud', 'exp', 'iat', 'email', 'phone', 'app_metadata', 'user_metadata', 'role', 'aal', 'amr', 'session_id', 'is_anonymous']) {
  check(`JWT claim ${k}`, Object.prototype.hasOwnProperty.call(claims, k), JSON.stringify(claims));
}
check('JWT values', claims.sub === uid && claims.aud === 'authenticated' && claims.email === mainEmail && claims.role === 'authenticated' && claims.aal === 'aal1' && claims.is_anonymous === false);
check('JWT amr', Array.isArray(claims.amr) && claims.amr[0]?.method === 'password' && typeof claims.amr[0]?.timestamp === 'number');

// 3. Refresh rotation, reuse window, atomic parallel refresh, family revocation
section('refresh tokens');
const ref1 = await call('POST', '/token?grant_type=refresh_token', { refresh_token: refresh });
check('refresh rotates', ref1.status === 200 && ref1.body.refresh_token && ref1.body.refresh_token !== refresh);
const r1 = ref1.body.refresh_token;
const immediate = await call('POST', '/token?grant_type=refresh_token', { refresh_token: refresh });
check('old token reuse inside 10s returns current family token', immediate.status === 200 && immediate.body.refresh_token === r1, JSON.stringify(immediate.body));
const ref2 = await call('POST', '/token?grant_type=refresh_token', { refresh_token: r1 });
const r2 = ref2.body.refresh_token;
check('second rotation', ref2.status === 200 && r2 && r2 !== r1);
const [p1, p2] = await Promise.all([
  call('POST', '/token?grant_type=refresh_token', { refresh_token: r2 }),
  call('POST', '/token?grant_type=refresh_token', { refresh_token: r2 })
]);
const pTokens = new Set([p1.body?.refresh_token, p2.body?.refresh_token]);
check('parallel refreshes yield one family token', p1.status === 200 && p2.status === 200 && pTokens.size === 1 && [...pTokens][0], `${p1.status}/${p2.status} ${JSON.stringify([...pTokens])}`);
const r3 = [...pTokens][0];
const ref4 = await call('POST', '/token?grant_type=refresh_token', { refresh_token: r3 });
const r4 = ref4.body.refresh_token;
const a4 = ref4.body.access_token;
const alive = await call('GET', '/user', undefined, a4);
check('family alive before reuse window expires', alive.status === 200);
console.log('   waiting 11s for refresh reuse window...');
await new Promise(r => setTimeout(r, 11000));
const stolen = await call('POST', '/token?grant_type=refresh_token', { refresh_token: r3 });
check('reuse outside 10s rejected', stolen.status === 400 && stolen.body.error_code === 'refresh_token_already_used', JSON.stringify(stolen.body));
const afterReuse = await call('GET', '/user', undefined, a4);
check('whole family revoked (access token dead)', afterReuse.status === 403 && afterReuse.body.error_code === 'session_not_found');
const childAfter = await call('POST', '/token?grant_type=refresh_token', { refresh_token: r4 });
check('whole family revoked (child token dead)', childAfter.status === 400, JSON.stringify(childAfter.body));

// 4. One-time tokens: hashed at rest, single use, expiry, rate limit, unknown emails
section('one-time tokens');
const link = await call('POST', '/admin/generate_link', { type: 'magiclink', email: mainEmail }, svc);
const linkTok = link.body.hashed_token;
check('generate link returns token', link.status === 200 && typeof linkTok === 'string' && linkTok.length > 10);
if (hasPsql) {
  const digest = crypto.createHash('sha256').update(linkTok).digest('hex');
  const row = sql(`select token_hash || '|' || token_type::text || '|' || (expires_at > now())::text from auth.one_time_tokens where token_hash = '${digest}'`);
  check('token stored only as sha256 hash', row.startsWith(`${digest}|recovery_token|true`), row);
  const plain = sql(`select count(*) from auth.one_time_tokens where token_hash = '${linkTok}' or relates_to = '${linkTok}'`);
  check('plaintext token absent from table', plain === '0', plain);
}
const v1 = await call('GET', `/verify?token=${encodeURIComponent(linkTok)}&type=magiclink`);
check('one-time token verifies once', v1.status === 303 && /[#&]access_token=/.test(v1.location.replace(/^.*#/, '#')));
const v2 = await call('GET', `/verify?token=${encodeURIComponent(linkTok)}&type=magiclink`);
check('reused one-time token rejected', v2.status === 303 && /error_code=otp_expired/.test(v2.location));
const link2 = await call('POST', '/admin/generate_link', { type: 'recovery', email: mainEmail }, svc);
const link2Tok = link2.body.hashed_token;
if (hasPsql) {
  const digest = crypto.createHash('sha256').update(link2Tok).digest('hex');
  sql(`update auth.one_time_tokens set expires_at = now() - interval '1 minute' where token_hash = '${digest}'`);
}
const expired = await call('GET', `/verify?token=${encodeURIComponent(link2Tok)}&type=recovery`);
check('expired one-time token rejected', expired.status === 303 && /error_code=otp_expired/.test(expired.location));

// rate limit and unknown email equivalence (use fresh known user to avoid earlier recovery token)
const rateEmail = `rate${run}@example.com`;
await call('POST', '/signup', { email: rateEmail, password: pass });
const rec1 = await call('POST', '/recover', { email: rateEmail });
const recBefore = hasPsql ? sql(`select t.token_hash || '|' || t.updated_at::text from auth.one_time_tokens t join auth.users u on u.id=t.user_id where u.email='${rateEmail}' and t.token_type='recovery_token'`) : '';
const rec2 = await call('POST', '/recover', { email: rateEmail });
const recAfter = hasPsql ? sql(`select t.token_hash || '|' || t.updated_at::text from auth.one_time_tokens t join auth.users u on u.id=t.user_id where u.email='${rateEmail}' and t.token_type='recovery_token'`) : '';
check('repeated recovery is silent 200 and sends nothing', rec1.status === 200 && rec2.status === 200 && JSON.stringify(rec2.body) === '{}' && recBefore === recAfter && recBefore !== '', `${rec1.status}/${rec2.status} ${recBefore} vs ${recAfter}`);
const unknownRec1 = await call('POST', '/recover', { email: `unknownrec${run}@example.com` });
const unknownRec2 = await call('POST', '/recover', { email: `unknownrec${run}@example.com` });
const unknownOtp1 = await call('POST', '/otp', { email: `unknownotp${run}@example.com` });
const unknownOtp2 = await call('POST', '/otp', { email: `unknownotp${run}@example.com` });
const unknownRes1 = await call('POST', '/resend', { type: 'signup', email: `unknownres${run}@example.com` });
const unknownRes2 = await call('POST', '/resend', { type: 'signup', email: `unknownres${run}@example.com` });
check('recover/otp/resend answer unknown emails identically, also repeated',
  [unknownRec1, unknownRec2, unknownOtp1, unknownOtp2, unknownRes1, unknownRes2].every(r => r.status === 200 && JSON.stringify(r.body) === '{}'),
  JSON.stringify([unknownRec1, unknownRec2, unknownOtp1, unknownOtp2, unknownRes1, unknownRes2]));

// 5. redirect_to allow-list
section('redirect_to');
const evil = await call('POST', '/admin/generate_link', { type: 'magiclink', email: rateEmail, redirect_to: 'https://evil.example/x' }, svc);
check('evil redirect_to falls back to SITE_URL', evil.status === 200 && evil.body.redirect_to === 'http://localhost:3000', JSON.stringify(evil.body.redirect_to));
const evilVerify = await call('GET', `/verify?token=${encodeURIComponent(evil.body.hashed_token)}&type=magiclink&redirect_to=${encodeURIComponent('https://evil.example/x')}`);
check('verify never follows evil redirect_to', evilVerify.status === 303 && evilVerify.location.startsWith('http://localhost:3000#') && !evilVerify.location.includes('evil'), evilVerify.location);
const good = await call('POST', '/admin/generate_link', { type: 'magiclink', email: rateEmail, redirect_to: 'http://localhost:3000/app' }, svc);
check('SITE_URL subpath allowed', good.status === 200 && good.body.redirect_to === 'http://localhost:3000/app');
const goodVerify = await call('GET', `/verify?token=${encodeURIComponent(good.body.hashed_token)}&type=magiclink&redirect_to=${encodeURIComponent('http://localhost:3000/app')}`);
check('verify follows allowed redirect_to', goodVerify.status === 303 && goodVerify.location.startsWith('http://localhost:3000/app#'), goodVerify.location);
const crlf = await call('POST', '/admin/generate_link', { type: 'magiclink', email: rateEmail, redirect_to: 'http://localhost:3000/a\r\nBcc: evil@example.com' }, svc);
check('CRLF redirect_to rejected', crlf.status === 200 && crlf.body.redirect_to === 'http://localhost:3000');

// 6. User update whitelist and phone/password/email
section('user update whitelist');
const freshLogin = await call('POST', '/token?grant_type=password', { email: mainEmail, password: pass });
access = freshLogin.body.access_token;
const upd1 = await call('PUT', '/user', { app_metadata: { hacked: true } }, access);
check('user cannot change app_metadata', upd1.status === 403 && upd1.body.error_code === 'not_admin');
const upd2 = await call('PUT', '/user', { role: 'service_role', aud: 'service_role', data: { safe: true } }, access);
check('role/aud ignored, metadata merged', upd2.status === 200 && upd2.body.role === 'authenticated' && upd2.body.aud === 'authenticated' && upd2.body.user_metadata.safe === true && upd2.body.app_metadata.hacked === undefined);
const phoneBefore = hasPsql ? sql(`select coalesce(phone,'') || '|' || coalesce(phone_confirmed_at::text,'') from auth.users where id='${uid}'`) : '';
const upd3 = await call('PUT', '/user', { phone: `+1555${run % 10000000}` }, access);
const phoneAfter = hasPsql ? sql(`select coalesce(phone,'') || '|' || coalesce(phone_confirmed_at::text,'') from auth.users where id='${uid}'`) : '';
check('user phone update answers SMS provider 500 and stores nothing',
  upd3.status === 500 && upd3.body.error_code === 'unexpected_failure' && upd3.body.msg === 'Unable to get SMS provider' &&
  typeof upd3.body.error_id === 'string' && /^[0-9a-f-]{36}$/.test(upd3.body.error_id) && phoneBefore === phoneAfter,
  JSON.stringify(upd3.body));
const upd3bad = await call('PUT', '/user', { phone: 'not-a-phone' }, access);
check('user phone garbage rejected', upd3bad.status === 400 && upd3bad.body.error_code === 'validation_failed');
const upd3empty = await call('PUT', '/user', { phone: '' }, access);
check('empty phone clears it', upd3empty.status === 200 && upd3empty.body.phone === '');
const upd4 = await call('PUT', '/user', { password: 'newsecret123' }, access);
check('user can update password', upd4.status === 200);
const oldLogin = await call('POST', '/token?grant_type=password', { email: mainEmail, password: pass });
const newLogin = await call('POST', '/token?grant_type=password', { email: mainEmail, password: 'newsecret123' });
check('password change takes effect', oldLogin.status === 400 && newLogin.status === 200);
access = newLogin.body.access_token;
refresh = newLogin.body.refresh_token;
const updEmail = await call('PUT', '/user', { email: `changed${run}@example.com` }, access);
check('user email change pending', updEmail.status === 200 && updEmail.body.new_email === `changed${run}@example.com` && updEmail.body.email === mainEmail);
const updBadPw = await call('PUT', '/user', { password: 'a'.repeat(73) }, access);
check('user cannot set >72 byte password', updBadPw.status === 400);

// 7. Admin authorisation
section('admin authorisation');
const anon = anonToken();
const adm_a1 = await call('GET', '/admin/users');
const adm_a2 = await call('GET', '/admin/users', undefined, access);
const adm_a3 = await call('GET', '/admin/users', undefined, anon);
const adm_a4 = await call('GET', '/admin/users', undefined, svc);
const adm_a5 = await call('POST', '/admin/generate_link', { type: 'magiclink', email: mainEmail }, access);
check('admin no auth 401', adm_a1.status === 401 && adm_a1.body.error_code === 'no_authorization');
check('admin user token 403', adm_a2.status === 403 && adm_a2.body.error_code === 'not_admin');
check('admin anon token 403', adm_a3.status === 403 && adm_a3.body.error_code === 'not_admin');
check('admin service_role 200', adm_a4.status === 200 && Array.isArray(adm_a4.body.users));
check('admin generate_link with user token 403', adm_a5.status === 403 && adm_a5.body.error_code === 'not_admin');

// 8. Logout scopes and live session check
section('sessions and logout');
const s1 = await call('POST', '/token?grant_type=password', { email: mainEmail, password: 'newsecret123' });
const s2 = await call('POST', '/token?grant_type=password', { email: mainEmail, password: 'newsecret123' });
const aS1 = s1.body.access_token, aS2 = s2.body.access_token;
check('two live sessions', (await call('GET', '/user', undefined, aS1)).status === 200 && (await call('GET', '/user', undefined, aS2)).status === 200);
check('logout local 204', (await call('POST', '/logout?scope=local', undefined, aS1)).status === 204);
check('local logout kills only that token', (await call('GET', '/user', undefined, aS1)).status === 403 && (await call('GET', '/user', undefined, aS2)).status === 200);
check('logout others 204', (await call('POST', '/logout?scope=others', undefined, aS2)).status === 204);
check('others keeps caller alive', (await call('GET', '/user', undefined, aS2)).status === 200);
const s3 = await call('POST', '/token?grant_type=password', { email: mainEmail, password: 'newsecret123' });
const aS3 = s3.body.access_token;
check('logout global 204', (await call('POST', '/logout?scope=global', undefined, aS2)).status === 204);
check('global logout kills all sessions',
  (await call('GET', '/user', undefined, aS2)).status === 403 &&
  (await call('GET', '/user', undefined, aS3)).status === 403);
check('logout without auth 401', (await call('POST', '/logout?scope=global')).status === 401);

// 9. PKCE flow
section('pkce');
const pkceLink = await call('POST', '/admin/generate_link', { type: 'magiclink', email: rateEmail }, svc);
const verifier = 'pkce-verifier-0123456789-abcdefghijklmnopqrstuvwxyz';
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
const pkceVerify = await call('GET', `/verify?token=${encodeURIComponent(pkceLink.body.hashed_token)}&type=magiclink&redirect_to=${encodeURIComponent('http://localhost:3000/cb')}&code_challenge=${challenge}&code_challenge_method=s256`);
check('PKCE verify redirects with ?code=', pkceVerify.status === 303 && pkceVerify.location.startsWith('http://localhost:3000/cb?code=') && !pkceVerify.location.includes('#access_token'), pkceVerify.location);
const code = new URL(pkceVerify.location).searchParams.get('code');
const badPkce = await call('POST', '/token?grant_type=pkce', { auth_code: code, code_verifier: 'wrong-verifier' });
check('PKCE wrong verifier rejected', badPkce.status === 400);
const okPkce = await call('POST', '/token?grant_type=pkce', { auth_code: code, code_verifier: verifier });
check('PKCE exchange succeeds', okPkce.status === 200 && okPkce.body.access_token && okPkce.body.refresh_token, JSON.stringify(okPkce.body));
const reusePkce = await call('POST', '/token?grant_type=pkce', { auth_code: code, code_verifier: verifier });
check('PKCE auth code single use', reusePkce.status === 400);


// 11. Ban blocks every way to a session
section('bans');
const banEmail = `ban${run}@example.com`;
const banSignup = await call('POST', '/signup', { email: banEmail, password: pass });
const banId = banSignup.body.user.id;
const banAccess = banSignup.body.access_token;
const banRefresh = banSignup.body.refresh_token;
const banPkceLink = await call('POST', '/admin/generate_link', { type: 'magiclink', email: banEmail }, svc);
const banVerifier = 'pkce-verifier-0123456789-abcdefghijklmnopqrstuvwxyz';
const banChallenge = crypto.createHash('sha256').update(banVerifier).digest('base64url');
const banPkceVerify = await call('GET', `/verify?token=${encodeURIComponent(banPkceLink.body.hashed_token)}&type=magiclink&redirect_to=${encodeURIComponent('http://localhost:3000/cb')}&code_challenge=${banChallenge}&code_challenge_method=s256`);
const banCode = new URL(banPkceVerify.location).searchParams.get('code');
const banLink = await call('POST', '/admin/generate_link', { type: 'magiclink', email: banEmail }, svc);
const banOtpEmail = `banotp${run}@example.com`;
const banOtpSignup = await call('POST', '/signup', { email: banOtpEmail, password: pass });
const banOtpLink = await call('POST', '/admin/generate_link', { type: 'magiclink', email: banOtpEmail }, svc);
const banOtp = banOtpLink.body.email_otp;
await call('PUT', `/admin/users/${banOtpSignup.body.user.id}`, { ban_duration: '1h' }, svc);
const banPut = await call('PUT', `/admin/users/${banId}`, { ban_duration: '1h' }, svc);
check('ban sets banned_until', banPut.status === 200 && banPut.body.banned_until);
const bPass = await call('POST', '/token?grant_type=password', { email: banEmail, password: pass });
check('banned password login 400 user_banned', bPass.status === 400 && bPass.body.error_code === 'user_banned' && bPass.body.msg === 'User is banned', JSON.stringify(bPass.body));
const bWrong = await call('POST', '/token?grant_type=password', { email: banEmail, password: 'wrong-password' });
check('banned wrong password also user_banned', bWrong.status === 400 && bWrong.body.error_code === 'user_banned');
const bRef = await call('POST', '/token?grant_type=refresh_token', { refresh_token: banRefresh });
check('banned refresh 400 user_banned', bRef.status === 400 && bRef.body.error_code === 'user_banned', JSON.stringify(bRef.body));
const bUser = await call('GET', '/user', undefined, banAccess);
check('banned GET /user old token 403 user_banned', bUser.status === 403 && bUser.body.error_code === 'user_banned' && bUser.body.msg === 'User is banned', JSON.stringify(bUser.body));
const bPutUser = await call('PUT', '/user', { data: { a: 1 } }, banAccess);
check('banned PUT /user 403 user_banned', bPutUser.status === 403 && bPutUser.body.error_code === 'user_banned');
const bLogout = await call('POST', '/logout?scope=local', undefined, banAccess);
check('banned logout 403 user_banned', bLogout.status === 403 && bLogout.body.error_code === 'user_banned');
const bVerify = await call('GET', `/verify?token=${encodeURIComponent(banLink.body.hashed_token)}&type=magiclink`);
check('banned verify link redirects user_banned', bVerify.status === 303 && bVerify.location.includes('error_code=user_banned'), bVerify.location);
const bVerifyOtp = await call('POST', '/verify', { type: 'magiclink', email: banOtpEmail, token: banOtp });
check('banned verify otp 403 user_banned', bVerifyOtp.status === 403 && bVerifyOtp.body.error_code === 'user_banned', JSON.stringify(bVerifyOtp.body));
const bPkce = await call('POST', '/token?grant_type=pkce', { auth_code: banCode, code_verifier: banVerifier });
check('banned pkce grant 400 user_banned', bPkce.status === 400 && bPkce.body.error_code === 'user_banned', JSON.stringify(bPkce.body));
await call('PUT', `/admin/users/${banId}`, { ban_duration: 'none' }, svc);
const unbanLogin = await call('POST', '/token?grant_type=password', { email: banEmail, password: pass });
check('unban restores login', unbanLogin.status === 200 && unbanLogin.body.access_token);

// 12. Password change ends the other sessions but keeps the current one
section('password change sessions');
const pwEmail = `pwchg${run}@example.com`;
const pw1 = await call('POST', '/signup', { email: pwEmail, password: pass });
const pw2 = await call('POST', '/token?grant_type=password', { email: pwEmail, password: pass });
const pwChange = await call('PUT', '/user', { password: 'changedsecret123' }, pw1.body.access_token);
check('password change 200', pwChange.status === 200);
check('other session ended after password change', (await call('GET', '/user', undefined, pw2.body.access_token)).status === 403);
check('current session kept after password change', (await call('GET', '/user', undefined, pw1.body.access_token)).status === 200);
const oldRef = await call('POST', '/token?grant_type=refresh_token', { refresh_token: pw2.body.refresh_token });
check('other session refresh token ended', oldRef.status === 400 && oldRef.body.error_code === 'refresh_token_not_found');

// 13. Email OTP is stored hashed, bound to the email and void after five wrong tries
section('email otp');
const otpEmail = `otp${run}@example.com`;
await call('POST', '/signup', { email: otpEmail, password: pass });
const otpLink = await call('POST', '/admin/generate_link', { type: 'recovery', email: otpEmail }, svc);
const otpCode = otpLink.body.email_otp;
check('generate_link returns six digit otp', /^\d{6}$/.test(otpCode), otpCode);
if (hasPsql) {
  const digest = crypto.createHash('sha256').update(otpCode).digest('hex');
  const row = sql(`select link_token_hash || '|' || relates_to || '|' || (char_length(link_token_hash)=64)::text from auth.one_time_tokens where link_token_hash = '${digest}'`);
  check('otp stored only as hash bound to email', row === `${digest}|${otpEmail}|true`, row);
  const plain = sql(`select count(*) from auth.one_time_tokens where link_token_hash = '${otpCode}' or token_hash = '${otpCode}'`);
  check('otp plaintext absent', plain === '0', plain);
  const exp = sql(`select round(extract(epoch from expires_at - created_at)/60)::int from auth.one_time_tokens where link_token_hash = '${digest}'`);
  check('otp expires after one hour', exp === '60', exp);
}
const otpWrongEmail = await call('POST', '/verify', { type: 'recovery', email: `other${run}@example.com`, token: otpCode });
check('otp wrong email rejected', otpWrongEmail.status === 403 && otpWrongEmail.body.error_code === 'otp_expired');
const otpOk = await call('POST', '/verify', { type: 'recovery', email: otpEmail, token: otpCode });
check('otp correct after wrong email still works', otpOk.status === 200 && otpOk.body.access_token, JSON.stringify(otpOk.body));
const otpLink2 = await call('POST', '/admin/generate_link', { type: 'recovery', email: otpEmail }, svc);
const otpCode2 = otpLink2.body.email_otp;
for (let i = 0; i < 4; i++) {
  const w = await call('POST', '/verify', { type: 'recovery', email: otpEmail, token: '000000' });
  check(`otp wrong try ${i + 1} rejected`, w.status === 403 && w.body.error_code === 'otp_expired');
}
const otpStill = await call('POST', '/verify', { type: 'recovery', email: otpEmail, token: otpCode2 });
check('otp survives four wrong tries', otpStill.status === 200 && otpStill.body.access_token);
const otpLink3 = await call('POST', '/admin/generate_link', { type: 'recovery', email: otpEmail }, svc);
const otpCode3 = otpLink3.body.email_otp;
for (let i = 0; i < 5; i++) await call('POST', '/verify', { type: 'recovery', email: otpEmail, token: '000000' });
const otpVoid = await call('POST', '/verify', { type: 'recovery', email: otpEmail, token: otpCode3 });
check('otp void after five wrong tries', otpVoid.status === 403 && otpVoid.body.error_code === 'otp_expired');
const otpTypeEmail = await call('POST', '/admin/generate_link', { type: 'magiclink', email: otpEmail }, svc);
const otpEmailVerify = await call('POST', '/verify', { type: 'email', email: otpEmail, token: otpTypeEmail.body.email_otp });
check('type email accepts the otp', otpEmailVerify.status === 200 && otpEmailVerify.body.access_token);

// 14. Resend email_change without pending stores nothing; stale token cannot confirm newer
section('email change tokens');
const ecEmail = `ec${run}@example.com`;
const ecSignup = await call('POST', '/signup', { email: ecEmail, password: pass });
const ecAccess = ecSignup.body.access_token;
const ecId = ecSignup.body.user.id;
const beforeResend = hasPsql ? sql(`select count(*) from auth.one_time_tokens where user_id='${ecId}'`) : '0';
const resendNoPending = await call('POST', '/resend', { type: 'email_change', email: ecEmail }, svc);
const afterResend = hasPsql ? sql(`select count(*) from auth.one_time_tokens where user_id='${ecId}'`) : '0';
check('resend email_change without pending stores nothing', resendNoPending.status === 200 && beforeResend === afterResend, `${beforeResend}/${afterResend}`);
const ecNew1 = `ecnew1${run}@example.com`;
const ecNew2 = `ecnew2${run}@example.com`;
const ecGen1 = await call('POST', '/admin/generate_link', { type: 'email_change_current', email: ecEmail, new_email: ecNew1 }, svc);
await call('PUT', '/user', { email: ecNew2 }, ecAccess);
const ecGen2 = await call('POST', '/admin/generate_link', { type: 'email_change_new', email: ecEmail, new_email: ecNew2 }, svc);
const staleVerify = await call('POST', '/verify', { type: 'email_change', email: ecEmail, token: ecGen1.body.email_otp });
if (hasPsql) {
  const emailNow = sql(`select coalesce(email,'NULL') || '|' || coalesce(email_change,'NULL') from auth.users where id='${ecId}'`);
  check('stale email_change token cannot confirm newer address', staleVerify.status === 403 && emailNow === `${ecEmail}|${ecNew2}`, `${staleVerify.status} ${emailNow}`);
  sql(`update auth.users set email_change = null where id='${ecId}'`);
  const emptyVerify = await call('POST', '/verify', { type: 'email_change', email: ecEmail, token: ecGen2.body.email_otp });
  const emailAfter = sql(`select coalesce(email,'NULL') from auth.users where id='${ecId}'`);
  check('clear_email_change refuses empty pending mail and never sets NULL', emptyVerify.status === 403 && emailAfter === ecEmail, `${emptyVerify.status} ${emailAfter}`);
}

// 15. Reauthentication tokens never open a session
section('reauthentication verify');
const reAuthEmail = `reauth${run}@example.com`;
const reAuthSignup = await call('POST', '/signup', { email: reAuthEmail, password: pass });
const reAuthId = reAuthSignup.body.user.id;
if (hasPsql) {
  const otp = '123456';
  const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
  const linkHash = crypto.createHash('sha256').update('reauth-link-token').digest('hex');
  sql(`insert into auth.one_time_tokens (id,user_id,token_type,token_hash,link_token_hash,relates_to,created_at,updated_at,expires_at) values (gen_random_uuid(),'${reAuthId}','reauthentication_token','${linkHash}','${otpHash}','${reAuthEmail}',now(),now(),now()+interval '1 hour') on conflict (user_id,token_type) do update set token_hash=excluded.token_hash, link_token_hash=excluded.link_token_hash, relates_to=excluded.relates_to, expires_at=excluded.expires_at`);
  const reAuthPost = await call('POST', '/verify', { type: 'reauthentication', email: reAuthEmail, token: otp });
  check('reauthentication otp cannot open a session', reAuthPost.status === 403 && reAuthPost.body.error_code === 'otp_expired' && !reAuthPost.body.access_token, JSON.stringify(reAuthPost.body));
  const reAuthGet = await call('GET', '/verify?type=reauthentication&token=reauth-link-token');
  check('reauthentication GET verify rejected', reAuthGet.status === 303 && reAuthGet.location.includes('error_code=validation_failed') && !reAuthGet.location.includes('access_token'), reAuthGet.location);
}
const magicLink = await call('POST', '/admin/generate_link', { type: 'magiclink', email: reAuthEmail }, svc);
const sharedType = hasPsql ? sql(`select token_type::text from auth.one_time_tokens t join auth.users u on u.id=t.user_id where u.email='${reAuthEmail}' and token_type='recovery_token'`) : 'recovery_token';
const crossType = await call('GET', `/verify?token=${encodeURIComponent(magicLink.body.hashed_token)}&type=recovery`);
check('magiclink and recovery share recovery_token like the official server', sharedType === 'recovery_token' && crossType.status === 303 && crossType.location.includes('access_token'), `${sharedType} ${crossType.location.slice(0, 60)}`);

// 16. Bad bearer tokens are answered by the gateway in the official shape
section('bad bearer tokens');
for (const [name, method, path, body] of [
  ['user', 'GET', '/user', undefined],
  ['logout', 'POST', '/logout', undefined],
  ['admin', 'GET', '/admin/users', undefined],
  ['invite', 'POST', '/invite', { email: `x${run}@example.com` }]
]) {
  const r = await call(method, path, body, 'not-a-jwt');
  check(`bad bearer ${name} 403 bad_jwt`, r.status === 403 && r.body.code === 403 && r.body.error_code === 'bad_jwt' && typeof r.body.msg === 'string' && r.body.msg.startsWith('invalid JWT'), JSON.stringify(r.body));
}

// 17. Redirect allow-list hostile targets (HTTP) and phone/ban edge shapes
section('redirect and hostile text');
for (const bad of ['http://localhost:3000.evil.com/x', 'http://localhost:3000@evil.com/x', '//evil.com/x', 'http://localhost:3000\\@evil.com/x']) {
  const r = await call('POST', '/admin/generate_link', { type: 'magiclink', email: rateEmail, redirect_to: bad }, svc);
  check(`evil redirect falls back: ${bad}`, r.status === 200 && r.body.redirect_to === 'http://localhost:3000', JSON.stringify(r.body.redirect_to));
  const v = await call('GET', `/verify?token=${encodeURIComponent(r.body.hashed_token)}&type=magiclink&redirect_to=${encodeURIComponent(bad)}`);
  check(`evil verify redirect falls back: ${bad}`, v.status === 303 && v.location.startsWith('http://localhost:3000#') && !v.location.includes('evil'), v.location.slice(0, 80));
}
const durBad = await call('PUT', `/admin/users/${uid}`, { ban_duration: 'é' }, svc);
check('ban duration with non-ascii byte is 400 and survives', durBad.status === 400 && durBad.body.error_code === 'validation_failed', JSON.stringify(durBad.body));
const durHuge = await call('PUT', `/admin/users/${uid}`, { ban_duration: '999999999999999999999999999999h' }, svc);
const durOver = await call('PUT', `/admin/users/${uid}`, { ban_duration: '9223372037s' }, svc);
check('ban duration overflow rejected', durHuge.status === 400 && durOver.status === 400 && (await call('GET', '/health')).status === 200);
const durOk = await call('PUT', `/admin/users/${uid}`, { ban_duration: '9223372036s' }, svc);
check('max valid ban duration accepted', durOk.status === 200 && typeof durOk.body.banned_until === 'string');
await call('PUT', `/admin/users/${uid}`, { ban_duration: 'none' }, svc);
const nulSignup = await call('POST', '/signup', { email: `nul${run}@example.com`, password: pass, data: { x: 'a\u0000b' } });
const surSignup = await call('POST', '/signup', { email: `sur${run}@example.com`, password: pass, data: { x: 'a\ud800b' } });
const nulVerify = await call('POST', '/verify', { type: 'recovery', email: rateEmail, token: 'a\u0000b' });
const nulQuery = await call('GET', '/verify?type=recovery&token=a%00b');
const surQuery = await call('GET', '/verify?type=recovery&token=a%ED%A0%80b');
check('NUL and lone surrogates in body/query are 400 validation_failed',
  [nulSignup, surSignup, nulVerify, nulQuery, surQuery].every(r => r.status === 400 && r.body.error_code === 'validation_failed'),
  JSON.stringify([nulSignup, nulVerify, nulQuery, surQuery].map(r => [r.status, r.body])));

// 18. Wrong refresh tokens and bad formats
section('wrong refresh tokens');
await call('POST', '/signup', { email: `rf${run}@example.com`, password: pass });
for (const [name, body] of [
  ['missing', {}],
  ['empty', { refresh_token: '' }],
  ['short', { refresh_token: 'abc' }],
  ['forty', { refresh_token: 'a'.repeat(40) }]
]) {
  const r = await call('POST', '/token?grant_type=refresh_token', body);
  check(`refresh ${name} validation_failed`, r.status === 400 && r.body.error_code === 'validation_failed' && r.body.msg === 'Refresh token is not valid', JSON.stringify(r.body));
}
const rfUnknown = await call('POST', '/token?grant_type=refresh_token', { refresh_token: 'abcdefghijkl' });
check('unknown well-formed refresh token 400 not found', rfUnknown.status === 400 && rfUnknown.body.error_code === 'refresh_token_not_found', JSON.stringify(rfUnknown.body));

// 19. Wrong password limits. The server must run with RATE_LIMIT_HEADER=X-Forwarded-For.
section('password rate limit');
{
  const rlEmail = `rl${run}@example.com`;
  await call('POST', '/signup', { email: rlEmail, password: pass });
  const rnd = () => `10.${1 + Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
  const ipA = `${rnd()}.1`, ipB = `${rnd()}.2`;
  const login = (email, password, from) => call('POST', '/token?grant_type=password', { email, password }, undefined, from ? { 'x-forwarded-for': from } : {});
  const wrong = [];
  // The client changes the part of the header it controls each time; only the last entry counts.
  for (let i = 0; i < 30; i++) wrong.push((await login(rlEmail, 'wrong', `1.2.3.${i}, ${ipA}`)).status);
  check('thirty wrong passwords are 400 invalid_credentials', wrong.every((s) => s === 400), wrong.join());
  const over = await login(rlEmail, 'wrong', `9.9.9.9, ${ipA}`);
  check('thirty-first wrong password is 429 over_request_rate_limit', over.status === 429 && over.body.error_code === 'over_request_rate_limit', JSON.stringify(over.body));
  check('the right password is refused too from that address', (await login(rlEmail, pass, ipA)).status === 429);
  check('another account is refused from that address', (await login(mainEmail, 'wrong', ipA)).status === 429);
  const other = await login(rlEmail, pass, ipB);
  check('right password from another address works', other.status === 200 && other.body.access_token, JSON.stringify(other.body));
  if (hasPsql) {
    const auditLogins = Number(sql(`select count(*) from auth.audit_log_entries where payload->>'action' = 'login' and payload->>'actor_username' = '${rlEmail}'`));
    const leaked = sql(`select count(*) from auth.audit_log_entries where payload::text like '%${pass}%' or payload::text like '%wrong%'`);
    check('successful login is written to the audit log', auditLogins >= 1, String(auditLogins));
    check('no password is written to the audit log', Number(leaked) === 0, leaked);
  }
}

// 20. The rate limit and token insert are one locked step for parallel mails
section('parallel recover');
{
  const pe = `par${run}@example.com`;
  await call('POST', '/signup', { email: pe, password: pass });
  const rs = await Promise.all([1, 2, 3, 4].map(() => call('POST', '/recover', { email: pe })));
  check('parallel recover all answer 200', rs.every(r => r.status === 200 && JSON.stringify(r.body) === '{}'), JSON.stringify(rs.map(r => r.status)));
  if (hasPsql) {
    const n = sql(`select count(*) from auth.one_time_tokens t join auth.users u on u.id=t.user_id where u.email='${pe}' and t.token_type='recovery_token'`);
    check('parallel recover leaves one token', n === '1', n);
  }
}

// 21. MFA with TOTP (enrol, challenge, verify, aal2, reuse, skew, tries)
section('mfa totp');
{
  const mfaEmail = `mfat${run}@example.com`;
  const mfaSu = await call('POST', '/signup', { email: mfaEmail, password: pass });
  const mfaTok = mfaSu.body.access_token;
  const mfaId = mfaSu.body.user.id;
  const noAuth = await call('POST', '/factors', { factor_type: 'totp' });
  check('mfa enroll requires auth', noAuth.status === 401 && noAuth.body.error_code === 'no_authorization');
  const badType = await call('POST', '/factors', { factor_type: 'webauthn' }, mfaTok);
  check('mfa webauthn enroll disabled', badType.status === 422 && badType.body.error_code === 'mfa_webauthn_enroll_not_enabled');
  const phoneType = await call('POST', '/factors', { factor_type: 'phone' }, mfaTok);
  check('mfa phone enroll disabled', phoneType.status === 422 && phoneType.body.error_code === 'mfa_phone_enroll_not_enabled');
  const missingType = await call('POST', '/factors', {}, mfaTok);
  check('mfa missing factor_type is validation_failed', missingType.status === 400 && missingType.body.error_code === 'validation_failed');
  const enr = await call('POST', '/factors', { factor_type: 'totp', friendly_name: 'phone' }, mfaTok);
  const secret = enr.body?.totp?.secret;
  check('mfa totp enroll returns id and totp', enr.status === 200 && UUID_RE.test(enr.body.id) && enr.body.type === 'totp' && enr.body.friendly_name === 'phone' && /^[A-Z2-7]{32}$/.test(secret || ''), JSON.stringify(enr.body).slice(0, 400));
  check('mfa qr_code is svg and uri is otpauth', typeof enr.body?.totp?.qr_code === 'string' && enr.body.totp.qr_code.startsWith('<?xml') && enr.body.totp.qr_code.includes('<svg') && enr.body.totp.qr_code.includes('rect') && enr.body.totp.uri.startsWith('otpauth://totp/localhost:3000:') && enr.body.totp.uri.includes(`secret=${secret}`) && enr.body.totp.uri.includes('issuer=localhost:3000'), String(enr.body?.totp?.uri));
  const fid = enr.body.id;
  const dupe = await call('POST', '/factors', { factor_type: 'totp', friendly_name: 'phone' }, mfaTok);
  check('mfa duplicate friendly name refused', dupe.status === 422 && dupe.body.error_code === 'mfa_factor_name_conflict');
  const userWithFactor = await call('GET', '/user', undefined, mfaTok);
  const factorView = userWithFactor.body?.factors?.[0];
  check('user object lists factor without secret', userWithFactor.status === 200 && Array.isArray(userWithFactor.body.factors) && factorView.id === fid && factorView.status === 'unverified' && factorView.factor_type === 'totp' && factorView.phone === '' && factorView.secret === undefined && !JSON.stringify(userWithFactor.body).includes(secret), JSON.stringify(factorView));
  if (hasPsql) {
    const stored = sql(`select coalesce(secret,'') from auth.mfa_factors where id='${fid}'`);
    check('mfa seed encrypted at rest and absent in plaintext', stored.length > 0 && stored !== secret && !stored.includes(secret) && stored.startsWith('enc1:'), stored.slice(0, 12));
  }
  const badId = await call('POST', '/factors/not-a-uuid/challenge', {}, mfaTok);
  check('mfa challenge validates factor uuid', badId.status === 404 && badId.body.error_code === 'validation_failed');
  const ch1 = await call('POST', `/factors/${fid}/challenge`, {}, mfaTok);
  check('mfa challenge returns id, type, expires_at', ch1.status === 200 && UUID_RE.test(ch1.body.id) && ch1.body.type === 'totp' && typeof ch1.body.expires_at === 'number' && ch1.body.expires_at > nowS(), JSON.stringify(ch1.body));
  const wrong = await call('POST', `/factors/${fid}/verify`, { challenge_id: ch1.body.id, code: '000000' }, mfaTok);
  check('mfa wrong code is 422 mfa_verification_failed', wrong.status === 422 && wrong.body.error_code === 'mfa_verification_failed', JSON.stringify(wrong.body));
  const missingCode = await call('POST', `/factors/${fid}/verify`, { challenge_id: ch1.body.id }, mfaTok);
  check('mfa missing code is validation_failed', missingCode.status === 400 && missingCode.body.error_code === 'validation_failed');
  const wrongCh = await call('POST', `/factors/${fid}/verify`, { challenge_id: '00000000-0000-0000-0000-000000000000', code: '123456' }, mfaTok);
  check('mfa unknown challenge is 422 mfa_factor_not_found', wrongCh.status === 422 && wrongCh.body.error_code === 'mfa_factor_not_found');
  const code1 = totpCode(secret);
  // Wait for a new second so the TOTP AMR timestamp is strictly newer than the password AMR.
  await new Promise(r => setTimeout(r, 1100 - (Date.now() % 1000)));
  const ver = await call('POST', `/factors/${fid}/verify`, { challenge_id: ch1.body.id, code: code1 }, mfaTok);
  const [vh, vp] = String(ver.body?.access_token || '').split('.');
  const verClaims = vp ? JSON.parse(Buffer.from(vp, 'base64url').toString('utf8')) : {};
  check('mfa verify returns aal2 token with totp amr first', ver.status === 200 && typeof ver.body.access_token === 'string' && ver.body.access_token.split('.').length === 3 && verClaims.aal === 'aal2' && verClaims.amr?.[0]?.method === 'totp' && verClaims.amr?.[1]?.method === 'password' && verClaims.session_id === jwtClaims(mfaTok).payload.session_id && typeof verClaims.amr?.[0]?.timestamp === 'number' && crypto.createHmac('sha256', SECRET).update(`${vh}.${vp}`).digest('base64url') === ver.body.access_token.split('.')[2], JSON.stringify(verClaims));
  check('mfa verify rotates refresh token', typeof ver.body?.refresh_token === 'string' && ver.body.refresh_token !== mfaSu.body.refresh_token);
  const afterVerify = await call('GET', '/user', undefined, ver.body.access_token);
  check('mfa factor becomes verified in user object', afterVerify.body?.factors?.[0]?.status === 'verified' && afterVerify.body.factors[0].last_challenged_at, JSON.stringify(afterVerify.body?.factors));
  const refAal = await call('POST', '/token?grant_type=refresh_token', { refresh_token: ver.body.refresh_token });
  const refClaims = refAal.body?.access_token ? jwtClaims(refAal.body.access_token).payload : {};
  check('refresh keeps aal2 and both amr methods', refAal.status === 200 && refClaims.aal === 'aal2' && refClaims.amr?.[0]?.method === 'totp' && refClaims.amr?.[1]?.method === 'password', JSON.stringify(refClaims));
  const chReuse = await call('POST', `/factors/${fid}/challenge`, {}, mfaTok);
  const sameCode = await call('POST', `/factors/${fid}/verify`, { challenge_id: chReuse.body.id, code: code1 }, mfaTok);
  check('mfa code works only once', sameCode.status === 422 && sameCode.body.error_code === 'mfa_verification_failed', JSON.stringify(sameCode.body));
  const skewCode = totpCode(secret, 1);
  const skew = await call('POST', `/factors/${fid}/verify`, { challenge_id: chReuse.body.id, code: skewCode }, mfaTok);
  check('mfa accepts one step of clock skew', skew.status === 200 && skew.body.access_token, JSON.stringify(skew.body).slice(0, 120));
  // Five tries per challenge: create a fresh factor so its current code is unused.
  const enr2 = await call('POST', '/factors', { factor_type: 'totp', friendly_name: 'second' }, mfaTok);
  const sec2 = enr2.body.totp.secret;
  const fid2 = enr2.body.id;
  const chTries = await call('POST', `/factors/${fid2}/challenge`, {}, mfaTok);
  let triesStatus = [];
  for (let i = 0; i < 5; i++) {
    const w = await call('POST', `/factors/${fid2}/verify`, { challenge_id: chTries.body.id, code: '000000' }, mfaTok);
    triesStatus.push(w.status);
  }
  const sixth = await call('POST', `/factors/${fid2}/verify`, { challenge_id: chTries.body.id, code: totpCode(sec2) }, mfaTok);
  check('mfa five wrong tries exhaust the challenge', triesStatus.every(x => x === 422) && sixth.status === 422 && sixth.body.error_code === 'mfa_verification_failed', `${triesStatus.join()} ${JSON.stringify(sixth.body)}`);
  // Admin factor routes.
  const adminListNo = await call('GET', `/admin/users/${mfaId}/factors`);
  const adminListUser = await call('GET', `/admin/users/${mfaId}/factors`, undefined, mfaTok);
  const adminList = await call('GET', `/admin/users/${mfaId}/factors`, undefined, svc);
  check('admin factors auth and list', adminListNo.status === 401 && adminListUser.status === 403 && adminList.status === 200 && Array.isArray(adminList.body) && adminList.body.length === 2 && adminList.body.every(f => f.secret === undefined), JSON.stringify(adminList.body));
  const adminUpd = await call('PUT', `/admin/users/${mfaId}/factors/${fid2}`, { friendly_name: 'renamed' }, svc);
  check('admin update factor friendly name', adminUpd.status === 200 && adminUpd.body.friendly_name === 'renamed' && adminUpd.body.id === fid2, JSON.stringify(adminUpd.body));
  const adminDel = await call('DELETE', `/admin/users/${mfaId}/factors/${fid2}`, undefined, svc);
  check('admin delete factor returns it', adminDel.status === 200 && adminDel.body.id === fid2, JSON.stringify(adminDel.body));
  const adminMissing = await call('DELETE', `/admin/users/${mfaId}/factors/${fid2}`, undefined, svc);
  check('admin delete missing factor 404', adminMissing.status === 404 && adminMissing.body.error_code === 'mfa_factor_not_found');
  const userDel = await call('DELETE', `/factors/${fid}`, undefined, mfaTok);
  check('user delete factor returns id', userDel.status === 200 && userDel.body.id === fid, JSON.stringify(userDel.body));
  const userDelMissing = await call('DELETE', `/factors/${fid}`, undefined, mfaTok);
  check('user delete missing factor 404', userDelMissing.status === 404 && userDelMissing.body.error_code === 'mfa_factor_not_found');
}

// 22. Identities: refuse to unlink the last one, unlink with two, authorize entrypoint
section('identities');
{
  const idEmail = `idt${run}@example.com`;
  const idSu = await call('POST', '/signup', { email: idEmail, password: pass });
  const idTok = idSu.body.access_token;
  const idUser = idSu.body.user.id;
  const idA = idSu.body.user.identities[0].identity_id;
  const idNoAuth = await call('GET', '/user/identities/authorize?provider=google');
  check('identity authorize requires auth', idNoAuth.status === 401 && idNoAuth.body.error_code === 'no_authorization');
  const idBogus = await call('GET', '/user/identities/authorize?provider=bogus', undefined, idTok);
  check('identity authorize unknown provider rejected', idBogus.status === 400 && idBogus.body.error_code === 'validation_failed' && idBogus.body.msg.includes('could not be found'), JSON.stringify(idBogus.body));
  const idDisabled = await call('GET', '/user/identities/authorize?provider=google', undefined, idTok);
  check('identity authorize disabled provider rejected', idDisabled.status === 400 && idDisabled.body.error_code === 'validation_failed' && idDisabled.body.msg.includes('provider is not enabled'), JSON.stringify(idDisabled.body));
  const delLast = await call('DELETE', `/user/identities/${idA}`, undefined, idTok);
  check('last identity cannot be deleted', delLast.status === 422 && delLast.body.error_code === 'single_identity_not_deletable', JSON.stringify(delLast.body));
  const delBad = await call('DELETE', '/user/identities/not-a-uuid', undefined, idTok);
  check('identity delete validates uuid', delBad.status === 404 && delBad.body.error_code === 'validation_failed', JSON.stringify(delBad.body));
  const delNoAuth = await call('DELETE', `/user/identities/${idA}`);
  check('identity delete requires auth', delNoAuth.status === 401);
  const afterRefuse = await call('GET', '/user', undefined, idTok);
  check('refused unlink keeps identity', afterRefuse.body?.identities?.length === 1 && afterRefuse.body.identities[0].identity_id === idA);
  if (hasPsql) {
    const secondId = sql(`with x as (insert into auth.identities (provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at) values ('sub-${run}', '${idUser}', '{"email":"${idEmail}","email_verified":true,"sub":"sub-${run}"}'::jsonb, 'google', now(), now(), now()) returning id) select id::text from x`);
    const withTwo = await call('GET', '/user', undefined, idTok);
    check('two identities listed', withTwo.body?.identities?.length === 2 && withTwo.body.identities.some(i => i.provider === 'google'), JSON.stringify(withTwo.body?.identities));
    const delSecond = await call('DELETE', `/user/identities/${secondId}`, undefined, idTok);
    check('unlink second identity succeeds with empty object', delSecond.status === 200 && JSON.stringify(delSecond.body) === '{}', JSON.stringify(delSecond.body));
    const afterUnlink = await call('GET', '/user', undefined, idTok);
    check('unlinked identity is gone', afterUnlink.body?.identities?.length === 1 && afterUnlink.body.identities[0].identity_id === idA, JSON.stringify(afterUnlink.body?.identities));
    const delLastAgain = await call('DELETE', `/user/identities/${idA}`, undefined, idTok);
    check('cannot delete the remaining last identity', delLastAgain.status === 422 && delLastAgain.body.error_code === 'single_identity_not_deletable');
    const delMissing = sql(`select count(*) from auth.identities where id='${secondId}'`);
    check('unlinked identity row deleted', delMissing === '0', delMissing);
  }
}

// 23. OAuth/OIDC sign-in with a loopback fake provider
section('oauth oidc');
{
  const BIN = process.env.AUTH_BIN || '/tmp/bloodbase-8143';
  if (!fs.existsSync(BIN)) {
    check('oauth test binary exists', false, BIN);
  } else {
    const fakePort = await new Promise(r => { const srv = net.createServer(); srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => r(p)); }); });
    const fakeBase = `http://127.0.0.1:${fakePort}`;
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPub = rsa.publicKey.export({ format: 'jwk' });
    const otherRsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ecPub = ec.publicKey.export({ format: 'jwk' });
    let currentNonce = '';
    let current = { email: '', sub: '', email_verified: true, alg: 'RS256', nonce: null, iss: fakeBase, aud: 'fake-client' };
    const fakeSign = (payload, header, key, alg) => {
      const input = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
      let sig = '';
      if (alg === 'RS256') sig = crypto.sign('sha256', Buffer.from(input), key).toString('base64url');
      else if (alg === 'ES256') sig = crypto.sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
      return `${input}.${sig}`;
    };
    const fake = http.createServer((req, res) => {
      const u = new URL(req.url, fakeBase);
      const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (u.pathname === '/.well-known/openid-configuration') return send(200, { issuer: fakeBase, authorization_endpoint: `${fakeBase}/authorize`, token_endpoint: `${fakeBase}/token`, userinfo_endpoint: `${fakeBase}/userinfo`, jwks_uri: `${fakeBase}/jwks` });
      if (u.pathname === '/jwks') return send(200, { keys: [{ ...rsaPub, kid: 'rsa1', alg: 'RS256', use: 'sig' }, { ...ecPub, kid: 'ec1', alg: 'ES256', use: 'sig' }] });
      if (u.pathname === '/userinfo') return send(200, { sub: current.sub, email: current.email, email_verified: current.email_verified, name: 'OAuth User' });
      if (u.pathname === '/token' && req.method === 'POST') {
        let body = ''; req.on('data', d => body += d); req.on('end', () => {
          const params = new URLSearchParams(body);
          const code = params.get('code') || '';
          let alg = current.alg, kid = alg === 'RS256' ? 'rsa1' : 'ec1';
          let key = alg === 'RS256' ? rsa.privateKey : ec.privateKey;
          if (code === 'es256') { alg = 'ES256'; kid = 'ec1'; key = ec.privateKey; }
          if (code === 'wrongkey') { alg = 'RS256'; kid = 'rsa1'; key = otherRsa.privateKey; }
          if (code === 'algnone') { alg = 'none'; }
          const now = Math.floor(Date.now() / 1000);
          const payload = { iss: current.iss, sub: current.sub, aud: current.aud, exp: now + 3600, iat: now, nonce: current.nonce ?? currentNonce, email: current.email, email_verified: current.email_verified, name: 'OAuth User' };
          const header = { alg, typ: 'JWT', kid };
          const id_token = alg === 'none' ? `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.` : fakeSign(payload, header, key, alg);
          const out = { access_token: `provider-access-${code}`, refresh_token: `provider-refresh-${code}`, token_type: 'bearer' };
          if (code !== 'userinfo') out.id_token = id_token;
          send(200, out);
        });
        return;
      }
      send(404, { error: 'not_found' });
    });
    await new Promise(r => fake.listen(fakePort, '127.0.0.1', r));
    const port = await new Promise(r => { const srv = net.createServer(); srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => r(p)); }); });
    const env = {
      ...process.env,
      POSTGRES_HOST: PG.host, POSTGRES_PORT: PG.port, POSTGRES_DB: PG.database, POSTGRES_PASSWORD: PG.password,
      JWT_SECRET: SECRET, BLOODBASE_PORT: String(port), BLOODBASE_WORKERS: '2', BLOODBASE_REQUIRE_APIKEY: 'false',
      PGRST_DB_PRE_REQUEST: '', ENABLE_ANONYMOUS_USERS: 'true', SITE_URL: 'http://localhost:3000',
      SUPABASE_PUBLIC_URL: `http://127.0.0.1:${port}`, BLOODBASE_SETUP: 'false', BLOODBASE_SUPERVISE: 'false',
      GOTRUE_EXTERNAL_FAKE_ENABLED: 'true', GOTRUE_EXTERNAL_FAKE_CLIENT_ID: 'fake-client',
      GOTRUE_EXTERNAL_FAKE_SECRET: 'fake-secret', GOTRUE_EXTERNAL_FAKE_REDIRECT_URI: `http://127.0.0.1:${port}/auth/v1/callback`,
      GOTRUE_EXTERNAL_FAKE_URL: fakeBase
    };
    const child = spawn(BIN, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let childErr = ''; child.stderr.on('data', d => { childErr += d.toString(); });
    try {
      let up = false;
      for (let i = 0; i < 100; i++) {
        try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) { up = true; break; } } catch {}
        await new Promise(r => setTimeout(r, 100));
      }
      check('oauth test server starts', up, childErr.slice(0, 400));
      const OBASE = `http://127.0.0.1:${port}/auth/v1`;
      const ocall = async (method, path, body, token) => {
        const headers = {}; if (body !== undefined) headers['content-type'] = 'application/json'; if (token) headers.authorization = `Bearer ${token}`;
        const r = await fetch(OBASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
        const t = await r.text(); let p; try { p = JSON.parse(t); } catch { p = t; }
        return { status: r.status, body: p, text: t, location: r.headers.get('location') || '' };
      };
      if (up) {
        const osettings = await ocall('GET', '/settings');
        check('oauth settings do not expose custom provider list', osettings.status === 200 && osettings.body.external?.google === false);
        const startFlow = async (query = '') => {
          const r = await ocall('GET', `/authorize?provider=fake${query}`);
          if (r.status !== 302) return { r };
          const u = new URL(r.location);
          currentNonce = u.searchParams.get('nonce') || '';
          return { r, u, state: u.searchParams.get('state') || '', nonce: currentNonce };
        };
        // Authorize redirect shape + foreign redirect_to falls back to SITE_URL.
        current = { email: `oa${run}1@example.com`, sub: `osub${run}1`, email_verified: true, alg: 'RS256', nonce: null, iss: fakeBase, aud: 'fake-client' };
        const fl = await startFlow(`&redirect_to=${encodeURIComponent('http://evil.example/x')}`);
        check('oauth authorize redirects to discovery authorization endpoint', fl.r.status === 302 && fl.r.location.startsWith(`${fakeBase}/authorize?`) && fl.u.searchParams.get('client_id') === 'fake-client' && fl.u.searchParams.get('response_type') === 'code' && fl.u.searchParams.get('redirect_uri') === `http://127.0.0.1:${port}/auth/v1/callback` && (fl.u.searchParams.get('scope') || '').includes('openid') && fl.state.length > 10 && fl.nonce.length > 10, fl.r.location);
        const cbEvil = await ocall('GET', `/callback?code=rs256&state=${encodeURIComponent(fl.state)}`);
        check('foreign redirect_to is not followed', cbEvil.status === 303 && cbEvil.location.startsWith('http://localhost:3000#') && !cbEvil.location.includes('evil'), cbEvil.location.slice(0, 120));
        const evilFrag = new URLSearchParams(cbEvil.location.split('#')[1] || '');
        check('oauth implicit redirect carries tokens and provider tokens', !!evilFrag.get('access_token') && !!evilFrag.get('refresh_token') && evilFrag.get('provider_token') === 'provider-access-rs256' && evilFrag.get('provider_refresh_token') === 'provider-refresh-rs256' && evilFrag.get('token_type') === 'bearer', [...evilFrag.keys()].join(','));
        if (evilFrag.get('access_token')) {
          const ec = jwtClaims(evilFrag.get('access_token')).payload;
          check('oauth implicit token claims aal1 and oauth amr', ec.aal === 'aal1' && ec.amr?.[0]?.method === 'oauth' && ec.email === current.email && ec.is_anonymous === false, JSON.stringify(ec));
          const oUser = await ocall('GET', '/user', undefined, evilFrag.get('access_token'));
          check('oauth user has fake identity and provider metadata', oUser.status === 200 && oUser.body.identities?.some(i => i.provider === 'fake' && String(i.identity_data.sub) === current.sub && i.identity_data.email_verified === true) && (oUser.body.app_metadata?.providers || []).includes('fake'), JSON.stringify(oUser.body?.identities));
        }
        // Reused state.
        const reused = await ocall('GET', `/callback?code=rs256&state=${encodeURIComponent(fl.state)}`);
        check('oauth reused state is rejected', reused.status === 303 && /error_code=(bad_oauth_state|flow_state_already_used)/.test(reused.location) && !reused.location.includes('access_token'), reused.location.slice(0, 160));
        // Wrong state signature.
        const wrongState = await ocall('GET', '/callback?code=rs256&state=tampered.state.value.0000');
        check('oauth wrong state is rejected', wrongState.status === 303 && wrongState.location.includes('error_code=bad_oauth_state') && !wrongState.location.includes('access_token'), wrongState.location.slice(0, 160));
        // Provider error callback consumed once.
        const errFlow = await startFlow(`&redirect_to=${encodeURIComponent('http://localhost:3000/cb')}`);
        const errCb = await ocall('GET', `/callback?state=${encodeURIComponent(errFlow.state)}&error=access_denied&error_description=Denied`);
        check('oauth provider error redirects with error and no token', errCb.status === 303 && errCb.location.startsWith('http://localhost:3000/cb?error=access_denied') && !errCb.location.includes('access_token'), errCb.location);
        // Wrong nonce, wrong key, alg none.
        current = { email: `oa${run}2@example.com`, sub: `osub${run}2`, email_verified: true, alg: 'RS256', nonce: 'wrong-nonce', iss: fakeBase, aud: 'fake-client' };
        const nf = await startFlow(`&redirect_to=${encodeURIComponent('http://localhost:3000/cb')}`);
        const ncb = await ocall('GET', `/callback?code=rs256&state=${encodeURIComponent(nf.state)}`);
        check('oauth wrong nonce is rejected', ncb.status === 303 && ncb.location.includes('error_code=validation_failed') && !ncb.location.includes('access_token'), ncb.location);
        current = { email: `oa${run}3@example.com`, sub: `osub${run}3`, email_verified: true, alg: 'RS256', nonce: null, iss: fakeBase, aud: 'fake-client' };
        const kf = await startFlow(`&redirect_to=${encodeURIComponent('http://localhost:3000/cb')}`);
        const kcb = await ocall('GET', `/callback?code=wrongkey&state=${encodeURIComponent(kf.state)}`);
        check('oauth wrong signing key is rejected', kcb.status === 303 && kcb.location.includes('error_code=validation_failed') && !kcb.location.includes('access_token'), kcb.location);
        const af = await startFlow(`&redirect_to=${encodeURIComponent('http://localhost:3000/cb')}`);
        const acb = await ocall('GET', `/callback?code=algnone&state=${encodeURIComponent(af.state)}`);
        check('oauth alg none is rejected', acb.status === 303 && acb.location.includes('error_code=validation_failed') && !acb.location.includes('access_token'), acb.location);
        // Unverified email does not link to an existing account.
        const linkEmail = `olink${run}@example.com`;
        const linkSu = await call('POST', '/signup', { email: linkEmail, password: pass });
        const linkTok = linkSu.body.access_token; const linkId = linkSu.body.user.id;
        current = { email: linkEmail, sub: `osub-unverified-${run}`, email_verified: false, alg: 'RS256', nonce: null, iss: fakeBase, aud: 'fake-client' };
        const uf = await startFlow(`&redirect_to=${encodeURIComponent('http://localhost:3000/cb')}`);
        const ucb = await ocall('GET', `/callback?code=rs256&state=${encodeURIComponent(uf.state)}`);
        check('oauth unverified email is rejected', ucb.status === 303 && ucb.location.includes('error_code=email_not_confirmed') && !ucb.location.includes('access_token'), ucb.location);
        if (hasPsql) {
          const cnt = sql(`select count(*) from auth.identities where user_id='${linkId}' and provider='fake'`);
          check('unverified email did not link identity', cnt === '0', cnt);
        }
        // Verified email links the existing account.
        current = { email: linkEmail, sub: `osub-verified-${run}`, email_verified: true, alg: 'RS256', nonce: null, iss: fakeBase, aud: 'fake-client' };
        const vf = await startFlow(`&redirect_to=${encodeURIComponent('http://localhost:3000/cb')}`);
        const vcb = await ocall('GET', `/callback?code=rs256&state=${encodeURIComponent(vf.state)}`);
        const vfrag = new URLSearchParams(vcb.location.split('#')[1] || '');
        check('verified email signs into the existing account', vcb.status === 303 && vfrag.get('access_token') && jwtClaims(vfrag.get('access_token')).payload.sub === linkId, vcb.location.slice(0, 120));
        const linkedUser = await ocall('GET', '/user', undefined, linkTok);
        check('verified email added oauth identity to existing user', linkedUser.body?.identities?.some(i => i.provider === 'fake' && i.identity_data.sub === current.sub) && (linkedUser.body.app_metadata?.providers || []).includes('fake'), JSON.stringify(linkedUser.body?.identities));
        // Userinfo fallback (no id_token).
        current = { email: `oui${run}@example.com`, sub: `oui-sub-${run}`, email_verified: true, alg: 'RS256', nonce: null, iss: fakeBase, aud: 'fake-client' };
        const uif = await startFlow(`&redirect_to=${encodeURIComponent('http://localhost:3000/cb')}`);
        const uicb = await ocall('GET', `/callback?code=userinfo&state=${encodeURIComponent(uif.state)}`);
        check('oauth userinfo fallback signs in', uicb.status === 303 && uicb.location.includes('#access_token=') && uicb.location.includes('provider_token=provider-access-userinfo'), uicb.location.slice(0, 140));
        // PKCE flow with ES256 id token.
        const verifier = 'oauth-pkce-verifier-0123456789-abcdefghijklmnopqrstuvwxyz';
        const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
        current = { email: `opk${run}@example.com`, sub: `opk-sub-${run}`, email_verified: true, alg: 'ES256', nonce: null, iss: fakeBase, aud: 'fake-client' };
        const pf = await startFlow(`&redirect_to=${encodeURIComponent('http://localhost:3000/cb')}&code_challenge=${challenge}&code_challenge_method=s256`);
        const pcb = await ocall('GET', `/callback?code=es256&state=${encodeURIComponent(pf.state)}`);
        check('oauth pkce callback redirects with code', pcb.status === 303 && pcb.location.startsWith('http://localhost:3000/cb?code=') && !pcb.location.includes('access_token'), pcb.location);
        const pcode = new URL(pcb.location).searchParams.get('code') || '';
        const pcb2 = await ocall('GET', `/callback?code=es256&state=${encodeURIComponent(pf.state)}`);
        check('oauth pkce state is single use', pcb2.status === 303 && pcb2.location.includes('error_code=flow_state_already_used') && !/[?&]code=/.test(pcb2.location), pcb2.location);
        const pbad = await ocall('POST', '/token?grant_type=pkce', { auth_code: pcode, code_verifier: 'wrong-verifier' });
        check('oauth pkce wrong verifier rejected', pbad.status === 400 && pbad.body.error_code === 'invalid_grant');
        const pok = await ocall('POST', '/token?grant_type=pkce', { auth_code: pcode, code_verifier: verifier });
        check('oauth pkce exchange returns provider tokens', pok.status === 200 && pok.body.access_token && pok.body.provider_token === 'provider-access-es256' && pok.body.provider_refresh_token === 'provider-refresh-es256' && jwtClaims(pok.body.access_token).payload.amr?.[0]?.method === 'oauth', JSON.stringify(pok.body).slice(0, 300));
        const preuse = await ocall('POST', '/token?grant_type=pkce', { auth_code: pcode, code_verifier: verifier });
        check('oauth pkce auth code is single use', preuse.status === 400, JSON.stringify(preuse.body));
        // /token?grant_type=id_token
        const nowI = Math.floor(Date.now() / 1000);
        const mkId = (over = {}) => {
          const payload = { iss: fakeBase, sub: `id-sub-${run}`, aud: 'fake-client', exp: nowI + 3600, iat: nowI, nonce: 'id-nonce-1', email: `oid${run}@example.com`, email_verified: true, name: 'ID User', ...over };
          return fakeSign(payload, { alg: 'RS256', typ: 'JWT', kid: 'rsa1' }, rsa.privateKey, 'RS256');
        };
        const idt1 = mkId();
        const idok = await ocall('POST', '/token?grant_type=id_token', { provider: 'fake', id_token: idt1, nonce: 'id-nonce-1' });
        check('id_token grant returns a session', idok.status === 200 && idok.body.access_token && idok.body.user?.email === `oid${run}@example.com` && jwtClaims(idok.body.access_token).payload.amr?.[0]?.method === 'oauth', JSON.stringify(idok.body).slice(0, 300));
        const idWrongNonce = await ocall('POST', '/token?grant_type=id_token', { provider: 'fake', id_token: mkId(), nonce: 'other' });
        check('id_token grant wrong nonce rejected', idWrongNonce.status === 400 && idWrongNonce.body.error_code === 'validation_failed' && !idWrongNonce.body.access_token, JSON.stringify(idWrongNonce.body));
        const idNoNonce = await ocall('POST', '/token?grant_type=id_token', { provider: 'fake', id_token: mkId() });
        check('id_token grant missing nonce rejected', idNoNonce.status === 400 && !idNoNonce.body.access_token);
        const wrongKeyTok = fakeSign({ iss: fakeBase, sub: `wk-${run}`, aud: 'fake-client', exp: nowI + 3600, iat: nowI, nonce: 'n', email: `wk${run}@example.com`, email_verified: true }, { alg: 'RS256', typ: 'JWT', kid: 'rsa1' }, otherRsa.privateKey, 'RS256');
        const idWrongKey = await ocall('POST', '/token?grant_type=id_token', { provider: 'fake', id_token: wrongKeyTok, nonce: 'n' });
        check('id_token grant wrong key rejected', idWrongKey.status === 400 && idWrongKey.body.error_code === 'validation_failed' && !idWrongKey.body.access_token);
        const noneTok = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ iss: fakeBase, sub: `none-${run}`, aud: 'fake-client', exp: nowI + 3600, nonce: 'n', email: `none${run}@example.com`, email_verified: true })).toString('base64url')}.`;
        const idNone = await ocall('POST', '/token?grant_type=id_token', { provider: 'fake', id_token: noneTok, nonce: 'n' });
        check('id_token grant alg none rejected', idNone.status === 400 && idNone.body.error_code === 'validation_failed' && !idNone.body.access_token);
        const unvTok = mkId({ sub: `unv-${run}`, email: `unv${run}@example.com`, email_verified: false });
        const idUnv = await ocall('POST', '/token?grant_type=id_token', { provider: 'fake', id_token: unvTok, nonce: 'id-nonce-1' });
        check('id_token grant unverified email rejected', idUnv.status === 400 && idUnv.body.error_code === 'email_not_confirmed' && !idUnv.body.access_token, JSON.stringify(idUnv.body));
        const idExpTok = mkId({ exp: nowI - 10, sub: `exp-${run}`, email: `exp${run}@example.com` });
        const idExp = await ocall('POST', '/token?grant_type=id_token', { provider: 'fake', id_token: idExpTok, nonce: 'id-nonce-1' });
        check('id_token grant expired rejected', idExp.status === 400 && !idExp.body.access_token);
        const idWrongAud = await ocall('POST', '/token?grant_type=id_token', { provider: 'fake', id_token: mkId({ aud: 'someone-else', sub: `aud-${run}`, email: `aud${run}@example.com` }), nonce: 'id-nonce-1' });
        check('id_token grant wrong audience rejected', idWrongAud.status === 400 && !idWrongAud.body.access_token);
        // link_identity with an existing bearer token.
        const linkIdTok = mkId({ sub: `link-sub-${run}`, email: `linkid${run}@example.com` });
        const idLinkNoAuth = await ocall('POST', '/token?grant_type=id_token', { provider: 'fake', id_token: linkIdTok, nonce: 'id-nonce-1', link_identity: true });
        check('id_token link_identity needs bearer auth', idLinkNoAuth.status === 401 && idLinkNoAuth.body.error_code === 'no_authorization');
        const idLink = await ocall('POST', '/token?grant_type=id_token', { provider: 'fake', id_token: linkIdTok, nonce: 'id-nonce-1', link_identity: true }, linkTok);
        check('id_token link_identity attaches to signed-in user', idLink.status === 200 && idLink.body.user?.id === linkId && idLink.body.access_token, JSON.stringify(idLink.body).slice(0, 200));
        // /user/identities/authorize returns the provider URL when requested.
        const idAuthUser = await ocall('GET', '/user/identities/authorize?provider=fake&skip_http_redirect=true', undefined, linkTok);
        check('identity authorize returns provider url', idAuthUser.status === 200 && typeof idAuthUser.body?.url === 'string' && idAuthUser.body.url.startsWith(`${fakeBase}/authorize?`), JSON.stringify(idAuthUser.body).slice(0, 160));
        if (idAuthUser.body?.url) {
          const iu = new URL(idAuthUser.body.url);
          currentNonce = iu.searchParams.get('nonce') || '';
          current = { email: `linked${run}@example.com`, sub: `linked-sub-${run}`, email_verified: true, alg: 'RS256', nonce: null, iss: fakeBase, aud: 'fake-client' };
          const istate = iu.searchParams.get('state') || '';
          const icb = await ocall('GET', `/callback?code=rs256&state=${encodeURIComponent(istate)}`);
          const ifrag = new URLSearchParams(icb.location.split('#')[1] || '');
          const iuser = await ocall('GET', '/user', undefined, linkTok);
          check('identity authorize callback links identity to the signed-in user', icb.status === 303 && ifrag.get('access_token') && iuser.body.identities?.some(i => i.provider === 'fake' && i.identity_data.sub === current.sub), JSON.stringify(iuser.body?.identities));
        }
      }
    } finally {
      child.kill('SIGTERM');
      await new Promise(r => { const t = setTimeout(r, 1500); child.once('exit', () => { clearTimeout(t); r(); }); });
      fake.close();
    }
  }
}

// 24. Auth hooks as PostgreSQL functions (custom claims, send_email, password, MFA)
section('hooks');
if (hasPsql) {
  const sqlAdmin = (q) => sqlAs('supabase_admin', q);
  const capT = `bb_cap_${run}`;
  const rejT = `bb_rej_${run}`;
  const fnCustom = `bb_custom_${run}`;
  const fnMail = `bb_mail_${run}`;
  const fnPass = `bb_pass_${run}`;
  const fnMfa = `bb_mfa_${run}`;
  const fnFail = `bb_fail_${run}`;
  const dropSql = `drop function if exists public.${fnCustom}(jsonb); drop function if exists public.${fnMail}(jsonb); drop function if exists public.${fnPass}(jsonb); drop function if exists public.${fnMfa}(jsonb); drop function if exists public.${fnFail}(jsonb); drop table if exists public.${capT}; drop table if exists public.${rejT};`;
  let hookChild = null;
  try {
    sqlAdmin(`create table public.${capT} (kind text not null, who text not null, payload jsonb not null, created_at timestamptz default clock_timestamp()); grant all on table public.${capT} to supabase_auth_admin;`);
    sqlAdmin(`create table public.${rejT} (kind text not null, user_id text not null, factor_id text not null default '', primary key (kind, user_id, factor_id)); grant all on table public.${rejT} to supabase_auth_admin;`);
    sqlAdmin(`create or replace function public.${fnCustom}(event jsonb) returns jsonb language plpgsql as $f$ declare claims jsonb; begin
      insert into public.${capT}(kind, who, payload) values ('custom', current_user, event);
      claims := event->'claims';
      claims := jsonb_set(claims, '{app_metadata, hook_marker}', to_jsonb('yes'::text));
      return jsonb_build_object('claims', claims);
    end $f$; grant execute on function public.${fnCustom}(jsonb) to supabase_auth_admin;`);
    sqlAdmin(`create or replace function public.${fnMail}(event jsonb) returns jsonb language plpgsql as $f$ begin
      insert into public.${capT}(kind, who, payload) values ('send_email', current_user, event);
      return '{}'::jsonb;
    end $f$; grant execute on function public.${fnMail}(jsonb) to supabase_auth_admin;`);
    sqlAdmin(`create or replace function public.${fnPass}(event jsonb) returns jsonb language plpgsql as $f$ begin
      insert into public.${capT}(kind, who, payload) values ('password', current_user, event);
      if exists (select 1 from public.${rejT} where kind='password' and user_id = event->>'user_id') then
        return jsonb_build_object('decision','reject','message','password blocked by hook','should_logout_user',true);
      end if;
      return jsonb_build_object('decision','continue');
    end $f$; grant execute on function public.${fnPass}(jsonb) to supabase_auth_admin;`);
    sqlAdmin(`create or replace function public.${fnMfa}(event jsonb) returns jsonb language plpgsql as $f$ begin
      insert into public.${capT}(kind, who, payload) values ('mfa', current_user, event);
      if exists (select 1 from public.${rejT} where kind='mfa' and user_id = event->>'user_id') then
        return jsonb_build_object('decision','reject','message','mfa blocked by hook');
      end if;
      return jsonb_build_object('decision','continue');
    end $f$; grant execute on function public.${fnMfa}(jsonb) to supabase_auth_admin;`);
    sqlAdmin(`create or replace function public.${fnFail}(event jsonb) returns jsonb language plpgsql as $f$ begin
      insert into public.${capT}(kind, who, payload) values ('fail', current_user, event);
      raise exception 'hook boom';
    end $f$; grant execute on function public.${fnFail}(jsonb) to supabase_auth_admin;`);

    const portH = await new Promise(r => { const srv = net.createServer(); srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => r(p)); }); });
    const envH = {
      ...process.env, POSTGRES_HOST: PG.host, POSTGRES_PORT: PG.port, POSTGRES_DB: PG.database, POSTGRES_PASSWORD: PG.password,
      JWT_SECRET: SECRET, BLOODBASE_PORT: String(portH), BLOODBASE_WORKERS: '2', BLOODBASE_REQUIRE_APIKEY: 'false',
      PGRST_DB_PRE_REQUEST: '', ENABLE_ANONYMOUS_USERS: 'true', SITE_URL: 'http://localhost:3000',
      SUPABASE_PUBLIC_URL: `http://127.0.0.1:${portH}`, BLOODBASE_SETUP: 'false', BLOODBASE_SUPERVISE: 'false',
      SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', SMTP_ADMIN_EMAIL: 'noreply@example.com', ENABLE_EMAIL_AUTOCONFIRM: 'true',
      GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: 'true', GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI: `pg-functions://postgres/public/${fnCustom}`,
      GOTRUE_HOOK_SEND_EMAIL_ENABLED: 'true', GOTRUE_HOOK_SEND_EMAIL_URI: `pg-functions://postgres/public/${fnMail}`,
      GOTRUE_HOOK_PASSWORD_VERIFICATION_ATTEMPT_ENABLED: 'true', GOTRUE_HOOK_PASSWORD_VERIFICATION_ATTEMPT_URI: `pg-functions://postgres/public/${fnPass}`,
      GOTRUE_HOOK_MFA_VERIFICATION_ATTEMPT_ENABLED: 'true', GOTRUE_HOOK_MFA_VERIFICATION_ATTEMPT_URI: `pg-functions://postgres/public/${fnMfa}`,
    };
    hookChild = spawn(process.env.AUTH_BIN || '/tmp/bloodbase-8143', [], { env: envH, stdio: ['ignore', 'pipe', 'pipe'] });
    let hookErr = ''; hookChild.stderr.on('data', d => { hookErr += d.toString(); });
    let upH = false;
    for (let i = 0; i < 100; i++) {
      try { const r = await fetch(`http://127.0.0.1:${portH}/health`); if (r.ok) { upH = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    check('hooks server starts', upH, hookErr.slice(0, 400));
    const HBASE = `http://127.0.0.1:${portH}/auth/v1`;
    const hcall = async (method, path, body, token) => {
      const headers = {}; if (body !== undefined) headers['content-type'] = 'application/json'; if (token) headers.authorization = `Bearer ${token}`;
      const r = await fetch(HBASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
      const t = await r.text(); let p; try { p = JSON.parse(t); } catch { p = t; }
      return { status: r.status, body: p, text: t, location: r.headers.get('location') || '' };
    };
    const latestCap = (kind) => {
      const raw = sqlAdmin(`select payload::text || '|' || who from public.${capT} where kind='${kind}' order by created_at desc limit 1`);
      const at = raw.lastIndexOf('|');
      return { payload: JSON.parse(raw.slice(0, at)), who: raw.slice(at + 1) };
    };
    const capCount = (kind) => Number(sqlAdmin(`select count(*) from public.${capT} where kind='${kind}'`));
    if (upH) {
      const hEmail = `hk${run}@example.com`;
      const hSu = await hcall('POST', '/signup', { email: hEmail, password: pass });
      check('hooks signup succeeds with custom claims', hSu.status === 200 && hSu.body.access_token && jwtClaims(hSu.body.access_token).payload.app_metadata?.hook_marker === 'yes', JSON.stringify(hSu.body).slice(0, 300));
      const hUid = hSu.body?.user?.id || '';
      const capC = latestCap('custom');
      check('custom_access_token hook receives documented payload as supabase_auth_admin', capC.who === 'supabase_auth_admin' && capC.payload.user_id === hUid && typeof capC.payload.claims === 'object' && capC.payload.claims.sub === hUid && ['password', 'email/signup'].includes(capC.payload.authentication_method), JSON.stringify(capC).slice(0, 300));
      const hLogin = await hcall('POST', '/token?grant_type=password', { email: hEmail, password: pass });
      check('password login passes password and custom hooks', hLogin.status === 200 && hLogin.body.access_token && jwtClaims(hLogin.body.access_token).payload.app_metadata?.hook_marker === 'yes', JSON.stringify(hLogin.body).slice(0, 200));
      const capP = latestCap('password');
      check('password_verification_attempt hook payload and role', capP.who === 'supabase_auth_admin' && capP.payload.user_id === hUid && capP.payload.valid === true, JSON.stringify(capP));
      const hWrong = await hcall('POST', '/token?grant_type=password', { email: hEmail, password: 'wrongpassword' });
      const capP2 = latestCap('password');
      check('password hook sees failed password attempt', hWrong.status === 400 && hWrong.body.error_code === 'invalid_credentials' && capP2.payload.valid === false && capP2.payload.user_id === hUid, JSON.stringify(capP2));
      // Password hook rejection logs out existing sessions and refuses.
      sqlAdmin(`insert into public.${rejT}(kind, user_id) values ('password', '${hUid}')`);
      const hRej = await hcall('POST', '/token?grant_type=password', { email: hEmail, password: pass });
      check('password hook reject refuses login with hook message', hRej.status === 400 && hRej.body.error_code === 'invalid_credentials' && hRej.body.msg === 'password blocked by hook' && !hRej.body.access_token, JSON.stringify(hRej.body));
      const afterLogout = await hcall('GET', '/user', undefined, hSu.body.access_token);
      check('password hook reject forgot all sessions', afterLogout.status === 403 && afterLogout.body.error_code === 'session_not_found', JSON.stringify(afterLogout.body));
      sqlAdmin(`delete from public.${rejT} where kind='password' and user_id='${hUid}'`);

      // send_email hook payload on recover.
      const recoverBefore = capCount('send_email');
      const recH = await hcall('POST', '/recover', { email: hEmail });
      check('recover with send_email hook answers 200', recH.status === 200 && JSON.stringify(recH.body) === '{}', JSON.stringify(recH.body));
      check('send_email hook called once', capCount('send_email') === recoverBefore + 1);
      const capM = latestCap('send_email');
      const ed = capM.payload?.email_data || {};
      check('send_email hook documented user and email_data payload', capM.who === 'supabase_auth_admin' && capM.payload?.user?.id === hUid && capM.payload?.user?.email === hEmail && ed.email_action_type === 'recovery' && /^\d{6}$/.test(ed.token || '') && (ed.token_hash || '').length === 40 && typeof ed.redirect_to === 'string' && ed.redirect_to.startsWith('http://localhost:3000') && ed.site_url === 'http://localhost:3000' && Object.prototype.hasOwnProperty.call(ed, 'token_new') && Object.prototype.hasOwnProperty.call(ed, 'token_hash_new') && Object.prototype.hasOwnProperty.call(ed, 'old_email') && Object.prototype.hasOwnProperty.call(ed, 'provider') && Object.prototype.hasOwnProperty.call(ed, 'factor_type'), JSON.stringify(capM).slice(0, 500));

      // MFA hook payload and rejection.
      const hLogin2 = await hcall('POST', '/token?grant_type=password', { email: hEmail, password: pass });
      const hTok = hLogin2.body.access_token;
      const enrH = await hcall('POST', '/factors', { factor_type: 'totp', friendly_name: 'hk' }, hTok);
      const hSecret = enrH.body?.totp?.secret || '';
      const hFid = enrH.body?.id || '';
      const chH = await hcall('POST', `/factors/${hFid}/challenge`, {}, hTok);
      const mfaBefore = capCount('mfa');
      const badCode = await hcall('POST', `/factors/${hFid}/verify`, { challenge_id: chH.body.id, code: '000000' }, hTok);
      const capMfaFalse = latestCap('mfa');
      check('mfa hook sees invalid attempt', badCode.status === 422 && capCount('mfa') === mfaBefore + 1 && capMfaFalse.who === 'supabase_auth_admin' && capMfaFalse.payload.user_id === hUid && capMfaFalse.payload.factor_id === hFid && capMfaFalse.payload.factor_type === 'totp' && capMfaFalse.payload.valid === false, JSON.stringify(capMfaFalse));
      const goodMfa = await hcall('POST', `/factors/${hFid}/verify`, { challenge_id: chH.body.id, code: totpCode(hSecret) }, hTok);
      const capMfaTrue = latestCap('mfa');
      check('mfa hook continue allows aal2', goodMfa.status === 200 && goodMfa.body.access_token && capMfaTrue.payload.valid === true && jwtClaims(goodMfa.body.access_token).payload.aal === 'aal2', JSON.stringify(goodMfa.body).slice(0, 200));
      // Reject an MFA verification for a second user.
      const mfaEmail = `hkm${run}@example.com`;
      const mfaSu = await hcall('POST', '/signup', { email: mfaEmail, password: pass });
      const mfaUid = mfaSu.body?.user?.id || '';
      const mfaTok = mfaSu.body?.access_token || '';
      const enrM = await hcall('POST', '/factors', { factor_type: 'totp', friendly_name: 'rej' }, mfaTok);
      const mSecret = enrM.body?.totp?.secret || '';
      const chM = await hcall('POST', `/factors/${enrM.body?.id}/challenge`, {}, mfaTok);
      sqlAdmin(`insert into public.${rejT}(kind, user_id) values ('mfa', '${mfaUid}')`);
      const rejMfa = await hcall('POST', `/factors/${enrM.body?.id}/verify`, { challenge_id: chM.body?.id, code: totpCode(mSecret) }, mfaTok);
      check('mfa hook reject returns 403 mfa_verification_rejected', rejMfa.status === 403 && rejMfa.body.error_code === 'mfa_verification_rejected' && rejMfa.body.msg === 'mfa blocked by hook' && !rejMfa.body.access_token, JSON.stringify(rejMfa.body));
      sqlAdmin(`delete from public.${rejT} where kind='mfa' and user_id='${mfaUid}'`);

      // Failing hooks refuse: custom_access_token, password, mfa, send_email.
      sqlAdmin(`create or replace function public.${fnCustom}(event jsonb) returns jsonb language plpgsql as $f$ begin
        insert into public.${capT}(kind, who, payload) values ('custom_fail', current_user, event);
        raise exception 'hydra custom fail';
      end $f$;`);
      const failSignup = await hcall('POST', '/signup', { email: `hkfail${run}@example.com`, password: pass });
      check('failing custom_access_token hook refuses token issuance', failSignup.status === 500 && failSignup.body.error_code === 'unexpected_failure' && !failSignup.body.access_token, JSON.stringify(failSignup.body));
      sqlAdmin(`create or replace function public.${fnPass}(event jsonb) returns jsonb language plpgsql as $f$ begin
        insert into public.${capT}(kind, who, payload) values ('password_fail', current_user, event);
        raise exception 'hydra password fail';
      end $f$;`);
      const failLogin = await hcall('POST', '/token?grant_type=password', { email: hEmail, password: pass });
      check('failing password hook refuses login', failLogin.status === 500 && failLogin.body.error_code === 'unexpected_failure' && !failLogin.body.access_token, JSON.stringify(failLogin.body));
      sqlAdmin(`create or replace function public.${fnMfa}(event jsonb) returns jsonb language plpgsql as $f$ begin
        insert into public.${capT}(kind, who, payload) values ('mfa_fail', current_user, event);
        raise exception 'hydra mfa fail';
      end $f$;`);
      const chFail = await hcall('POST', `/factors/${enrH.body?.id}/challenge`, {}, hTok);
      const failMfa = await hcall('POST', `/factors/${enrH.body?.id}/verify`, { challenge_id: chFail.body?.id, code: totpCode(hSecret) }, hTok);
      check('failing mfa hook refuses verification', failMfa.status === 500 && failMfa.body.error_code === 'unexpected_failure' && !failMfa.body.access_token, JSON.stringify(failMfa.body));
      sqlAdmin(`create or replace function public.${fnMail}(event jsonb) returns jsonb language plpgsql as $f$ begin
        insert into public.${capT}(kind, who, payload) values ('email_fail', current_user, event);
        raise exception 'hydra email fail';
      end $f$;`);
      const hMailFailEmail = `hkfm${run}@example.com`;
      const hFailUser = await hcall('POST', '/admin/users', { email: hMailFailEmail, password: pass, email_confirm: true }, svc);
      const tokenCountBefore = Number(sqlAdmin(`select count(*) from auth.one_time_tokens t join auth.users u on u.id=t.user_id where u.email='${hMailFailEmail}' and t.token_type='recovery_token'`));
      const failMail = await hcall('POST', '/recover', { email: hMailFailEmail });
      await new Promise(r => setTimeout(r, 100));
      const tokenCountAfter = Number(sqlAdmin(`select count(*) from auth.one_time_tokens t join auth.users u on u.id=t.user_id where u.email='${hMailFailEmail}' and t.token_type='recovery_token'`));
      check('failing send_email hook refuses and rolls back', failMail.status === 500 && failMail.body.error_code === 'unexpected_failure' && tokenCountAfter === tokenCountBefore, JSON.stringify({ body: failMail.body, before: tokenCountBefore, after: tokenCountAfter }));
    }
  } finally {
    if (hookChild) {
      hookChild.kill('SIGTERM');
      await new Promise(r => { const t = setTimeout(r, 1500); hookChild.once('exit', () => { clearTimeout(t); r(); }); });
    }
    try { sqlAdmin(dropSql); } catch {}
  }
}

// 10. Schema shape and idempotent migration
if (hasPsql) {
  section('schema');
  const tables = sql("select string_agg(tablename, ',' order by tablename) from pg_tables where schemaname='auth'");
  for (const t of ['users', 'sessions', 'refresh_tokens', 'identities', 'one_time_tokens', 'flow_state', 'mfa_factors', 'oauth_clients', 'saml_providers', 'scim_users']) {
    check(`table auth.${t}`, tables.split(',').includes(t));
  }
  const gen = sql("select is_generated from information_schema.columns where table_schema='auth' and table_name='users' and column_name='confirmed_at'");
  check('users.confirmed_at generated', gen === 'ALWAYS', gen);
  const anonCol = sql("select count(*) from information_schema.columns where table_schema='auth' and table_name='users' and column_name in ('is_anonymous','is_sso_user','phone')");
  check('users modern columns', anonCol === '3', anonCol);
  const extra = sql("select count(*) from pg_tables where schemaname='auth' and tablename='auth_state'");
  const audit = sql("select count(*) from pg_tables where schemaname='auth' and tablename='audit_log_entries'");
  check('schema keeps oracle table set (no helper table)', extra === '0' && audit === '1', `extra=${extra} audit=${audit}`);
  const version = fs.readFileSync(new URL('../auth/schema.blood', import.meta.url), 'utf8').match(/SCHEMA_VERSION: str = "([a-z0-9_]+)"/)[1];
  const marker = sql(`select count(*) from auth.schema_migrations where version = '${version}'`);
  const h1 = await call('GET', '/health');
  const h2 = await call('GET', '/health');
  check('migration marker recorded and health needs no database', marker === '1' && h1.status === 200 && h2.status === 200, `marker=${marker}`);
}

console.log(`${passed}/${passed + failed}`);
process.exit(failed === 0 ? 0 : 1);
