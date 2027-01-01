// Passkeys and WebAuthn MFA checks against a Bloodbase auth server, with an in-process software
// authenticator (node crypto only) and comparisons with an official container when it is up.
// Usage: AUTH_BIN=/tmp/bloodbase-8176 node tests/auth_passkeys.mjs
// Starts its own server on AUTH_PORT (default 8176), database auth_b (POSTGRES_* env).
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const BIN = process.env.AUTH_BIN || '/tmp/bloodbase-8176';
const PORT = Number(process.env.AUTH_PORT || 8176);
const BASE = `http://127.0.0.1:${PORT}/auth/v1`;
const OFFICIAL = process.env.PASSKEYS_OFFICIAL || 'http://127.0.0.1:8164';
const OFFICIAL_OFF = process.env.OFFICIAL_AUTH || 'http://127.0.0.1:8131';
const DB = process.env.POSTGRES_DB || 'auth_b';
const SECRET = 'reallyreallyreallyreallyverysafe';
const sleep = ms => new Promise(r => setTimeout(r, ms));

let passed = 0, failed = 0, compared = 0, mismatched = 0;
function check(name, cond, detail = '') {
  if (cond) passed++;
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).slice(0, 320) : ''}`); }
}
function compare(name, ours, official, fields = ['status', 'body.error_code', 'body.msg']) {
  if (!official) return;
  compared++;
  const get = (o, path) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);
  const diffs = fields.filter(f => get(ours, f) !== get(official, f));
  if (diffs.length === 0) passed++;
  else {
    mismatched++; failed++;
    console.log(`DIFF ${name}: ${diffs.map(f => `${f} ours=${JSON.stringify(get(ours, f))} official=${JSON.stringify(get(official, f))}`).join('; ')}`);
  }
}

const b64u = b => Buffer.from(b).toString('base64url');
const fromB64u = s => Buffer.from(s, 'base64url');
const jb64 = v => Buffer.from(JSON.stringify(v)).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);
function jwt(payload) {
  const h = jb64({ alg: 'HS256', typ: 'JWT' }), p = jb64(payload);
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`;
}
const svcToken = () => jwt({ role: 'service_role', iss: 'supabase', aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 });
function claimsOf(tok) { return JSON.parse(fromB64u(String(tok).split('.')[1]).toString('utf8')); }

async function callTo(base, method, path, body, token, extra = {}) {
  const headers = { ...extra };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)), redirect: 'manual' });
  const text = await r.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const call = (m, p, b, t, e) => callTo(BASE, m, p, b, t, e);

// --- software authenticator -------------------------------------------------
function cborHead(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
}
function cborEnc(v) {
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.concat([cborHead(2, v.length), Buffer.from(v)]);
  if (typeof v === 'string') { const b = Buffer.from(v, 'utf8'); return Buffer.concat([cborHead(3, b.length), b]); }
  if (typeof v === 'number') { if (!Number.isInteger(v)) throw new Error('float'); return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v); }
  if (v instanceof Map) { const a = [cborHead(5, v.size)]; for (const [k, val] of v) a.push(cborEnc(k), cborEnc(val)); return Buffer.concat(a); }
  if (v && typeof v === 'object') { const ks = Object.keys(v); const a = [cborHead(5, ks.length)]; for (const k of ks) a.push(cborEnc(k), cborEnc(v[k])); return Buffer.concat(a); }
  throw new Error('bad cbor value');
}
function coseKey(alg, publicKey) {
  const jwk = publicKey.export({ format: 'jwk' });
  if (alg === -7) return cborEnc(new Map([[1, 2], [3, -7], [-1, 1], [-2, fromB64u(jwk.x)], [-3, fromB64u(jwk.y)]]));
  if (alg === -257) return cborEnc(new Map([[1, 3], [3, -257], [-1, fromB64u(jwk.n)], [-2, fromB64u(jwk.e)]]));
  if (alg === -8) return cborEnc(new Map([[1, 1], [3, -8], [-1, 6], [-2, fromB64u(jwk.x)]]));
  throw new Error('alg');
}
class Authenticator {
  constructor(opts = {}) {
    this.rpId = opts.rpId || 'localhost';
    this.origin = opts.origin || 'http://localhost:3000';
    this.alg = opts.alg || -7;
    this.aaguid = opts.aaguid || Buffer.alloc(16);
    this.credId = opts.credId || crypto.randomBytes(32);
    this.signCount = opts.signCount ?? 0;
    const gen = this.alg === -7 ? ['ec', { namedCurve: 'P-256' }] : this.alg === -257 ? ['rsa', { modulusLength: 2048 }] : ['ed25519', {}];
    const pair = crypto.generateKeyPairSync(gen[0], gen[1]);
    this.privateKey = pair.privateKey; this.publicKey = pair.publicKey;
  }
  clientData(type, challenge, origin, extra = {}) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...extra }), 'utf8');
  }
  rawId() { return b64u(this.credId); }
  registrationResponse(challenge, opts = {}) {
    const origin = opts.origin || this.origin;
    const rpId = opts.rpId || this.rpId;
    const cd = this.clientData('webauthn.create', challenge, origin);
    const rp = crypto.createHash('sha256').update(rpId).digest();
    const hdr = Buffer.alloc(37); rp.copy(hdr, 0); hdr[32] = opts.flags ?? 0x45; hdr.writeUInt32BE(opts.count ?? this.signCount, 33);
    const aag = Buffer.from(this.aaguid); const idLen = Buffer.alloc(2); idLen.writeUInt16BE(this.credId.length);
    let authData = Buffer.concat([hdr, aag, idLen, this.credId, coseKey(this.alg, this.publicKey)]);
    if (opts.extraAuth) authData = Buffer.concat([authData, opts.extraAuth]);
    const attObj = opts.attObj || cborEnc(new Map([['fmt', opts.fmt || 'none'], ['attStmt', opts.attStmt || new Map()], ['authData', authData]]));
    return {
      id: this.rawId(), rawId: this.rawId(),
      response: { clientDataJSON: b64u(cd), attestationObject: b64u(attObj), transports: opts.transports || ['internal'] },
      type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: {}
    };
  }
  assertionResponse(challenge, opts = {}) {
    const origin = opts.origin || this.origin;
    const rpId = opts.rpId || this.rpId;
    const cd = this.clientData('webauthn.get', challenge, origin);
    const rp = crypto.createHash('sha256').update(rpId).digest();
    const count = opts.count ?? (++this.signCount);
    const hdr = Buffer.alloc(37); rp.copy(hdr, 0); hdr[32] = opts.flags ?? 0x05; hdr.writeUInt32BE(count, 33);
    const authData = Buffer.concat([hdr, opts.extraAuth || Buffer.alloc(0)]);
    const cdHash = crypto.createHash('sha256').update(cd).digest();
    const signed = Buffer.concat([authData, cdHash]);
    let sig;
    if (this.alg === -7) sig = crypto.sign('sha256', signed, { key: this.privateKey, dsaEncoding: 'der' });
    else if (this.alg === -257) sig = crypto.sign('sha256', signed, this.privateKey);
    else sig = crypto.sign(null, signed, this.privateKey);
    if (opts.tamperSig) { sig = Buffer.from(sig); sig[sig.length - 1] ^= 1; }
    return {
      id: this.rawId(), rawId: this.rawId(),
      response: { clientDataJSON: b64u(cd), authenticatorData: b64u(authData), signature: b64u(sig), userHandle: opts.userHandle ?? null, ...(opts.extraResponse || {}) },
      type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: {}, ...(opts.extraCred || {})
    };
  }
}

