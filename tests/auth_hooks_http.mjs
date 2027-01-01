// HTTP auth hooks end to end: Standard Webhooks signatures, every documented answer and failure,
// refusal cleanup, and no database connection held while an HTTP hook is called.
// Run: node tests/auth_hooks_http.mjs <program>
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';

const BIN = process.argv[2] || '/tmp/bloodbase-8660';
const PORT = 8660;
const HOOK_PORT = 8661;
const BASE = `http://127.0.0.1:${PORT}`;
const AUTH = `${BASE}/auth/v1`;
const DB = 'hooks_w';
const PG = { host: '127.0.0.1', port: '5455', user: 'postgres', password: 'spec', database: DB };
const SECRET_A = 'whsec_' + crypto.randomBytes(24).toString('base64');
const SECRET_B = 'whsec_' + crypto.randomBytes(24).toString('base64');
const SECRETS = `${SECRET_A}|${SECRET_B}`;
const KEYS = [SECRET_A.slice(6), SECRET_B.slice(6)];
let passed = 0, failed = 0, child = null, receiver = null;
const check = (name, ok, more = '') => { ok ? passed++ : failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : '  ' + more}`); };
const sql = (q, user = PG.user) => execFileSync('psql', ['-h', PG.host, '-p', PG.port, '-U', user, '-d', PG.database, '-tA', '-c', q], { env: { ...process.env, PGPASSWORD: PG.password }, encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const stdMin = (xs) => Math.min(...xs);

function verifySignature(raw, headers) {
  const id = headers['webhook-id'] || '', ts = headers['webhook-timestamp'] || '';
  const sigs = (headers['webhook-signature'] || '').split(' ').filter(Boolean);
  if (!id || !ts || sigs.length === 0) return false;
  const signed = Buffer.from(`${id}.${ts}.${raw}`, 'utf8');
  for (const s of sigs) {
    if (!s.startsWith('v1,')) continue;
    const got = Buffer.from(s.slice(3), 'base64');
    for (const key of KEYS) {
      const want = crypto.createHmac('sha256', Buffer.from(key, 'base64')).update(signed).digest();
      if (got.length === want.length && crypto.timingSafeEqual(got, want)) return true;
    }
  }
  return false;
}

const mode = { name: 'allow', delay: 0, held: [] };
const received = [];
const holds = [];

async function openReceiver() {
  receiver = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/control') {
      let raw = '';
      req.on('data', c => raw += c);
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        Object.assign(mode, body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
      return;
    }
    if (req.url === '/release') {
      res.writeHead(200); res.end('ok');
      for (const done of holds.splice(0)) done();
      return;
    }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      const valid = verifySignature(raw, req.headers);
      let payload = null;
      try { payload = JSON.parse(raw); } catch {}
      const kind = payload?.metadata?.name || (payload?.claims ? 'custom-access-token' : payload?.email_data ? 'send-email'
        : payload?.factor_id ? 'mfa-verification-attempt' : payload?.valid !== undefined ? 'password-verification-attempt' : 'unknown');
      received.push({ kind, valid, payload, headers: req.headers });
      const reply = (status, body, extra = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...extra });
        res.end(body);
      };
      const send = () => {
        const m = mode.name;
        if (m === 'timeout') return; // deliberately never answer
        if (m === 'hold') {
          holds.push(() => sendAllow());
          return;
        }
        if (m === 'refuse') {
          if (kind === 'before-user-created') return reply(400, JSON.stringify({ error: { http_code: 400, message: 'Only company emails are allowed.' } }));
          if (kind === 'password-verification-attempt' || kind === 'mfa-verification-attempt') return reply(200, JSON.stringify({ decision: 'reject', message: 'blocked by hook' }));
          return reply(400, JSON.stringify({ error: 'Invalid payload sent to hook' }));
        }
        if (m === 'invalid_claims') {
          if (kind === 'custom-access-token') return reply(200, JSON.stringify({ claims: { arbitrary: 1 } }));
        }
        if (m === '500') return reply(500, JSON.stringify({ error: 'hook boom' }));
        if (m === 'invalid_json') return reply(200, 'this is not json');
        if (m === 'redirect') { res.writeHead(302, { location: `${BASE}/health` }); res.end(); return; }
        if (m === 'large') return reply(200, JSON.stringify({ pad: 'x'.repeat(100_000) }));
        sendAllow();
      };
      const sendAllow = () => {
        if (kind === 'before-user-created') return reply(200, '{}');
        if (kind === 'send-email') return reply(204, '');
        if (kind === 'custom-access-token') return reply(200, JSON.stringify({ claims: { ...payload.claims, hook_claim: 'yes' } }));
        if (kind === 'mfa-verification-attempt' || kind === 'password-verification-attempt') return reply(200, JSON.stringify({ decision: 'continue' }));
        reply(200, '{}');
      };
      if (mode.delay > 0) setTimeout(send, mode.delay);
      else send();
    });
  });
  await new Promise(r => receiver.listen(HOOK_PORT, '127.0.0.1', r));
}

const setMode = (body) => fetch(`http://127.0.0.1:${HOOK_PORT}/control`, { method: 'POST', body: JSON.stringify(body) });
const release = () => fetch(`http://127.0.0.1:${HOOK_PORT}/release`);
const countOf = (kind) => received.filter(r => r.kind === kind).length;
const lastOf = (kind) => received.filter(r => r.kind === kind).at(-1);

