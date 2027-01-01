// Leaked-password protection against a local Pwned Passwords range stand-in.
// Starts its own stand-in on 8311 and Bloodbase on 8310 (POSTGRES_DB=auth_b).
// Build first: blood build -o /tmp/bloodbase-8310
// Run: node tests/auth_pwned.mjs
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';

const PORT = 8310;
const STANDIN_PORT = 8311;
const BASE = `http://127.0.0.1:${PORT}/auth/v1`;
const HEALTH = `http://127.0.0.1:${PORT}/health`;
const DB = process.env.POSTGRES_DB || 'auth_b';
const SECRET = 'reallyreallyreallyreallyverysafe';
const BIN = process.env.AUTH_BIN || '/tmp/bloodbase-8310';
const UA = 'bloodbase-auth-test';
const POOL = 32; // auth pool size for BLOODBASE_WORKERS=64: max(workers / 2, 2)

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) passed++;
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).slice(0, 400) : ''}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const sha1 = (pw) => crypto.createHash('sha1').update(pw, 'utf8').digest('hex').toUpperCase();
const parts = (pw) => { const h = sha1(pw); return { prefix: h.slice(0, 5), suffix: h.slice(5) } };
const OTHER_SUFFIX = '0018A45C4D1DEF81644B54AB7F969B88D65';
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);
const hs = (payload) => {
  const i = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`;
  return `${i}.${crypto.createHmac('sha256', SECRET).update(i).digest('base64url')}`;
};
const svc = hs({ role: 'service_role', aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 });

let addrSeq = 0;
async function call(method, p, body, token, extra = {}, ms = 30000) {
  const headers = {
    'X-Forwarded-For': `10.9.${Math.floor(addrSeq / 250)}.${++addrSeq % 250 + 1}`,
    ...extra
  };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const r = await fetch(BASE + p, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual', signal: AbortSignal.timeout(ms)
    });
    const text = await r.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: r.status, body: parsed, text };
  } catch (e) { return { status: 0, body: String(e), text: String(e) }; }
}
const weakReasons = (r) => r.body?.weak_password?.reasons || r.body?.weak_password?.message || null;
const signup = (email, pw, extra = {}) => call('POST', '/signup', { email, password: pw }, null, extra);
const signin = (email, pw) => call('POST', '/token?grant_type=password', { email, password: pw });

// --- local stand-in for GET /range/<five uppercase hex digits> ------------
const standin = {
  mode: 'not_listed',
  suffix: OTHER_SUFFIX,
  delayMs: 0,
  seen: [],
  requestedPrefixes: new Set(),
  endlessSockets: new Set(),
  openSockets: new Set()
};

function rangeBody(mode, suffix) {
  const good = `${suffix}:3\r\n${OTHER_SUFFIX}:1\r\n`;
  const absent = `${OTHER_SUFFIX}:1\r\n${'B'.repeat(35)}:9\r\n`;
  switch (mode) {
    case 'listed': return good;
    case 'not_listed': return absent;
    case 'count0': return `${suffix}:0\r\n${OTHER_SUFFIX}:0\r\n`;
    case 'lower': return `${suffix.toLowerCase()}:5\r\n`;
    case 'upper': return `${suffix}:5\r\n`;
    case 'padding_only': {
      const out = [];
      for (let i = 0; i < 900; i++) out.push(`${i.toString(16).padStart(4, '0').repeat(9).slice(0, 35)}:0`);
      return out.join('\r\n') + '\r\n';
    }
    case 'padding_match': {
      const out = [`${suffix}:2`];
      for (let i = 0; i < 900; i++) out.push(`${i.toString(16).padStart(4, '0').repeat(9).slice(0, 35)}:0`);
      return out.join('\r\n') + '\r\n';
    }
    case 'cut': return `${suffix}:1\r\n0018A45C4D1DE`; // ends mid-line
    case 'html': return '<!DOCTYPE html><html><body>502 Bad Gateway</body></html>\r\n';
    case 'not_pwned_crlf': return absent;
    default: return absent;
  }
}

const proxy = http.createServer((req, res) => {
  standin.seen.push({ method: req.method, url: req.url, headers: req.headers });
  const m = /^\/range\/([0-9A-F]{5})$/.exec(req.url || '');
  if (!m) { res.writeHead(404); res.end('not found'); return }
  standin.requestedPrefixes.add(m[1]);
  if (!standin.openSockets.has(req.socket)) {
    standin.openSockets.add(req.socket);
    req.socket.once('close', () => standin.openSockets.delete(req.socket));
  }
  const answer = () => {
    const mode = standin.mode;
    if (mode === 'never') return; // no byte ever arrives
    if (mode === 'close') { req.socket.destroy(); return }
    if (mode === '500') { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('upstream error'); return }
    if (mode === '429') { res.writeHead(429, { 'content-type': 'text/plain' }); res.end('rate limited'); return }
    if (mode === 'redirect') {
      res.writeHead(302, { location: 'https://elsewhere.example/range/' + m[1] });
      res.end('');
      return
    }
    if (mode === 'endless') {
      res.writeHead(200, { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' });
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) { clearInterval(timer); return }
        res.write(`${OTHER_SUFFIX}:1\r\n`);
      }, 80);
      standin.endlessSockets.add(timer);
      res.on('close', () => { clearInterval(timer); standin.endlessSockets.delete(timer) });
      return
    }
    const body = Buffer.from(rangeBody(mode, standin.suffix), 'utf8');
    if (mode === 'cut_length') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(body.length + 100) });
      res.end(body.subarray(0, body.length - 12));
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(body.length) });
    res.end(body);
  };
  if (standin.delayMs > 0) setTimeout(answer, standin.delayMs);
  else answer();
});

// --- server under test ---------------------------------------------------
let server = null, serverErr = '';
async function portBusy(p = PORT) {
  try { await fetch(`http://127.0.0.1:${p}/health`, { signal: AbortSignal.timeout(400) }); return true }
  catch { return false }
}
async function start(extra = {}) {
  if (await portBusy()) throw new Error(`port ${PORT} is in use`);
  serverErr = '';
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '5455', POSTGRES_DB: DB, POSTGRES_PASSWORD: 'spec',
    JWT_SECRET: SECRET, BLOODBASE_PORT: String(PORT), BLOODBASE_WORKERS: '64',
    BLOODBASE_SUPERVISE: 'false', BLOODBASE_REQUIRE_APIKEY: 'false',
    BLOODBASE_SETUP: 'false', ENABLE_ANONYMOUS_USERS: 'true',
    SITE_URL: 'http://localhost:3000', SUPABASE_PUBLIC_URL: `http://127.0.0.1:${PORT}`,
    RATE_LIMIT_HEADER: 'X-Forwarded-For',
    GOTRUE_PASSWORD_HIBP_ENABLED: 'true',
    GOTRUE_PASSWORD_HIBP_USER_AGENT: UA,
    BLOODBASE_PASSWORD_HIBP_URL: `http://127.0.0.1:${STANDIN_PORT}`,
    ...extra
  };
  server = spawn(BIN, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', d => { serverErr += d });
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) break;
    if (await portBusy()) return true;
    await sleep(100);
  }
  throw new Error(`server did not start: ${serverErr}`);
}
async function stop() {
  if (!server) return;
  const s = server; server = null;
  if (s.exitCode === null) {
    s.kill('SIGTERM');
    await new Promise(r => { const t = setTimeout(() => { s.kill('SIGKILL'); r() }, 4000); s.once('exit', () => { clearTimeout(t); r() }) });
  }
  for (const timer of standin.endlessSockets) clearInterval(timer);
  standin.endlessSockets.clear();
  for (const sock of standin.openSockets) sock.destroy();
  standin.openSockets.clear();
}
const restart = async (extra = {}) => { await stop(); await start(extra) };
process.on('exit', () => { if (server && server.exitCode === null) server.kill('SIGKILL') });