// --- server lifecycle --------------------------------------------------------
function baseEnv(extra = {}) {
  return {
    PATH: process.env.PATH, HOME: process.env.HOME,
    POSTGRES_HOST: process.env.POSTGRES_HOST || '127.0.0.1',
    POSTGRES_PORT: process.env.POSTGRES_PORT || '5455',
    POSTGRES_DB: DB, POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD || 'spec',
    JWT_SECRET: SECRET, BLOODBASE_PORT: String(PORT), BLOODBASE_WORKERS: '4',
    BLOODBASE_SUPERVISE: 'false', BLOODBASE_REQUIRE_APIKEY: 'false',
    SITE_URL: 'http://localhost:3000', SUPABASE_PUBLIC_URL: `http://127.0.0.1:${PORT}`,
    ENABLE_ANONYMOUS_USERS: 'true',
    ...extra
  };
}
const PASSKEY_ENV = {
  GOTRUE_PASSKEY_ENABLED: 'true',
  GOTRUE_WEBAUTHN_RP_ID: 'localhost',
  GOTRUE_WEBAUTHN_RP_DISPLAY_NAME: 'Bloodbase Test',
  GOTRUE_WEBAUTHN_RP_ORIGINS: 'http://localhost:3000,http://127.0.0.1:3000',
  GOTRUE_MFA_WEB_AUTHN_ENROLL_ENABLED: 'true',
  GOTRUE_MFA_WEB_AUTHN_VERIFY_ENABLED: 'true'
};
async function portBusy() {
  try { const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(400) }); return r.ok; } catch { return false; }
}
let server = null, serverErr = '';
async function start(env) {
  if (await portBusy()) throw new Error(`port ${PORT} is in use`);
  serverErr = '';
  server = spawn(BIN, [], { env: baseEnv(env), stdio: ['ignore', 'ignore', 'pipe'] });
  server.stderr.on('data', d => { serverErr += d; });
  for (let i = 0; i < 80; i++) {
    if (server.exitCode !== null) break;
    if (await portBusy()) return true;
    await sleep(100);
  }
  return false;
}
async function stop() {
  if (!server) return;
  const s = server; server = null;
  if (s.exitCode === null) {
    s.kill('SIGTERM');
    await new Promise(r => { const t = setTimeout(() => { s.kill('SIGKILL'); r(); }, 3000); s.once('exit', () => { clearTimeout(t); r(); }); });
  }
}
process.on('exit', () => { if (server && server.exitCode === null) server.kill('SIGKILL'); });

async function officialUp(url) {
  try { const r = await fetch(url + '/health', { signal: AbortSignal.timeout(600) }); return r.ok; } catch { return false; }
}
async function signup(base, email) {
  const r = await callTo(base, 'POST', '/signup', { email, password: 'secret123' });
  return r.body;
}
async function registerPasskey(base, token, auth) {
  const opts = await callTo(base, 'POST', '/passkeys/registration/options', undefined, token);
  if (opts.status !== 200) return { opts, verify: opts };
  const verify = await callTo(base, 'POST', '/passkeys/registration/verify', {
    challenge_id: opts.body.challenge_id, credential: auth.registrationResponse(opts.body.options.challenge)
  }, token);
  return { opts, verify };
}
async function passkeySignIn(base, auth, userId, opts = {}) {
  const options = await callTo(base, 'POST', '/passkeys/authentication/options', {});
  const cred = auth.assertionResponse(options.body.options.challenge, { userHandle: opts.userHandle ?? b64u(Buffer.from(userId)), ...opts });
  const verify = await callTo(base, 'POST', '/passkeys/authentication/verify', { challenge_id: options.body.challenge_id, credential: cred });
  return { options, verify, cred };
}
async function mfaEnrollAndVerify(base, token, auth, email) {
  const enroll = await callTo(base, 'POST', '/factors', { factor_type: 'webauthn', friendly_name: `k${Math.random().toString(36).slice(2, 9)}` }, token);
  const fid = enroll.body?.id;
  const challenge = await callTo(base, 'POST', `/factors/${fid}/challenge`, { webauthn: { rpId: 'localhost', rpOrigins: ['http://localhost:3000'] } }, token);
  const cred = auth.registrationResponse(challenge.body?.webauthn?.credential_options?.publicKey?.challenge || '');
  const verify = await callTo(base, 'POST', `/factors/${fid}/verify`, {
    challenge_id: challenge.body?.id, webauthn: { rpId: 'localhost', rpOrigins: ['http://localhost:3000'], type: 'create', credential_response: cred }
  }, token);
  return { enroll, fid, challenge, cred, verify };
}