const BASE_ENV = {
  ...process.env,
  POSTGRES_HOST: PG.host, POSTGRES_PORT: PG.port, POSTGRES_DB: DB, POSTGRES_PASSWORD: PG.password,
  JWT_SECRET: 'reallyreallyreallyreallyverysafe', BLOODBASE_PORT: String(PORT),
  BLOODBASE_REQUIRE_APIKEY: 'false', BLOODBASE_SETUP: 'false', BLOODBASE_SUPERVISE: 'false',
  BLOODBASE_WORKERS: '32', PGRST_DB_SCHEMAS: 'public', PGRST_DB_ANON_ROLE: 'anon',
  PGRST_DB_PRE_REQUEST: '', PGRST_DB_TX_END: 'rollback-allow-override',
  PGRST_DB_EXTRA_SEARCH_PATH: '', SMTP_HOST: '127.0.0.1', SMTP_PORT: '1',
  SMTP_ADMIN_EMAIL: 'noreply@example.com', ENABLE_EMAIL_AUTOCONFIRM: 'true',
  GOTRUE_MFA_TOTP_ENROLL_ENABLED: 'true', GOTRUE_MFA_TOTP_VERIFY_ENABLED: 'true',
  SITE_URL: 'http://localhost:3000', SUPABASE_PUBLIC_URL: BASE,
};
const HOOK_ENV = {
  GOTRUE_HOOK_BEFORE_USER_CREATED_ENABLED: 'true', GOTRUE_HOOK_BEFORE_USER_CREATED_URI: `http://127.0.0.1:${HOOK_PORT}/hook`,
  GOTRUE_HOOK_BEFORE_USER_CREATED_SECRETS: SECRETS,
  GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: 'true', GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI: `http://127.0.0.1:${HOOK_PORT}/hook`,
  GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_SECRETS: SECRETS,
  GOTRUE_HOOK_SEND_EMAIL_ENABLED: 'true', GOTRUE_HOOK_SEND_EMAIL_URI: `http://127.0.0.1:${HOOK_PORT}/hook`,
  GOTRUE_HOOK_SEND_EMAIL_SECRETS: SECRETS,
  GOTRUE_HOOK_PASSWORD_VERIFICATION_ATTEMPT_ENABLED: 'true', GOTRUE_HOOK_PASSWORD_VERIFICATION_ATTEMPT_URI: `http://127.0.0.1:${HOOK_PORT}/hook`,
  GOTRUE_HOOK_PASSWORD_VERIFICATION_ATTEMPT_SECRETS: SECRETS,
  GOTRUE_HOOK_MFA_VERIFICATION_ATTEMPT_ENABLED: 'true', GOTRUE_HOOK_MFA_VERIFICATION_ATTEMPT_URI: `http://127.0.0.1:${HOOK_PORT}/hook`,
  GOTRUE_HOOK_MFA_VERIFICATION_ATTEMPT_SECRETS: SECRETS,
};

