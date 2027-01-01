// Sends the same request sequence to the official auth server and Bloodbase auth.
// Compares HTTP status, JSON shape and redirect targets after masking secrets while keeping
// null/missing/type/format checks and full array lengths (except the admin user list).
// Usage: node tests/auth_compare.mjs [officialBase] [oursBase]
import crypto from 'node:crypto';

const OFFICIAL = process.argv[2] || 'http://127.0.0.1:8131';
const OURS = process.argv[3] || 'http://127.0.0.1:8143/auth/v1';
const SECRET = 'reallyreallyreallyreallyverysafe';

function b64url(value) { return Buffer.from(JSON.stringify(value)).toString('base64url'); }
function jwt(payload) {
  const h = b64url({ alg: 'HS256', typ: 'JWT' });
  const p = b64url(payload);
  const s = crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${s}`;
}
const nowS = () => Math.floor(Date.now() / 1000);
const svcToken = () => jwt({ role: 'service_role', iss: 'supabase', aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 });
const anonToken = () => jwt({ role: 'anon', iss: 'supabase', aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 });

function b32decode(s) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, val = 0; const out = [];
  for (const ch of String(s).replace(/=+$/, '').toUpperCase()) {
    const idx = alpha.indexOf(ch); if (idx < 0) return Buffer.alloc(0);
    val = (val << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function totpCode(secret, offset = 0) {
  const counter = Math.floor(Date.now() / 1000 / 30) + offset;
  const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', b32decode(secret)).update(buf).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0');
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const MASK_KEYS = new Set([
  'access_token', 'refresh_token', 'hashed_token', 'email_otp', 'action_link',
  'id', 'sub', 'session_id', 'user_id', 'identity_id', 'error_id'
]);
const SECRET_PARAMS = new Set(['access_token', 'refresh_token', 'code', 'token', 'token_hash', 'sb']);
const TIME_KEYS = new Set([
  'email_confirmed_at', 'phone_confirmed_at', 'confirmed_at', 'invited_at',
  'confirmation_sent_at', 'recovery_sent_at', 'email_change_sent_at',
  'reauthentication_sent_at', 'last_sign_in_at', 'created_at', 'updated_at',
  'banned_until'
]);

function normMsg(msg) {
  let s = String(msg);
  s = s.replace(/after \d+ seconds/, 'after N seconds');
  if (s.startsWith('Could not parse request body as JSON')) s = 'Could not parse request body as JSON';
  return s;
}

function maskValue(value, key) {
  if (value === null || value === undefined) return '<mask:null>';
  if (typeof value !== 'string') return `<mask:type:${typeof value}>`;
  if (value === '') return '<mask:empty>';
  if (['id', 'sub', 'session_id', 'user_id', 'identity_id', 'error_id'].includes(key)) {
    return UUID_RE.test(value) ? '<mask:uuid>' : '<mask:not-uuid>';
  }
  if (key === 'access_token') {
    return /^[^.]+\.[^.]+\.[^.]+$/.test(value) ? '<mask:jwt>' : '<mask:not-jwt>';
  }
  if (key === 'email_otp') {
    return /^\d{6}$/.test(value) ? '<mask:otp6>' : '<mask:not-otp6>';
  }
  if (key === 'refresh_token') {
    return /^[a-z0-9]+$/.test(value) ? '<mask:token>' : '<mask:not-token>';
  }
  if (key === 'action_link') {
    return /^https?:\/\//.test(value) ? '<mask:url>' : '<mask:not-url>';
  }
  return '<mask:token>';
}

function normalize(value, key = '', opts = {}) {
  if (key === 'msg' && typeof value === 'string') return normMsg(value);
  if (MASK_KEYS.has(key)) return maskValue(value, key);
  if (TIME_KEYS.has(key)) {
    if (value === null) return null;
    if (typeof value !== 'string') return `<time:type:${typeof value}>`;
    return TIME_RE.test(value) ? '<time>' : '<time:bad-format>';
  }
  if (key === 'expires_at' || key === 'exp' || key === 'iat' || key === 'timestamp') {
    if (value === null) return null;
    return typeof value === 'number' ? '<num>' : `<num:type:${typeof value}>`;
  }
  if (typeof value === 'string') {
    if (UUID_RE.test(value)) return '<uuid>';
    if (TIME_RE.test(value)) return '<time>';
    if (value.length > 32 && /^[A-Za-z0-9_.\-]+$/.test(value) && !value.includes('@')) return '<token>';
    return value;
  }
  if (Array.isArray(value)) {
    if (opts.adminUsers && key === 'users') {
      return { kind: 'admin_user_list', nonempty: value.length > 0, first: value.length > 0 ? normalize(value[0], '', opts) : null };
    }
    return value.map(v => normalize(v, key, opts));
  }
  if (value && typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value).sort();
    for (const k of keys) out[k] = normalize(value[k], k, opts);
    return out;
  }
  return value;
}

function normParam(k, v) {
  if (SECRET_PARAMS.has(k)) {
    if (v === '') return '<mask:empty>';
    if (k === 'access_token') return /^[^.]+\.[^.]+\.[^.]+$/.test(v) ? '<mask:jwt>' : '<mask:not-jwt>';
    if (k === 'sb') return '<mask:token>';
    return /^[A-Za-z0-9_.\-]+$/.test(v) ? '<mask:token>' : '<mask:not-token>';
  }
  if (k === 'expires_at' || k === 'expires_in') return /^\d+$/.test(v) ? '<num>' : `<num:${v}>`;
  return v;
}

function normalizeLocation(loc) {
  if (!loc) return '';
  try {
    const u = new URL(loc);
    const describe = params => {
      const names = [...new Set([...params.keys()])].sort();
      return names.map(k => `${k}=${params.getAll(k).map(v => normParam(k, v)).join(',')}`).join('&');
    };
    const search = describe(u.searchParams);
    const frag = describe(new URLSearchParams(u.hash.slice(1)));
    return `${u.protocol}//${u.host}${u.pathname}?${search}#${frag}`;
  } catch {
    return `raw:${loc}`;
  }
}