const run = Date.now();
const officialPkUp = await officialUp(OFFICIAL);
const officialOffUp = await officialUp(OFFICIAL_OFF);
if (!officialPkUp) console.log('note: official passkey container not reachable; comparison skipped');
if (!officialOffUp) console.log('note: official auth container not reachable; disabled comparison skipped');

// --- disabled defaults -------------------------------------------------------
if (!await start({})) { check('server starts (disabled)', false, serverErr); process.exit(1); }
{
  const settings = await call('GET', '/settings');
  check('settings passkeys_enabled false by default', settings.status === 200 && settings.body.passkeys_enabled === false, JSON.stringify(settings.body).slice(-120));
  const reg = await call('POST', '/passkeys/registration/options', {}, svcToken());
  check('passkey disabled answers 404 passkey_disabled', reg.status === 404 && reg.body.error_code === 'passkey_disabled', JSON.stringify(reg.body));
  const authOpts = await call('POST', '/passkeys/authentication/options', {});
  check('passkey auth options disabled', authOpts.status === 404 && authOpts.body.error_code === 'passkey_disabled');
  const user = await signup(BASE, `off${run}@example.com`);
  const mfa = await call('POST', '/factors', { factor_type: 'webauthn', friendly_name: 'off' }, user.access_token);
  check('webauthn MFA enroll disabled', mfa.status === 422 && mfa.body.error_code === 'mfa_webauthn_enroll_not_enabled', JSON.stringify(mfa.body));
  if (officialOffUp) {
    compare('settings passkeys_enabled off', settings, await callTo(OFFICIAL_OFF, 'GET', '/settings'), ['status', 'body.passkeys_enabled']);
    compare('disabled registration options', reg, await callTo(OFFICIAL_OFF, 'POST', '/passkeys/registration/options', {}));
    compare('disabled authentication options', authOpts, await callTo(OFFICIAL_OFF, 'POST', '/passkeys/authentication/options', {}));
  }
}
await stop();

