// A frozen PostgreSQL (docker pause), with BLOODBASE_STATEMENT_TIMEOUT=5000 and the server on
// port 8153: workers, health, readiness, dashboard files, recovery and atomicity.
// Run from a folder that has node_modules or with plain Node 18+ (no extra packages needed).
import { execFileSync, execSync } from 'node:child_process';

const U = process.env.BLOODBASE_URL || 'http://localhost:8153';
const BOX = process.env.PG_CONTAINER || 'bb-freeze';
const PUB = 'sb_publishable_abcdefghijklmnopqrstuvwx';
const SEC = 'sb_secret_abcdefghijklmnopqrstuvwx';
const sleep = ms => new Promise(f => setTimeout(f, ms));
const sql = q => execFileSync('docker', ['exec', BOX, 'psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-tAc', q], { encoding: 'utf8' }).trim();
const pause = () => execSync(`docker pause ${BOX}`);
const unpause = () => execSync(`docker unpause ${BOX}`);

let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('ok  ', name); }
  else { fail++; console.log('FAIL', name, detail === undefined ? '' : JSON.stringify(detail).slice(0, 500)); }
};

async function get(path, headers = {}, ms = 20000) {
  const t = Date.now();
  try {
    const r = await fetch(U + path, { headers, signal: AbortSignal.timeout(ms) });
    const text = await r.text();
    return { status: r.status, ms: Date.now() - t, text, time: t };
  } catch (e) {
    return { status: 0, ms: Date.now() - t, text: String(e.name || e), error: String(e.name || e), time: t };
  }
}

async function post(path, body, headers = {}, ms = 20000) {
  const t = Date.now();
  try {
    const r = await fetch(U + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body,
      signal: AbortSignal.timeout(ms)
    });
    const text = await r.text();
    return { status: r.status, ms: Date.now() - t, text, time: t };
  } catch (e) {
    return { status: 0, ms: Date.now() - t, text: String(e.name || e), error: String(e.name || e), time: t };
  }
}

const read = (ms = 20000) => get('/rest/v1/freeze_read?select=id&id=eq.1', { apikey: SEC }, ms);
const conns = () => {
  const [active, total] = sql("select count(*) filter (where state='active') || '|' || count(*) from pg_stat_activity where datname='postgres' and application_name='bloodbase'").split('|').map(Number);
  return { active, total };
};

// Tables and functions used by this walk. DDL triggers the server's schema reload.
sql("create table if not exists public.freeze_read(id int primary key, v text)");
sql("insert into public.freeze_read values (1, 'seed') on conflict (id) do nothing");
sql("create table if not exists public.freeze_half(id int primary key, note text)");
sql("truncate public.freeze_half");
sql("create or replace function public.freeze_half_run() returns void language plpgsql as $$ begin insert into public.freeze_half values (1, 'a'); perform pg_sleep(30); insert into public.freeze_half values (2, 'b'); end $$");
sql("create or replace function public.freeze_sleep3() returns void language sql as $$ select pg_sleep(3) $$");
sql("grant execute on function public.freeze_half_run() to service_role");
sql("grant execute on function public.freeze_sleep3() to service_role");
sql("notify pgrst, 'reload schema'");
await sleep(700);

// 1. Things that must work before anything is frozen.
let r = await read();
ok('normal read', r.status === 200 && r.text.includes('"id"'), [r.status, r.text]);
r = await get('/health');
ok('/health answers 200 at once', r.status === 200 && r.ms <= 100, r);
r = await get('/health/ready');
ok('/health/ready is 200 after an answer', r.status === 200 && r.ms <= 100, r);
r = await get('/');
ok('dashboard page', r.status === 200 && r.text.includes('Bloodbase'), [r.status, r.text.slice(0, 80)]);
r = await get('/assets/app.js');
ok('dashboard static asset', r.status === 200 && r.ms <= 100, [r.status, r.ms]);
// Exercise auth and storage once so their one-time schema work is done before the freeze.
r = await post('/auth/v1/token?grant_type=password', JSON.stringify({ email: 'nobody@example.com', password: 'wrong' }), { apikey: PUB });
ok('auth answers before the freeze', r.status === 400, [r.status, r.text.slice(0, 120)]);
r = await get('/storage/v1/bucket', { apikey: SEC, authorization: `Bearer ${SEC}` });
ok('storage answers before the freeze', r.status === 200, [r.status, r.text.slice(0, 120)]);
const beforeSlow = conns();