async function call(base, method, path, body, token, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    redirect: 'manual'
  });
  const text = await r.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: r.status, body: parsed, text, location: r.headers.get('location') || '' };
}

async function sequence(base, runId) {
  const out = [];
  const step = async (name, method, path, body, token, extra) => {
    const r = await call(base, method, path, body, token, extra);
    out.push({ name, ...r });
    return r;
  };
  const email = `cmp${runId}@example.com`;
  const pass = 'secret123';

  await step('health', 'GET', '/health');
  await step('settings', 'GET', '/settings');
  await step('jwks', 'GET', '/.well-known/jwks.json');
  await step('oauth authorize missing provider', 'GET', '/authorize');
  await step('oauth authorize unknown provider', 'GET', '/authorize?provider=bogus');
  await step('oauth authorize disabled provider', 'GET', '/authorize?provider=google');
  await step('oauth callback missing state', 'GET', '/callback');
  await step('oauth callback bad state', 'GET', '/callback?code=abc&state=def');

  const su = await step('signup', 'POST', '/signup', { email, password: pass, data: { name: 'Test' } });
  const userId = su.body?.user?.id;
  const access = su.body?.access_token;
  const refresh = su.body?.refresh_token;
  await step('signup duplicate', 'POST', '/signup', { email, password: pass });
  await step('signup missing password', 'POST', '/signup', { email: `nopass${runId}@example.com` });
  await step('signup invalid email', 'POST', '/signup', { email: 'bad', password: pass });
  await step('signup short password', 'POST', '/signup', { email: `short${runId}@example.com`, password: '123' });
  await step('signup long password', 'POST', '/signup', { email: `long${runId}@example.com`, password: 'a'.repeat(73) });
  const anon = await step('signup anonymous', 'POST', '/signup', {});
  await step('signup anonymous data', 'POST', '/signup', { data: { x: 1 } });
  await step('signup invalid json', 'POST', '/signup', '{bad');
  await step('token wrong password', 'POST', '/token?grant_type=password', { email, password: 'wrong' });
  await step('token unknown email', 'POST', '/token?grant_type=password', { email: `missing${runId}@example.com`, password: 'wrong' });
  const login = await step('token password', 'POST', '/token?grant_type=password', { email, password: pass });
  const access2 = login.body?.access_token;
  const refresh2 = login.body?.refresh_token;
  await step('token bad grant', 'POST', '/token?grant_type=foo', { email, password: pass });
  await step('token no grant', 'POST', '/token', { email, password: pass });

  await step('user get', 'GET', '/user', undefined, access2);
  await step('user get no auth', 'GET', '/user');
  await step('user update data', 'PUT', '/user', { data: { hello: 'world' } }, access2);
  await step('user update bad password', 'PUT', '/user', { password: '123' }, access2);
  await step('user update app_metadata', 'PUT', '/user', { app_metadata: { evil: true } }, access2);
  await step('user update role aud ignored', 'PUT', '/user', { role: 'service_role', aud: 'service_role' }, access2);
  await step('user update email pending', 'PUT', '/user', { email: `new${runId}@example.com` }, access2);
  await step('user get after', 'GET', '/user', undefined, access2);

  const ref1 = await step('refresh', 'POST', '/token?grant_type=refresh_token', { refresh_token: refresh2 });
  const access3 = ref1.body?.access_token;
  const refresh3 = ref1.body?.refresh_token;
  await step('refresh reuse immediate', 'POST', '/token?grant_type=refresh_token', { refresh_token: refresh2 });
  await step('reauth first', 'GET', '/reauthenticate', undefined, access3);
  await step('reauth second', 'GET', '/reauthenticate', undefined, access3);

  const svc = svcToken();
  await step('admin list no auth', 'GET', '/admin/users');
  await step('admin list user token', 'GET', '/admin/users', undefined, access3);
  await step('admin list service', 'GET', '/admin/users', undefined, svc);
  await step('admin list page', 'GET', '/admin/users?page=1&per_page=2', undefined, svc);
  await step('admin get user', 'GET', `/admin/users/${userId}`, undefined, svc);
  await step('admin get missing', 'GET', '/admin/users/00000000-0000-0000-0000-000000000000', undefined, svc);
  await step('admin get bad uuid', 'GET', '/admin/users/not-a-uuid', undefined, svc);
  const created = await step('admin create user', 'POST', '/admin/users', {
    email: `adm${runId}@example.com`, password: 'adminpass', email_confirm: true,
    user_metadata: { hi: 'there' }, app_metadata: { plan: 'pro' }
  }, svc);
  const adminId = created.body?.id;
  await step('admin create duplicate', 'POST', '/admin/users', { email: `adm${runId}@example.com`, password: 'adminpass' }, svc);
  await step('admin create weak password', 'POST', '/admin/users', { email: `admweak${runId}@example.com`, password: 'x' }, svc);
  await step('admin update user', 'PUT', `/admin/users/${adminId}`, {
    user_metadata: { hi: 'bye' }, app_metadata: { plan: 'free' }, ban_duration: '1h'
  }, svc);
  await step('admin update missing', 'PUT', '/admin/users/00000000-0000-0000-0000-000000000000', { user_metadata: {} }, svc);
  await step('admin delete user', 'DELETE', `/admin/users/${adminId}`, undefined, svc);
  await step('admin delete missing', 'DELETE', `/admin/users/${adminId}`, undefined, svc);

  // Banned users and every way to a session
  const banEmail = `banc${runId}@example.com`;
  const banSu = await step('ban signup', 'POST', '/signup', { email: banEmail, password: pass });
  const banId = banSu.body?.user?.id;
  const banAccess = banSu.body?.access_token;
  const banRefresh = banSu.body?.refresh_token;
  await step('ban update user', 'PUT', `/admin/users/${banId}`, { ban_duration: '1h' }, svc);
  await step('ban password login', 'POST', '/token?grant_type=password', { email: banEmail, password: pass });
  await step('ban wrong password login', 'POST', '/token?grant_type=password', { email: banEmail, password: 'wrong' });
  await step('ban refresh', 'POST', '/token?grant_type=refresh_token', { refresh_token: banRefresh });
  await step('ban get user', 'GET', '/user', undefined, banAccess);
  await step('ban put user', 'PUT', '/user', { data: { blocked: true } }, banAccess);
  await step('ban logout', 'POST', '/logout?scope=local', undefined, banAccess);
  await step('admin unban user', 'PUT', `/admin/users/${banId}`, { ban_duration: 'none' }, svc);

  // Password change with a second session
  const pwEmail = `pwcmp${runId}@example.com`;
  const pw1 = await step('pw signup', 'POST', '/signup', { email: pwEmail, password: pass });
  const pw2 = await step('pw second session', 'POST', '/token?grant_type=password', { email: pwEmail, password: pass });
  await step('pw change', 'PUT', '/user', { password: 'changedsecret123' }, pw1.body?.access_token);
  await step('pw old session user', 'GET', '/user', undefined, pw2.body?.access_token);
  await step('pw old refresh', 'POST', '/token?grant_type=refresh_token', { refresh_token: pw2.body?.refresh_token });
  await step('pw current session user', 'GET', '/user', undefined, pw1.body?.access_token);

  // Phone changes go to the SMS provider and store nothing
  const phoneEmail = `phcmp${runId}@example.com`;
  const phSu = await step('phone signup', 'POST', '/signup', { email: phoneEmail, password: pass });
  const phAccess = phSu.body?.access_token;
  await step('phone valid', 'PUT', '/user', { phone: `+1555${String(runId).slice(-7)}` }, phAccess);
  await step('phone garbage', 'PUT', '/user', { phone: 'not-a-phone' }, phAccess);
  await step('phone empty', 'PUT', '/user', { phone: '' }, phAccess);

  // NUL and lone surrogate text
  await step('nul data signup', 'POST', '/signup', { email: `nulcmp${runId}@example.com`, password: pass, data: { x: 'a\u0000b' } });
  await step('lone surrogate signup', 'POST', '/signup', { email: `surcmp${runId}@example.com`, password: pass, data: { x: 'a\ud800b' } });
  await step('nul query verify', 'GET', '/verify?type=recovery&token=a%00b');
  await step('surrogate query verify', 'GET', '/verify?type=recovery&token=a%ED%A0%80b');

  const link = await step('admin generate magiclink', 'POST', '/admin/generate_link', { type: 'magiclink', email }, svc);
  const linkToken = link.body?.hashed_token;
  const magic = await step('verify magiclink', 'GET', `/verify?token=${encodeURIComponent(linkToken)}&type=magiclink`);
  await step('verify invalid token', 'GET', '/verify?token=bad&type=signup');
  await step('verify no type', 'GET', '/verify');
  await step('verify no token', 'GET', '/verify?type=magiclink');
  const signupLink = await step('admin generate signup link', 'POST', '/admin/generate_link', {
    type: 'signup', email: `link${runId}@example.com`, password: pass
  }, svc);
  const invite = await step('invite', 'POST', '/invite', { email: `inv${runId}@example.com`, data: { x: 1 } }, svc);
  await step('invite duplicate', 'POST', '/invite', { email: `inv${runId}@example.com` }, svc);
  await step('invite missing email', 'POST', '/invite', {}, svc);

  await step('otp unknown', 'POST', '/otp', { email: `otp${runId}@example.com` });
  await step('otp missing', 'POST', '/otp', {});
  await step('recover unknown', 'POST', '/recover', { email: `rec${runId}@example.com` });
  await step('recover missing', 'POST', '/recover', {});
  await step('magiclink', 'POST', '/magiclink', { email: `magic${runId}@example.com` });
  await step('resend unknown', 'POST', '/resend', { type: 'signup', email: `resend${runId}@example.com` });
  await step('resend bad type', 'POST', '/resend', { type: 'weird', email });
  await step('resend missing email', 'POST', '/resend', { type: 'signup' });

  // Resend and recover repeated (official limits known addresses with 429; ours is silent 200)
  const repEmail = `rep${runId}@example.com`;
  await step('repeat signup', 'POST', '/signup', { email: repEmail, password: pass });
  await step('recover known first', 'POST', '/recover', { email: repEmail });
  await step('recover known second', 'POST', '/recover', { email: repEmail });
  await step('resend signup first', 'POST', '/resend', { type: 'signup', email: repEmail });
  await step('resend signup second', 'POST', '/resend', { type: 'signup', email: repEmail });
  await step('resend email_change no pending', 'POST', '/resend', { type: 'email_change', email: repEmail });

  // Wrong refresh tokens
  await step('refresh wrong missing', 'POST', '/token?grant_type=refresh_token', {});
  await step('refresh wrong empty', 'POST', '/token?grant_type=refresh_token', { refresh_token: '' });
  await step('refresh wrong short', 'POST', '/token?grant_type=refresh_token', { refresh_token: 'abc' });
  await step('refresh wrong unknown', 'POST', '/token?grant_type=refresh_token', { refresh_token: 'abcdefghijkl' });
  await step('refresh wrong long', 'POST', '/token?grant_type=refresh_token', { refresh_token: 'a'.repeat(40) });

  // Evil redirect targets (all fall back to SITE_URL)
  for (const bad of [
    'http://localhost:3000.evil.com/x',
    'http://localhost:3000@evil.com/x',
    '//evil.com/x',
    'http://localhost:3000\\@evil.com/x'
  ]) {
    const g = await step(`redirect evil ${bad}`, 'POST', '/admin/generate_link', { type: 'magiclink', email: repEmail, redirect_to: bad }, svc);
    if (bad === 'http://localhost:3000.evil.com/x') {
      await step('verify evil redirect', 'GET', `/verify?token=${encodeURIComponent(g.body?.hashed_token)}&type=magiclink&redirect_to=${encodeURIComponent(bad)}`);
    }
  }

  // Second session is invalidated by logout; first session from signup remains for others scope.
  await step('logout others', 'POST', '/logout?scope=others', undefined, access3);
  await step('user still valid after others', 'GET', '/user', undefined, access3);
  await step('logout global', 'POST', '/logout?scope=global', undefined, access3);
  await step('user after logout', 'GET', '/user', undefined, access3);
  await step('logout no auth', 'POST', '/logout?scope=global');

  const magicAcc = magic.body?.access_token;
  const magicToken = (() => { try { return new URLSearchParams(String(magic.location).split('#')[1] || '').get('access_token') || ''; } catch { return ''; } })();
  return { out, magic, magicAcc, userId, access, linkToken, signupLink, jwtToken: login.body?.access_token,
    signupToken: su.body?.access_token, anonToken: anon.body?.access_token, refreshToken: ref1.body?.access_token, magicToken };
}

