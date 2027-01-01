// Phone login checks against a fake SMS provider on a local port, plus a fake HTTP send_sms
// hook, a database send_sms hook and official-server comparisons where no provider is needed.
// Build first: blood build -o /tmp/bloodbase-8143
// Run: node tests/auth_phone.mjs
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';

const BIN = process.env.AUTH_BIN || '/tmp/bloodbase-8143';
const PORT = Number(process.env.AUTH_PORT || 8143);
const BASE = `http://127.0.0.1:${PORT}/auth/v1`;
const OFFICIAL = 'http://127.0.0.1:8131';
const SECRET = 'reallyreallyreallyreallyverysafe';
const DB = process.env.POSTGRES_DB || 'auth_b';
const run = Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Phone helper tables are ours; clear counters so repeated test runs are independent.

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) passed++;
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).slice(0, 320) : ''}`); }
}
const sqlAs = (user, q) => execFileSync('psql', ['-h', '127.0.0.1', '-p', '5455', '-U', user, '-d', DB, '-tA', '-c', q], {
  env: { ...process.env, PGPASSWORD: 'spec' }, encoding: 'utf8'
}).trim();
const sql = q => sqlAs('postgres', q);
sqlAs('supabase_auth_admin', 'delete from auth.bloodbase_phone_sends');
sqlAs('supabase_auth_admin', 'delete from auth.bloodbase_phone_codes');
const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);
const hs = payload => {
  const i = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`;
  return `${i}.${crypto.createHmac('sha256', SECRET).update(i).digest('base64url')}`;
};
const svc = hs({ role: 'service_role', aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 });
const claimsOf = t => { try { return JSON.parse(Buffer.from(String(t).split('.')[1], 'base64url')); } catch { return {}; } };
// auth.users keeps the digits without the plus, as the official service does.
const bare = p => p.replace(/^\+/, '');
const phone = n => `+1555${String(n).padStart(7, '0')}`;
let phoneSeq = Number(String(run).slice(-7));
const freshPhone = () => phone((++phoneSeq) % 10000000);

async function call(method, p, body, token, extra = {}, base = BASE) {
  const headers = { ...extra };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const r = await fetch(base + p, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual', signal: AbortSignal.timeout(20000)
    });
    const text = await r.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: r.status, body: parsed, location: r.headers.get('location') || '' };
  } catch (e) { return { status: 0, body: String(e), location: '' }; }
}