// --- passkeys enabled -------------------------------------------------------
if (!await start(PASSKEY_ENV)) { check('server starts (passkeys)', false, serverErr); process.exit(1); }
const svc = svcToken();
{
  const settings = await call('GET', '/settings');
  check('settings passkeys_enabled true', settings.status === 200 && settings.body.passkeys_enabled === true);
  // anonymous accounts may not register passkeys
  const anon = await call('POST', '/signup', {});
  check('anonymous signup works with setting', anon.status === 200 && anon.body.user?.is_anonymous === true, JSON.stringify(anon.body).slice(0, 160));
  if (anon.status === 200) {
    const anonReg = await call('POST', '/passkeys/registration/options', undefined, anon.body.access_token);
    check('anonymous user cannot register passkey', anonReg.status === 403 && anonReg.body.error_code === 'no_authorization', JSON.stringify(anonReg.body));
  }

  // --- passkey registration, list, management, sign-in
  const email = `pk${run}@example.com`;
  const u = await signup(BASE, email);
  const tok = u.access_token, uid = u.user.id;
  const auth = new Authenticator();
  const opts = await call('POST', '/passkeys/registration/options', undefined, tok);
  const optsAgain = await call('POST', '/passkeys/registration/options', undefined, tok);
  check('registration options shape', opts.status === 200 && opts.body.challenge_id && opts.body.options.rp.id === 'localhost' && opts.body.options.rp.name === 'Bloodbase Test' && opts.body.options.user.id === b64u(Buffer.from(uid)) && opts.body.options.pubKeyCredParams.some(p => p.alg === -7) && opts.body.options.authenticatorSelection.residentKey === 'required' && typeof opts.body.expires_at === 'number' && fromB64u(opts.body.options.challenge).length === 32 && opts.body.options.challenge !== optsAgain.body.options.challenge, JSON.stringify(opts.body).slice(0, 320));
  const reg = await call('POST', '/passkeys/registration/verify', { challenge_id: opts.body.challenge_id, credential: auth.registrationResponse(opts.body.options.challenge) }, tok);
  check('passkey registration succeeds', reg.status === 200 && reg.body.id && reg.body.friendly_name === 'Passkey' && reg.body.created_at, JSON.stringify(reg.body));
  const passkeyId = reg.body.id;
  const list = await call('GET', '/passkeys', undefined, tok);
  check('passkey list returns item without last_used_at', list.status === 200 && Array.isArray(list.body) && list.body.length === 1 && list.body[0].id === passkeyId && !('last_used_at' in list.body[0]), JSON.stringify(list.body));
  const regReplay = await call('POST', '/passkeys/registration/verify', { challenge_id: opts.body.challenge_id, credential: auth.registrationResponse(opts.body.options.challenge) }, tok);
  check('registration challenge replay refused', regReplay.status === 400 && regReplay.body.error_code === 'webauthn_challenge_not_found', JSON.stringify(regReplay.body));

  // concurrent registration duplicate credential id across users
  const u2 = await signup(BASE, `pk2${run}@example.com`);
  const opts2 = await call('POST', '/passkeys/registration/options', undefined, u2.access_token);
  const dup = await call('POST', '/passkeys/registration/verify', { challenge_id: opts2.body.challenge_id, credential: auth.registrationResponse(opts2.body.options.challenge) }, u2.access_token);
  check('credential id unique across users', dup.status === 400 && dup.body.error_code === 'webauthn_credential_exists', JSON.stringify(dup.body));

  // manage
  const upd = await call('PATCH', `/passkeys/${passkeyId}`, { friendly_name: 'Work key' }, tok);
  check('passkey rename works', upd.status === 200 && upd.body.friendly_name === 'Work key' && upd.body.id === passkeyId, JSON.stringify(upd.body));
  const updEmpty = await call('PATCH', `/passkeys/${passkeyId}`, { friendly_name: '' }, tok);
  check('passkey rename empty refused', updEmpty.status === 400 && updEmpty.body.error_code === 'validation_failed');
  const updLong = await call('PATCH', `/passkeys/${passkeyId}`, { friendly_name: 'x'.repeat(121) }, tok);
  check('passkey rename >120 refused', updLong.status === 400 && updLong.body.error_code === 'validation_failed');
  const otherUpd = await call('PATCH', `/passkeys/${passkeyId}`, { friendly_name: 'hijack' }, u2.access_token);
  check('another user cannot rename passkey', otherUpd.status === 404 && otherUpd.body.error_code === 'validation_failed');
  const adminList = await call('GET', `/admin/users/${uid}/passkeys`, undefined, svc);
  check('admin passkey list', adminList.status === 200 && adminList.body.length === 1 && adminList.body[0].id === passkeyId, JSON.stringify(adminList.body));
  const adminBad = await call('GET', '/admin/users/not-a-uuid/passkeys', undefined, svc);
  check('admin passkey list validates uuid', adminBad.status === 404 && adminBad.body.error_code === 'validation_failed');
  const adminUser = await call('GET', `/admin/users/${uid}/passkeys`, undefined, tok);
  check('admin passkey list requires admin', adminUser.status === 403 && adminUser.body.error_code === 'not_admin');

  // sign-in
  const so = await call('POST', '/passkeys/authentication/options', {});
  check('authentication options shape', so.status === 200 && so.body.challenge_id && so.body.options.rpId === 'localhost' && so.body.options.challenge && typeof so.body.expires_at === 'number');
  const assert = auth.assertionResponse(so.body.options.challenge, { userHandle: b64u(Buffer.from(uid)), extraResponse: { publicKeyAlgorithm: -257 } });
  const sv = await call('POST', '/passkeys/authentication/verify', { challenge_id: so.body.challenge_id, credential: assert });
  const claims = claimsOf(sv.body?.access_token || '');
  check('passkey sign-in returns aal1 session with passkey amr', sv.status === 200 && sv.body.access_token && sv.body.refresh_token && claims.aal === 'aal1' && claims.amr?.[0]?.method === 'passkey' && claims.session_id, JSON.stringify({ status: sv.status, body: sv.body }).slice(0, 260));
  const list2 = await call('GET', '/passkeys', undefined, claimsOf(sv.body.access_token)?.sub ? u.access_token : tok);
  check('last_used_at set after sign-in', list2.status === 200 && typeof list2.body[0].last_used_at === 'string', JSON.stringify(list2.body));
  const replayAuth = await call('POST', '/passkeys/authentication/verify', { challenge_id: so.body.challenge_id, credential: assert });
  check('authentication challenge replay refused', replayAuth.status === 400 && replayAuth.body.error_code === 'webauthn_challenge_not_found', JSON.stringify(replayAuth.body));

  // attacks on assertions
  const attack = async (name, optsOverride, expectStatus = 400, expectCode = 'webauthn_verification_failed') => {
    const options = await call('POST', '/passkeys/authentication/options', {});
    const cred = auth.assertionResponse(options.body.options.challenge, { userHandle: b64u(Buffer.from(uid)), ...optsOverride });
    const r = await call('POST', '/passkeys/authentication/verify', { challenge_id: options.body.challenge_id, credential: cred });
    check(name, r.status === expectStatus && r.body.error_code === expectCode, JSON.stringify(r.body));
    return r;
  };
  const wrongOrigin = await attack('passkey sign-in wrong origin refused', { origin: 'http://evil.example' });
  const wrongRp = await attack('passkey sign-in wrong rpId refused', { rpId: 'evil.example' });
  const upOff = await attack('passkey sign-in UP flag cleared refused', { flags: 0x04 });
  const uvOff = await attack('passkey sign-in UV flag cleared refused', { flags: 0x01 });
  const tampered = await attack('passkey sign-in changed signature refused', { tamperSig: true });
  const wrongHandle = await attack('passkey credential with another user handle refused', { userHandle: b64u(Buffer.from(u2.user.id)) });
  const counterBack = await attack('passkey signature counter backwards refused', { count: 0 });
  const counterEqual = await attack('passkey signature counter equal refused', { count: 1 });

  // challenge binding: another user's registration challenge, wrong ceremony
  const optsA = await call('POST', '/passkeys/registration/options', undefined, tok);
  const authB = new Authenticator();
  const steal = await call('POST', '/passkeys/registration/verify', { challenge_id: optsA.body.challenge_id, credential: authB.registrationResponse(optsA.body.options.challenge) }, u2.access_token);
  check('registration challenge bound to user', steal.status === 400 && steal.body.error_code === 'webauthn_challenge_not_found', JSON.stringify(steal.body));
  const optsC = await call('POST', '/passkeys/registration/options', undefined, tok);
  const misuse = await call('POST', '/passkeys/authentication/verify', { challenge_id: optsC.body.challenge_id, credential: auth.assertionResponse(optsC.body.options.challenge, { userHandle: b64u(Buffer.from(uid)) }) });
  check('challenge bound to ceremony', misuse.status === 400 && misuse.body.error_code === 'webauthn_challenge_not_found', JSON.stringify(misuse.body));

  // registration attacks
  const regAttack = async (name, build, expectCode = 'webauthn_verification_failed') => {
    const options = await call('POST', '/passkeys/registration/options', undefined, tok);
    const ch = options.body.options.challenge;
    const cred = build(ch);
    const r = await call('POST', '/passkeys/registration/verify', { challenge_id: options.body.challenge_id, credential: cred }, tok);
    check(name, r.status === 400 && r.body.error_code === expectCode, JSON.stringify(r.body));
    const h = await call('GET', '/health');
    check(`${name} leaves server alive`, h.status === 200);
    return r;
  };
  const freshAuth = new Authenticator();
  const regOrigin = await regAttack('registration wrong origin refused', ch => freshAuth.registrationResponse(ch, { origin: 'http://evil.example' }));
  const regRp = await regAttack('registration wrong rpId refused', ch => freshAuth.registrationResponse(ch, { rpId: 'evil.example' }));
  const regUp = await regAttack('registration UP flag cleared refused', ch => freshAuth.registrationResponse(ch, { flags: 0x44 }));
  const regUv = await regAttack('registration UV flag cleared refused', ch => freshAuth.registrationResponse(ch, { flags: 0x41 }));
  const regBroken = await regAttack('broken CBOR attestation refused', ch => freshAuth.registrationResponse(ch, { attObj: Buffer.from('a361666d', 'hex') }));
  const regTrailing = await regAttack('trailing bytes in CBOR refused', ch => freshAuth.registrationResponse(ch, { attObj: Buffer.concat([cborEnc(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', Buffer.alloc(37)]])), Buffer.from([0])]) }));
  const regDeep = await regAttack('deep CBOR refused', ch => freshAuth.registrationResponse(ch, { attObj: Buffer.concat([Buffer.alloc(30, 0x81), Buffer.from([0x00])]) }));
  const regDup = await regAttack('duplicate CBOR map keys refused', ch => freshAuth.registrationResponse(ch, { attObj: Buffer.from('a361616101616102616103', 'hex') }));
  const regHuge = await regAttack('oversized CBOR length refused', ch => freshAuth.registrationResponse(ch, { attObj: Buffer.from('a161610000', 'hex').length ? Buffer.from('5bffffffffffffffff', 'hex') : Buffer.alloc(0) }));
  // oversize bytes in CBOR that parses as bstr > 65536 but still valid base64url
  const bigAtt = Buffer.concat([Buffer.from([0x5a, 0x00, 0x02, 0x00, 0x00]), Buffer.alloc(131072, 0x00)]);
  const optsBig = await call('POST', '/passkeys/registration/options', undefined, tok);
  const bigR = await call('POST', '/passkeys/registration/verify', { challenge_id: optsBig.body.challenge_id, credential: freshAuth.registrationResponse(optsBig.body.options.challenge, { attObj: bigAtt }) }, tok);
  check('oversized attestation input refused', bigR.status === 400, JSON.stringify(bigR.body).slice(0, 120));
  check('server alive after oversized input', (await call('GET', '/health')).status === 200);

  // malformed credential object
  const optsM = await call('POST', '/passkeys/registration/options', undefined, tok);
  const mal = await call('POST', '/passkeys/registration/verify', { challenge_id: optsM.body.challenge_id, credential: {} }, tok);
  check('malformed credential response refused', mal.status === 400 && mal.body.error_code === 'webauthn_verification_failed' && mal.body.msg === 'Invalid credential response', JSON.stringify(mal.body));

  // algorithms: RS256 and EdDSA when library verifies them
  for (const [algName, alg] of [['RS256', -257], ['EdDSA', -8]]) {
    const a = new Authenticator({ alg });
    const r = await registerPasskey(BASE, tok, a);
    check(`passkey ${algName} registration`, r.verify.status === 200, JSON.stringify(r.verify.body));
    if (r.verify.status === 200) {
      const s = await passkeySignIn(BASE, a, uid);
      check(`passkey ${algName} sign-in`, s.verify.status === 200 && s.verify.body.access_token, JSON.stringify(s.verify.body));
    }
  }

  // banned user sign-in
  const ban = await call('PUT', `/admin/users/${uid}`, { ban_duration: '1h' }, svc);
  check('admin bans passkey user', ban.status === 200, JSON.stringify(ban.body).slice(0, 120));
  const banned = await passkeySignIn(BASE, auth, uid, { count: 98 });
  check('banned user passkey sign-in refused', banned.verify.status === 400 && banned.verify.body.error_code === 'user_banned', JSON.stringify(banned.verify.body));
  await call('PUT', `/admin/users/${uid}`, { ban_duration: 'none' }, svc);

  // compare passkey answers with official container
  if (officialPkUp) {
    compare('settings passkeys_enabled', settings, await callTo(OFFICIAL, 'GET', '/settings'), ['status', 'body.passkeys_enabled']);
    const ou = await signup(OFFICIAL, `offpk${run}@example.com`);
    const oTok = ou.access_token, oUid = ou.user.id;
    const oa = new Authenticator();
    const oOpts = await callTo(OFFICIAL, 'POST', '/passkeys/registration/options', undefined, oTok);
    const mOpts = await call('POST', '/passkeys/registration/options', undefined, tok);
    compare('registration options status/rp', mOpts, oOpts, ['status', 'body.options.rp.id', 'body.options.rp.name', 'body.options.authenticatorSelection.residentKey', 'body.options.attestation']);
    const oReg = await callTo(OFFICIAL, 'POST', '/passkeys/registration/verify', { challenge_id: oOpts.body.challenge_id, credential: oa.registrationResponse(oOpts.body.options.challenge) }, oTok);
    compare('passkey registration basic', reg, oReg, ['status', 'body.friendly_name']);
    const oList = await callTo(OFFICIAL, 'GET', '/passkeys', undefined, oTok);
    check('official list shape matches', oList.status === 200 && oList.body.length === 1 && oList.body[0].id === oReg.body.id);
    const oAuthOpts = await callTo(OFFICIAL, 'POST', '/passkeys/authentication/options', {});
    const oAuth = await callTo(OFFICIAL, 'POST', '/passkeys/authentication/verify', { challenge_id: oAuthOpts.body.challenge_id, credential: oa.assertionResponse(oAuthOpts.body.options.challenge, { userHandle: b64u(Buffer.from(oUid)) }) });
    const oClaims = claimsOf(oAuth.body?.access_token || '');
    check('official passkey sign-in claims match ours', oAuth.status === 200 && oClaims.aal === 'aal1' && oClaims.amr?.[0]?.method === 'passkey' && sv.status === 200 && claims.aal === 'aal1' && claims.amr?.[0]?.method === 'passkey');
    const oReplay = await callTo(OFFICIAL, 'POST', '/passkeys/registration/verify', { challenge_id: oOpts.body.challenge_id, credential: oa.registrationResponse(oOpts.body.options.challenge) }, oTok);
    compare('replayed registration challenge', regReplay, oReplay, ['status', 'body.error_code']);
    const oWrongOrigin = await passkeySignIn(OFFICIAL, oa, oUid, { origin: 'http://evil.example' });
    compare('wrong origin', wrongOrigin, oWrongOrigin.verify, ['status', 'body.error_code', 'body.msg']);
    const oWrongRp = await passkeySignIn(OFFICIAL, oa, oUid, { rpId: 'evil.example' });
    compare('wrong rpId', wrongRp, oWrongRp.verify, ['status', 'body.error_code', 'body.msg']);
    const oUpOff = await passkeySignIn(OFFICIAL, oa, oUid, { flags: 0x04 });
    compare('UP flag cleared', upOff, oUpOff.verify, ['status', 'body.error_code', 'body.msg']);
    const oTamper = await passkeySignIn(OFFICIAL, oa, oUid, { tamperSig: true });
    compare('changed signature', tampered, oTamper.verify, ['status', 'body.error_code', 'body.msg']);
    const oMalOpts = await callTo(OFFICIAL, 'POST', '/passkeys/registration/options', undefined, oTok);
    const oMal = await callTo(OFFICIAL, 'POST', '/passkeys/registration/verify', { challenge_id: oMalOpts.body.challenge_id, credential: {} }, oTok);
    compare('malformed credential', mal, oMal, ['status', 'body.error_code', 'body.msg']);
    const oDupOpts = await callTo(OFFICIAL, 'POST', '/passkeys/registration/options', undefined, oTok);
    const oDup = await callTo(OFFICIAL, 'POST', '/passkeys/registration/verify', { challenge_id: oDupOpts.body.challenge_id, credential: oa.registrationResponse(oDupOpts.body.options.challenge) }, oTok);
    check('official also refuses duplicate credential', oDup.status >= 400);
  }

  // delete passkey own and admin
  const del = await call('DELETE', `/passkeys/${passkeyId}`, undefined, tok);
  check('passkey delete returns 204 empty', del.status === 204 && del.body === '');
  const delAgain = await call('DELETE', `/passkeys/${passkeyId}`, undefined, tok);
  check('passkey delete missing 404', delAgain.status === 404 && delAgain.body.error_code === 'validation_failed');
  const r2 = await registerPasskey(BASE, tok, new Authenticator());
  const adminDel = await call('DELETE', `/admin/users/${uid}/passkeys/${r2.verify.body.id}`, undefined, svc);
  check('admin passkey delete 204', adminDel.status === 204);
}

// --- WebAuthn MFA second factor --------------------------------------------
{
  const email = `mfa${run}@example.com`;
  const u = await signup(BASE, email);
  const tok = u.access_token, uid = u.user.id;
  const ma = new Authenticator();
  const flow = await mfaEnrollAndVerify(BASE, tok, ma, email);
  check('webauthn MFA enroll returns factor', flow.enroll.status === 200 && flow.fid && flow.enroll.body.type === 'webauthn', JSON.stringify(flow.enroll.body));
  check('webauthn MFA challenge create options', flow.challenge.status === 200 && flow.challenge.body.webauthn?.type === 'create' && flow.challenge.body.webauthn?.credential_options?.publicKey?.rp?.id === 'localhost' && flow.challenge.body.expires_at > nowS(), JSON.stringify(flow.challenge.body).slice(0, 300));
  const mClaims = claimsOf(flow.verify.body?.access_token || '');
  check('webauthn MFA verify gives aal2 mfa/webauthn token', flow.verify.status === 200 && mClaims.aal === 'aal2' && mClaims.amr?.some(a => a.method === 'password') && mClaims.amr?.some(a => a.method === 'mfa/webauthn') && flow.verify.body.refresh_token !== u.refresh_token, JSON.stringify({ status: flow.verify.status, claims: mClaims }).slice(0, 320));
  const tok2 = flow.verify.body.access_token;
  const factorCheck = await call('GET', '/user', undefined, tok2);
  const factor = factorCheck.body?.factors?.find(f => f.id === flow.fid);
  check('webauthn factor verified in user object', factorCheck.status === 200 && factor && factor.status === 'verified' && factor.factor_type === 'webauthn', JSON.stringify(factor));

  // challenge replay of MFA challenge (use saved first challenge id)
  const replay = await call('POST', `/factors/${flow.fid}/verify`, {
    challenge_id: flow.challenge.body.id,
    webauthn: { rpId: 'localhost', rpOrigins: ['http://localhost:3000'], type: 'request', credential_response: flow.cred }
  }, tok);
  check('MFA challenge replay refused', replay.status === 422 && (replay.body.error_code === 'mfa_verification_failed' || replay.body.error_code === 'mfa_factor_not_found'), JSON.stringify(replay.body));

  // step-up from a fresh aal1 session with request challenge
  const login = await call('POST', '/token?grant_type=password', { email, password: 'secret123' });
  check('password login after MFA is aal1', login.status === 200 && claimsOf(login.body.access_token).aal === 'aal1');
  const tok1 = login.body.access_token;
  // With a proven second factor, a password alone must not add, rename or remove a passkey.
  const anyId = '99999999-9999-4999-8999-999999999999';
  for (const [name, method, path, body] of [['add', 'POST', '/passkeys/registration/options', undefined], ['finish adding', 'POST', '/passkeys/registration/verify', { challenge_id: anyId, credential: {} }],
    ['rename', 'PATCH', `/passkeys/${anyId}`, { friendly_name: 'x' }], ['delete', 'DELETE', `/passkeys/${anyId}`, undefined]]) {
    const r = await call(method, path, body, tok1);
    check(`aal1 session of an account with a second factor cannot ${name} a passkey`, r.status === 403 && r.body.error_code === 'insufficient_aal', `${r.status} ${JSON.stringify(r.body)}`);
  }
  const chReq = await call('POST', `/factors/${flow.fid}/challenge`, { webauthn: { rpId: 'localhost', rpOrigins: ['http://localhost:3000'] } }, tok1);
  check('verified webauthn factor challenges as request', chReq.status === 200 && chReq.body.webauthn?.type === 'request' && chReq.body.webauthn?.credential_options?.publicKey?.allowCredentials?.[0]?.id === ma.rawId(), JSON.stringify(chReq.body).slice(0, 340));
  const stepCred = ma.assertionResponse(chReq.body.webauthn.credential_options.publicKey.challenge, { flags: 0x05 });
  const step = await call('POST', `/factors/${flow.fid}/verify`, { challenge_id: chReq.body.id, webauthn: { rpId: 'localhost', rpOrigins: ['http://localhost:3000'], type: 'request', credential_response: stepCred } }, tok1);
  const stepClaims = claimsOf(step.body?.access_token || '');
  check('MFA step-up request verify gives aal2', step.status === 200 && stepClaims.aal === 'aal2' && stepClaims.amr?.some(a => a.method === 'mfa/webauthn'), JSON.stringify(step.body).slice(0, 200));

  // MFA attacks on request ceremony
  const mfaAttack = async (name, optsOverride, expectStatus = 400, expectCode = 'webauthn_verification_failed') => {
    const ch = await call('POST', `/factors/${flow.fid}/challenge`, { webauthn: { rpId: 'localhost', rpOrigins: ['http://localhost:3000'] } }, tok1);
    const cred = ma.assertionResponse(ch.body.webauthn.credential_options.publicKey.challenge, { flags: 0x05, ...optsOverride });
    const r = await call('POST', `/factors/${flow.fid}/verify`, { challenge_id: ch.body.id, webauthn: { rpId: 'localhost', rpOrigins: ['http://localhost:3000'], type: 'request', credential_response: cred } }, tok1);
    check(name, r.status === expectStatus && r.body.error_code === expectCode, JSON.stringify(r.body));
    return r;
  };
  await mfaAttack('MFA wrong origin refused', { origin: 'http://evil.example' });
  await mfaAttack('MFA wrong rpId refused', { rpId: 'evil.example' });
  await mfaAttack('MFA UP flag cleared refused', { flags: 0x04 });
  await mfaAttack('MFA changed signature refused', { tamperSig: true });
  await mfaAttack('MFA signature counter backwards refused', { count: 0 });
  {
    const ch = await call('POST', `/factors/${flow.fid}/challenge`, { webauthn: { rpId: 'localhost', rpOrigins: ['http://localhost:3000'] } }, tok1);
    const cred = ma.assertionResponse(ch.body.webauthn.credential_options.publicKey.challenge, { flags: 0x01 });
    const r = await call('POST', `/factors/${flow.fid}/verify`, { challenge_id: ch.body.id, webauthn: { rpId: 'localhost', rpOrigins: ['http://localhost:3000'], type: 'request', credential_response: cred } }, tok1);
    check('a security key without PIN works as second factor after the password', r.status === 200 && !!r.body.access_token, JSON.stringify(r.body));
  }
  const otherB64 = b64u(crypto.randomBytes(32));
  await mfaAttack('MFA credential of another factor refused', { extraCred: { id: otherB64, rawId: otherB64 } });

  // challenge of another factor and another user's factor
  const ma2 = new Authenticator();
  const flow2 = await mfaEnrollAndVerify(BASE, tok2, ma2, email);
  const challengeFor1 = await call('POST', `/factors/${flow.fid}/challenge`, { webauthn: { rpId: 'localhost' } }, tok);
  const wrongFactor = await call('POST', `/factors/${flow2.fid}/verify`, {
    challenge_id: challengeFor1.body.id,
    webauthn: { rpId: 'localhost', type: 'request', credential_response: ma2.assertionResponse(challengeFor1.body.webauthn.credential_options.publicKey.challenge, { flags: 0x05 }) }
  }, tok);
  check('MFA challenge bound to factor', wrongFactor.status === 422 && (wrongFactor.body.error_code === 'mfa_factor_not_found' || wrongFactor.body.error_code === 'mfa_verification_failed'), JSON.stringify(wrongFactor.body));
  const uOther = await signup(BASE, `mfaother${run}@example.com`);
  const stealCh = await call('POST', `/factors/${flow.fid}/challenge`, { webauthn: { rpId: 'localhost' } }, uOther.access_token);
  check('another user cannot challenge factor', stealCh.status === 404 && stealCh.body.error_code === 'mfa_factor_not_found', JSON.stringify(stealCh.body));
  const chForOther = await call('POST', `/factors/${flow.fid}/challenge`, { webauthn: { rpId: 'localhost' } }, tok);
  const stealVerify = await call('POST', `/factors/${flow.fid}/verify`, {
    challenge_id: chForOther.body.id,
    webauthn: { rpId: 'localhost', type: 'request', credential_response: ma.assertionResponse(chForOther.body.webauthn.credential_options.publicKey.challenge, { flags: 0x05 }) }
  }, uOther.access_token);
  check('another user cannot verify factor', stealVerify.status === 404 && stealVerify.body.error_code === 'mfa_factor_not_found', JSON.stringify(stealVerify.body));

  const addAal2 = await call('POST', '/passkeys/registration/options', undefined, step.body.access_token);
  check('aal2 session may add a passkey', addAal2.status === 200, JSON.stringify(addAal2.body).slice(0, 200));
  const cross = new Authenticator().registrationResponse(addAal2.body.options.challenge);
  const cd = JSON.parse(Buffer.from(cross.response.clientDataJSON, 'base64url')); cd.crossOrigin = true;
  cross.response.clientDataJSON = Buffer.from(JSON.stringify(cd)).toString('base64url');
  const crossR = await call('POST', '/passkeys/registration/verify', { challenge_id: addAal2.body.challenge_id, credential: cross }, step.body.access_token);
  check('a ceremony inside a foreign frame is refused', crossR.status === 400, `${crossR.status}`);

  // unenroll (aal2 token)
  const un = await call('DELETE', `/factors/${flow.fid}`, undefined, tok2);
  check('webauthn MFA unenroll returns id', un.status === 200 && un.body.id === flow.fid, JSON.stringify(un.body));
  const unMissing = await call('DELETE', `/factors/${flow.fid}`, undefined, tok2);
  check('webauthn MFA unenroll missing 404', unMissing.status === 404 && unMissing.body.error_code === 'mfa_factor_not_found');
  const after = await call('GET', '/user', undefined, tok2);
  check('webauthn MFA factor gone from user', after.status === 200 && !(after.body.factors || []).some(f => f.id === flow.fid));

  if (officialPkUp) {
    const ou = await signup(OFFICIAL, `omfa${run}@example.com`);
    const om = await mfaEnrollAndVerify(OFFICIAL, ou.access_token, new Authenticator(), `omfa${run}@example.com`);
    check('official MFA enroll shape matches', om.enroll.status === 200 && om.enroll.body.type === 'webauthn' && flow.enroll.status === 200);
    check('official MFA challenge matches ours', om.challenge.status === 200 && om.challenge.body.webauthn?.type === 'create' && flow.challenge.status === 200);
    const oClaims = claimsOf(om.verify.body?.access_token || '');
    check('official MFA aal2 claims match ours', om.verify.status === 200 && oClaims.aal === 'aal2' && oClaims.amr?.some(a => a.method === 'mfa/webauthn') && mClaims.aal === 'aal2');
    const omAal2 = om.verify.body.access_token;
    const oNew = await callTo(OFFICIAL, 'POST', '/factors', { factor_type: 'webauthn', friendly_name: 'badcred' }, omAal2);
    const oNewCh = await callTo(OFFICIAL, 'POST', `/factors/${oNew.body.id}/challenge`, { webauthn: { rpId: 'localhost' } }, omAal2);
    const oBad = await callTo(OFFICIAL, 'POST', `/factors/${oNew.body.id}/verify`, { challenge_id: oNewCh.body.id, webauthn: { rpId: 'localhost', type: 'create', credential_response: {} } }, omAal2);
    const mNew = await call('POST', '/factors', { factor_type: 'webauthn', friendly_name: 'badcred' }, tok2);
    const mNewCh = await call('POST', `/factors/${mNew.body.id}/challenge`, { webauthn: { rpId: 'localhost' } }, tok2);
    const mBad = await call('POST', `/factors/${mNew.body.id}/verify`, { challenge_id: mNewCh.body.id, webauthn: { rpId: 'localhost', type: 'create', credential_response: {} } }, tok2);
    compare('MFA malformed credential_response', mBad, oBad, ['status', 'body.error_code', 'body.msg']);
  }
}
await stop();

// --- short challenge life ---------------------------------------------------
if (!await start({ ...PASSKEY_ENV, GOTRUE_WEBAUTHN_CHALLENGE_EXPIRY_DURATION: '1s' })) { check('server starts (expiry)', false, serverErr); process.exit(1); }
{
  const u = await signup(BASE, `exp${run}@example.com`);
  const a = new Authenticator();
  const opts = await call('POST', '/passkeys/registration/options', undefined, u.access_token);
  const mfa = await call('POST', '/factors', { factor_type: 'webauthn', friendly_name: 'exp' }, u.access_token);
  const mch = await call('POST', `/factors/${mfa.body.id}/challenge`, { webauthn: { rpId: 'localhost' } }, u.access_token);
  await sleep(1150);
  const expired = await call('POST', '/passkeys/registration/verify', { challenge_id: opts.body.challenge_id, credential: a.registrationResponse(opts.body.options.challenge) }, u.access_token);
  check('expired passkey challenge refused', expired.status === 400 && expired.body.error_code === 'webauthn_challenge_expired', JSON.stringify(expired.body));
  const ma = new Authenticator();
  const mexp = await call('POST', `/factors/${mfa.body.id}/verify`, { challenge_id: mch.body.id, webauthn: { rpId: 'localhost', type: 'create', credential_response: ma.registrationResponse(mch.body.webauthn.credential_options.publicKey.challenge) } }, u.access_token);
  check('expired MFA challenge refused', mexp.status === 422 && mexp.body.error_code === 'mfa_challenge_expired', JSON.stringify(mexp.body));
}
await stop();

console.log(`passkeys: ${passed} passed, ${failed} failed; official comparisons ${compared - mismatched}/${compared} matched`);
process.exit(failed ? 1 : 0);