async function supabaseStyleChecks(base) {
  const results = [];
  const apikey = anonToken();
  const headers = { apikey };
  const email = `sjs${Date.now()}${Math.floor(Math.random() * 1000)}@example.com`;
  let r = await call(base, 'POST', '/signup', { email, password: 'secret123' }, undefined, headers);
  results.push({ name: 'supabasejs signup', ok: r.status === 200 && !!r.body?.access_token });
  const token = r.body?.access_token;
  r = await call(base, 'GET', '/user', undefined, token, headers);
  results.push({ name: 'supabasejs get user', ok: r.status === 200 && r.body?.email === email });
  r = await call(base, 'PUT', '/user', { data: { sdk: true } }, token, headers);
  results.push({ name: 'supabasejs update user', ok: r.status === 200 && r.body?.user_metadata?.sdk === true });
  r = await call(base, 'POST', '/logout', undefined, token, headers);
  results.push({ name: 'supabasejs logout', ok: r.status === 204 });
  return results;
}

const runId = Date.now();
const a = await sequence(OFFICIAL, runId);
const b = await sequence(OURS, runId);

// Differences the brief asks us to keep: NUL/surrogates are 400 validation_failed for us
// (official answers 500/200/303), and repeated recover is silent 200 for us (official 429).
const KNOWN_DIFFS = new Set([
  'nul data signup', 'lone surrogate signup', 'nul query verify', 'surrogate query verify',
  'recover known second'
]);
let equal = 0;
let total = 0;
let unexpected = 0;
const knownSeen = [];
for (let i = 0; i < a.out.length; i++) {
  const x = a.out[i], y = b.out[i];
  total++;
  const opts = { adminUsers: x.name.startsWith('admin list') };
  const bx = x.status === 303 ? '<redirect>' : normalize(x.body, '', opts);
  const by = y.status === 303 ? '<redirect>' : normalize(y.body, '', opts);
  const sx = JSON.stringify({ status: x.status, body: bx, location: normalizeLocation(x.location) });
  const sy = JSON.stringify({ status: y.status, body: by, location: normalizeLocation(y.location) });
  if (sx === sy) {
    equal++;
  } else if (KNOWN_DIFFS.has(x.name)) {
    knownSeen.push(x.name);
    console.log(`KNOWN DIFF ${x.name}`);
    console.log(`  official: ${sx.slice(0, 400)}`);
    console.log(`  ours    : ${sy.slice(0, 400)}`);
  } else {
    unexpected++;
    console.log(`DIFF ${x.name}`);
    console.log(`  official: ${sx.slice(0, 900)}`);
    console.log(`  ours    : ${sy.slice(0, 900)}`);
  }
}

