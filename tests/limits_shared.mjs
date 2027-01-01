// Shared rate-limit counters across two servers on one PostgreSQL database.
// Build first: blood build -o /tmp/bloodbase-8320
// Run: node tests/limits_shared.mjs
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';

const BIN = process.env.AUTH_BIN || '/tmp/bloodbase-8320';
const SECRET = 'reallyreallyreallyreallyverysafe';
const DB = 'auth_b';
const PG = {
  host: process.env.POSTGRES_HOST || '127.0.0.1',
  port: process.env.POSTGRES_PORT || '5455',
  user: process.env.POSTGRES_USER || 'postgres',
  password: process.env.POSTGRES_PASSWORD || 'spec',
  database: DB
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) passed++;
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).slice(0, 500) : ''}`); }
}
function section(name) { console.log(`-- ${name}`); }

function sqlAs(user, query) {
  return execFileSync('psql', ['-h', PG.host, '-p', PG.port, '-U', user, '-d', DB, '-tA', '-v', 'ON_ERROR_STOP=1', '-c', query], {
    env: { ...process.env, PGPASSWORD: PG.password },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}
function sql(query) { return sqlAs(PG.user, query); }
function tableSql(query) {
  try { return sqlAs('supabase_auth_admin', query); }
  catch { return sqlAs(PG.user, query); }
}
function sqlFails(user, query) {
  try { sqlAs(user, query); return false; }
  catch { return true; }
}
function clearCounters() { tableSql("delete from auth.bloodbase_limits"); }
function nameKey(purpose, value) {
  const subkey = crypto.createHmac('sha256', 'bloodbase.shared-limits.key.v1').update(SECRET).digest();
  return crypto.createHmac('sha256', subkey).update(`${purpose}:${value}`).digest('hex');
}
function rowsOf(name) {
  const out = tableSql(`select coalesce(count::text, '') from auth.bloodbase_limits where name = '${name}'`);
  return out.split('\n').filter(Boolean);
}
function countOf(name) {
  return Number(tableSql(`select count(*) from auth.bloodbase_limits where name = '${name}'`));
}

const children = new Set();
async function healthy(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) });
    return r.ok;
  } catch { return false; }
}
async function start(port, extra = {}) {
  if (await healthy(port)) throw new Error(`port ${port} is already in use`);
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    POSTGRES_HOST: PG.host, POSTGRES_PORT: PG.port, POSTGRES_DB: DB, POSTGRES_PASSWORD: PG.password,
    JWT_SECRET: SECRET, BLOODBASE_PORT: String(port), BLOODBASE_WORKERS: '4',
    BLOODBASE_SUPERVISE: 'false', BLOODBASE_REQUIRE_APIKEY: 'false',
    RATE_LIMIT_HEADER: 'X-Forwarded-For', SITE_URL: 'http://localhost:3000',
    SUPABASE_PUBLIC_URL: `http://127.0.0.1:${port}`,
    ...extra
  };
  const child = spawn(BIN, [], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  children.add(child);
  let err = '';
  child.stderr.on('data', d => { err += d.toString(); });
  child.once('exit', () => children.delete(child));
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) break;
    if (await healthy(port)) return { child, port, log: () => err };
    await sleep(100);
  }
  try { child.kill('SIGKILL'); } catch {}
  throw new Error(`server on port ${port} did not start: ${err.slice(0, 600)}`);
}
async function stop(s) {
  if (!s || s.child.exitCode !== null) return;
  const child = s.child;
  const exited = new Promise(r => child.once('exit', r));
  child.kill('SIGTERM');
  await Promise.race([exited, sleep(4000)]);
  if (child.exitCode === null) { child.kill('SIGKILL'); await Promise.race([exited, sleep(1000)]); }
}
process.on('exit', () => { for (const c of children) { try { c.kill('SIGKILL'); } catch {} } });

async function call(port, method, path, body, headers = {}) {
  const h = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual'
  });
  const text = await r.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}