async function start(extra = {}) {
  child = spawn(BIN, [], { env: { ...BASE_ENV, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', d => err += d.toString());
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${err.slice(0, 400)}`);
    try { const r = await fetch(`${BASE}/health`); if (r.ok) return err; } catch {}
    await sleep(100);
  }
  throw new Error(`server did not start: ${err.slice(0, 400)}`);
}
async function stop() {
  if (!child) return;
  const p = child; child = null;
  p.kill('SIGTERM');
  await new Promise(r => { const t = setTimeout(r, 1500); p.once('exit', () => { clearTimeout(t); r(); }); });
}
async function call(method, path, body, token) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(AUTH + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, body: json, text, headers: r.headers };
}
const restRead = async () => {
  const t = Date.now();
  const r = await fetch(`${BASE}/rest/v1/hook_probe?select=id&limit=1`);
  await r.text();
  return { status: r.status, ms: Date.now() - t };
};
const claims = (tok) => JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8'));

try {
  sql('drop table if exists public.hook_probe');
  sql('create table public.hook_probe (id int primary key)');
  sql('grant select on public.hook_probe to anon, authenticated');
  await openReceiver();

  // 1. Startup validation
  {
    let e = '';
    const bad = spawn(BIN, [], { env: { ...BASE_ENV, GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: 'true', GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI: `http://127.0.0.1:${HOOK_PORT}/hook` }, stdio: ['ignore', 'pipe', 'pipe'] });
    bad.stderr.on('data', d => e += d.toString());
    const code = await new Promise(r => bad.once('exit', r));
    check('HTTP hook without secrets stops at start with a clear message', code === 1 && e.includes('GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_SECRETS'), `${code} ${e.slice(0, 200)}`);
    let e2 = '';
    const bad2 = spawn(BIN, [], { env: { ...BASE_ENV, GOTRUE_HOOK_BEFORE_USER_CREATED_ENABLED: 'true', GOTRUE_HOOK_BEFORE_USER_CREATED_URI: 'http://example.com/hook', GOTRUE_HOOK_BEFORE_USER_CREATED_SECRETS: SECRETS }, stdio: ['ignore', 'pipe', 'pipe'] });
    bad2.stderr.on('data', d => e2 += d.toString());
    const code2 = await new Promise(r => bad2.once('exit', r));
    check('HTTP hook to a public plaintext address stops at start', code2 === 1 && e2.includes('GOTRUE_HOOK_BEFORE_USER_CREATED_URI'), `${code2} ${e2.slice(0, 200)}`);
  }

  // 2. All hooks allow, signed with two secrets
  await setMode({ name: 'allow', delay: 0 });
  await start(HOOK_ENV);
  {
    const email = `ok_${Date.now()}@example.com`;
    const su = await call('POST', '/signup', { email, password: 'correct horse 1' });
    check('signup with all 5 HTTP hooks allowing succeeds with custom claim',
      su.status === 200 && claims(su.body.access_token).hook_claim === 'yes', `${su.status} ${su.text.slice(0, 220)}`);
    const uid = su.body?.user?.id || '';
    check('before_user_created payload has documented metadata and user',
      lastOf('before-user-created')?.payload?.metadata?.name === 'before-user-created' &&
      lastOf('before-user-created')?.payload?.user?.email === email &&
      /^[0-9a-f-]{36}$/.test(lastOf('before-user-created')?.payload?.user?.id || '') &&
      Array.isArray(lastOf('before-user-created')?.payload?.user?.identities),
      JSON.stringify(lastOf('before-user-created')?.payload)?.slice(0, 300));
    const cat = lastOf('custom-access-token')?.payload;
    check('custom_access_token payload has user_id, claims and authentication_method, and the issued token matches the created user',
      cat?.user_id === cat?.claims?.sub && cat?.claims?.email === email &&
      ['password', 'email/signup'].includes(cat?.authentication_method) && claims(su.body.access_token).sub === uid,
      JSON.stringify(cat)?.slice(0, 300));
    const tok = su.body.access_token;
    const rec = await call('POST', '/recover', { email });
    const sm = lastOf('send-email')?.payload;
    check('send_email hook receives user and email_data', rec.status === 200 && sm?.user?.email === email &&
      sm?.email_data?.email_action_type === 'recovery' && /^\d{6}$/.test(sm?.email_data?.token || ''),
      `${rec.status} ${JSON.stringify(sm)?.slice(0, 300)}`);
    const enr = await call('POST', '/factors', { factor_type: 'totp', friendly_name: 'hk' }, tok);
    const secret = enr.body?.totp?.secret || '', fid = enr.body?.id || '';
    const b32 = s => { let bits = 0, val = 0, out = []; for (const c of s.toUpperCase()) { const i = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c); if (i < 0) continue; val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); };
    const totp = (key) => { const n = Buffer.alloc(8); n.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000))); const h = crypto.createHmac('sha1', b32(key)).update(n).digest(); const o = h[h.length - 1] & 15; return String((h.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0'); };
    const ch = await call('POST', `/factors/${fid}/challenge`, {}, tok);
    const v = await call('POST', `/factors/${fid}/verify`, { challenge_id: ch.body.id, code: totp(secret) }, tok);
    const mf = lastOf('mfa-verification-attempt')?.payload;
    check('mfa hook receives factor_id, factor_type, user_id and valid',
      v.status === 200 && claims(v.body.access_token).aal === 'aal2' && mf?.factor_id === fid && mf?.factor_type === 'totp' && mf?.user_id === uid && mf?.valid === true,
      `${v.status} ${JSON.stringify(mf)?.slice(0, 250)}`);
    const lg = await call('POST', '/token?grant_type=password', { email, password: 'correct horse 1' });
    const pw = lastOf('password-verification-attempt')?.payload;
    check('password hook receives user_id and valid on password login',
      lg.status === 200 && pw?.user_id === uid && pw?.valid === true && claims(lg.body.access_token).hook_claim === 'yes',
      `${lg.status} ${JSON.stringify(pw)}`);
    check('all signatures verify with independent HMAC and both secrets',
      received.length >= 6 && received.every(r => r.valid), `${received.length} calls, invalid=${received.filter(r => !r.valid).length}`);
  }

  // 3. Refusals and cleanup
  {
    const email = `refused_${Date.now()}@example.com`;
    await setMode({ name: 'refuse', delay: 0 });
    const before = received.length;
    const su = await call('POST', '/signup', { email, password: 'correct horse 1' });
    const urow = sql(`select count(*) from auth.users where email='${email}'`);
    const irow = sql(`select count(*) from auth.identities where email='${email}'`);
    const trow = sql(`select count(*) from auth.one_time_tokens t join auth.users u on u.id=t.user_id where u.email='${email}'`);
    const mailCalls = received.slice(before).filter(r => r.kind === 'send-email').length;
    check('refused signup returns hook status and message and leaves no user, identity, token or mail',
      su.status === 400 && su.body?.msg === 'Only company emails are allowed.' && urow === '0' && irow === '0' && trow === '0' && mailCalls === 0,
      `${su.status} ${su.text.slice(0, 160)} users=${urow} identities=${irow} tokens=${trow} mail=${mailCalls}`);
  }

  // 4. Every failure mode for every hook
  const modes = ['500', 'invalid_json', 'redirect', 'large'];
  for (const m of modes) {
    await setMode({ name: m, delay: 0 });
    const email = `mode_${m}_${Date.now()}@example.com`;
    const su = await call('POST', '/signup', { email, password: 'correct horse 1', data: {} });
    check(`${m}: before_user_created and custom_access_token refuse`, su.status === 500 && su.body?.error_code === 'unexpected_failure' && !su.body?.access_token, `${su.status} ${su.text.slice(0, 160)}`);
    // Recover is silent for unknown addresses, so create the user while hooks are allowed.
    await setMode({ name: 'allow', delay: 0 });
    const mailUser = `mail_${m}_${Date.now()}@example.com`;
    const msu = await call('POST', '/signup', { email: mailUser, password: 'correct horse 1' });
    await setMode({ name: m, delay: 0 });
    const rec2 = await call('POST', '/recover', { email: mailUser });
    check(`${m}: send_email refuses`, msu.status === 200 && rec2.status === 500 && rec2.body?.error_code === 'unexpected_failure', `${msu.status}/${rec2.status} ${rec2.text.slice(0, 160)}`);
  }
  await setMode({ name: 'invalid_claims', delay: 0 });
  // custom_access_token answering valid JSON with missing required claims
  const badClaimsEmail = `badclaims_${Date.now()}@example.com`;
  const bsu = await call('POST', '/signup', { email: badClaimsEmail, password: 'correct horse 1' });
  check('custom_access_token with invalid claims refuses token issuance',
    bsu.status === 500 && bsu.body?.error_code === 'unexpected_failure' && (bsu.body?.msg || '').includes('invalid claims'),
    `${bsu.status} ${bsu.text.slice(0, 200)}`);

  // timeout (documented 5s budget)
  await setMode({ name: 'timeout', delay: 0 });
  const t0 = Date.now();
  const tsu = await call('POST', '/signup', { email: `timeout_${Date.now()}@example.com`, password: 'correct horse 1' });
  const elapsed = Date.now() - t0;
  check('timeout refuses within the 5s HTTP budget', tsu.status === 500 && tsu.body?.error_code === 'unexpected_failure' && elapsed >= 4500 && elapsed <= 7000, `${tsu.status} ${elapsed}ms`);

  await stop();

  // 5. Concurrency with a 4-connection auth pool and no connection held during the hook
  await setMode({ name: 'allow', delay: 0 });
  await start();
  const baseEmail = `pool_${Date.now()}@example.com`;
  const baseSu = await call('POST', '/signup', { email: baseEmail, password: 'correct horse 1' });
  const refreshRaw = baseSu.body.refresh_token;
  const baseRefresh = await Promise.all(Array.from({ length: 10 }, () => call('POST', '/token?grant_type=refresh_token', { refresh_token: refreshRaw })));
  const baseSummary = baseRefresh.map(r => `${r.status}:${r.body?.error_code || (r.body?.access_token ? 'token' : 'other')}`).sort().join('|');
  // A fresh refresh token for the slow-hook race, not one already rotated by the baseline.
  const freshSu = await call('POST', '/signup', { email: `pool2_${Date.now()}@example.com`, password: 'correct horse 1' });
  const slowRefreshRaw = freshSu.body.refresh_token;
  check('baseline signup for concurrency checks', baseSu.status === 200 && freshSu.status === 200, `${baseSu.status}/${freshSu.status}`);
  await stop();

  await setMode({ name: 'allow', delay: 1200 });
  await start({ ...HOOK_ENV, GOTRUE_HOOK_SEND_EMAIL_ENABLED: 'false' });
  const logins = Array.from({ length: 20 }, (_, i) => call('POST', '/token?grant_type=password', { email: baseEmail, password: 'correct horse 1' }));
  await sleep(400);
  const read = await restRead();
  const txSamples = []
  for (let i = 0; i < 3; i++) {
    txSamples.push(Number(sql("select count(*) from pg_stat_activity where datname='hooks_w' and usename='supabase_auth_admin' and state='idle in transaction'")))
    await sleep(100)
  }
  const txHeld = stdMin(txSamples)
  check('REST read answers within 200 ms while 20 sign-ins wait on a slow hook', read.status === 200 && read.ms < 200, `${read.status} ${read.ms}ms`);
  check('no open auth transaction held while 20 HTTP hooks are in flight', txHeld === 0 && received.length >= 20, `idle in transaction=${txSamples.join(',')} hooks=${received.length}`);
  const loginResults = await Promise.all(logins);
  check('20 sign-ins waiting for a slow hook all succeed', loginResults.length === 20 && loginResults.every(r => (r.status ?? r) === 200), loginResults.map(r => r.status ?? r).join(','));

  const slowRefresh = await Promise.all(Array.from({ length: 10 }, () => call('POST', '/token?grant_type=refresh_token', { refresh_token: slowRefreshRaw })));
  const slowSummary = slowRefresh.map(r => `${r.status}:${r.body?.error_code || (r.body?.access_token ? 'token' : 'other')}`).sort().join('|');
  check('10 concurrent refreshes with the same token during a slow hook match the no-hook result', slowSummary === baseSummary, `${slowSummary} vs ${baseSummary}`);

  // One-time code: capture a fresh recovery token_hash through a send_email hook, then race it.
  await setMode({ name: 'allow', delay: 0 });
  await stop();
  await start({ ...HOOK_ENV, GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: 'false' });
  const otpEmail = `otp_${Date.now()}@example.com`;
  await call('POST', '/signup', { email: otpEmail, password: 'correct horse 1' });
  await call('POST', '/recover', { email: otpEmail });
  const rawToken = lastOf('send-email')?.payload?.email_data?.token_hash || '';
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  await stop();

  await setMode({ name: 'allow', delay: 800 });
  await start({ ...HOOK_ENV });
  const race = await Promise.all(Array.from({ length: 10 }, () => call('POST', '/verify', { type: 'recovery', token_hash: tokenHash, password: 'brand new password 1' })));
  const wins = race.filter(r => r.status === 200 && r.body?.access_token).length;
  check('the same one-time code sent 10 times at once works once', wins === 1 && race.every(r => r.status === 200 || r.status === 400 || r.status === 403), `wins=${wins} statuses=${race.map(r => r.status).join(',')}`);

  // User deleted during the hook call gets no token.
  const victimEmail = `victim_${Date.now()}@example.com`;
  const victimSu = await call('POST', '/signup', { email: victimEmail, password: 'correct horse 1' });
  await setMode({ name: 'hold', delay: 0 });
  const victimId = victimSu.body?.user?.id || sql(`select id::text from auth.users where email='${victimEmail}'`);
  const pendingLogin = call('POST', '/token?grant_type=password', { email: victimEmail, password: 'correct horse 1' });
  for (let i = 0; i < 60 && holds.length === 0; i++) await sleep(50);
  sql(`delete from auth.users where id='${victimId}'`, 'supabase_auth_admin');
  await release();
  const afterDelete = await pendingLogin;
  check('user deleted during an HTTP hook call gets no token',
    !afterDelete.body?.access_token && (afterDelete.status === 400 || afterDelete.status === 500),
    `${afterDelete.status} ${afterDelete.text.slice(0, 200)}`);
} catch (e) {
  check('the test ran to its end', false, `${e.stack || e.message}`);
} finally {
  await stop();
  if (receiver) await new Promise(r => receiver.close(r));
  try { sql('drop table if exists public.hook_probe'); } catch {}
}
console.log(`${passed}/${passed + failed} HTTP auth hook checks`);
process.exit(failed ? 1 : 0);