function decodeJwt(token) {
  const [h, p, s] = String(token || '').split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  const sigOk = crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url') === s;
  return { header, payload, sigOk };
}
async function mfaToken(base, runId) {
  const email = `cmpmfa${runId}@example.com`;
  const su = await call(base, 'POST', '/signup', { email, password: 'secret123' });
  if (su.status !== 200 || !su.body?.access_token) return '';
  const tok = su.body.access_token;
  const enr = await call(base, 'POST', '/factors', { factor_type: 'totp', friendly_name: 'cmp' }, tok);
  const secret = enr.body?.totp?.secret || '';
  const fid = enr.body?.id || '';
  const ch = await call(base, 'POST', `/factors/${fid}/challenge`, {}, tok);
  // Keep password and TOTP AMR timestamps in different seconds so their order is deterministic.
  await new Promise(r => setTimeout(r, 1100 - (Date.now() % 1000)));
  const ver = await call(base, 'POST', `/factors/${fid}/verify`, { challenge_id: ch.body?.id, code: totpCode(secret) }, tok);
  return ver.body?.access_token || '';
}
{
  const mfaA = await mfaToken(OFFICIAL, runId);
  const mfaB = await mfaToken(OURS, runId);
  const pairs = [
    ['signup', a.signupToken, b.signupToken],
    ['password login', a.jwtToken, b.jwtToken],
    ['anonymous', a.anonToken, b.anonToken],
    ['refresh', a.refreshToken, b.refreshToken],
    ['magiclink/otp', a.magicToken, b.magicToken],
    ['mfa totp aal2', mfaA, mfaB]
  ];
  for (const [label, ta, tb] of pairs) {
    total++;
    const ja = decodeJwt(ta), jb = decodeJwt(tb);
    const ok = !!ta && !!tb && ja.sigOk && jb.sigOk &&
      JSON.stringify(normalize(ja.header)) === JSON.stringify(normalize(jb.header)) &&
      JSON.stringify(normalize(ja.payload)) === JSON.stringify(normalize(jb.payload));
    if (ok) equal++;
    else {
      console.log(`DIFF jwt claims field by field (${label})`);
      console.log('  official:', JSON.stringify(normalize(ja)));
      console.log('  ours    :', JSON.stringify(normalize(jb)));
    }
  }
}
const sdk = [...await supabaseStyleChecks(OFFICIAL), ...await supabaseStyleChecks(OURS)];
for (const c of sdk) {
  total++;
  if (c.ok) equal++;
  else console.log(`DIFF ${c.name}`);
}
console.log(`${equal}/${total} (${knownSeen.length} known differences, ${unexpected} unexpected)`);
process.exit(unexpected === 0 ? 0 : 1);