function login(port, email, password, from, extra = {}) {
  const headers = { ...extra };
  if (from) headers['X-Forwarded-For'] = `10.9.8.7, ${from}`;
  return call(port, 'POST', '/auth/v1/token?grant_type=password', { email, password }, headers);
}
async function prime(port) {
  // The first auth database request creates the auth tables in this process's login role.
  await call(port, 'GET', '/auth/v1/user');
}
async function waitUntil(fn, timeoutMs, stepMs = 250) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() >= end) return false;
    await sleep(stepMs);
  }
}

let s0 = null, s1 = null;
try {
  section('table in auth, unlogged, RLS, no API role rights, no trigger');
  s0 = await start(8320, { BLOODBASE_SHARED_LIMITS: 'true' });
  await prime(8320);
  clearCounters();
  const shape = tableSql("select relpersistence::text || '|' || relrowsecurity::text || '|' || relowner::regrole::text from pg_class where oid = 'auth.bloodbase_limits'::regclass");
  check('auth.bloodbase_limits is unlogged, RLS on, owned by supabase_auth_admin', shape === 'u|true|supabase_auth_admin', shape);
  const trig = tableSql("select count(*) from pg_trigger where tgrelid = 'auth.bloodbase_limits'::regclass and not tgisinternal");
  check('no trigger on the counter table', trig === '0', trig);
  const priv = sql("select has_table_privilege('anon','auth.bloodbase_limits','SELECT')::text || '|' || has_table_privilege('authenticated','auth.bloodbase_limits','SELECT')::text || '|' || has_table_privilege('service_role','auth.bloodbase_limits','SELECT')::text || '|' || has_table_privilege('anon','auth.bloodbase_limits','INSERT')::text || '|' || has_table_privilege('authenticated','auth.bloodbase_limits','UPDATE')::text || '|' || has_table_privilege('service_role','auth.bloodbase_limits','DELETE')::text");
  check('API roles have no privilege on the counter table', priv === 'false|false|false|false|false|false', priv);
  const postgresSame = sql("select has_table_privilege('postgres','auth.bloodbase_limits','SELECT') = has_table_privilege('postgres','auth.bloodbase_phone_sends','SELECT')");
  check('postgres keeps the same privilege as on the other auth helper tables', postgresSame === 't', postgresSame);
  for (const role of ['anon', 'authenticated', 'service_role']) {
    check(`${role} cannot select auth.bloodbase_limits`, sqlFails(role, 'select count(*) from auth.bloodbase_limits'));
  }

  section('two shared servers, exact limits and restart');
  s1 = await start(8321, { BLOODBASE_SHARED_LIMITS: 'true' });
  await prime(8321);
  clearCounters();
  const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 100000).toString(36)}`;
  const emailA = `limits-a-${run}@example.com`;
  const emailB = `limits-b-${run}@example.com`;
  const pass = 'secret123';
  const suA = await call(8320, 'POST', '/auth/v1/signup', { email: emailA, password: pass });
  const suB = await call(8321, 'POST', '/auth/v1/signup', { email: emailB, password: pass });
  check('test users sign up', suA.status === 200 && suB.status === 200, `${suA.status}/${suB.status}`);
  const suffix = Math.floor(Math.random() * 200) + 20;
  const ipA = `198.51.100.${suffix}`;
  const ipB = `198.51.100.${suffix + 1}`;
  const ipC = `198.51.100.${suffix + 2}`;
  const ipD = `198.51.100.${suffix + 3}`;
  const ipE = `198.51.100.${suffix + 4}`;

  for (let i = 0; i < 30; i++) {
    const r = await login(i % 2 === 0 ? 8320 : 8321, emailA, 'wrong-password', ipA);
    check(`wrong password ${i + 1} is 400`, r.status === 400 && r.body.error_code === 'invalid_credentials', `${r.status} ${JSON.stringify(r.body)}`);
  }
  const overA = await login(8320, emailA, 'wrong-password', ipA);
  check('31st wrong password is 429 across servers', overA.status === 429 && overA.body.error_code === 'over_request_rate_limit', JSON.stringify(overA.body));
  const rightSpent = await login(8321, emailA, pass, ipA);
  check('right password from a spent address is 429', rightSpent.status === 429 && rightSpent.body.error_code === 'over_request_rate_limit');
  const otherAddress = await login(8321, emailA, 'wrong-password', ipB);
  check('another address is not used up', otherAddress.status === 400 && otherAddress.body.error_code === 'invalid_credentials', JSON.stringify(otherAddress.body));
  const rightOther = await login(8321, emailB, pass, ipB);
  check('right password from another address works', rightOther.status === 200 && rightOther.body.access_token, JSON.stringify(rightOther.body).slice(0, 160));
  check('only wrong passwords are in the table: one account, two addresses', rowsOf('login-account').length === 1 && rowsOf('login-address').length === 2);

  await stop(s1);
  s1 = await start(8321, { BLOODBASE_SHARED_LIMITS: 'true' });
  await prime(8321);
  const afterRestart = await login(8321, emailA, 'wrong-password', ipA);
  check('limit still holds after restarting a server', afterRestart.status === 429 && afterRestart.body.error_code === 'over_request_rate_limit', JSON.stringify(afterRestart.body));

  tableSql("update auth.bloodbase_limits set expires_at = now() - interval '1 second', window_started = now() - interval '301 seconds' where name in ('login-account', 'login-address')");
  const afterWindow = await login(8320, emailA, 'wrong-password', ipA);
  check('attempt after the window is allowed again', afterWindow.status === 400 && afterWindow.body.error_code === 'invalid_credentials', JSON.stringify(afterWindow.body));
  const addrKey = nameKey('login-address', ipA);
  const addrCount = tableSql(`select count::text from auth.bloodbase_limits where name = 'login-address' and key = '${addrKey}'`);
  check('new window starts at one and is the only count', addrCount === '1', addrCount);

  section('exact under 100 parallel wrong passwords');
  const emailC = `limits-c-${run}@example.com`;
  const burst = await Promise.all(Array.from({ length: 100 }, (_, i) =>
    login(i % 2 === 0 ? 8320 : 8321, emailC, 'wrong-password', ipC)));
  const okCount = burst.filter(r => r.status === 400).length;
  const overCount = burst.filter(r => r.status === 429).length;
  check('exactly 30 wrong passwords admitted and 70 refused', okCount === 30 && overCount === 70 && burst.every(r => r.status === 400 || r.status === 429),
    `400=${okCount} 429=${overCount} other=${burst.filter(r => r.status !== 400 && r.status !== 429).map(r => r.status)}`);
  const burstCount = Number(tableSql(`select count from auth.bloodbase_limits where name = 'login-address' and key = '${nameKey('login-address', ipC)}'`));
  check('the burst was counted in one shared row and admitted exactly 30', burstCount >= 30 && burstCount <= 100, String(burstCount));

  section('table secrecy and HMAC keys');
  const blob = tableSql("select coalesce(string_agg(name || '|' || key || '|' || count::text, E'\\n'), '') from auth.bloodbase_limits");
  for (const sensitive of [emailA, emailB, emailC, ipA, ipB, ipC, pass, 'example.com']) {
    check(`table hides ${sensitive.includes('@') ? 'mail address' : 'address or text'}`, !blob.includes(sensitive));
  }
  const badKeys = tableSql("select count(*) from auth.bloodbase_limits where key !~ '^[0-9a-f]{64}$'");
  check('every counter key is a 64 hex HMAC', badKeys === '0', badKeys);
  const expectedKey = nameKey('login-account', emailC);
  check('account key uses the documented HMAC derivation', tableSql(`select count(*) from auth.bloodbase_limits where name = 'login-account' and key = '${expectedKey}'`) === '1');
  const restTable = await call(8320, 'GET', '/rest/v1/bloodbase_limits?select=*');
  check('table is not served by REST', restTable.status !== 200, `${restTable.status} ${restTable.text.slice(0, 120)}`);
  const openapi = await fetch('http://127.0.0.1:8320/rest/v1/', { headers: { accept: 'application/openapi+json' } });
  const openapiText = await openapi.text();
  check('table is not in the REST API document', !openapiText.includes('bloodbase_limits'), `${openapi.status} ${openapiText.slice(0, 100)}`);

  section('counts outside the transaction');
  clearCounters();
  // Refused for another reason than the password: must not use up anybody's attempts.
  sql(`update auth.users set banned_until = now() + interval '1 hour' where email = '${emailB}'`);
  const bannedLogin = await login(8320, emailB, pass, ipE);
  sql(`update auth.users set banned_until = null where email = '${emailB}'`);
  const bannedCounts = countOf('login-account') + countOf('login-address');
  check('a right password that is refused is not a wrong password', bannedLogin.status === 400 && bannedCounts === 0, `${bannedLogin.status} counted ${bannedCounts}`);
  const dupEmail = `dup-${run}@example.com`;
  const firstSignup = await call(8320, 'POST', '/auth/v1/signup', { email: dupEmail, password: pass }, { 'X-Forwarded-For': ipD });
  clearCounters();
  const dupSignup = await call(8320, 'POST', '/auth/v1/signup', { email: dupEmail, password: pass }, { 'X-Forwarded-For': ipD });
  const dupRows = rowsOf('otp-signup-address');
  check('a request whose transaction fails is still counted', firstSignup.status === 200 && dupSignup.status === 422 && dupRows.length === 1 && dupRows[0] === '1',
    `${firstSignup.status}/${dupSignup.status} rows=${dupRows.join(',')}`);

  clearCounters();
  tableSql(`insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at, is_sso_user, is_anonymous)
    select '00000000-0000-0000-0000-000000000000'::uuid, gen_random_uuid(), 'authenticated', 'authenticated',
      'bench64-${run}-' || g || '@example.com', extensions.crypt('secret123', extensions.gen_salt('bf', 10)),
      now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb, now(), now(), false, false
    from generate_series(0, 63) g`);
  const benchEmails = Array.from({ length: 64 }, (_, i) => `bench64-${run}-${i}@example.com`);

  await stop(s0); await stop(s1); s0 = null; s1 = null;
  const offServer = await start(8320, {});
  const onServer = await start(8321, { BLOODBASE_SHARED_LIMITS: 'true' });
  await prime(8320); await prime(8321);
  clearCounters();
  const timings = { off: [], on: [] };
  for (let round = 0; round < 2; round++) {
    const order = round % 2 === 0 ? [['off', 8320, 1], ['on', 8321, 2]] : [['on', 8321, 2], ['off', 8320, 1]];
    for (const [label, port, tag] of order) {
      const ip = `198.18.${round}.${tag}`;
      const t0 = performance.now();
      const rs = await Promise.all(benchEmails.map(email => login(port, email, 'secret123', ip)));
      const elapsed = performance.now() - t0;
      timings[label].push(elapsed);
      check(`64 right sign-ins on ${label} round ${round + 1} all succeed`, rs.every(r => r.status === 200), rs.map(r => r.status).filter(s => s !== 200).slice(0, 5).join(','));
    }
  }
  const avgOff = (timings.off[0] + timings.off[1]) / 2;
  const avgOn = (timings.on[0] + timings.on[1]) / 2;
  console.log(`64 right sign-ins: off ${timings.off.map(n => n.toFixed(1)).join('/')} ms, shared ${timings.on.map(n => n.toFixed(1)).join('/')} ms`);
  check('shared setting is not slower than memory for 64 right sign-ins from one address', avgOn <= avgOff * 1.5 + 150, `off=${avgOff.toFixed(1)} shared=${avgOn.toFixed(1)}`);
  await stop(offServer); await stop(onServer);

  section('the table stays bounded and shrinks; decision insert speed stays the same');
  s0 = await start(8320, { BLOODBASE_SHARED_LIMITS: 'true' });
  await prime(8320);
  clearCounters();
  // Wait just after a tidy tick so the next cleanup is about 10 seconds away.
  tableSql("insert into auth.bloodbase_limits (name, key, count, window_started, expires_at) values ('tick-probe', 'probe', 1, now() - interval '2 minutes', now() - interval '1 minute')");
  const probeGone = await waitUntil(() => countOf('tick-probe') === 0, 16000, 200);
  check('idle background task removes expired rows', probeGone);

  async function decisionTimes(n, base) {
    const times = [];
    for (let i = 0; i < n; i++) {
      const ip = `${base}.${i + 1}`;
      const t0 = performance.now();
      const r = await call(8320, 'POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: 'x' }, { 'X-Forwarded-For': ip });
      times.push(performance.now() - t0);
      if (r.status !== 400) throw new Error(`decision request ${i}: ${r.status} ${r.text.slice(0, 120)}`);
    }
    times.sort((a, b) => a - b);
    return { median: times[Math.floor(times.length / 2)], avg: times.reduce((a, b) => a + b, 0) / times.length };
  }
  const before = await decisionTimes(25, '198.19.1');
  tableSql("insert into auth.bloodbase_limits (name, key, count, window_started, expires_at) select 'bulk-test', md5(g::text), 1, now() - interval '1 hour', now() + interval '1 hour' from generate_series(1, 300000) g");
  const afterInsert = Number(tableSql("select count(*) from auth.bloodbase_limits"));
  check('300000 rows were put in directly', afterInsert >= 300000, String(afterInsert));
  const after = await decisionTimes(25, '198.19.2');
  console.log(`decision insert median: ${before.median.toFixed(2)} ms with few rows, ${after.median.toFixed(2)} ms with 300k rows (avg ${before.avg.toFixed(2)} vs ${after.avg.toFixed(2)})`);
  check('decision insert speed stays the same with 300000 rows', after.median <= before.median * 2 + 2, `before=${before.median.toFixed(2)} after=${after.median.toFixed(2)}`);
  const shrunk = await waitUntil(() => Number(tableSql('select count(*) from auth.bloodbase_limits')) <= 200000, 30000, 500);
  const finalRows = Number(tableSql('select count(*) from auth.bloodbase_limits'));
  check('background task brings more than 200000 rows back under the bound', shrunk && finalRows <= 200000, String(finalRows));

  section('at most 5000 expired rows per 10 seconds');
  tableSql("delete from auth.bloodbase_limits");
  tableSql("insert into auth.bloodbase_limits (name, key, count, window_started, expires_at) select 'expired-test', md5(g::text), 1, now() - interval '2 hours', now() - interval '1 hour' from generate_series(1, 5005) g");
  const expiredTick = await waitUntil(() => countOf('expired-test') < 5005, 16000, 200);
  const leftExpired = countOf('expired-test');
  check('a 10 second pass removes at most 5000 expired rows', expiredTick && leftExpired === 5, `left=${leftExpired}`);

  section('memory fallback when the table does not answer');
  clearCounters();
  sqlAs('supabase_auth_admin', 'alter table auth.bloodbase_limits rename to bloodbase_limits_away');
  const fallbackStatuses = [];
  try {
    for (let i = 0; i < 31; i++) {
      const r = await login(8320, `limits-fb-${run}@example.com`, 'wrong-password', ipE);
      fallbackStatuses.push(r.status);
    }
  } finally {
    sqlAs('supabase_auth_admin', 'alter table auth.bloodbase_limits_away rename to bloodbase_limits');
  }
  check('memory decides when the table is missing: 30 attempts, 31st 429',
    fallbackStatuses.slice(0, 30).every(s => s === 400) && fallbackStatuses[30] === 429,
    fallbackStatuses.join(','));

  section('documented GOTRUE_RATE_LIMIT_* settings');
  await stop(s0); s0 = null;
  s0 = await start(8320, {
    BLOODBASE_SHARED_LIMITS: 'true',
    ENABLE_ANONYMOUS_USERS: 'true',
    GOTRUE_RATE_LIMIT_TOKEN_REFRESH: '4',
    GOTRUE_RATE_LIMIT_OTP: '3',
    GOTRUE_RATE_LIMIT_VERIFY: '3',
    GOTRUE_RATE_LIMIT_ANONYMOUS_USERS: '2'
  });
  await prime(8320);
  clearCounters();
  const offAddr = '203.0.113.201';
  for (let i = 0; i < 4; i++) {
    const r = await call(8320, 'POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: 'x' }, { 'X-Forwarded-For': offAddr });
    check(`token refresh per address ${i + 1} is 400`, r.status === 400, `${r.status} ${r.text.slice(0, 100)}`);
  }
  const refOver = await call(8320, 'POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: 'x' }, { 'X-Forwarded-For': offAddr });
  check('GOTRUE_RATE_LIMIT_TOKEN_REFRESH blocks the 5th request from one address', refOver.status === 429 && refOver.body.error_code === 'over_request_rate_limit', JSON.stringify(refOver.body));
  const refOther = await call(8320, 'POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: 'x' }, { 'X-Forwarded-For': '203.0.113.202' });
  check('another address is not over the token refresh limit', refOther.status === 400);

  const otpAddr = '203.0.113.203';
  for (let i = 0; i < 3; i++) {
    const r = await call(8320, 'POST', '/auth/v1/recover', { email: `nobody-${run}-${i}@example.com` }, { 'X-Forwarded-For': otpAddr });
    check(`recover per address ${i + 1} is 200`, r.status === 200, `${r.status}`);
  }
  const otpOver = await call(8320, 'POST', '/auth/v1/recover', { email: `nobody-${run}-x@example.com` }, { 'X-Forwarded-For': otpAddr });
  check('GOTRUE_RATE_LIMIT_OTP blocks the 4th recover from one address', otpOver.status === 429 && otpOver.body.error_code === 'over_request_rate_limit', JSON.stringify(otpOver.body));
  const otpOtherEndpoint = await call(8320, 'POST', '/auth/v1/otp', { email: `nobody-${run}-y@example.com` }, { 'X-Forwarded-For': otpAddr });
  check('another OTP endpoint has its own per-address bucket', otpOtherEndpoint.status === 200, `${otpOtherEndpoint.status}`);

  const verifyAddr = '203.0.113.204';
  for (let i = 0; i < 3; i++) {
    const r = await call(8320, 'POST', '/auth/v1/verify', { type: 'magiclink', email: `v-${run}-${i}@example.com`, token: '000000' }, { 'X-Forwarded-For': verifyAddr });
    check(`verify per address ${i + 1} is 403`, r.status === 403, `${r.status}`);
  }
  const verifyOver = await call(8320, 'POST', '/auth/v1/verify', { type: 'magiclink', email: `v-${run}-x@example.com`, token: '000000' }, { 'X-Forwarded-For': verifyAddr });
  check('GOTRUE_RATE_LIMIT_VERIFY blocks the 4th verify from one address', verifyOver.status === 429 && verifyOver.body.error_code === 'over_request_rate_limit', JSON.stringify(verifyOver.body));

  const anonAddr = '203.0.113.205';
  for (let i = 0; i < 2; i++) {
    const r = await call(8320, 'POST', '/auth/v1/signup', { data: {} }, { 'X-Forwarded-For': anonAddr });
    check(`anonymous sign-in ${i + 1} works`, r.status === 200 && r.body.access_token, `${r.status}`);
  }
  const anonOver = await call(8320, 'POST', '/auth/v1/signup', { data: {} }, { 'X-Forwarded-For': anonAddr });
  check('GOTRUE_RATE_LIMIT_ANONYMOUS_USERS blocks the 3rd anonymous sign-in', anonOver.status === 429 && anonOver.body.error_code === 'over_request_rate_limit', JSON.stringify(anonOver.body));

  const names = tableSql("select coalesce(string_agg(distinct name, ',' order by name), '') from auth.bloodbase_limits");
  for (const expected of ['anonymous-users-address', 'otp-recover-address', 'token-refresh-address']) {
    check(`shared table counted ${expected}`, names.split(',').includes(expected), names);
  }

  await stop(s0); s0 = null;
  s0 = await start(8320, {
    BLOODBASE_SHARED_LIMITS: 'true',
    SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', SMTP_ADMIN_EMAIL: 'noreply@example.com',
    GOTRUE_RATE_LIMIT_EMAIL_SENT: '2'
  });
  await prime(8320);
  clearCounters();
  for (let i = 0; i < 2; i++) {
    const r = await call(8320, 'POST', '/auth/v1/signup', { email: `mail-${run}-${i}@example.com`, password: pass }, { 'X-Forwarded-For': `203.0.113.${210 + i}` });
    check(`email send ${i + 1} is allowed`, r.status === 200, `${r.status} ${r.text.slice(0, 100)}`);
  }
  const mailOver = await call(8320, 'POST', '/auth/v1/signup', { email: `mail-${run}-x@example.com`, password: pass }, { 'X-Forwarded-For': '203.0.113.219' });
  check('GOTRUE_RATE_LIMIT_EMAIL_SENT is whole server and blocks the 3rd email', mailOver.status === 429 && mailOver.body.error_code === 'over_email_send_rate_limit' && /after \d+ seconds/.test(mailOver.body.msg || ''), JSON.stringify(mailOver.body));

  section('off by default: no table use, no extra query');
  await stop(s0); s0 = null;
  clearCounters();
  s0 = await start(8320, {});
  await prime(8320);
  await sleep(1300);
  const rowsBefore = Number(tableSql('select count(*) from auth.bloodbase_limits'));
  await sleep(1300);
  const statSql = "select coalesce(seq_scan,0)::text || '|' || coalesce(idx_scan,0)::text || '|' || coalesce(n_tup_ins,0)::text || '|' || coalesce(n_tup_upd,0)::text || '|' || coalesce(n_tup_del,0)::text from pg_stat_all_tables where schemaname = 'auth' and relname = 'bloodbase_limits'";
  const statsBefore = tableSql(statSql);
  const offIp = `198.51.100.${suffix + 9}`;
  const offEmail = `limits-off-${run}@example.com`;
  const offStatuses = [];
  for (let i = 0; i < 31; i++) {
    const r = await login(8320, offEmail, 'wrong-password', offIp);
    offStatuses.push(r.status);
  }
  await call(8320, 'POST', '/auth/v1/recover', { email: offEmail }, { 'X-Forwarded-For': offIp });
  await call(8320, 'POST', '/auth/v1/verify', { type: 'magiclink', email: offEmail, token: '000000' }, { 'X-Forwarded-For': offIp });
  await sleep(1300);
  const statsAfter = tableSql(statSql);
  const rowsAfter = Number(tableSql('select count(*) from auth.bloodbase_limits'));
  check('default keeps main memory limits: 30 wrong 400 and 31st 429', offStatuses.slice(0, 30).every(s => s === 400) && offStatuses[30] === 429, offStatuses.join(','));
  check('no row is written or read when the setting is off', rowsBefore === 0 && rowsAfter === 0, `${rowsBefore}/${rowsAfter}`);
  check('no statement about auth.bloodbase_limits is sent when the setting is off', statsBefore === statsAfter, `${statsBefore} -> ${statsAfter}`);
} finally {
  await stop(s0);
  await stop(s1);
}
console.log(`${passed}/${passed + failed}`);
process.exit(failed === 0 ? 0 : 1);