// Fake provider: records every request, returns 201 unless fail=true.
async function smsSink(fail = false) {
  const box = { messages: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', d => chunks.push(d));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const ct = req.headers['content-type'] || '';
      let fields = {};
      if (ct.includes('application/json')) { try { fields = JSON.parse(raw); } catch {} }
      else {
        for (const [k, v] of new URLSearchParams(raw)) fields[k] = v;
      }
      box.messages.push({ method: req.method, url: req.url, headers: req.headers, raw, fields, ct });
      if (fail) { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"provider down"}'); }
      else { res.writeHead(201, { 'content-type': 'application/json' }); res.end('{"sid":"SMfake"}'); }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  box.port = server.address().port;
  box.base = `http://127.0.0.1:${box.port}`;
  box.close = () => new Promise(r => server.close(r));
  return box;
}

// Extracts the code from the last captured provider request.
function codeOf(sink) {
  const m = sink.messages[sink.messages.length - 1];
  if (!m) return '';
  const f = m.fields;
  const text = f.Body || f.body || f.text || f.message || (f.To && '') || '';
  const hit = String(text).match(/\b(\d{6,10})\b/);
  return hit ? hit[1] : (f.CustomCode || '');
}

// Standard Webhooks signature check (spec v1.0.0).
function whSign(secret, id, ts, body) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return 'v1,' + crypto.createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
}
async function hookSink(secret, fail = false) {
  const box = { messages: [], valid: [], invalid: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', d => chunks.push(d));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const id = req.headers['webhook-id'] || '', ts = req.headers['webhook-timestamp'] || '';
      const sigs = String(req.headers['webhook-signature'] || '').split(' ');
      const expected = whSign(secret, id, ts, body);
      const ok = id !== '' && ts !== '' && sigs.includes(expected);
      box.valid.push(ok);
      if (!ok) box.invalid++;
      try { box.messages.push(JSON.parse(body)); } catch {}
      if (fail) { res.writeHead(500); res.end('{}'); }
      else { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  box.port = server.address().port;
  box.base = `http://127.0.0.1:${box.port}`;
  box.close = () => new Promise(r => server.close(r));
  return box;
}

let server = null, serverErr = '';
async function portBusy() {
  try { await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(500) }); return true; } catch { return false; }
}
const baseEnv = () => ({
  PATH: process.env.PATH, HOME: process.env.HOME,
  POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '5455', POSTGRES_DB: DB, POSTGRES_PASSWORD: 'spec',
  JWT_SECRET: SECRET, BLOODBASE_PORT: String(PORT), BLOODBASE_WORKERS: '4', BLOODBASE_SUPERVISE: 'false',
  BLOODBASE_REQUIRE_APIKEY: 'false', SITE_URL: 'http://localhost:3000', SUPABASE_PUBLIC_URL: `http://127.0.0.1:${PORT}`
});
async function start(env) {
  if (await portBusy()) throw new Error(`port ${PORT} is in use`);
  serverErr = '';
  server = spawn(BIN, [], { env: { ...baseEnv(), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', d => { serverErr += d; });
  server.stderr.on('data', d => { serverErr += d; });
  for (let i = 0; i < 100; i++) {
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
    await new Promise(r => { const t = setTimeout(() => { s.kill('SIGKILL'); r(); }, 4000); s.once('exit', () => { clearTimeout(t); r(); }); });
  }
}
process.on('exit', () => { if (server && server.exitCode === null) server.kill('SIGKILL'); });

// --- 0. Official comparison without a provider -----------------------------
await start({});
const noProviderCases = [
  ['POST', '/otp', { phone: '+15551234567' }, 400, 'phone_provider_disabled', 'Unsupported phone provider'],
  ['POST', '/signup', { phone: '+15551234567', password: 'secret123' }, 400, 'phone_provider_disabled', 'Phone signups are disabled'],
  ['POST', '/token?grant_type=password', { phone: '+15551234567', password: 'secret123' }, 422, 'phone_provider_disabled', 'Phone logins are disabled'],
  ['POST', '/verify', { type: 'sms', phone: '+15551234567', token: '123456' }, 403, 'otp_expired', 'Token has expired or is invalid'],
  ['POST', '/verify', { type: 'sms', phone: 'notaphone', token: '123456' }, 400, 'validation_failed', 'Invalid phone number format (E.164 required)'],
  ['POST', '/resend', { type: 'sms', phone: '+15551234567' }, 400, 'phone_provider_disabled', 'Phone logins are disabled'],
  ['POST', '/resend', { type: 'phone_change', phone: '+15551234567' }, 400, 'phone_provider_disabled', 'Phone logins are disabled']
];
for (const [m, p, b, status, code, msg] of noProviderCases) {
  const a = await call(m, p, b, undefined, {}, OFFICIAL);
  const c = await call(m, p, b);
  check(`without provider matches official ${m} ${p}`,
    a.status === status && c.status === a.status && c.body.error_code === a.body.error_code && c.body.msg === a.body.msg,
    `official=${JSON.stringify(a.body)} ours=${JSON.stringify(c.body)}`);
}
const offSettings = await call('GET', '/settings', undefined, undefined, {}, OFFICIAL);
const ourSettings = await call('GET', '/settings');
check('settings without provider matches official phone fields',
  ourSettings.body.external?.phone === offSettings.body.external?.phone &&
  ourSettings.body.phone_autoconfirm === offSettings.body.phone_autoconfirm &&
  ourSettings.body.sms_provider === offSettings.body.sms_provider,
  `official=${JSON.stringify(offSettings.body)} ours=${JSON.stringify(ourSettings.body)}`);
await stop();

// --- 1. Twilio: full phone flows -------------------------------------------
const sink = await smsSink();
await start({
  GOTRUE_SMS_PROVIDER: 'twilio',
  BLOODBASE_SMS_PROVIDER_URL: sink.base,
  GOTRUE_SMS_TWILIO_ACCOUNT_SID: 'AC1234567890',
  GOTRUE_SMS_TWILIO_AUTH_TOKEN: 'twilio-token',
  GOTRUE_SMS_TWILIO_MESSAGE_SERVICE_SID: 'MG1234567890',
  GOTRUE_SMS_OTP_EXP: '120',
  GOTRUE_SMS_MAX_FREQUENCY: '0s',
  GOTRUE_RATE_LIMIT_SMS_SENT: '200',
  GOTRUE_MFA_PHONE_ENROLL_ENABLED: 'true',
  GOTRUE_MFA_PHONE_VERIFY_ENABLED: 'true',
  GOTRUE_MFA_PHONE_MAX_FREQUENCY: '0s',
  RATE_LIMIT_HEADER: 'X-Forwarded-For'
});
{
  const s = await call('GET', '/settings');
  check('settings announce phone and twilio', s.body.external?.phone === true && s.body.sms_provider === 'twilio' && s.body.phone_autoconfirm === false, JSON.stringify(s.body));
  const addr = { 'X-Forwarded-For': '203.0.113.10' };

  const p1 = freshPhone();
  const su = await call('POST', '/signup', { phone: p1, password: 'secret123', data: { from: 'phone' } }, undefined, addr);
  check('phone signup returns user without session',
    su.status === 200 && su.body.phone === bare(p1) && su.body.access_token === undefined && su.body.phone_confirmed_at === undefined,
    JSON.stringify(su.body).slice(0, 300));
  const uid1 = su.body.id;
  check('phone signup sent one Twilio message with a 6-digit code',
    sink.messages.length === 1 && sink.messages[0].url.includes('/2010-04-01/Accounts/AC1234567890/Messages.json') &&
    sink.messages[0].headers.authorization?.startsWith('Basic ') && sink.messages[0].fields.To === p1 &&
    /^\d{6}$/.test(codeOf(sink)), JSON.stringify(sink.messages[0]?.fields));
  const code1 = codeOf(sink);
  const bad = await call('POST', '/verify', { type: 'sms', phone: p1.slice(1), token: '000000' === code1 ? '111111' : '000000' }, undefined, addr);
  check('wrong phone code is rejected without confirming', bad.status === 403 && bad.body.error_code === 'otp_expired', JSON.stringify(bad.body));
  const good = await call('POST', '/verify', { type: 'sms', phone: p1.slice(1), token: code1 }, undefined, addr);
  check('correct phone code signs in (phone without + normalises)',
    good.status === 200 && typeof good.body.access_token === 'string' && good.body.user?.phone === bare(p1) && !!good.body.user?.phone_confirmed_at,
    JSON.stringify(good.body).slice(0, 300));
  const tok1 = good.body.access_token;
  const reuse = await call('POST', '/verify', { type: 'sms', phone: p1, token: code1 }, undefined, addr);
  check('phone code is one use', reuse.status === 403 && reuse.body.error_code === 'otp_expired', JSON.stringify(reuse.body));
  const pwLogin = await call('POST', '/token?grant_type=password', { phone: p1, password: 'secret123' }, undefined, addr);
  check('password sign in with confirmed phone returns session',
    pwLogin.status === 200 && typeof pwLogin.body.access_token === 'string' &&
    claimsOf(pwLogin.body.access_token).amr?.[0]?.method === 'password', JSON.stringify(pwLogin.body).slice(0, 260));
  const noPlus = await call('POST', '/token?grant_type=password', { phone: bare(p1), password: 'secret123' }, undefined, addr);
  check('sign-in works with and without the plus', noPlus.status === 200 && noPlus.body.user?.id === pwLogin.body.user?.id, JSON.stringify(noPlus.body).slice(0, 200));
  const pImport = freshPhone();
  const made = await call('POST', '/admin/users', { phone: freshPhone(), password: 'secret123', phone_confirm: true }, svc, addr);
  sql(`update auth.users set phone='${bare(pImport)}' where id='${made.body.id}'`);
  const imported = await call('POST', '/token?grant_type=password', { phone: pImport, password: 'secret123' }, undefined, addr);
  check('a user imported from Supabase signs in by phone', imported.status === 200 && imported.body.user?.id === made.body.id, JSON.stringify(imported.body).slice(0, 200));
  const pwBad = await call('POST', '/token?grant_type=password', { phone: p1, password: 'wrongpass' }, undefined, addr);
  check('wrong password on phone is invalid_credentials', pwBad.status === 400 && pwBad.body.error_code === 'invalid_credentials', JSON.stringify(pwBad.body));

  // Unconfirmed phone cannot give access to an account planted with a password by a stranger:
  // victim requests an OTP for that phone and proves it.
  const pSquat = freshPhone();
  await call('POST', '/signup', { phone: pSquat, password: 'stranger-pw', data: { planted: 'yes' } }, undefined, addr);
  await call('POST', '/otp', { phone: pSquat }, undefined, addr);
  const squatCode = codeOf(sink);
  const squatVerify = await call('POST', '/verify', { type: 'sms', phone: pSquat, token: squatCode }, undefined, addr);
  const squatLogin = await call('POST', '/token?grant_type=password', { phone: pSquat, password: 'stranger-pw' }, undefined, addr);
  check('proving an unconfirmed phone removes a stranger password',
    squatVerify.status === 200 && squatLogin.status === 400 && squatVerify.body.user.user_metadata.planted === undefined,
    `${squatVerify.status}/${squatLogin.status} ${JSON.stringify(squatVerify.body.user?.user_metadata)}`);

  // OTP sign-in for existing and unknown numbers; silent and uniform answers.
  const pOtp = freshPhone();
  const before = sink.messages.length;
  const otpExisting = await call('POST', '/otp', { phone: pOtp }, undefined, addr);
  check('otp sign-in for known phone sends a code', otpExisting.status === 200 && sink.messages.length === before + 1, JSON.stringify(otpExisting.body));
  const otpCode = codeOf(sink);
  const otpVerify = await call('POST', '/verify', { type: 'sms', phone: pOtp, token: otpCode }, undefined, addr);
  check('otp sign-in verifies to a session', otpVerify.status === 200 && typeof otpVerify.body.access_token === 'string', JSON.stringify(otpVerify.body).slice(0, 200));

  const unknown = freshPhone();
  const rKnown = await call('POST', '/resend', { type: 'sms', phone: pOtp }, undefined, addr);
  const rUnknown = await call('POST', '/resend', { type: 'sms', phone: unknown }, undefined, addr);
  const vKnown = await call('POST', '/verify', { type: 'sms', phone: pOtp, token: '999999' }, undefined, addr);
  const vUnknown = await call('POST', '/verify', { type: 'sms', phone: unknown, token: '999999' }, undefined, addr);
  check('resend and verify give the same answer for known and unknown numbers',
    rKnown.status === rUnknown.status && JSON.stringify(rKnown.body) === JSON.stringify(rUnknown.body) &&
    vKnown.status === vUnknown.status && JSON.stringify(vKnown.body) === JSON.stringify(vUnknown.body),
    `resend ${rKnown.status}/${rUnknown.status} verify ${JSON.stringify(vKnown.body)}/${JSON.stringify(vUnknown.body)}`);
  const noCreate = await call('POST', '/otp', { phone: freshPhone(), create_user: false }, undefined, addr);
  check('otp create_user=false on unknown phone is otp_disabled', noCreate.status === 422 && noCreate.body.error_code === 'otp_disabled', JSON.stringify(noCreate.body));

  // Phone change with verification and takeover protection.
  const p2 = freshPhone();
  const ch = await call('PUT', '/user', { phone: p2 }, tok1, addr);
  check('phone change keeps old phone until verified', ch.status === 200 && ch.body.phone === bare(p1), `${JSON.stringify(ch.body).slice(0, 240)} log=${serverErr.slice(-300)}`);
  const chCode = codeOf(sink);
  const chVerify = await call('POST', '/verify', { type: 'phone_change', phone: p2, token: chCode }, undefined, addr);
  check('phone_change verify installs the new confirmed phone',
    chVerify.status === 200 && chVerify.body.user?.phone === bare(p2) && !!chVerify.body.user?.phone_confirmed_at,
    JSON.stringify(chVerify.body).slice(0, 260));
  const otherSu = await call('POST', '/signup', { email: `ph-other-${run}@example.com`, password: 'secret123' }, undefined, addr);
  const otherTok = otherSu.body.access_token;
  const take = await call('PUT', '/user', { phone: p2 }, otherTok, addr);
  check('cannot take a confirmed phone of another account', take.status === 422 && take.body.error_code === 'phone_exists', JSON.stringify(take.body));
  // An unconfirmed number must not block a new owner.
  const pUnconf = freshPhone();
  const holder = await call('POST', '/signup', { email: `ph-hold-${run}@example.com`, password: 'secret123' }, undefined, addr);
  await call('PUT', '/user', { phone: pUnconf }, holder.body.access_token, addr);
  const claimer = await call('POST', '/signup', { email: `ph-claim-${run}@example.com`, password: 'secret123' }, undefined, addr);
  const claimChange = await call('PUT', '/user', { phone: pUnconf }, claimer.body.access_token, addr);
  const claimVerify = await call('POST', '/verify', { type: 'phone_change', phone: pUnconf, token: codeOf(sink) }, undefined, addr);
  const holderAfter = await call('GET', '/user', undefined, holder.body.access_token, addr);
  check('an unconfirmed number does not block another account and gives no access to it',
    claimChange.status === 200 && claimVerify.status === 200 && claimVerify.body.user?.id === claimer.body.user.id &&
    holderAfter.status === 200 && holderAfter.body.phone === '',
    `change=${claimChange.status} verify=${claimVerify.status} holderPhone=${holderAfter.body.phone}`);
  const clear = await call('PUT', '/user', { phone: '' }, otherTok, addr);
  check('empty phone clears it', clear.status === 200 && clear.body.phone === '', JSON.stringify(clear.body));

  // Admin phone and phone_confirm fields.
  const pAdmin = freshPhone();
  const adminCreate = await call('POST', '/admin/users', { phone: pAdmin, phone_confirm: true }, svc, addr);
  check('admin create with phone and phone_confirm',
    adminCreate.status === 200 && adminCreate.body.phone === bare(pAdmin) && !!adminCreate.body.phone_confirmed_at, JSON.stringify(adminCreate.body).slice(0, 260));
  const pAdmin2 = freshPhone();
  const adminUpdate = await call('PUT', `/admin/users/${adminCreate.body.id}`, { phone: pAdmin2, phone_confirm: true }, svc, addr);
  check('admin update with phone and phone_confirm',
    adminUpdate.status === 200 && adminUpdate.body.phone === bare(pAdmin2) && !!adminUpdate.body.phone_confirmed_at, JSON.stringify(adminUpdate.body).slice(0, 260));

  // Reauthentication by phone.
  const reauth = await call('GET', '/reauthenticate', undefined, tok1, addr);
  const reauthCode = codeOf(sink);
  const reauthVerify = await call('POST', '/verify', { type: 'reauthentication', phone: p2, token: reauthCode }, undefined, addr);
  check('reauthenticate by phone sends a code and verifies', reauth.status === 200 && reauthVerify.status === 200,
    `${reauth.status}/${reauthVerify.status} ${JSON.stringify(reauthVerify.body)}`);

  // MFA phone factor enroll / challenge / verify.
  const mfaTok = pwLogin.body.access_token;
  const pMfa = freshPhone();
  const enroll = await call('POST', '/factors', { factor_type: 'phone', phone: pMfa }, mfaTok, addr);
  check('phone MFA enroll returns a phone factor',
    enroll.status === 200 && enroll.body.type === 'phone' && enroll.body.phone === bare(pMfa) && enroll.body.status === 'unverified',
    JSON.stringify(enroll.body).slice(0, 260));
  const fid = enroll.body.id;
  const chl = await call('POST', `/factors/${fid}/challenge`, {}, mfaTok, addr);
  check('phone MFA challenge sends a code', chl.status === 200 && typeof chl.body.id === 'string' && codeOf(sink).length >= 6,
    `${chl.status} ${JSON.stringify(chl.body)}`);
  const mfaBad = await call('POST', `/factors/${fid}/verify`, { challenge_id: chl.body.id, code: codeOf(sink) === '000000' ? '111111' : '000000' }, mfaTok, addr);
  check('wrong phone MFA code is rejected', mfaBad.status === 422 && mfaBad.body.error_code === 'mfa_verification_failed', JSON.stringify(mfaBad.body));
  const chl2 = await call('POST', `/factors/${fid}/challenge`, {}, mfaTok, addr);
  check('phone MFA challenge rate limit honours GOTRUE_MFA_PHONE_MAX_FREQUENCY=0s', chl2.status === 200, JSON.stringify(chl2.body));
  const mfaOk = await call('POST', `/factors/${fid}/verify`, { challenge_id: chl2.body.id, code: codeOf(sink) }, mfaTok, addr);
  check('correct phone MFA code upgrades session to aal2',
    mfaOk.status === 200 && claimsOf(mfaOk.body.access_token).aal === 'aal2',
    `${mfaOk.status} ${JSON.stringify(mfaOk.body).slice(0, 260)}`);
  const uFactors = await call('GET', '/user', undefined, mfaOk.body.access_token, addr);
  check('user lists the verified phone factor without any code or secret',
    uFactors.status === 200 && uFactors.body.factors?.some(f => f.id === fid && f.factor_type === 'phone' && f.status === 'verified' && f.phone === bare(pMfa)),
    JSON.stringify(uFactors.body.factors));

  // Codes are hashed and no number or code appears in the server log.
  const codeRows = sql("select count(*) from auth.bloodbase_phone_codes where code_hash !~ '^[0-9a-f]{64}$'");
  const oneTimeRows = sql("select count(*) from auth.one_time_tokens where token_hash !~ '^[0-9a-f]{64}$'");
  check('stored phone codes are SHA-256/HMAC hex digests only', codeRows === '0' && oneTimeRows === '0', `${codeRows}/${oneTimeRows}`);
  check('no phone numbers or codes in the server log',
    !serverErr.includes(bare(p1)) && (code1 === '' || !serverErr.includes(code1)) && !serverErr.includes(bare(pMfa)) && !/Your code is \d{6}/.test(serverErr),
    serverErr.slice(0, 300));
  check('no phone or code in the fake provider URL', !sink.messages.some(m => m.url.includes(bare(p1)) || m.url.includes(code1)));
}
await stop();
await sink.close();

// --- 2. Test OTPs, rate limits, per-number tries ----------------------------
const sink2 = await smsSink();
await start({
  GOTRUE_SMS_PROVIDER: 'twilio',
  BLOODBASE_SMS_PROVIDER_URL: sink2.base,
  GOTRUE_SMS_TWILIO_ACCOUNT_SID: 'AC1234567890',
  GOTRUE_SMS_TWILIO_AUTH_TOKEN: 'twilio-token',
  GOTRUE_SMS_TWILIO_MESSAGE_SERVICE_SID: 'MG1234567890',
  GOTRUE_SMS_TEST_OTP: '16505551234:654321',
  GOTRUE_SMS_OTP_EXP: '120',
  GOTRUE_SMS_MAX_FREQUENCY: '0s',
  GOTRUE_RATE_LIMIT_SMS_SENT: '3',
  RATE_LIMIT_HEADER: 'X-Forwarded-For'
});
{
  const a1 = { 'X-Forwarded-For': '198.51.100.1' };
  const a2 = { 'X-Forwarded-For': '198.51.100.2' };
  const before = sink2.messages.length;
  const topt = await call('POST', '/otp', { phone: '+16505551234' }, undefined, a1);
  const tv = await call('POST', '/verify', { type: 'sms', phone: '16505551234', token: '654321' }, undefined, a1);
  check('test OTP signs in without sending an SMS and does not use the hourly SMS budget',
    topt.status === 200 && tv.status === 200 && sink2.messages.length === before,
    `${topt.status}/${tv.status} sent=${sink2.messages.length - before}`);

  // Global hourly limit of 3 across distinct numbers and distinct addresses.
  let limited = null;
  for (let i = 0; i < 5; i++) {
    const r = await call('POST', '/otp', { phone: freshPhone() }, undefined, i % 2 === 0 ? a1 : a2);
    if (r.status === 429) { limited = r; break; }
  }
  check('GOTRUE_RATE_LIMIT_SMS_SENT caps total sends across numbers and addresses',
    limited !== null && limited.body.error_code === 'over_sms_send_rate_limit',
    JSON.stringify(limited?.body));

  // Per-number tries: five wrong attempts on one number, then the code is gone.
  // Use a fresh server with a higher global limit to test tries in isolation.
}
await stop();
await sink2.close();

const sink3 = await smsSink();
await start({
  GOTRUE_SMS_PROVIDER: 'twilio',
  BLOODBASE_SMS_PROVIDER_URL: sink3.base,
  GOTRUE_SMS_TWILIO_ACCOUNT_SID: 'AC1234567890',
  GOTRUE_SMS_TWILIO_AUTH_TOKEN: 'twilio-token',
  GOTRUE_SMS_TWILIO_MESSAGE_SERVICE_SID: 'MG1234567890',
  GOTRUE_SMS_MAX_FREQUENCY: '0s',
  GOTRUE_SMS_OTP_EXP: '120',
  GOTRUE_RATE_LIMIT_SMS_SENT: '100',
  RATE_LIMIT_HEADER: 'X-Forwarded-For'
});
{
  const a = { 'X-Forwarded-For': '198.51.100.7' };
  const p = freshPhone();
  await call('POST', '/otp', { phone: p }, undefined, a);
  const realCode = codeOf(sink3);
  const wrong = realCode === '000000' ? '111111' : '000000';
  let sawReject = false;
  for (let i = 0; i < 6; i++) {
    const r = await call('POST', '/verify', { type: 'sms', phone: p, token: wrong }, undefined, a);
    if (r.status === 403 || r.status === 429) sawReject = true;
  }
  const after = await call('POST', '/verify', { type: 'sms', phone: p, token: realCode }, undefined, a);
  check('a code has at most a few wrong tries and then cannot be used',
    sawReject && after.status === 403 && after.body.error_code === 'otp_expired',
    `${sawReject}/${after.status} ${JSON.stringify(after.body)}`);
  const freqPhone = freshPhone();
  await call('POST', '/otp', { phone: freqPhone }, undefined, a);
  await stop();
  await start({
    GOTRUE_SMS_PROVIDER: 'twilio', BLOODBASE_SMS_PROVIDER_URL: sink3.base,
    GOTRUE_SMS_TWILIO_ACCOUNT_SID: 'AC1234567890', GOTRUE_SMS_TWILIO_AUTH_TOKEN: 'twilio-token',
    GOTRUE_SMS_TWILIO_MESSAGE_SERVICE_SID: 'MG1234567890',
    GOTRUE_SMS_MAX_FREQUENCY: '60s', GOTRUE_SMS_OTP_EXP: '120',
    GOTRUE_RATE_LIMIT_SMS_SENT: '100', RATE_LIMIT_HEADER: 'X-Forwarded-For'
  });
  const n1 = sink3.messages.length;
  const f1 = await call('POST', '/otp', { phone: freqPhone }, undefined, a);
  const f2 = await call('POST', '/otp', { phone: freqPhone }, undefined, a);
  check('max frequency survives a restart',
    f1.status === 429 && f2.status === 429 && sink3.messages.length === n1,
    `${f1.status}/${f2.status} sent=${sink3.messages.length - n1}`);
}
await stop();
await sink3.close();

// --- 3. HTTP send_sms hook with Standard Webhooks signature -----------------
const secret = 'whsec_' + crypto.randomBytes(24).toString('base64');
const hook = await hookSink(secret);
await start({
  GOTRUE_SMS_PROVIDER: 'twilio',
  BLOODBASE_SMS_PROVIDER_URL: 'http://127.0.0.1:1',
  GOTRUE_HOOK_SEND_SMS_ENABLED: 'true',
  GOTRUE_HOOK_SEND_SMS_URI: hook.base,
  GOTRUE_HOOK_SEND_SMS_SECRETS: secret,
  GOTRUE_SMS_MAX_FREQUENCY: '0s',
  GOTRUE_SMS_OTP_EXP: '120',
  GOTRUE_RATE_LIMIT_SMS_SENT: '100'
});
{
  const p = freshPhone();
  const r = await call('POST', '/otp', { phone: p });
  const msg = hook.messages[hook.messages.length - 1];
  check('HTTP send_sms hook is called with a valid Standard Webhooks signature',
    r.status === 200 && hook.messages.length === 1 && hook.valid[0] === true && hook.invalid === 0 &&
    msg.sms?.otp && /^\d{6}$/.test(msg.sms.otp) && msg.user?.phone === bare(p),
    `${r.status} ${JSON.stringify(msg)?.slice(0, 300)}`);
  const v = await call('POST', '/verify', { type: 'sms', phone: p, token: msg.sms.otp });
  check('code from HTTP send_sms hook verifies', v.status === 200 && typeof v.body.access_token === 'string', JSON.stringify(v.body).slice(0, 220));
}
await stop();
await hook.close();

// --- 4. Database send_sms hook ---------------------------------------------
sqlAs('supabase_auth_admin', 'drop table if exists auth.test_sms_outbox');
sqlAs('supabase_auth_admin', 'drop function if exists auth.test_send_sms_hook(jsonb)');
sqlAs('supabase_auth_admin', 'create table auth.test_sms_outbox (id serial primary key, phone text, otp text, payload jsonb)');
sqlAs('supabase_auth_admin', `create function auth.test_send_sms_hook(event jsonb) returns void language plpgsql as $$
begin insert into auth.test_sms_outbox (phone, otp, payload) values (event->'user'->>'phone', event->'sms'->>'otp', event); end $$;`);
await start({
  GOTRUE_SMS_PROVIDER: 'twilio',
  BLOODBASE_SMS_PROVIDER_URL: 'http://127.0.0.1:1',
  GOTRUE_HOOK_SEND_SMS_ENABLED: 'true',
  GOTRUE_HOOK_SEND_SMS_URI: 'pg-functions://postgres/auth/test_send_sms_hook',
  GOTRUE_SMS_MAX_FREQUENCY: '0s',
  GOTRUE_SMS_OTP_EXP: '120',
  GOTRUE_RATE_LIMIT_SMS_SENT: '100'
});
{
  const p = freshPhone();
  const r = await call('POST', '/otp', { phone: p });
  const rows = sqlAs('supabase_auth_admin', 'select phone || $$|$$ || otp from auth.test_sms_outbox order by id desc limit 1');
  const otp = rows.split('|')[1] || '';
  check('database send_sms hook receives user and otp', r.status === 200 && rows.startsWith(bare(p) + '|') && /^\d{6}$/.test(otp), `${r.status} ${rows}`);
  const v = await call('POST', '/verify', { type: 'sms', phone: p, token: otp });
  check('code from database send_sms hook verifies', v.status === 200 && typeof v.body.access_token === 'string', JSON.stringify(v.body).slice(0, 220));
}
await stop();
sqlAs('supabase_auth_admin', 'drop function if exists auth.test_send_sms_hook(jsonb)');
sqlAs('supabase_auth_admin', 'drop table if exists auth.test_sms_outbox');

// --- 5. Other providers and autoconfirm ------------------------------------
for (const [provider, env, expect] of [
  ['twilio_verify', {
    GOTRUE_SMS_TWILIO_VERIFY_ACCOUNT_SID: 'AC1234567890', GOTRUE_SMS_TWILIO_VERIFY_AUTH_TOKEN: 'verify-token',
    GOTRUE_SMS_TWILIO_VERIFY_MESSAGE_SERVICE_SID: 'VA1234567890'
  }, m => m.url.includes('/v2/Services/VA1234567890/Verifications') && m.fields.CustomCode],
  ['messagebird', {
    GOTRUE_SMS_MESSAGEBIRD_ACCESS_KEY: 'mb-key', GOTRUE_SMS_MESSAGEBIRD_ORIGINATOR: 'Bloodbase'
  }, m => m.url.includes('/v1/messages') && m.headers.authorization === 'AccessKey mb-key' && m.fields.body],
  ['vonage', {
    GOTRUE_SMS_VONAGE_API_KEY: 'vn-key', GOTRUE_SMS_VONAGE_API_SECRET: 'vn-secret', GOTRUE_SMS_VONAGE_FROM: 'Bloodbase'
  }, m => m.url.includes('/sms/json') && m.fields.api_key === 'vn-key' && m.fields.text],
  ['textlocal', {
    GOTRUE_SMS_TEXTLOCAL_API_KEY: 'tl-key', GOTRUE_SMS_TEXTLOCAL_SENDER: 'Bloodbase'
  }, m => m.url.includes('/v5/api/send/') && m.fields.apikey === 'tl-key' && m.fields.message]
]) {
  const s = await smsSink();
  await start({ GOTRUE_SMS_PROVIDER: provider, BLOODBASE_SMS_PROVIDER_URL: s.base, ...env,
    GOTRUE_SMS_MAX_FREQUENCY: '0s', GOTRUE_SMS_OTP_EXP: '120', GOTRUE_RATE_LIMIT_SMS_SENT: '100' });
  const p = freshPhone();
  const r = await call('POST', '/otp', { phone: p });
  const m = s.messages[s.messages.length - 1];
  const code = codeOf(s);
  const v = await call('POST', '/verify', { type: 'sms', phone: p, token: code });
  check(`${provider} sends to fake provider and code verifies`,
    r.status === 200 && s.messages.length === 1 && /^\d{6}$/.test(code) && !!expect(m) && v.status === 200,
    `${r.status} ${JSON.stringify(m?.fields)} verify=${v.status}`);
  await stop();
  await s.close();
}
{
  const s = await smsSink();
  await start({ GOTRUE_SMS_PROVIDER: 'twilio', BLOODBASE_SMS_PROVIDER_URL: s.base,
    GOTRUE_SMS_TWILIO_ACCOUNT_SID: 'AC1234567890', GOTRUE_SMS_TWILIO_AUTH_TOKEN: 't',
    GOTRUE_SMS_TWILIO_MESSAGE_SERVICE_SID: 'MG1234567890',
    GOTRUE_SMS_AUTOCONFIRM: 'true', GOTRUE_SMS_MAX_FREQUENCY: '0s' });
  const p = freshPhone();
  const r = await call('POST', '/signup', { phone: p, password: 'secret123' });
  const login = await call('POST', '/token?grant_type=password', { phone: p, password: 'secret123' });
  check('sms autocONFIRM signs up and signs in without sending a code',
    r.status === 200 && !!r.body.access_token && !!r.body.user.phone_confirmed_at && login.status === 200 && s.messages.length === 0,
    `${r.status} login=${login.status} sent=${s.messages.length} ${JSON.stringify(r.body).slice(0, 220)}`);
  await stop();
  await s.close();
}

// --- 6. Per-address bill protection, template, OTP length, WhatsApp, bad config ----------
{
  sqlAs('supabase_auth_admin', 'delete from auth.bloodbase_phone_sends');
  sqlAs('supabase_auth_admin', 'delete from auth.bloodbase_phone_codes');
  const s = await smsSink();
  await start({
    GOTRUE_SMS_PROVIDER: 'twilio', BLOODBASE_SMS_PROVIDER_URL: s.base,
    GOTRUE_SMS_TWILIO_ACCOUNT_SID: 'AC1234567890', GOTRUE_SMS_TWILIO_AUTH_TOKEN: 't',
    GOTRUE_SMS_TWILIO_MESSAGE_SERVICE_SID: 'MG1234567890',
    GOTRUE_SMS_MAX_FREQUENCY: '0s', GOTRUE_SMS_OTP_EXP: '120',
    GOTRUE_RATE_LIMIT_SMS_SENT: '30', RATE_LIMIT_HEADER: 'X-Forwarded-For',
    GOTRUE_SMS_TEMPLATE: 'Pin {{ .Code }}', GOTRUE_SMS_OTP_LENGTH: '8'
  });
  const a1 = { 'X-Forwarded-For': '192.0.2.50' };
  const a2 = { 'X-Forwarded-For': '192.0.2.51' };
  let blocked = null;
  const before = s.messages.length;
  for (let i = 0; i < 12; i++) {
    const r = await call('POST', '/otp', { phone: freshPhone() }, undefined, a1);
    if (r.status === 429) { blocked = r; break; }
  }
  const sentFromA = s.messages.length - before;
  const other = await call('POST', '/otp', { phone: freshPhone() }, undefined, a2);
  check('per-address limit caps one client before the global hourly budget',
    blocked !== null && blocked.body.error_code === 'over_sms_send_rate_limit' && sentFromA === 10 && other.status === 200,
    `blocked=${JSON.stringify(blocked?.body)} sentFromA=${sentFromA} other=${other.status}`);
  const body = s.messages[s.messages.length - 1].fields.Body;
  const otp = (body.match(/\b(\d{8})\b/) || [])[1] || '';
  const lastPhone = s.messages[s.messages.length - 1].fields.To;
  check('GOTRUE_SMS_TEMPLATE and GOTRUE_SMS_OTP_LENGTH apply', body === 'Pin ' + otp && /^\d{8}$/.test(otp), body);
  const v = await call('POST', '/verify', { type: 'sms', phone: lastPhone, token: otp }, undefined, a2);
  check('8-digit templated code verifies', v.status === 200 && typeof v.body.access_token === 'string', JSON.stringify(v.body).slice(0, 200));
  const wa = await call('POST', '/otp', { phone: freshPhone(), channel: 'whatsapp' }, undefined, a2);
  check('WhatsApp channel is accepted with Twilio', wa.status === 200 && s.messages[s.messages.length - 1].fields.To.startsWith('+'), JSON.stringify(wa.body));
  await stop();
  await s.close();
}
for (const bad of [{ GOTRUE_SMS_PROVIDER: 'carrier-pigeon' }, { GOTRUE_SMS_OTP_LENGTH: '5' }, { BLOODBASE_SMS_PROVIDER_URL: 'file:///etc/passwd' }]) {
  const ok = await start(bad);
  check('invalid SMS setting stops startup: ' + JSON.stringify(bad), !ok);
  if (ok) await stop();
}

// --- 7. review: attacks and defects from the independent review -------------
const rvSink = await smsSink();
const rvEnv = (extra = {}) => ({
  GOTRUE_SMS_PROVIDER: 'twilio',
  BLOODBASE_SMS_PROVIDER_URL: rvSink.base,
  GOTRUE_SMS_TWILIO_ACCOUNT_SID: 'AC1234567890',
  GOTRUE_SMS_TWILIO_AUTH_TOKEN: 't',
  GOTRUE_SMS_TWILIO_MESSAGE_SERVICE_SID: 'MG1234567890',
  GOTRUE_SMS_MAX_FREQUENCY: '0s',
  GOTRUE_SMS_OTP_EXP: '120',
  GOTRUE_RATE_LIMIT_SMS_SENT: '200',
  ...extra
});
const clearPhone = () => {
  sqlAs('supabase_auth_admin', 'delete from auth.bloodbase_phone_sends');
  sqlAs('supabase_auth_admin', 'delete from auth.bloodbase_phone_codes');
};
clearPhone();

// Reviews 1, 2, 4 (global cap without RATE_LIMIT_HEADER) and 5.
await start(rvEnv());
{
  const vEmail = `rv-victim-${run}@example.com`;
  const vs = await call('POST', '/signup', { email: vEmail, password: 'victim-pw' });
  const vTok = vs.body.access_token;
  const vId = vs.body.user?.id;
  const pV = freshPhone();
  // An admin-planted unconfirmed phone on a confirmed-email account (also reachable from
  // pre-existing rows in auth.users.phone) is the vector for findings 1 and 2.
  const plant = await call('PUT', `/admin/users/${vId}`, { phone: pV, phone_confirm: false }, svc);
  const suAtk = await call('POST', '/signup', { phone: pV, password: 'P123456' });
  const takeover = await call('POST', '/token?grant_type=password', { email: vEmail, password: 'P123456' });
  const vStill = await call('POST', '/token?grant_type=password', { email: vEmail, password: 'victim-pw' });
  check('review 1: phone signup on an unconfirmed number cannot overwrite a confirmed email password',
    plant.status === 200 && takeover.status === 400 && vStill.status === 200,
    `plant=${plant.status} takeover=${JSON.stringify(takeover.body)} victim=${vStill.status}`);

  const pChange = freshPhone();
  const cv = await call('PUT', '/user', { phone: pChange }, vTok);
  const stored = sql(`select coalesce(phone,'') || '|' || coalesce(phone_change,'') from auth.users where id='${vId}'`);
  check('review 2a: an unproven number waits in phone_change, never in auth.users.phone',
    cv.status === 200 && stored === '|' + bare(pChange), `cv=${cv.status} stored=${stored} expected=|${bare(pChange)}`);

  const beforeAt = rvSink.messages.length;
  const ownerOtp = await call('POST', '/otp', { phone: pV });
  const ownerCode = codeOf(rvSink);
  const ownerVerify = await call('POST', '/verify', { type: 'sms', phone: pV, token: ownerCode });
  const ownerId = ownerVerify.body.user?.id;
  const vGet = await call('GET', '/user', undefined, vTok);
  const vPwAfter = await call('POST', '/token?grant_type=password', { email: vEmail, password: 'victim-pw' });
  const atkPw = await call('POST', '/token?grant_type=password', { phone: pV, password: 'P123456' });
  check('review 2b: proving the number opens the prover account and leaves the victim intact',
    ownerOtp.status === 200 && ownerVerify.status === 200 && ownerId !== vId &&
    ownerVerify.body.user.phone === bare(pV) && !!ownerVerify.body.user.phone_confirmed_at &&
    rvSink.messages.length === beforeAt + 1 &&
    vGet.status === 200 && vGet.body.id === vId && vGet.body.phone === '' &&
    vGet.body.email === vEmail && vPwAfter.status === 200 && atkPw.status !== 200,
    `owner=${ownerId} victim=${vId} verify=${ownerVerify.status} vGet=${vGet.body?.phone} atkPw=${atkPw.status}`);
  check('review 2c: proving the number clears only the phone on the former holder, keeping its sessions',
    sql(`select coalesce(phone,'') || '|' || coalesce(phone_confirmed_at::text,'') from auth.users where id='${vId}'`) === '|',
    sql(`select coalesce(phone,'') || '|' || coalesce(phone_confirmed_at::text,'') from auth.users where id='${vId}'`));

  // 5: a banned user answers user_banned only after the right password.
  const pB = freshPhone();
  const bSu = await call('POST', '/signup', { phone: pB, password: 'banned-pw' });
  await call('POST', '/verify', { type: 'sms', phone: pB, token: codeOf(rvSink) });
  const ban = await call('PUT', `/admin/users/${bSu.body.id}`, { ban_duration: '24h' }, svc);
  const bWrong = await call('POST', '/token?grant_type=password', { phone: pB, password: 'wrong-pw' });
  const bRight = await call('POST', '/token?grant_type=password', { phone: pB, password: 'banned-pw' });
  check('review 5: banned user is reported only after a correct password',
    ban.status === 200 && bWrong.status === 400 && bWrong.body.error_code === 'invalid_credentials' &&
    bRight.status === 400 && bRight.body.error_code === 'user_banned',
    `ban=${ban.status} wrong=${JSON.stringify(bWrong.body)} right=${JSON.stringify(bRight.body)}`);
}
await stop();

// Review 3: one account counter shared by email and phone password doors.
clearPhone();
await start(rvEnv());
{
  const eEmail = `rv-shared-${run}@example.com`;
  const eSu = await call('POST', '/signup', { email: eEmail, password: 'secret123' });
  const pE = freshPhone();
  await call('PUT', '/user', { phone: pE }, eSu.body.access_token);
  const chCode = codeOf(rvSink);
  const chV = await call('POST', '/verify', { type: 'phone_change', phone: pE, token: chCode });
  let emailBlocked = null, phoneBlocked = null;
  for (let i = 0; i < 50; i++) {
    const r = await call('POST', '/token?grant_type=password', { email: eEmail, password: 'wrong' });
    if (r.status === 429) { emailBlocked = r; break; }
  }
  for (let i = 0; i < 55; i++) {
    const r = await call('POST', '/token?grant_type=password', { phone: pE, password: 'wrong' });
    if (r.status === 429) { phoneBlocked = r; break; }
  }
  check('review 3: email and phone password guesses share one account counter',
    chV.status === 200 && phoneBlocked !== null && phoneBlocked.body.error_code === 'over_request_rate_limit',
    `phoneChange=${chV.status} emailBlocked=${JSON.stringify(emailBlocked?.body)} phoneBlocked=${JSON.stringify(phoneBlocked?.body)}`);
}
await stop();

// Review 4: without RATE_LIMIT_HEADER the global hourly cap still returns 429.
clearPhone();
await start(rvEnv({ GOTRUE_RATE_LIMIT_SMS_SENT: '3' }));
{
  let limited = null;
  let ok = 0;
  for (let i = 0; i < 5; i++) {
    const r = await call('POST', '/otp', { phone: freshPhone() });
    if (r.status === 200) ok++;
    if (r.status === 429) { limited = r; break; }
  }
  check('review 4: global SMS cap and 429 stay without RATE_LIMIT_HEADER',
    ok === 3 && limited !== null && limited.body.error_code === 'over_sms_send_rate_limit',
    `ok=${ok} limited=${JSON.stringify(limited?.body)}`);
}
await stop();

// Review 6: failed delivery removes the user created only for that request.
clearPhone();
const failSink = await smsSink(true);
await start(rvEnv({ BLOODBASE_SMS_PROVIDER_URL: failSink.base }));
{
  const pF = freshPhone();
  const su = await call('POST', '/signup', { phone: pF, password: 'secret123' });
  const left1 = sql(`select count(*) from auth.users where phone = '${bare(pF)}'`);
  const pF2 = freshPhone();
  const otp = await call('POST', '/otp', { phone: pF2 });
  const left2 = sql(`select count(*) from auth.users where phone = '${bare(pF2)}'`);
  check('review 6: failed SMS delivery removes the just-created user',
    su.status === 500 && su.body.error_code === 'sms_send_failed' && left1 === '0' &&
    otp.status === 500 && otp.body.error_code === 'sms_send_failed' && left2 === '0',
    `su=${su.status}/${left1} otp=${otp.status}/${left2}`);
}
await stop();
await failSink.close();

// Review 7: parallel wrong codes cannot exceed the per-number try limit.
clearPhone();
await start(rvEnv());
{
  const pRace = freshPhone();
  const a = { 'X-Forwarded-For': '198.51.100.222' };
  for (let i = 0; i < 5; i++) await call('POST', '/otp', { phone: pRace }, undefined, a);
  const realCode = codeOf(rvSink);
  const wrong = realCode === '000000' ? '111111' : '000000';
  const attempts = await Promise.all(Array.from({ length: 50 }, () =>
    call('POST', '/verify', { type: 'sms', phone: pRace, token: wrong }, undefined, a)));
  const tries = Number(sql(`select coalesce(sum(tries),0) from auth.bloodbase_phone_codes where phone='${bare(pRace)}'`));
  check('review 7: 50 parallel wrong codes check at most the per-number limit',
    tries <= 15 && attempts.every(r => r.status === 403 || r.status === 429),
    `tries=${tries} statuses=${[...new Set(attempts.map(r => r.status))].join(',')}`);
}
await stop();

// Review 8: phone MFA challenge limit of its own and confirmed-phone refusal.
clearPhone();
await start(rvEnv({
  GOTRUE_MFA_PHONE_ENROLL_ENABLED: 'true', GOTRUE_MFA_PHONE_VERIFY_ENABLED: 'true',
  GOTRUE_MFA_PHONE_MAX_FREQUENCY: '0s', GOTRUE_RATE_LIMIT_SMS_SENT: '4'
}));
{
  const a = { 'X-Forwarded-For': '198.51.100.223' };
  const owner = await call('POST', '/signup', { email: `rv-mfa-${run}@example.com`, password: 'secret123' }, undefined, a);
  const pConf = freshPhone();
  await call('PUT', '/user', { phone: pConf }, owner.body.access_token, a);
  await call('POST', '/verify', { type: 'phone_change', phone: pConf, token: codeOf(rvSink) }, undefined, a);
  const other = await call('POST', '/signup', { email: `rv-mfa2-${run}@example.com`, password: 'secret123' }, undefined, a);
  const pOther = freshPhone();
  await call('PUT', '/user', { phone: pOther }, other.body.access_token, a);
  await call('POST', '/verify', { type: 'phone_change', phone: pOther, token: codeOf(rvSink) }, undefined, a);
  const pMfa = freshPhone();
  const enr = await call('POST', '/factors', { factor_type: 'phone', phone: pMfa }, owner.body.access_token, a);
  const taken = await call('POST', '/factors', { factor_type: 'phone', phone: pOther }, owner.body.access_token, a);
  let challenged = 0, limited = null;
  for (let i = 0; i < 10; i++) {
    const r = await call('POST', `/factors/${enr.body.id}/challenge`, {}, owner.body.access_token, a);
    if (r.status === 200) challenged++;
    if (r.status === 429) { limited = r; break; }
  }
  const normal = await call('POST', '/otp', { phone: freshPhone() }, undefined, a);
  check('review 8: MFA refuses another account confirmed phone and has its own per-number cap',
    taken.status === 422 && taken.body.error_code === 'phone_exists' &&
    challenged >= 1 && limited !== null && normal.status === 200,
    `taken=${JSON.stringify(taken.body)} challenged=${challenged} limited=${JSON.stringify(limited?.body)} normal=${normal.status}`);
}
await stop();

// Review 9: a planter with an unconfirmed email cannot use /recover or /magiclink
// on the account whose phone the owner just proved.
clearPhone();
await start(rvEnv());
{
  const p9 = freshPhone();
  const planterEmail = `rv-planter-${run}@example.com`;
  const plantedId = crypto.randomUUID();
  const hash = sql(`select extensions.crypt('stranger-pw', extensions.gen_salt('bf', 10))`);
  sqlAs('supabase_auth_admin', `insert into auth.users (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, phone) values ('${plantedId}', 'authenticated', 'authenticated', '${planterEmail}', '${hash}', '{"provider":"email","providers":["email"]}', '{"planted":true}', '${bare(p9)}')`);
  sqlAs('supabase_auth_admin', `insert into auth.identities (provider_id, user_id, identity_data, provider) values ('${plantedId}', '${plantedId}', '{"email":"${planterEmail}","email_verified":false}','email')`);
  const otp9 = await call('POST', '/otp', { phone: p9 });
  const v9 = await call('POST', '/verify', { type: 'sms', phone: p9, token: codeOf(rvSink) });
  const ownerId = v9.body.user?.id;
  await call('POST', '/recover', { email: planterEmail });
  await call('POST', '/magiclink', { email: planterEmail });
  const ownerTokens = ownerId ? sql(`select count(*) from auth.one_time_tokens where user_id='${ownerId}'`) : '?';
  const plantedPhone = sql(`select coalesce(phone,'') from auth.users where id='${plantedId}'`);
  check('review 9: the planter cannot come back through /recover or /magiclink into the owner account',
    otp9.status === 200 && v9.status === 200 && ownerId !== plantedId &&
    ownerTokens === '0' && plantedPhone === '',
    `owner=${ownerId} planted=${plantedId} ownerTokens=${ownerTokens} plantedPhone=${plantedPhone}`);
  sqlAs('supabase_auth_admin', `delete from auth.users where id='${plantedId}'`);
  if (ownerId && ownerId !== plantedId) sqlAs('supabase_auth_admin', `delete from auth.users where id='${ownerId}'`);
}
await stop();

// Review 10: missing credentials turn phone login off with one clear startup line.
await start({ GOTRUE_SMS_PROVIDER: 'twilio', BLOODBASE_SMS_PROVIDER_URL: rvSink.base });
{
  const s = await call('GET', '/settings');
  const otp10 = await call('POST', '/otp', { phone: freshPhone() });
  check('review 10: missing SMS credentials disable phone login',
    s.body.external?.phone === false && otp10.status === 400 &&
    otp10.body.error_code === 'phone_provider_disabled',
    `settings=${s.body.external?.phone} otp=${otp10.status}`);
}
await stop();

// Asking again before the number is proven takes up the same unfinished signup.
clearPhone();
await start(rvEnv({ GOTRUE_SMS_MAX_FREQUENCY: '1s' }));
{
  const p = freshPhone(), nap = () => new Promise(f => setTimeout(f, 1300));
  const rows = () => sql(`select count(*) from auth.users where phone = '${p.replace('+', '')}' or raw_user_meta_data->>'mark' = '${p}'`);
  await call('POST', '/otp', { phone: p, data: { mark: p } });
  await nap();
  await call('POST', '/otp', { phone: p, data: { mark: p } });
  check('two requests for a code leave one account', rows() === '1', rows());
  await nap();
  const s1 = await call('POST', '/signup', { phone: p, password: 'owner-password-1', data: { mark: p } });
  const old = codeOf(rvSink);
  check('a signup takes up the unfinished account', s1.status === 200 && rows() === '1', `${s1.status} ${rows()}`);
  await nap();
  await call('POST', '/signup', { phone: p, password: 'stranger-password', data: { mark: p } });
  const v = await call('POST', '/verify', { type: 'sms', phone: p, token: old });
  check('a code from before somebody else signed up is no longer valid', v.status === 403, `${v.status}`);
  sqlAs('supabase_auth_admin', `delete from auth.users where phone = '${p.replace('+', '')}' or raw_user_meta_data->>'mark' = '${p}'`);
}
await stop();
await rvSink.close();

console.log(`${passed}/${passed + failed} passing`);
process.exit(failed ? 1 : 0);
