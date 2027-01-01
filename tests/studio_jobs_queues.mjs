// HTTP checks of the dashboard Cron and Queues pages: preview and schedule words, create, runs,
// edit, off and on, delete by name or id, message send/archive/delete/purge/drop, hostile input,
// login and CSRF, a 600,000-row run table with EXPLAIN, switched-off flags, foreign schemas and
// the pgmq extension. `node tests/studio_jobs_queues.mjs [url] [database]`
// Creates and removes only schema zz_jq and queues/jobs named zz_jq*. Uses ports 8480-8489.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

const root = new URL('..', import.meta.url).pathname;
const argUrl = process.argv[2] || '';
const db = process.argv[3] || 'jobs_ui';
const DB = 'bloodbase-dev-db';
const S = 'zz_jq';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = 0, all = 0;
const check = (name, pass, detail = '') => {
  all++;
  if (pass) ok++;
  else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 700) : JSON.stringify(detail).slice(0, 700));
};
const sql = (q) => execFileSync('docker', ['exec', DB, 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAtc', q], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sqlTry = (q) => { try { return { ok: true, out: sql(q) }; } catch (e) { return { ok: false, out: String(e.stderr ?? e.message) }; } };
const envFile = Object.fromEntries(fs.readFileSync(path.join(root, 'tools/dev.env'), 'utf8')
  .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l.includes('='))
  .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const servers = [];
function envFor(port, extra = {}) {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), `bb-jq-${port}-`));
  return {
    ...process.env, ...envFile,
    POSTGRES_DB: db, BLOODBASE_PORT: String(port), DASHBOARD_USERNAME: 'owner', DASHBOARD_PASSWORD: 'correct-horse-battery',
    BLOODBASE_STORAGE_DIR: store, BLOODBASE_SETUP: 'false', BLOODBASE_SUPERVISE: 'false',
    BLOODBASE_CRON: 'true', BLOODBASE_QUEUES: 'true', BLOODBASE_QUEUES_API: 'false',
    ...extra
  };
}
function binary() {
  if (process.env.JOBS_UI_BIN) return process.env.JOBS_UI_BIN;
  const bin = '/tmp/bb-jobs-ui';
  let newest = 0;
  const visit = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      if (['.git', 'node_modules', 'vendor', 'target'].includes(name)) continue;
      const p = path.join(dir, name), st = fs.statSync(p);
      if (st.isDirectory()) visit(p);
      else if (name.endsWith('.blood')) newest = Math.max(newest, st.mtimeMs);
    }
  };
  visit(root);
  if (!fs.existsSync(bin) || fs.statSync(bin).mtimeMs < newest) {
    const built = spawnSync('blood', ['build', '-o', bin], { cwd: root, encoding: 'utf8' });
    if (built.status !== 0) throw new Error(`build failed: ${built.stderr || built.stdout}`);
  }
  return bin;
}
async function startServer(port, extra = {}) {
  const log = path.join(os.tmpdir(), `bb-jq-server-${port}.log`);
  const fd = fs.openSync(log, 'w');
  const proc = spawn(binary(), [], { env: envFor(port, extra), stdio: ['ignore', fd, fd] });
  const srv = { proc, port, base: `http://127.0.0.1:${port}`, log, extra };
  servers.push(srv);
  for (let i = 0; i < 120; i++) {
    if (proc.exitCode !== null) break;
    try { if ((await fetch(srv.base + '/health')).ok) return srv; } catch {}
    await sleep(50);
  }
  throw new Error(`server ${port} did not start: ${fs.readFileSync(log, 'utf8')}`);
}
async function stopServer(srv) {
  if (!srv || srv.proc.exitCode !== null) return;
  const done = new Promise((r) => srv.proc.once('exit', r));
  srv.proc.kill('SIGTERM');
  await Promise.race([done, sleep(3000)]);
  if (srv.proc.exitCode === null) { try { srv.proc.kill('SIGKILL'); } catch {} await Promise.race([done, sleep(1000)]); }
}
async function waitFor(fn, ms = 8000, step = 80) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(step);
  }
  return false;
}
async function login(base) {
  const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) });
  if (r.status !== 200) throw new Error(`login ${r.status}: ${await r.text()}`);
  return (r.headers.get('set-cookie') ?? '').split(';')[0];
}
function client(base, cookie) {
  return async function call(p, body, headers = {}) {
    const init = body === undefined
      ? { headers: { cookie, ...headers } }
      : { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-bloodbase': '1', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) };
    const r = await fetch(base + p, init);
    const text = await r.text();
    let data = text;
    try { data = JSON.parse(text); } catch {}
    return { status: r.status, data, text, headers: r.headers };
  };
}

const clean = () => {
  sqlTry(`drop schema if exists ${S} cascade`);
  if (sqlTry("select to_regclass('cron.job') is not null").out === 't') {
    sqlTry("delete from cron.job_run_details where jobid in (select jobid from cron.job where coalesce(jobname,'') like 'zz_jq%') or jobid = 999001");
    sqlTry("delete from cron.job where coalesce(jobname,'') like 'zz_jq%'");
  }
  if (sqlTry("select to_regclass('pgmq.meta') is not null and coalesce(obj_description(to_regnamespace('pgmq')::oid,'pg_namespace'),'') = 'bloodbase-queues-1'").out === 't') {
    for (const name of sqlTry("select queue_name from pgmq.list_queues() where queue_name::text like 'zz_jq%'").out.split('\n').filter(Boolean)) {
      sqlTry(`select pgmq.drop_queue('${name.replaceAll("'", "''")}')`);
    }
  }
};
clean();

let mainStarted = null;
try {
  let base = argUrl;
  if (!base) {
    mainStarted = await startServer(8480, { BLOODBASE_SETUP: 'true' });
    base = mainStarted.base;
  }
  const cookie = await login(base);
  const call = client(base, cookie);
  const get = async (p) => { const r = await call(p); return r; };
  const refused = (name, r, code = '') => check(name, r.status === 400 && (code === '' || r.data?.error === code), r.data);

  // ---- login and CSRF ------------------------------------------------------
  check('no session, cron list', (await fetch(base + '/api/database/cron')).status === 401);
  check('no session, queues list', (await fetch(base + '/api/database/queues')).status === 401);
  check('no session, cron save', (await fetch(base + '/api/database/cron/save', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: '{}' })).status === 401);
  check('cron save needs the CSRF header', (await fetch(base + '/api/database/cron/save', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status === 403);
  check('cron switch needs the CSRF header', (await fetch(base + '/api/database/cron/switch', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status === 403);
  check('queues create needs the CSRF header', (await fetch(base + '/api/database/queues/create', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status === 403);
  check('queues send needs the CSRF header', (await fetch(base + '/api/database/queues/send', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status === 403);

  sql(`create schema ${S}; create table ${S}.probe (id serial primary key, note text not null);
       create function ${S}.tick() returns void language sql as $$ insert into ${S}.probe(note) values ('tick') $$;
       create function ${S}.with_arg(a int) returns void language sql as $$ select 1 $$;`);

  // ---- cron preview and list ----------------------------------------------
  const start = await get('/api/database/cron');
  check('cron overview is healthy', start.status === 200 && start.data.state === 'builtin' && start.data.source === 'bloodbase' && start.data.tables_ready === true && start.data.can_create === true && start.data.enabled === true, start.data);
  check('the job list does not carry the functions list', start.data.functions === undefined, start.data);
  const fns = await get('/api/database/cron/functions');
  const fnList = fns.data?.functions || [];
  check('cron functions route has no-argument functions and hides internal schemas',
    fns.status === 200 &&
    fnList.some((f) => f.schema === S && f.name === 'tick' && f.kind === 'f') &&
    !fnList.some((f) => f.schema === S && f.name === 'with_arg') &&
    !fnList.some((f) => f.schema === 'cron'), fnList);
  const pv = await get(`/api/database/cron/preview?schedule=${encodeURIComponent('*/5 * * * *')}`);
  check('preview returns five increasing UTC runs', pv.status === 200 && pv.data.next?.length === 5 && pv.data.next.every((v, i, a) => /^\d{4}-\d{2}-\d{2}T/.test(v) && (i === 0 || v > a[i - 1])), pv.data);
  refused('preview refuses a bad schedule', await get(`/api/database/cron/preview?schedule=${encodeURIComponent('not a cron')}`), 'bad_schedule');
  refused('preview refuses an empty schedule', await get('/api/database/cron/preview?schedule='), 'bad_schedule');

  // ---- cron create, list, one ---------------------------------------------
  const hostileName = `zz_jq 'cron' \\ "night" café 😀`;
  const sqlText = `insert into ${S}.probe(note) values ('tick ''q'' <b>text</b>')`;
  const made = await call('/api/database/cron/save', { name: hostileName, schedule: '*/5 * * * *', kind: 'sql', command: sqlText });
  check('create a named SQL job with hostile characters', made.status === 200 && made.data.done === true && /^\d+$/.test(String(made.data.id)), made.data);
  const jobId = String(made.data.id);
  const rowText = sql(`select jobname || '|' || schedule || '|' || command || '|' || active from cron.job where jobid = ${jobId}`);
  check('cron.job holds the exact name, schedule and command', rowText === `${hostileName}|*/5 * * * *|${sqlText}|true`, rowText);
  const fnJob = await call('/api/database/cron/save', { name: 'zz_jq_fn', schedule: '0 3 * * *', kind: 'function', function_schema: S, function_name: 'tick' });
  check('create a database function job', fnJob.status === 200 && sql(`select command from cron.job where jobid = ${Number(fnJob.data.id)}`) === `select "${S}"."tick"()`, fnJob.data);
  const list = await get('/api/database/cron');
  const listed = list.data.jobs.find((j) => j.id === jobId);
  check('cron list has name, schedule, words and shortened command', listed?.name === hostileName && listed.schedule === '*/5 * * * *' && listed.schedule_words === 'Every 5 minutes' && listed.command.includes('tick') && listed.active === true, listed);
  const one = await get(`/api/database/cron/one?id=${jobId}`);
  check('one job returns the full command', one.status === 200 && one.data.command === sqlText && one.data.schedule_words === 'Every 5 minutes', one.data);

  // ---- cron refusals -------------------------------------------------------
  refused('a duplicate job name is refused', await call('/api/database/cron/save', { name: hostileName, schedule: '* * * * *', kind: 'sql', command: 'select 1' }), 'name_taken');
  refused('a bad schedule is refused on save', await call('/api/database/cron/save', { name: 'zz_jq_bad', schedule: '99 * * * *', kind: 'sql', command: 'select 1' }), 'bad_schedule');
  refused('an empty SQL snippet is refused', await call('/api/database/cron/save', { name: 'zz_jq_bad', schedule: '* * * * *', kind: 'sql', command: '  ' }), 'bad_request');
  refused('a missing function is refused', await call('/api/database/cron/save', { name: 'zz_jq_bad', schedule: '* * * * *', kind: 'function', function_schema: S, function_name: 'nope' }), 'bad_function');
  refused('a function with arguments is refused', await call('/api/database/cron/save', { name: 'zz_jq_bad', schedule: '* * * * *', kind: 'function', function_schema: S, function_name: 'with_arg' }), 'bad_function');
  refused('a function in an excluded schema is refused', await call('/api/database/cron/save', { name: 'zz_jq_bad', schedule: '* * * * *', kind: 'function', function_schema: 'pg_catalog', function_name: 'version' }), 'bad_function');
  refused('a NUL in a job name is refused', await call('/api/database/cron/save', { name: 'zz_jq\u0000x', schedule: '* * * * *', kind: 'sql', command: 'select 1' }), 'bad_value');
  refused('a NUL in a SQL snippet is refused', await call('/api/database/cron/save', { name: 'zz_jq_bad', schedule: '* * * * *', kind: 'sql', command: 'select 1\u0000' }), 'bad_value');
  refused('an unknown job type is refused', await call('/api/database/cron/save', { name: 'zz_jq_bad', schedule: '* * * * *', kind: 'http', command: 'select 1' }), 'bad_request');
  check('refused creates left no jobs behind', sql("select count(*) from cron.job where jobname like 'zz_jq_bad%'") === '0');

  // ---- two creations of one name at once -----------------------------------
  sql(`create or replace function ${S}.zz_jq_slow() returns trigger language plpgsql as $$ begin perform pg_sleep(0.15); return new; end $$`);
  sql('drop trigger if exists zz_jq_slow on cron.job; create trigger zz_jq_slow before insert on cron.job for each row execute function ' + `${S}.zz_jq_slow()`);
  try {
    const raceA = call('/api/database/cron/save', { name: 'zz_jq_race', schedule: '*/5 * * * *', kind: 'sql', command: 'select 1' });
    const raceB = call('/api/database/cron/save', { name: 'zz_jq_race', schedule: '*/10 * * * *', kind: 'sql', command: 'select 2' });
    const [ra, rb] = await Promise.all([raceA, raceB]);
    const winners = [ra, rb].filter((r) => r.status === 200);
    const losers = [ra, rb].filter((r) => r.status !== 200);
    check('two simultaneous creates of one name give one winner and one name_taken',
      winners.length === 1 && losers.length === 1 && losers[0].status === 400 && losers[0].data?.error === 'name_taken', [ra.data, rb.data]);
    const winnerIsA = ra.status === 200;
    const wantSchedule = winnerIsA ? '*/5 * * * *' : '*/10 * * * *';
    const wantCommand = winnerIsA ? 'select 1' : 'select 2';
    check('the first schedule survives both creations',
      sql("select schedule || '|' || command from cron.job where jobname = 'zz_jq_race'") === `${wantSchedule}|${wantCommand}` &&
      sql("select count(*) from cron.job where jobname = 'zz_jq_race'") === '1');
    if (winners[0].status === 200) await call('/api/database/cron/delete', { id: String(winners[0].data.id), typed: 'zz_jq_race' });
  } finally {
    sqlTry('drop trigger if exists zz_jq_slow on cron.job');
  }

  // ---- runs and 600,000-row index ------------------------------------------
  const fast = await call('/api/database/cron/save', { name: 'zz_jq_fast', schedule: '1 seconds', kind: 'sql', command: `insert into ${S}.probe(note) values ('fast')` });
  check('create a one-second job', fast.status === 200, fast.data);
  const fastId = String(fast.data.id);
  const ran = await waitFor(() => Number(sql(`select count(*) from ${S}.probe where note = 'fast'`)) >= 1, 7000);
  check('the job runs and its command takes effect', ran, sql(`select count(*) from cron.job_run_details where jobid = ${fastId}`));
  const runs = await get(`/api/database/cron/runs?jobid=${fastId}`);
  const lastRun = runs.data.runs?.[0];
  check('runs list has status, start, duration and message', runs.status === 200 && runs.data.job?.name === 'zz_jq_fast' && runs.data.runs.length >= 1 && lastRun.status === 'succeeded' && /^\d{4}-\d{2}-\d{2}T/.test(lastRun.start) && typeof lastRun.duration_ms === 'number' && typeof lastRun.message === 'string', runs.data);
  await call('/api/database/cron/switch', { id: fastId, active: false });
  sql(`insert into cron.job_run_details (jobid, status, start_time, end_time, return_message)
       select 999001, 'succeeded', now() - (g || ' seconds')::interval, now() - (g || ' seconds')::interval + interval '10 ms', 'm' || g from generate_series(1, 600000) g`);
  const plan = sql("explain (costs off) select runid::text from cron.job_run_details r where r.jobid = 999001 order by r.start_time desc limit 100");
  check('runs query uses the jobid, start_time index', plan.includes('cron_job_run_details_jobid') && plan.includes('Limit') && !plan.includes('Seq Scan'), plan);
  const planJobs = sql("explain (costs off) select j.jobid from cron.job j left join lateral (select d.status from cron.job_run_details d where d.jobid = j.jobid order by d.start_time desc limit 1) last on true");
  check('job list last-run lookup uses the index', planJobs.includes('cron_job_run_details_jobid') && !planJobs.includes('Seq Scan on cron.job_run_details'), planJobs);
  const t0 = Date.now();
  const bigRuns = await get('/api/database/cron/runs?jobid=999001');
  const listBig = await get('/api/database/cron');
  const elapsed = Date.now() - t0;
  check('last 100 of 600,000 runs is quick and bounded', bigRuns.status === 200 && bigRuns.data.runs.length === 100 && elapsed < 3000 && listBig.status === 200, `${bigRuns.data.runs?.length} rows in ${elapsed} ms`);
  sql('delete from cron.job_run_details where jobid = 999001');

  // ---- edit, off, on -------------------------------------------------------
  const edited = await call('/api/database/cron/save', { id: jobId, name: hostileName, schedule: '*/10 * * * *', kind: 'sql', command: `insert into ${S}.probe(note) values ('edited')` });
  check('edit changes schedule and command in place', edited.status === 200 && sql(`select schedule || '|' || command || '|' || jobname from cron.job where jobid = ${jobId}`) === `*/10 * * * *|insert into ${S}.probe(note) values ('edited')|${hostileName}`, edited.data);
  const off = await call('/api/database/cron/switch', { id: jobId, active: false });
  check('switch off sets active false', off.status === 200 && sql(`select active from cron.job where jobid = ${jobId}`) === 'f', off.data);
  check('list says off', (await get('/api/database/cron')).data.jobs.find((j) => j.id === jobId)?.active === false);
  const on = await call('/api/database/cron/switch', { id: jobId, active: true });
  check('switch on sets active true', on.status === 200 && sql(`select active from cron.job where jobid = ${jobId}`) === 't', on.data);

  // ---- delete by name, by id for an anonymous job --------------------------
  refused('delete with the wrong typed name is refused', await call('/api/database/cron/delete', { id: jobId, typed: 'wrong' }), 'changed');
  refused('delete needs the name typed', await call('/api/database/cron/delete', { id: jobId, typed: '' }), 'bad_request');
  const del = await call('/api/database/cron/delete', { id: jobId, typed: hostileName });
  check('delete with the typed name', del.status === 200 && sql(`select count(*) from cron.job where jobid = ${jobId}`) === '0', del.data);
  const anonId = sql(`select cron.schedule('*/15 * * * *', 'select 1')`);
  const anonList = await get('/api/database/cron');
  check('an anonymous job is listed without a name', anonList.data.jobs.some((j) => j.id === anonId && j.name === ''), anonList.data.jobs);
  refused('anonymous delete needs the id typed, not the display name', await call('/api/database/cron/delete', { id: anonId, typed: `job ${anonId}` }), 'changed');
  const anonDel = await call('/api/database/cron/delete', { id: anonId, typed: anonId });
  check('delete an anonymous job with the id', anonDel.status === 200 && sql(`select count(*) from cron.job where jobid = ${anonId}`) === '0', anonDel.data);
  const delFast = await call('/api/database/cron/delete', { id: fastId, typed: 'zz_jq_fast' });
  check('unscheduling keeps the run history', delFast.status === 200 && Number(sql(`select count(*) from cron.job_run_details where jobid = ${fastId}`)) >= 1, delFast.data);
  await call('/api/database/cron/delete', { id: fnJob.data.id, typed: 'zz_jq_fn' });

  // ---- edit sends and applies only what changed -----------------------------
  const fieldsJob = await call('/api/database/cron/save', { name: 'zz_jq_fields', schedule: '*/5 * * * *', kind: 'sql', command: 'select 1' });
  const fieldsId = String(fieldsJob.data.id);
  check('create a job for partial edits', fieldsJob.status === 200 && /^\d+$/.test(fieldsId), fieldsJob.data);
  const onlySchedule = await call('/api/database/cron/save', { id: fieldsId, schedule: '*/10 * * * *' });
  check('editing only the schedule leaves the command alone',
    onlySchedule.status === 200 && sql(`select schedule || '|' || command from cron.job where jobid = ${fieldsId}`) === '*/10 * * * *|select 1', onlySchedule.data);
  sql(`update cron.job set command = 'select 2' where jobid = ${fieldsId}`);
  const oldForm = await call('/api/database/cron/save', { id: fieldsId, schedule: '*/15 * * * *' });
  check('an old form with only a changed schedule does not undo another command change',
    oldForm.status === 200 && sql(`select schedule || '|' || command from cron.job where jobid = ${fieldsId}`) === '*/15 * * * *|select 2', oldForm.data);
  const onlyCommand = await call('/api/database/cron/save', { id: fieldsId, kind: 'sql', command: 'select 3' });
  check('editing only the command leaves the schedule alone',
    onlyCommand.status === 200 && sql(`select schedule || '|' || command from cron.job where jobid = ${fieldsId}`) === '*/15 * * * *|select 3', onlyCommand.data);
  await call('/api/database/cron/delete', { id: fieldsId, typed: 'zz_jq_fields' });

  // ---- queues list, create, send, messages ---------------------------------
  const qstart = await get('/api/database/queues');
  check('queues overview is healthy and API is off', qstart.status === 200 && qstart.data.state === 'builtin' && qstart.data.source === 'bloodbase' && qstart.data.usable === true && qstart.data.can_create === true && qstart.data.api_enabled === false, qstart.data);
  const qc = await call('/api/database/queues/create', { name: 'zz_jq_q', unlogged: false });
  check('create an ordinary queue', qc.status === 200 && qc.data.name === 'zz_jq_q', qc.data);
  const qu = await call('/api/database/queues/create', { name: 'ZZ_JQ_UNLOGGED', unlogged: true });
  check('create an unlogged queue in lower case', qu.status === 200 && qu.data.name === 'zz_jq_unlogged' && sql("select is_unlogged from pgmq.meta where queue_name = 'zz_jq_unlogged'") === 't', qu.data);
  refused('a duplicate queue is refused', await call('/api/database/queues/create', { name: 'zz_jq_q', unlogged: false }), 'name_taken');
  for (const [label, name] of [['empty', ''], ['leading hyphen', '-zz'], ['space', 'zz q'], ['too long', 'a'.repeat(48)], ['slash', 'zz/q'], ['NUL', 'zz\u0000q']]) {
    refused(`a queue name with ${label} is refused`, await call('/api/database/queues/create', { name, unlogged: false }), 'bad_name');
  }

  // ---- a large queue reports an estimate without counting -------------------
  const bigQ = await call('/api/database/queues/create', { name: 'zz_jq_big', unlogged: false });
  check('create a large test queue', bigQ.status === 200, bigQ.data);
  sql("insert into pgmq.q_zz_jq_big (vt, message) select now() + interval '1 hour', jsonb_build_object('n', g) from generate_series(1, 150000) g");
  sql('analyze pgmq.q_zz_jq_big');
  const bigList = await get('/api/database/queues');
  const bigRow = bigList.data.queues?.find((q) => q.name === 'zz_jq_big');
  check('a large queue returns an estimate marked as such and leaves visible and age empty',
    bigRow?.messages_estimated === true && bigRow.messages > 100000 && bigRow.messages < 200000 &&
    bigRow.visible === null && bigRow.oldest_age_sec === null, bigRow);
  const bigDrop = await call('/api/database/queues/drop', { name: 'zz_jq_big', typed: 'zz_jq_big' });
  check('drop the large test queue', bigDrop.status === 200, bigDrop.data);
  const hostileMsg = JSON.stringify({ html: '<b>hi</b>', quote: "q'\\", n: 1 });
  const sent = await call('/api/database/queues/send', { name: 'zz_jq_q', message: hostileMsg });
  check('send one JSON message', sent.status === 200 && /^\d+$/.test(String(sent.data.id)), sent.data);
  refused('invalid JSON is refused when sending', await call('/api/database/queues/send', { name: 'zz_jq_q', message: '{bad' }), '');
  refused('an empty message is refused', await call('/api/database/queues/send', { name: 'zz_jq_q', message: '  ' }), 'bad_request');
  refused('a NUL in a message is refused', await call('/api/database/queues/send', { name: 'zz_jq_q', message: '{"a":"x\u0000y"}' }), 'bad_value');
  const qlist = await get('/api/database/queues');
  const qrow = qlist.data.queues.find((q) => q.name === 'zz_jq_q');
  check('queue list shows type, counts, age, created and policy', qrow?.unlogged === false && qrow.messages_estimated === false && qrow.messages === 1 && qrow.visible === 1 && qrow.oldest_age_sec >= 0 && /^\d{4}-\d{2}-\d{2}T/.test(qrow.created) && qrow.has_policy === false, qrow);
  check('any_no_policy is true while API is off data is still reported', qlist.data.any_no_policy === true, qlist.data);
  const waiting = await get('/api/database/queues/messages?name=zz_jq_q&kind=waiting');
  const firstMsg = waiting.data.messages?.[0];
  check('waiting messages show JSON text, read count and visible time', waiting.status === 200 && firstMsg?.id === String(sent.data.id) && firstMsg.message.includes('<b>hi</b>') && JSON.parse(firstMsg.message).n === 1 && firstMsg.read_ct === 0 && /^\d{4}-\d{2}-\d{2}T/.test(firstMsg.visible_at) && firstMsg.message_truncated === false && firstMsg.message_length === firstMsg.message.length, firstMsg);
  refused('an unknown queue name is a 404-like refusal', await get('/api/database/queues/messages?name=zz_jq_nope&kind=waiting'), 'not_found');
  refused('an unknown message kind is refused', await get('/api/database/queues/messages?name=zz_jq_q&kind=other'), 'bad_request');
  sql(`select pgmq.send('zz_jq_q', ('{"n": ' || g || '}')::jsonb) from generate_series(1, 105) g`);
  const many = await get('/api/database/queues/messages?name=zz_jq_q&kind=waiting');
  check('the message list is the last 100', many.data.messages?.length === 100, many.data.messages?.length);
  const archId = String(sent.data.id);
  const arch = await call('/api/database/queues/archive', { name: 'zz_jq_q', id: archId });
  check('archive one message', arch.status === 200 && sql(`select count(*) from pgmq.a_zz_jq_q where msg_id = ${archId}`) === '1', arch.data);
  refused('archiving the same message again is refused', await call('/api/database/queues/archive', { name: 'zz_jq_q', id: archId }), 'not_found');
  const archived = await get('/api/database/queues/messages?name=zz_jq_q&kind=archived');
  check('archived messages include the message and archived time', archived.data.messages?.some((m) => m.id === archId && JSON.parse(m.message).html === '<b>hi</b>' && /^\d{4}-\d{2}-\d{2}T/.test(m.archived_at)), archived.data);
  const delMsg = await call('/api/database/queues/delete', { name: 'zz_jq_q', id: archId });
  check('delete one archived message', delMsg.status === 200 && sql(`select count(*) from pgmq.a_zz_jq_q where msg_id = ${archId}`) === '0', delMsg.data);
  refused('deleting the same message again is refused', await call('/api/database/queues/delete', { name: 'zz_jq_q', id: archId }), 'not_found');
  refused('purge with the wrong typed name is refused', await call('/api/database/queues/purge', { name: 'zz_jq_q', typed: 'wrong' }), 'changed');
  refused('purge needs the name typed', await call('/api/database/queues/purge', { name: 'zz_jq_q', typed: '' }), 'bad_request');
  const purge = await call('/api/database/queues/purge', { name: 'zz_jq_q', typed: 'zz_jq_q' });
  check('purge empties the queue and returns the count', purge.status === 200 && purge.data.removed === 105 && sql("select count(*) from pgmq.q_zz_jq_q") === '0', purge.data);
  refused('drop with the wrong typed name is refused', await call('/api/database/queues/drop', { name: 'zz_jq_q', typed: 'wrong' }), 'changed');
  const drop = await call('/api/database/queues/drop', { name: 'zz_jq_q', typed: 'zz_jq_q' });
  check('delete the queue with the name typed', drop.status === 200 && sql("select to_regclass('pgmq.q_zz_jq_q')") === '', drop.data);
  await call('/api/database/queues/drop', { name: 'zz_jq_unlogged', typed: 'zz_jq_unlogged' });

  // ---- long messages are cut in the list and loaded in full on demand -------
  const longQ = await call('/api/database/queues/create', { name: 'zz_jq_long', unlogged: false });
  const longTail = 'ZZ_TAIL_MARKER';
  const longPayload = JSON.stringify({ long: 'a'.repeat(11000) + longTail });
  const longSent = await call('/api/database/queues/send', { name: 'zz_jq_long', message: longPayload });
  check('create a queue and send a long message', longQ.status === 200 && longSent.status === 200, longSent.data);
  const longId = String(longSent.data.id);
  const longList = await get('/api/database/queues/messages?name=zz_jq_long&kind=waiting');
  const longRow = longList.data.messages?.[0];
  check('the message list cuts a long message at 10000 characters and returns its full length',
    longList.status === 200 && longRow?.message.length === 10000 && longRow.message_length > 11000 &&
    longRow.message_truncated === true && !longRow.message.includes(longTail),
    longRow && { len: longRow.message?.length, full: longRow.message_length, truncated: longRow.message_truncated });
  const longFull = await get(`/api/database/queues/message?name=zz_jq_long&id=${longId}&kind=waiting`);
  check('the single message route returns the full message',
    longFull.status === 200 && longFull.data.message.includes(longTail) && longFull.data.message.length > 11000 &&
    longFull.data.message_length === longFull.data.message.length && longFull.data.id === longId,
    longFull.data && { len: longFull.data.message?.length, full: longFull.data.message_length });
  refused('the single message route refuses an unknown message', await get('/api/database/queues/message?name=zz_jq_long&id=999999999&kind=waiting'), 'not_found');
  await call('/api/database/queues/drop', { name: 'zz_jq_long', typed: 'zz_jq_long' });

  // ---- integrations reports built-in cron and queues ------------------------
  const integ = await get('/api/integrations');
  check('integrations reports built-in cron and queues installed', integ.status === 200 && integ.data.features?.cron === true && integ.data.features?.queues === true, integ.data?.features);

  // ---- state cases on other ports ------------------------------------------
  const offJob = await call('/api/database/cron/save', { name: 'zz_jq_offjob', schedule: '*/5 * * * *', kind: 'sql', command: 'select 1' });
  const offJobId = String(offJob.data?.id ?? '');
  const offQueue = await call('/api/database/queues/create', { name: 'zz_jq_offq', unlogged: false });
  const offMsg = await call('/api/database/queues/send', { name: 'zz_jq_offq', message: '{"keep":true}' });
  const offMsgId = String(offMsg.data?.id ?? '');
  check('fixtures for the switched-off checks are made', offJob.status === 200 && offQueue.status === 200 && offMsg.status === 200, [offJob.data, offQueue.data, offMsg.data]);
  if (mainStarted) { await stopServer(mainStarted); mainStarted = null; }
  async function stateServer(port, extra) {
    const srv = await startServer(port, { BLOODBASE_SETUP: 'false', ...extra });
    const ck = await login(srv.base);
    return { srv, call: client(srv.base, ck) };
  }
  {
    const offSrv = await stateServer(8481, { BLOODBASE_CRON: 'false', BLOODBASE_QUEUES: 'false' });
    const oc = await offSrv.call('/api/database/cron');
    check('BLOODBASE_CRON=false gives one sentence and no create',
      oc.status === 200 && oc.data.can_create === false && /BLOODBASE_CRON is off/.test(oc.data.notice || '') &&
      oc.data.jobs?.some((j) => j.id === offJobId) && !oc.data.jobs?.some((j) => j.name === 'zz_jq_off'), oc.data);
    const offSave = await offSrv.call('/api/database/cron/save', { name: 'zz_jq_off', schedule: '* * * * *', kind: 'sql', command: 'select 1' });
    refused('BLOODBASE_CRON=false refuses a create', offSave, 'cron_unavailable');
    const offSwitch = await offSrv.call('/api/database/cron/switch', { id: offJobId, active: false });
    const offDelete = await offSrv.call('/api/database/cron/delete', { id: offJobId, typed: 'zz_jq_offjob' });
    refused('BLOODBASE_CRON=false refuses a switch', offSwitch, 'cron_unavailable');
    refused('BLOODBASE_CRON=false refuses a delete', offDelete, 'cron_unavailable');
    check('cron write refusals carry the same notice',
      offSave.data?.message === oc.data.notice && offSwitch.data?.message === oc.data.notice && offDelete.data?.message === oc.data.notice,
      [offSave.data, offSwitch.data, offDelete.data]);
    check('refused cron writes left the job active and present',
      sql(`select active::text from cron.job where jobid = ${offJobId}`) === 'true' && sql(`select count(*) from cron.job where jobid = ${offJobId}`) === '1');

    const oq = await offSrv.call('/api/database/queues');
    check('BLOODBASE_QUEUES=false gives one sentence and no create',
      oq.status === 200 && oq.data.can_create === false && /BLOODBASE_QUEUES is off/.test(oq.data.notice || '') &&
      oq.data.queues?.some((q) => q.name === 'zz_jq_offq'), oq.data);
    const offMsgRead = await offSrv.call('/api/database/queues/messages?name=zz_jq_offq&kind=waiting');
    check('BLOODBASE_QUEUES=false still lists messages',
      offMsgRead.status === 200 && offMsgRead.data.messages?.some((m) => m.id === offMsgId), offMsgRead.data);
    const offQueueCreate = await offSrv.call('/api/database/queues/create', { name: 'zz_jq_off', unlogged: false });
    const offSend = await offSrv.call('/api/database/queues/send', { name: 'zz_jq_offq', message: '{"x":1}' });
    const offArchive = await offSrv.call('/api/database/queues/archive', { name: 'zz_jq_offq', id: offMsgId });
    const offMsgDelete = await offSrv.call('/api/database/queues/delete', { name: 'zz_jq_offq', id: offMsgId });
    const offPurge = await offSrv.call('/api/database/queues/purge', { name: 'zz_jq_offq', typed: 'zz_jq_offq' });
    const offDrop = await offSrv.call('/api/database/queues/drop', { name: 'zz_jq_offq', typed: 'zz_jq_offq' });
    refused('BLOODBASE_QUEUES=false refuses a create', offQueueCreate, 'queues_unavailable');
    refused('BLOODBASE_QUEUES=false refuses a send', offSend, 'queues_unavailable');
    refused('BLOODBASE_QUEUES=false refuses an archive', offArchive, 'queues_unavailable');
    refused('BLOODBASE_QUEUES=false refuses a message delete', offMsgDelete, 'queues_unavailable');
    refused('BLOODBASE_QUEUES=false refuses a purge', offPurge, 'queues_unavailable');
    refused('BLOODBASE_QUEUES=false refuses a drop', offDrop, 'queues_unavailable');
    const queueRefusals = [offQueueCreate, offSend, offArchive, offMsgDelete, offPurge, offDrop];
    check('every refused queue write carries the same message',
      queueRefusals.every((r) => r.data?.error === 'queues_unavailable' && r.data?.message === oq.data.notice),
      queueRefusals.map((r) => r.data));
    check('refused queue writes left the queue and its message in place',
      sql("select count(*) from pgmq.meta where queue_name = 'zz_jq_offq'") === '1' &&
      sql("select count(*) from pgmq.q_zz_jq_offq") === '1');
    await stopServer(offSrv.srv);
    sqlTry("select pgmq.drop_queue('zz_jq_offq')");

    const apiSrv = await stateServer(8482, { BLOODBASE_QUEUES_API: 'true' });
    const waitApi = await waitFor(async () => (await apiSrv.call('/api/database/queues')).data.api_enabled === true, 5000);
    check('BLOODBASE_QUEUES_API=true is reported on', waitApi, (await apiSrv.call('/api/database/queues')).data);
    const ac = await apiSrv.call('/api/database/queues/create', { name: 'zz_jq_api', unlogged: false });
    check('create a queue while the API is on', ac.status === 200, ac.data);
    let av = await apiSrv.call('/api/database/queues');
    check('a queue with no policy is flagged when the API is on', av.data.api_enabled === true && av.data.any_no_policy === true, av.data);
    sql("set role postgres; create policy zz_jq_pol on pgmq.q_zz_jq_api for all to authenticated using (true) with check (true)");
    av = await apiSrv.call('/api/database/queues');
    check('a policy on the queue clears the warning', av.data.any_no_policy === false && av.data.queues.find((q) => q.name === 'zz_jq_api')?.has_policy === true, av.data);
    const ad = await apiSrv.call('/api/database/queues/drop', { name: 'zz_jq_api', typed: 'zz_jq_api' });
    check('drop the API test queue', ad.status === 200, ad.data);
    await stopServer(apiSrv.srv);
  }
  // foreign cron schema
  sql('drop schema if exists cron cascade; create schema cron; create table cron.zz_jq_foreign(x int)');
  {
    const f = await stateServer(8483, {});
    const r = await f.call('/api/database/cron');
    check('a foreign cron schema is left alone with a sentence and no create', r.data.state === 'foreign' && r.data.can_create === false && /not created by Bloodbase/.test(r.data.notice || ''), r.data);
    refused('a foreign cron schema refuses a create', await f.call('/api/database/cron/save', { name: 'zz_jq_x', schedule: '* * * * *', kind: 'sql', command: 'select 1' }), 'cron_unavailable');
    const fSwitch = await f.call('/api/database/cron/switch', { id: '1', active: false });
    const fDelete = await f.call('/api/database/cron/delete', { id: '1', typed: 'x' });
    refused('a foreign cron schema refuses a switch', fSwitch, 'cron_unavailable');
    refused('a foreign cron schema refuses a delete', fDelete, 'cron_unavailable');
    check('foreign cron refusals carry its notice',
      fSwitch.data?.message === r.data.notice && fDelete.data?.message === r.data.notice, [fSwitch.data, fDelete.data]);
    await stopServer(f.srv);
  }
  sql('drop schema cron cascade');
  // restore built-in cron schema
  {
    const r = await stateServer(8484, {});
    await waitFor(() => sqlTry("select to_regclass('cron.job') is not null").out === 't', 5000);
    await stopServer(r.srv);
  }
  // foreign pgmq schema
  sql('drop schema if exists pgmq_public cascade; drop schema if exists pgmq cascade; create schema pgmq; create table pgmq.zz_jq_foreign(x int)');
  {
    const f = await stateServer(8485, {});
    const r = await f.call('/api/database/queues');
    check('a foreign pgmq schema is left alone with a sentence and no create', r.data.state === 'foreign' && r.data.can_create === false && /not created by Bloodbase/.test(r.data.notice || ''), r.data);
    const fCreate = await f.call('/api/database/queues/create', { name: 'zz_jq_x', unlogged: false });
    const fSend = await f.call('/api/database/queues/send', { name: 'zz_jq_x', message: '{}' });
    const fArchive = await f.call('/api/database/queues/archive', { name: 'zz_jq_x', id: '1' });
    const fDelete = await f.call('/api/database/queues/delete', { name: 'zz_jq_x', id: '1' });
    const fPurge = await f.call('/api/database/queues/purge', { name: 'zz_jq_x', typed: 'zz_jq_x' });
    const fDrop = await f.call('/api/database/queues/drop', { name: 'zz_jq_x', typed: 'zz_jq_x' });
    refused('a foreign pgmq schema refuses a create', fCreate, 'queues_unavailable');
    refused('a foreign pgmq schema refuses a send', fSend, 'queues_unavailable');
    refused('a foreign pgmq schema refuses an archive', fArchive, 'queues_unavailable');
    refused('a foreign pgmq schema refuses a message delete', fDelete, 'queues_unavailable');
    refused('a foreign pgmq schema refuses a purge', fPurge, 'queues_unavailable');
    refused('a foreign pgmq schema refuses a drop', fDrop, 'queues_unavailable');
    check('every foreign queue write refusal carries the same message',
      [fCreate, fSend, fArchive, fDelete, fPurge, fDrop].every((x) => x.data?.error === 'queues_unavailable' && x.data?.message === r.data.notice),
      [fCreate, fSend, fArchive, fDelete, fPurge, fDrop].map((x) => x.data));
    const fRead = await f.call('/api/database/queues/messages?name=zz_jq_x&kind=waiting');
    check('a foreign pgmq schema still answers reads', fRead.status === 200 && Array.isArray(fRead.data.messages) && fRead.data.messages.length === 0, fRead.data);
    await stopServer(f.srv);
  }
  sql('drop schema pgmq cascade');
  // pgmq extension
  const ext = sqlTry('create extension pgmq');
  check('pgmq extension installs for its own test', ext.ok, ext.out);
  {
    const e = await stateServer(8486, {});
    const r = await e.call('/api/database/queues');
    check('an installed pgmq extension works on its tables', r.data.state === 'extension' && r.data.source === 'extension' && r.data.usable === true && r.data.can_create === true, r.data);
    const c = await e.call('/api/database/queues/create', { name: 'zz_jq_ext', unlogged: false });
    check('create a queue through the pgmq extension', c.status === 200, c.data);
    const s = await e.call('/api/database/queues/send', { name: 'zz_jq_ext', message: '{"ext":true}' });
    check('send through the pgmq extension', s.status === 200, s.data);
    const m = await e.call('/api/database/queues/messages?name=zz_jq_ext&kind=waiting');
    check('read messages through the pgmq extension tables', m.status === 200 && m.data.messages?.[0]?.message.includes('"ext"'), m.data);
    const d = await e.call('/api/database/queues/drop', { name: 'zz_jq_ext', typed: 'zz_jq_ext' });
    check('drop a queue through the pgmq extension', d.status === 200, d.data);
    await stopServer(e.srv);
  }
  sqlTry('drop extension if exists pgmq cascade; drop schema if exists pgmq_public cascade; drop schema if exists pgmq cascade');
  {
    const r = await stateServer(8487, {});
    await waitFor(() => sqlTry("select coalesce(obj_description(to_regnamespace('pgmq')::oid,'pg_namespace'),'') = 'bloodbase-queues-1'").out === 't', 5000);
    await stopServer(r.srv);
  }
} catch (err) {
  check('the test ran to its end', false, err.stack || err.message);
} finally {
  for (const srv of servers) await stopServer(srv);
  try { clean(); } catch (err) { console.log('cleanup failed:', err.message); }
}
console.log(`studio jobs/queues HTTP: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