// 2. Eight pg_sleep(3) beside normal reads: normal reads stay fast and all 200.
const slowReads = [];
let slowStop = false;
let slowBad = 0, slowMax = 0, slowReadyBad = 0;
const slowWatch = (async () => {
  while (!slowStop) {
    const a = await read(5000);
    slowMax = Math.max(slowMax, a.ms);
    if (a.status !== 200) slowBad++;
    const h = await get('/health', {}, 1000);
    if (h.status !== 200 || h.ms > 100) slowBad++;
    const ready = await get('/health/ready', {}, 1000);
    if (ready.status !== 200) slowReadyBad++;
    await sleep(100);
  }
})();
const sleepers = [];
for (let i = 0; i < 8; i++) {
  sleepers.push(post('/rest/v1/rpc/freeze_sleep3', '{}', { apikey: SEC }, 10000));
}
const slowResults = await Promise.all(sleepers);
slowStop = true;
await slowWatch;
ok('8 pg_sleep(3) all succeed', slowResults.every(x => x.status === 200 || x.status === 204), slowResults.map(x => [x.status, x.ms, x.text.slice(0, 80)]));
ok('normal reads beside pg_sleep all 200 and quick', slowBad === 0 && slowMax < 1000, { slowBad, slowMax });
ok('/health/ready stays 200 beside pg_sleep', slowReadyBad === 0, { slowReadyBad });
const beforeFreeze = conns();

// 3. Freeze for 25 s. Start a transaction that would write two rows if it committed.
const txn = post('/rest/v1/rpc/freeze_half_run', '{}', { apikey: SEC }, 15000);
let started = false;
for (let i = 0; i < 40; i++) {
  await sleep(50);
  if (conns().active > 0) { started = true; break; }
}
ok('the half transaction is running before the freeze', started, conns());
await sleep(250);

const t0 = Date.now();
pause();
// Put auth and storage on two workers before the REST burst takes the rest.
const authReq = post('/auth/v1/token?grant_type=password', JSON.stringify({ email: 'ann@example.com', password: 'correct horse 1' }), { apikey: PUB }, 15000);
const storageReq = get('/storage/v1/bucket', { apikey: SEC, authorization: `Bearer ${SEC}` }, 15000);
await sleep(50);
const burst = [];
for (let i = 0; i < 40; i++) burst.push(read(15000));

let healthMax = 0, healthBad = 0, pageMax = 0, pageBad = 0, readyDuring = [], fzStop = false;
const monitor = (async () => {
  let n = 0;
  while (!fzStop) {
    const h = await get('/health', {}, 1000);
    healthMax = Math.max(healthMax, h.ms);
    if (h.status !== 200 || h.ms > 100) healthBad++;
    if (n % 5 === 0) {
      const p = await get('/', {}, 1000);
      pageMax = Math.max(pageMax, p.ms);
      if (p.status !== 200 || p.ms > 200) pageBad++;
      const a = await get('/assets/app.js', {}, 1000);
      if (a.status !== 200) pageBad++;
      const ready = await get('/health/ready', {}, 1000);
      readyDuring.push([Date.now() - t0, ready.status]);
    }
    n++;
    await sleep(100);
  }
})();