const runTag = Date.now().toString(36);
let tag = 0;
const uniquePw = (label) => `hibp!${label.replace(/[^a-zA-Z0-9]/g, '')}-${++tag}-Xy9`;
const uniqueEmail = (label) => `hibp.${runTag}.${label.replace(/[^a-zA-Z0-9]/g, '')}.${++tag}@example.com`;
function setMode(mode, pw, extra = {}) {
  standin.mode = mode;
  standin.suffix = pw ? parts(pw).suffix : OTHER_SUFFIX;
  standin.delayMs = extra.delayMs ?? 0;
}
const rangeCalls = (pw) => standin.seen.filter(x => x.url === `/range/${parts(pw).prefix}`).length;

async function expectRefusal(name, pw, expectedReasons = ['pwned'], extra = {}) {
  setMode('listed', pw, extra);
  const email = uniqueEmail(name);
  const r = await signup(email, pw, extra.headers);
  const reasons = weakReasons(r);
  check(name, r.status === 422 && r.body?.error_code === 'weak_password' &&
    expectedReasons.every(x => (Array.isArray(reasons) ? reasons : []).includes(x)),
    `${email} -> ${r.status} ${r.text.slice(0, 200)}`);
  return r;
}

async function main() {
  if (!process.env.AUTH_BIN) {
    try { execFileSync('blood', ['build', '-o', BIN], { stdio: 'inherit' }) }
    catch { console.error('build failed; run blood build -o ' + BIN); process.exit(2) }
  }
  await new Promise(r => proxy.listen(STANDIN_PORT, '127.0.0.1', r));
  await start();

  // 1. Basic listed / not listed / count 0 / padding / casing / CRLF.
  const pwListed = uniquePw('listed');
  await expectRefusal('listed password is refused with pwned', pwListed);
  check('first request body is not sent to the stand-in',
    !standin.seen.some(x => JSON.stringify(x.headers).includes(pwListed) || JSON.stringify(x.headers).includes(sha1(pwListed))));

  const pwClean = uniquePw('clean');
  setMode('not_listed', pwClean);
  let r = await signup(uniqueEmail('clean'), pwClean);
  check('unlisted password is accepted', r.status === 200 && r.body?.access_token, r.text);
  const cleanToken = r.body?.access_token;
  const cleanEmail = uniqueEmail('cleanuser');
  setMode('not_listed', pwClean);
  r = await signup(cleanEmail, pwClean);
  check('second unlisted user is accepted', r.status === 200, r.text);

  const pwZero = uniquePw('zero');
  setMode('count0', pwZero);
  r = await signup(uniqueEmail('zero'), pwZero);
  check('entry with count 0 does not count as pwned', r.status === 200, r.text);

  const pwPadClean = uniquePw('padclean');
  setMode('padding_only', pwPadClean);
  r = await signup(uniqueEmail('padclean'), pwPadClean);
  check('padded answer without a match is accepted', r.status === 200, r.text);

  const pwPadHit = uniquePw('padhit');
  setMode('padding_match', pwPadHit);
  r = await signup(uniqueEmail('padhit'), pwPadHit);
  check('padded answer with a real match is refused',
    r.status === 422 && r.body?.error_code === 'weak_password' && (r.body?.weak_password?.reasons || []).includes('pwned'), r.text);

  const pwLower = uniquePw('lower');
  setMode('lower', pwLower);
  r = await signup(uniqueEmail('lower'), pwLower);
  check('lower-case hex suffix matches', r.status === 422 && (r.body?.weak_password?.reasons || []).includes('pwned'), r.text);

  const pwUpper = uniquePw('upper');
  setMode('upper', pwUpper);
  r = await signup(uniqueEmail('upper'), pwUpper);
  check('upper-case hex suffix matches', r.status === 422 && (r.body?.weak_password?.reasons || []).includes('pwned'), r.text);

  // 2. Cache: two signups with the same password ask once.
  const pwCache = uniquePw('cache');
  setMode('listed', pwCache);
  const before = standin.seen.length;
  const c1 = await signup(uniqueEmail('cache1'), pwCache);
  const c2 = await signup(uniqueEmail('cache2'), pwCache);
  const cacheHits = standin.seen.slice(before).filter(x => x.url === `/range/${parts(pwCache).prefix}`).length;
  check('cache serves the same password without a second range request',
    cacheHits === 1 && c1.status === 422 && c2.status === 422, `requests=${cacheHits}`);

  // 3. Password change (PUT /user), admin create and update.
  const pwChange = uniquePw('change');
  setMode('listed', pwChange);
  r = await call('PUT', '/user', { password: pwChange }, cleanToken);
  check('PUT /user refuses a leaked password',
    r.status === 422 && (r.body?.weak_password?.reasons || []).includes('pwned'), r.text);

  const pwAdmin = uniquePw('admin');
  setMode('listed', pwAdmin);
  r = await call('POST', '/admin/users', { email: uniqueEmail('admin'), password: pwAdmin }, svc);
  check('admin create refuses a leaked password',
    r.status === 422 && (r.body?.weak_password?.reasons || []).includes('pwned'), r.text);

  const pwAdminClean = uniquePw('adminclean');
  setMode('not_listed', pwAdminClean);
  const created = await call('POST', '/admin/users', { email: uniqueEmail('adminclean'), password: pwAdminClean }, svc);
  check('admin create accepts a clean password', created.status === 200 && created.body?.id, created.text);
  const pwAdminUpd = uniquePw('adminupd');
  setMode('listed', pwAdminUpd);
  r = await call('PUT', `/admin/users/${created.body?.id || '00000000-0000-0000-0000-000000000000'}`,
    { password: pwAdminUpd }, svc);
  check('admin update refuses a leaked password',
    r.status === 422 && (r.body?.weak_password?.reasons || []).includes('pwned'), r.text);

  // 4. Anonymous signups and requests without a password never ask the range service.
  setMode('listed', pwListed);
  const seenBeforeAnon = standin.seen.length;
  r = await call('POST', '/signup', {}, null);
  check('anonymous signup does not use the leak check', r.status === 200 && standin.seen.length === seenBeforeAnon, r.text);
  r = await call('POST', '/signup', { email: uniqueEmail('nopw') }, null);
  check('signup without a password does not use the leak check', r.status === 400 && standin.seen.length === seenBeforeAnon, r.text);

  // 5. Combined reasons: length, characters and pwned together.
  await restart({ GOTRUE_PASSWORD_MIN_LENGTH: '12', GOTRUE_PASSWORD_REQUIRED_CHARACTERS: '0123456789' });
  const pwCombo = 'short';
  setMode('listed', pwCombo);
  r = await signup(uniqueEmail('combo'), pwCombo);
  check('pwned joins length and characters reasons',
    r.status === 422 && ['length', 'characters', 'pwned'].every(x => (r.body?.weak_password?.reasons || []).includes(x)), r.text);

  // 6. Fail open: malformed / cut / endless / slow / 500 / 429 / HTML / redirect.
  // Each broken answer gets a fresh server so the three-failure breaker never hides a mode.
  const badModes = ['cut', 'cut_length', 'endless', 'slow', '500', '429', 'html', 'redirect'];
  for (const mode of badModes) {
    await restart();
    const pwBad = uniquePw('open_' + mode);
    setMode(mode, pwBad, { delayMs: mode === 'slow' ? 6000 : 0 });
    const t0 = Date.now();
    r = await signup(uniqueEmail('open_' + mode), pwBad);
    const ms = Date.now() - t0;
    const calls = rangeCalls(pwBad);
    check(`fail open allows ${mode} (${ms} ms, ${calls} range call${calls === 1 ? '' : 's'})`,
      r.status === 200 && r.body?.access_token, r.text);
    if (mode === 'endless') check('endless answer is stopped by the 5 s limit in one call', ms < 8000 && ms >= 4500 && calls === 1, `${ms} ms, ${calls} calls`);
    if (mode === 'slow') check('too-slow answer is stopped by the 5 s limit', ms >= 4500 && ms < 8000, `${ms} ms`);
  }

  // 7. Sign-in warning waits at most one second; wrong password never asks the service.
  await restart();
  const pwSignin = uniquePw('signin');
  const emailSignin = uniqueEmail('signin');
  setMode('not_listed', pwSignin);
  r = await signup(emailSignin, pwSignin);
  check('sign-in test user exists', r.status === 200, r.text);
  await restart(); // clear the cache without removing the user
  setMode('listed', pwSignin);
  r = await signin(emailSignin, pwSignin);
  check('sign-in returns a session with a weak_password object, not a refusal',
    r.status === 200 && !!r.body?.access_token &&
    (r.body?.weak_password?.reasons || []).includes('pwned'), r.text);

  await restart();
  const pwSlowSignin = uniquePw('slowsignin');
  const emailSlowSignin = uniqueEmail('slowsignin');
  setMode('not_listed', pwSlowSignin);
  r = await signup(emailSlowSignin, pwSlowSignin);
  check('slow sign-in test user exists', r.status === 200, r.text);
  await restart();
  setMode('slow', pwSlowSignin, { delayMs: 6000 });
  const tSignin = Date.now();
  r = await signin(emailSlowSignin, pwSlowSignin);
  const msSignin = Date.now() - tSignin;
  check(`sign-in warning waits at most 1 s (${msSignin} ms)`,
    r.status === 200 && msSignin >= 900 && msSignin < 2500 && r.body?.weak_password === null,
    `${r.status} ${msSignin} ms ${r.text.slice(0, 200)}`);
  const seenWrong = standin.seen.length;
  r = await signin(emailSlowSignin, 'definitely-wrong-password');
  check('wrong password makes no request to the leak service',
    r.status === 400 && standin.seen.length === seenWrong, `${r.status} ${r.text.slice(0, 160)}`);

  // 8. Fail closed: the same broken answers refuse with a clear 5xx.
  for (const mode of badModes.filter(m => m !== 'endless')) {
    await restart({ GOTRUE_PASSWORD_HIBP_FAIL_CLOSED: 'true' });
    const pwBad = uniquePw('closed_' + mode);
    setMode(mode, pwBad, { delayMs: mode === 'slow' ? 6000 : 0 });
    r = await signup(uniqueEmail('closed_' + mode), pwBad);
    check(`fail closed refuses ${mode} with 5xx`,
      r.status >= 500 && r.status <= 599 && !JSON.stringify(r.body).includes(pwBad), r.text);
  }
  await restart({ GOTRUE_PASSWORD_HIBP_FAIL_CLOSED: 'true' });
  const pwGoodClosed = uniquePw('goodclosed');
  setMode('not_listed', pwGoodClosed);
  r = await signup(uniqueEmail('goodclosed'), pwGoodClosed);
  check('fail closed accepts a clean answer', r.status === 200, r.text);

  // 9. A slow sign-in never holds an auth-pool connection: 32 simultaneous slow sign-ins
  // with BLOODBASE_WORKERS=64 (pool of 32) and another auth request that needs the database.
  await restart({ BLOODBASE_WORKERS: '64' });
  setMode('not_listed', pwClean);
  r = await signin(cleanEmail, pwClean);
  check('pool test user signed in before the service slowed', r.status === 200, r.text);
  const tokenForDb = r.body?.access_token;
  const poolUsers = [];
  for (let i = 0; i < POOL; i++) {
    const pw = uniquePw('pool');
    const email = uniqueEmail('pool');
    r = await signup(email, pw);
    if (r.status === 200) poolUsers.push({ email, pw });
  }
  check('32 pool test users were created', poolUsers.length === POOL, `${poolUsers.length}`);
  await restart({ BLOODBASE_WORKERS: '64' }); // clear cached verdicts before slowing the service
  setMode('not_listed', 'unused', { delayMs: 2000 });
  // Every sign-in needs a distinct password so each one asks the service.
  const slowSignins = [];
  const tPool = Date.now();
  for (const u of poolUsers) {
    slowSignins.push(signin(u.email, u.pw).then(res => res.status));
  }
  await sleep(250);
  const tProbe = Date.now();
  const probe = await call('GET', '/user', undefined, tokenForDb, {}, 5000);
  const probeMs = Date.now() - tProbe;
  check(`another auth DB request answers at once during ${POOL} slow sign-ins (${probeMs} ms)`,
    probe.status === 200 && probeMs < 800, `${probe.status} ${probeMs} ms ${probe.text.slice(0, 160)}`);
  const poolStatuses = await Promise.all(slowSignins);
  check(`${POOL} slow sign-ins all finish quickly`,
    poolStatuses.every(s => s === 200) && Date.now() - tPool < 4000,
    `statuses=${poolStatuses.filter(s => s !== 200).join(',')} total=${Date.now() - tPool} ms`);

  // 10. An outage that never answers: 40 sign-ins one after another, at most 3 wait.
  await restart({ BLOODBASE_WORKERS: '8' });
  const outageUsers = [];
  setMode('not_listed', 'unused');
  for (let i = 0; i < 40; i++) {
    const pw = uniquePw('outage');
    const email = uniqueEmail('outage');
    r = await signup(email, pw);
    if (r.status === 200) outageUsers.push({ email, pw });
  }
  check('40 distinct outage users were created', outageUsers.length === 40, `${outageUsers.length}`);
  await restart({ BLOODBASE_WORKERS: '8' }); // clear cached verdicts before the outage
  setMode('never');
  const seenBeforeOutage = standin.seen.length;
  let waited = 0, outageOk = 0, worstOutage = 0;
  for (const u of outageUsers) {
    const t = Date.now();
    r = await signin(u.email, u.pw);
    const ms = Date.now() - t;
    if (ms >= 700) waited++;
    worstOutage = Math.max(worstOutage, ms);
    if (r.status === 200 && r.body?.access_token) outageOk++;
  }
  const outageCalls = standin.seen.length - seenBeforeOutage;
  check(`never-answering service: at most 3 of 40 sign-ins wait (waited=${waited}, calls=${outageCalls}, worst=${worstOutage} ms)`,
    waited <= 3 && outageCalls <= 3 && outageOk === 40,
    `waited=${waited} calls=${outageCalls} ok=${outageOk}`);

  // Fail closed follows the same breaker: three failures then immediate refusals.
  await restart({ GOTRUE_PASSWORD_HIBP_FAIL_CLOSED: 'true' });
  setMode('never');
  let closedWaited = 0;
  for (let i = 0; i < 5; i++) {
    const t = Date.now();
    r = await signup(uniqueEmail('breakerclosed'), uniquePw('breakerclosed'));
    if (Date.now() - t >= 3000) closedWaited++;
    if (r.status < 500 || r.status > 599) break;
  }
  check(`fail-closed breaker stops waiting after three failures (waited=${closedWaited})`,
    closedWaited <= 3 && r.status >= 500 && r.status <= 599, r.text.slice(0, 160));

  // After 30 s one request probes while concurrent ones do not wait; success resets it.
  await restart();
  const probeUsers = [];
  setMode('not_listed', 'unused');
  for (let i = 0; i < 12; i++) {
    const pw = uniquePw('halfopen');
    const email = uniqueEmail('halfopen');
    r = await signup(email, pw);
    if (r.status === 200) probeUsers.push({ email, pw });
  }
  await restart(); // clear cached verdicts so the sign-ins actually ask the broken service
  setMode('never');
  for (let i = 0; i < 3; i++) await signin(probeUsers[i].email, probeUsers[i].pw);
  const seenBeforeHalf = standin.seen.length;
  setMode('not_listed', 'unused', { delayMs: 700 });
  await sleep(30_500);
  const halfStart = Date.now();
  const half = [];
  for (let i = 3; i < 11; i++) half.push(signin(probeUsers[i].email, probeUsers[i].pw).then(res => ({ status: res.status, at: Date.now() - halfStart })));
  const halfResults = await Promise.all(half);
  const halfCalls = standin.seen.length - seenBeforeHalf;
  const fast = halfResults.filter(x => x.status === 200 && x.at < 400).length;
  check(`after the 30 s window one probe runs while ${fast} other sign-ins do not wait (calls=${halfCalls})`,
    halfCalls === 1 && fast === 7 && halfResults.every(x => x.status === 200),
    `calls=${halfCalls} fast=${fast} statuses=${halfResults.map(x => x.status).join(',')}`);
  const pwReset = uniquePw('reset');
  const emailReset = uniqueEmail('reset');
  setMode('listed', pwReset);
  r = await signup(emailReset, pwReset);
  check('a successful probe resets the breaker',
    r.status === 422 && (r.body?.weak_password?.reasons || []).includes('pwned'), r.text.slice(0, 200));

  // 11. Admin precheck only after the service role is known; >72 bytes never ask.
  await restart();
  setMode('listed', uniquePw('adminrole'));
  const seenBeforeAdmin = standin.seen.length;
  r = await call('POST', '/admin/users', { email: uniqueEmail('notadmin'), password: uniquePw('notadmin') }, cleanToken);
  check('non-service-role admin call is refused without asking the leak service',
    r.status === 403 && standin.seen.length === seenBeforeAdmin, `${r.status} ${r.text.slice(0, 160)}`);
  const seenBeforeLink = standin.seen.length;
  r = await call('POST', '/admin/generate_link',
    { type: 'signup', email: uniqueEmail('notadminlink'), password: uniquePw('notadminlink') }, cleanToken);
  check('non-service-role generate_link is refused without asking the leak service',
    r.status === 403 && standin.seen.length === seenBeforeLink, `${r.status} ${r.text.slice(0, 160)}`);
  const seenBeforeLong = standin.seen.length;
  r = await signup(uniqueEmail('toolong'), 'A'.repeat(73));
  check('password longer than 72 bytes is refused without asking',
    r.status === 400 && r.body?.error_code === 'validation_failed' && standin.seen.length === seenBeforeLong,
    `${r.status} ${r.text.slice(0, 160)}`);
  await restart({ GOTRUE_PASSWORD_HIBP_FAIL_CLOSED: 'true' });
  setMode('500');
  const seenBeforeLongClosed = standin.seen.length;
  r = await signup(uniqueEmail('toolongclosed'), 'A'.repeat(73));
  check('over-long password is 400 even when fail-closed is on and the service is broken',
    r.status === 400 && standin.seen.length === seenBeforeLongClosed, `${r.status} ${r.text.slice(0, 160)}`);

  // 12. One source of weak-password text and reasons; metadata keeps a look-alike ending.
  await restart();
  const weakPw = 'weakpass123';
  const note = '"weak_password":null}';
  setMode('500', weakPw);
  r = await call('POST', '/signup', { email: uniqueEmail('metadata'), password: weakPw, data: { note } });
  check('fail-open signup with a look-alike metadata note succeeds', r.status === 200, r.text);
  const metaEmail = r.body?.user?.email;
  await restart();
  setMode('listed', weakPw);
  r = await signin(metaEmail, weakPw);
  check('sign-in replaces only the final weak_password suffix, not user metadata',
    r.status === 200 && r.body?.user?.user_metadata?.note === note &&
    (r.body?.weak_password?.reasons || []).includes('pwned'), r.text.slice(-400));
  const signinWeak = r.body?.weak_password;
  setMode('listed', weakPw);
  r = await signup(uniqueEmail('samesource'), weakPw);
  check('sign-in warning and new-password refusal share the same reasons and message',
    r.status === 422 && JSON.stringify(r.body?.weak_password?.reasons) === JSON.stringify(signinWeak?.reasons) &&
    r.body?.msg === signinWeak?.message,
    `${r.status} ${r.text.slice(0, 300)} vs ${JSON.stringify(signinWeak)}`);

  // 13. The generic outage log line has status 503.
  await restart({ MCP_ENABLED: 'true' });
  setMode('500');
  r = await signup(uniqueEmail('logstatus'), uniquePw('logstatus'));
  check('log-status outage request was fail-open', r.status === 200, r.text);
  const logsResp = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
    method: 'POST',
    headers: { apikey: svc, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_logs', arguments: { service: 'auth', last_minutes: 5 } }
    }),
    signal: AbortSignal.timeout(10000)
  });
  const logText = await logsResp.text();
  const inner = (() => { try { return JSON.parse(logText).result?.content?.[0]?.text ?? '' } catch { return '' } })();
  const startTag = '<untrusted-data>\n';
  const s = inner.indexOf(startTag);
  const e = inner.lastIndexOf('\n</untrusted-data>');
  let entries = [];
  if (s >= 0 && e > s) {
    try { entries = JSON.parse(inner.slice(s + startTag.length, e)).entries || [] } catch {}
  }
  const warn = entries.find(x => x.path === '/hibp/unavailable');
  check('the /hibp/unavailable log line has status 503',
    warn && warn.status === 503, `${logsResp.status} ${JSON.stringify(entries)}`);

  // 14. 50 simultaneous sign-ups while the stand-in is slow; another endpoint stays fast.
  await restart();
  standin.mode = 'not_listed';
  standin.delayMs = 1500;
  const burst = [];
  const t0 = Date.now();
  for (let i = 0; i < 50; i++) {
    burst.push(signup(uniqueEmail('burst'), uniquePw('burst')).then(r => r.status));
  }
  const prober = (async () => {
    let worst = 0;
    for (let i = 0; i < 10; i++) {
      try {
        const a = Date.now();
        const h = await fetch(HEALTH, { signal: AbortSignal.timeout(5000) });
        const b = Date.now();
        const s = await fetch(BASE + '/settings', { signal: AbortSignal.timeout(5000) });
        worst = Math.max(worst, b - a, Date.now() - a);
        if (!h.ok || !s.ok) worst = 99999;
      } catch { worst = 99999 }
      await sleep(120);
    }
    return worst;
  })();
  const statuses = await Promise.all(burst);
  const worstProbe = await prober;
  check('50 simultaneous slow sign-ups all complete', statuses.every(s => s === 200),
    `statuses=${statuses.filter(s => s !== 200).join(',')}`);
  check('health and /settings answer quickly during the burst', worstProbe < 1200, `worst=${worstProbe} ms`);
  console.log(`-- burst: 50 sign-ups in ${Date.now() - t0} ms, worst other-endpoint probe ${worstProbe} ms`);
  await stop();

  // 15. The stand-in never saw anything but five hex digits and expected headers.
  const badPaths = standin.seen.filter(x => !/^\/range\/[0-9A-F]{5}$/.test(x.url));
  const badHeaders = standin.seen.filter(x =>
    x.method !== 'GET' ||
    x.headers['add-padding'] !== 'true' ||
    x.headers['user-agent'] !== UA ||
    Object.keys(x.headers).some(k => /password|hash|token|authorization/i.test(k)));
  check('stand-in saw only GET /range/<5 hex digits>, Add-Padding: true and the configured UA',
    badPaths.length === 0 && badHeaders.length === 0,
    `badPaths=${JSON.stringify(badPaths.slice(0, 3))} badHeaders=${JSON.stringify(badHeaders.slice(0, 3))}`);
  check('no request carried a password or a full SHA-1 hash',
    !standin.seen.some(x => {
      const s = JSON.stringify(x);
      return /[0-9A-F]{40}/i.test(s) || /hibp!/i.test(s);
    }));
  console.log(`${passed}/${passed + failed} pwned-password checks passed (${standin.seen.length} stand-in requests)`);
  await new Promise(r => proxy.close(r));
  process.exit(failed ? 1 : 0);
}

main().catch(async e => {
  console.error(e);
  await stop();
  await new Promise(r => proxy.close(r));
  process.exit(1);
});
