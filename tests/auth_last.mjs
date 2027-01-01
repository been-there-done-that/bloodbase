// Last-round auth checks: OTP metadata, generate_link token_hash, phone answers and password policy.
// Starts its own server on AUTH_PORT (default 8143) with a fake SMTP sink.
// Build first: blood build -o /tmp/bloodbase-8143
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const BIN = process.env.AUTH_BIN || '/tmp/bloodbase-8143';
const PORT = Number(process.env.AUTH_PORT || 8143);
const BASE = `http://127.0.0.1:${PORT}/auth/v1`;
const DB = process.env.POSTGRES_DB || 'auth_b';
const SECRET = 'reallyreallyreallyreallyverysafe';
const run = Date.now();

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) passed++;
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).slice(0, 260) : ''}`); }
}
const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);
const svc = (() => {
  const h = b64({ alg: 'HS256', typ: 'JWT' }), p = b64({ role: 'service_role', aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 });
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`;
})();

async function call(method, path, body, token) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await r.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: r.status, body: parsed, location: r.headers.get('location') || '' };
}
async function mailSink() {
  const box = { messages: [], socks: new Set() };
  const server = net.createServer(sock => {
    box.socks.add(sock);
    sock.on('error', () => {});
    sock.on('close', () => box.socks.delete(sock));
    let buf = '', data = false, lines = [];
    sock.write('220 sink\r\n');
    sock.on('data', d => {
      buf += d;
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data) {
          if (line === '.') { data = false; box.messages.push(lines.join('\n')); lines = []; sock.write('250 ok\r\n'); }
          else lines.push(line);
        } else if (/^EHLO/i.test(line)) sock.write('250-sink\r\n250 OK\r\n');
        else if (/^DATA/i.test(line)) { data = true; sock.write('354 go\r\n'); }
        else if (/^QUIT/i.test(line)) sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  box.port = server.address().port;
  box.close = () => { for (const s of box.socks) s.destroy(); server.close(); };
  box.link = async (to, type) => {
    for (let i = 0; i < 60; i++) {
      for (const m of [...box.messages].reverse()) {
        const hit = m.includes(to) && m.match(new RegExp(`verify\\?token=([A-Za-z0-9]+)&(?:amp;)?type=${type}`));
        if (hit) return hit[1];
      }
      await new Promise(r => setTimeout(r, 100));
    }
    return '';
  };
  return box;
}
async function waitHealth() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/health`); if (r.ok) return true; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}
function baseEnv(extra = {}) {
  return {
    PATH: process.env.PATH, HOME: process.env.HOME,
    POSTGRES_HOST: process.env.POSTGRES_HOST || '127.0.0.1',
    POSTGRES_PORT: process.env.POSTGRES_PORT || '5455',
    POSTGRES_DB: DB, POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD || 'spec',
    JWT_SECRET: SECRET, BLOODBASE_PORT: String(PORT), BLOODBASE_WORKERS: '4',
    BLOODBASE_SUPERVISE: 'false', BLOODBASE_REQUIRE_APIKEY: 'false',
    SITE_URL: 'http://localhost:3000', SUPABASE_PUBLIC_URL: `http://127.0.0.1:${PORT}`,
    ...extra
  };
}
async function withServer(env, fn) {
  const srv = spawn(BIN, [], { env: baseEnv(env), stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  srv.stderr.on('data', d => { err += d; });
  try {
    if (!await waitHealth()) { check('server starts', false, err); return; }
    await fn();
  } finally {
    srv.kill('SIGTERM');
    await new Promise(r => { const t = setTimeout(() => { srv.kill('SIGKILL'); r(); }, 3000); srv.once('exit', () => { clearTimeout(t); r(); }); });
  }
}

// 1 and 2: SMTP mode, metadata after confirmation, hashed_token as token_hash.
const sink = await mailSink();
await withServer({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), SMTP_ADMIN_EMAIL: 'noreply@example.com', ENABLE_ANONYMOUS_USERS: 'true' }, async () => {
  const otpEmail = `l-otp${run}@example.com`;
  let r = await call('POST', '/otp', { email: otpEmail, data: { color: 'blue', n: 1 } });
  check('otp new account 200', r.status === 200);
  let link = await sink.link(otpEmail, 'magiclink');
  check('otp mail link sent', link.length > 10);
  let g = await call('GET', `/verify?token=${link}&type=magiclink`);
  check('otp new account confirms', g.status === 303 && g.location.includes('access_token='), g.location.slice(0, 120));
  const tok = new URLSearchParams(g.location.split('#')[1] || '').get('access_token') || '';
  let u = await call('GET', '/user', undefined, tok);
  check('otp first request data stays after confirmation',
    u.status === 200 && u.body.user_metadata?.color === 'blue' && u.body.user_metadata?.n === 1 && u.body.email_confirmed_at, JSON.stringify(u.body).slice(0, 240));
  const again = await call('POST', '/otp', { email: otpEmail, data: { color: 'changed' } });
  await call('GET', `/verify?token=${await sink.link(otpEmail, 'magiclink')}&type=magiclink`);
  const u2 = await call('GET', '/user', undefined, tok);
  check('otp existing account metadata unchanged', again.status === 200 && u2.body.user_metadata?.color === 'blue', JSON.stringify(u2.body.user_metadata));

  const magicEmail = `l-magic${run}@example.com`;
  r = await call('POST', '/magiclink', { email: magicEmail, data: { from: 'magic' } });
  link = await sink.link(magicEmail, 'magiclink');
  g = await call('GET', `/verify?token=${link}&type=magiclink`);
  const mtok = new URLSearchParams(g.location.split('#')[1] || '').get('access_token') || '';
  u = await call('GET', '/user', undefined, mtok);
  check('magiclink first request data stays', r.status === 200 && u.status === 200 && u.body.user_metadata?.from === 'magic', JSON.stringify(u.body).slice(0, 200));

  const sqEmail = `l-squat${run}@example.com`;
  await call('POST', '/signup', { email: sqEmail, password: 'attacker-pw', data: { planted: 'yes' } });
  await call('POST', '/otp', { email: sqEmail, data: { first: 'code' } });
  link = await sink.link(sqEmail, 'magiclink');
  g = await call('GET', `/verify?token=${link}&type=magiclink`);
  const login = await call('POST', '/token?grant_type=password', { email: sqEmail, password: 'attacker-pw' });
  const stok = new URLSearchParams(g.location.split('#')[1] || '').get('access_token') || '';
  u = await call('GET', '/user', undefined, stok);
  check('confirming a squatted account removes the password and planted metadata',
    g.status === 303 && login.status === 400 && u.body.user_metadata?.planted === undefined && u.body.user_metadata?.email_verified === true,
    `${login.status} ${JSON.stringify(u.body.user_metadata)}`);

  const baseEmail = `l-links${run}@example.com`;
  const signupEmail = `l-links-s${run}@example.com`;
  const inviteEmail = `l-links-i${run}@example.com`;
  const secondEmail = `l-links-2${run}@example.com`;
  await call('POST', '/signup', { email: baseEmail, password: 'secret123' });
  await call('POST', '/signup', { email: secondEmail, password: 'secret123' });
  const cases = [
    ['signup', { type: 'signup', email: signupEmail, password: 'secret123' }, 'signup'],
    ['invite', { type: 'invite', email: inviteEmail }, 'invite'],
    ['magiclink', { type: 'magiclink', email: baseEmail }, 'magiclink'],
    ['recovery', { type: 'recovery', email: baseEmail }, 'recovery'],
    ['email_change_current', { type: 'email_change_current', email: baseEmail, new_email: `l-links-c${run}@example.com` }, 'email_change_current'],
    ['email_change_new', { type: 'email_change_new', email: secondEmail, new_email: `l-links-n${run}@example.com` }, 'email_change_new']
  ];
  for (const [name, body, vt] of cases) {
    const gen = await call('POST', '/admin/generate_link', body, svc);
    const th = gen.body?.hashed_token;
    check(`generate_link ${name} returns hashed_token`, gen.status === 200 && typeof th === 'string' && th.length > 10 && gen.body.verification_type === vt, JSON.stringify(gen.body).slice(0, 200));
    const v1 = await call('POST', '/verify', { type: vt, token_hash: th });
    const v2 = await call('POST', '/verify', { type: vt, token_hash: th });
    check(`generate_link ${name} token_hash verifies once`, v1.status === 200 && v1.body.access_token && v2.status === 403, `${v1.status}/${v2.status}`);
  }

  // 5: phone answers without an SMS provider.
  const phoneCases = [
    ['POST', '/otp', { phone: '+15551234567' }, 400, 'phone_provider_disabled', 'Unsupported phone provider'],
    ['POST', '/otp', { phone: '+15551234567', create_user: false }, 422, 'otp_disabled', 'Signups not allowed for otp'],
    ['POST', '/signup', { phone: '+15551234567', password: 'secret123' }, 400, 'phone_provider_disabled', 'Phone signups are disabled'],
    ['POST', '/signup', { phone: '+15551234567', password: '123' }, 422, 'weak_password', null],
    ['POST', '/signup', { email: `l-both${run}@example.com`, phone: '+15551234567', password: 'secret123' }, 400, 'validation_failed', 'Only an email address or phone number should be provided on signup.'],
    ['POST', '/magiclink', { phone: '+15551234567' }, 422, 'validation_failed', 'Password recovery requires an email'],
    ['POST', '/recover', { phone: '+15551234567' }, 400, 'validation_failed', 'Password recovery requires an email'],
    ['POST', '/resend', { type: 'sms', phone: '+15551234567' }, 400, 'phone_provider_disabled', 'Phone logins are disabled'],
    ['POST', '/resend', { type: 'phone_change', phone: '+15551234567' }, 400, 'phone_provider_disabled', 'Phone logins are disabled'],
    ['POST', '/resend', { type: 'sms', email: 'a@b.com' }, 400, 'validation_failed', 'Type provided requires a phone number'],
    ['POST', '/resend', { type: 'phone_change', email: 'a@b.com' }, 200, null, null],
    ['POST', '/token?grant_type=password', { phone: '+15551234567', password: 'secret123' }, 422, 'phone_provider_disabled', 'Phone logins are disabled'],
    ['POST', '/token?grant_type=password', { phone: '+15551234567', email: 'a@b.com', password: 'secret123' }, 400, 'validation_failed', 'Only an email address or phone number should be provided on login.'],
    ['POST', '/verify', { type: 'sms', phone: '+15551234567', token: '123456' }, 403, 'otp_expired', 'Token has expired or is invalid'],
    ['POST', '/verify', { type: 'sms', phone: 'notaphone', token: '123456' }, 400, 'validation_failed', 'Invalid phone number format (E.164 required)'],
    ['POST', '/verify', { type: 'sms', phone: '+15551234567' }, 400, 'validation_failed', 'Verify requires either a token or a token hash'],
    ['POST', '/verify', { type: 'sms', phone: '+15551234567', token_hash: 'abc' }, 400, 'validation_failed', 'Only the token_hash and type should be provided']
  ];
  for (const [m, p, b, status, code, msg] of phoneCases) {
    const out = await call(m, p, b);
    const ok = out.status === status && (code === null || out.body.error_code === code) && (msg === null || out.body.msg === msg);
    check(`phone ${m} ${p} ${JSON.stringify(b)}`, ok, JSON.stringify(out.body).slice(0, 220));
  }
});

// 5: password strength settings.
await withServer({ GOTRUE_PASSWORD_MIN_LENGTH: '10', GOTRUE_PASSWORD_REQUIRED_CHARACTERS: 'abcdefghijklmnopqrstuvwxyz:ABCDEFGHIJKLMNOPQRSTUVWXYZ:0123456789' }, async () => {
  const weakCases = [
    ['Short1', 422, ['length'], 'Password should be at least 10 characters.'],
    ['alllowercase', 422, ['characters'], 'Password should contain at least one character of each: abcdefghijklmnopqrstuvwxyz, ABCDEFGHIJKLMNOPQRSTUVWXYZ, 0123456789.'],
    ['abc', 422, ['length', 'characters'], null],
    ['Lower1234A', 200, [], null]
  ];
  for (const [pw, status, reasons, msg] of weakCases) {
    const r = await call('POST', '/signup', { email: `l-pw${run}-${pw.replace(/[^a-z0-9]/gi, '')}@example.com`, password: pw });
    const got = r.body?.weak_password?.reasons || [];
    const ok = r.status === status && JSON.stringify(got) === JSON.stringify(reasons) && (msg === null || r.body.msg === msg);
    check(`password policy ${pw}`, ok, JSON.stringify(r.body).slice(0, 260));
  }
});

// Guessing mail codes, and sessions after an administrator sets a new password.
await withServer({}, async () => {
  const email = `l-guess${run}@example.com`, password = 'first-password-1';
  const made = await call('POST', '/admin/users', { email, password, email_confirm: true }, svc);
  const wrong = (code) => (code === '000000' ? '000001' : '000000');
  let right = '';
  for (let round = 0; round < 10; round++) {
    const g = await call('POST', '/admin/generate_link', { type: 'magiclink', email }, svc);
    right = g.body.email_otp;
    await Promise.all(Array.from({ length: 5 }, () => call('POST', '/verify', { type: 'email', email, token: wrong(right) })));
  }
  const fresh = await call('POST', '/admin/generate_link', { type: 'magiclink', email }, svc);
  const typed = await call('POST', '/verify', { type: 'email', email, token: fresh.body.email_otp });
  check('after 50 wrong codes in a day no typed code signs in', typed.status === 403 && typed.body.error_code === 'otp_expired', JSON.stringify(typed.body).slice(0, 160));
  const link = await call('POST', '/verify', { type: 'magiclink', token_hash: fresh.body.hashed_token });
  check('the link of the same mail still signs in', link.status === 200 && !!link.body.access_token, JSON.stringify(link.body).slice(0, 160));
  const other = `l-guess2${run}@example.com`;
  await call('POST', '/admin/users', { email: other, password, email_confirm: true }, svc);
  const o = await call('POST', '/admin/generate_link', { type: 'magiclink', email: other }, svc);
  check('another account is not affected', (await call('POST', '/verify', { type: 'email', email: other, token: o.body.email_otp })).status === 200);

  const s = await call('POST', '/token?grant_type=password', { email, password });
  await call('PUT', `/admin/users/${made.body.id}`, { user_metadata: { a: 1 } }, svc);
  const kept = await call('POST', '/token?grant_type=refresh_token', { refresh_token: s.body.refresh_token });
  check('other changes by an administrator keep sessions', kept.status === 200, kept.status);
  await call('PUT', `/admin/users/${made.body.id}`, { password: 'second-password-2' }, svc);
  const old = await call('POST', '/token?grant_type=refresh_token', { refresh_token: kept.body.refresh_token });
  check('a password set by an administrator ends every session', old.status === 400, old.status);
  check('the new password signs in', (await call('POST', '/token?grant_type=password', { email, password: 'second-password-2' })).status === 200);
  // Imported or hand-made rows may hold capitals; the official service signs those users in.
  const { execFileSync } = await import('node:child_process');
  execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-d', process.env.POSTGRES_DB ?? 'auth_b', '-qc', `update auth.users set email = upper(email) where id = '${made.body.id}'`]);
  for (const as of [email, email.toUpperCase()]) check('an address stored with capitals signs in: ' + (as === email ? 'lower' : 'upper'), (await call('POST', '/token?grant_type=password', { email: as, password: 'second-password-2' })).status === 200);
});

sink.close();
console.log(`${passed}/${passed + failed} passing`);
process.exit(failed ? 1 : 0);