const burstResults = await Promise.all(burst);
const authResult = await authReq;
const storageResult = await storageReq;
const txnResult = await txn;
const burstMax = Math.max(...burstResults.map(x => x.ms));
// One request may be the probe that tries the silent database, for up to 3 s more.
ok('40 requests during the freeze all answered within 11 s, one probe within 14 s', burstResults.every(x => x.status > 0 && x.ms <= 14000) && burstResults.filter(x => x.ms > 11000).length <= 1, { max: burstMax, worst: burstResults.map(x => [x.status, x.ms]).sort((a, b) => b[1] - a[1]).slice(0, 4) });
ok('each REST answer is 503 PGRST style', burstResults.every(x => x.status === 503 && (() => { try { return String(JSON.parse(x.text).code || '').startsWith('PGRST'); } catch (_) { return false; } })()), burstResults.slice(0, 2).map(x => [x.status, x.text.slice(0, 120)]));
ok('auth and storage were not queued past their own limit', authResult.ms <= 11500 && storageResult.ms <= 11500, [authResult.ms, storageResult.ms]);
ok('auth answers 503 in its own form', authResult.status === 503 && (() => { try { const j = JSON.parse(authResult.text); return j.code === 503 && typeof j.msg === 'string'; } catch (_) { return false; } })(), [authResult.status, authResult.ms, authResult.text.slice(0, 180)]);
ok('storage answers 503 in its own form', storageResult.status === 503 && (() => { try { const j = JSON.parse(storageResult.text); return j.statusCode === '503'; } catch (_) { return false; } })(), [storageResult.status, storageResult.ms, storageResult.text.slice(0, 180)]);
ok('the cut transaction request answers 503 within 11 s of the freeze', txnResult.status === 503 && txnResult.ms <= 11500, [txnResult.status, txnResult.ms, txnResult.text.slice(0, 160)]);

// Keep the freeze until 25 s, checking the reactor's answers the whole time.
while (Date.now() - t0 < 25000) await sleep(100);
fzStop = true;
await monitor;
ok('/health stayed 200 and under 100 ms for the whole freeze', healthBad === 0, { healthBad, healthMax });
ok('dashboard page and assets stayed 200 during the freeze', pageBad === 0, { pageBad, pageMax });
ok('/health/ready turned 503 during the freeze', readyDuring.some(([at, s]) => at > 6000 && s === 503), readyDuring.filter(([at]) => at > 4000).slice(0, 5));

// 4. Unpause and recover, with no restart.
const tUp = Date.now();
unpause();
let recovered = 0, recoveredMs = 0;
for (let i = 0; i < 40; i++) {
  const x = await read(3000);
  const ready = await get('/health/ready', {}, 1000);
  if (x.status === 200 && ready.status === 200) { recovered = x.status; recoveredMs = Date.now() - tUp; break; }
  await sleep(50);
}
ok('recovery within 2 s of unpausing', recovered === 200 && recoveredMs <= 2000, { recovered, recoveredMs });

// 5. The cut transaction left neither row behind.
await sleep(200);
const half = Number(sql('select count(*) from public.freeze_half'));
ok('the cut transaction applied no row', half === 0, { half });

// 6. No leaked connections, and the pool still has all its permits.
let after = conns();
for (let i = 0; i < 20 && after.active > 0; i++) { await sleep(100); after = conns(); }
ok('no active database connection leaked', after.active === 0, after);
ok('connection count did not grow', after.total <= beforeFreeze.total + 2, { beforeSlow, beforeFreeze, after });
const many = await Promise.all(Array.from({ length: 200 }, () => read(15000)));
ok('200 parallel requests all 200 after the freeze', many.every(x => x.status === 200), many.filter(x => x.status !== 200).slice(0, 3).map(x => [x.status, x.text.slice(0, 80)]));
const afterMany = conns();
ok('no active connection after the burst', afterMany.active === 0, afterMany);
console.log('numbers', JSON.stringify({ burstMax, healthMax, pageMax, recoveredMs, beforeSlow, beforeFreeze, after, afterMany, half }));

console.log(`${pass}/${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
