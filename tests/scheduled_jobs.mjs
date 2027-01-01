// Scheduled jobs (cron/): seconds schedules, replace/stop, errors, several statements,
// serial runs of one job, two servers once per occurrence, killed server recovery, lesser roles,
// and idle processor use. Uses database cron_w and ports 8450-8459.
// Usage: node tests/scheduled_jobs.mjs   (builds /tmp/bloodbase-8450 if needed)
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, spawnSync, execFileSync } from 'node:child_process'

const root = new URL('..', import.meta.url).pathname
const CONTAINER = process.env.CRON_CONTAINER || 'bloodbase-dev-db'
const DB = process.env.CRON_DB || 'cron_w'
const BIN = process.env.CRON_BIN || '/tmp/bloodbase-8450'
const SLEEP = ms => new Promise(r => setTimeout(r, ms))
let failed = 0, passed = 0
const check = (name, ok, detail = '') => {
  if (ok) { passed++; console.log(`ok   ${name}`) }
  else { failed++; console.log(`FAIL ${name}${detail ? '  ' + String(detail).slice(0, 500) : ''}`) }
}

function newestSource() {
  let newest = 0
  const visit = dir => {
    for (const name of fs.readdirSync(dir)) {
      if (name === '.git' || name === 'vendor' || name === 'node_modules') continue
      const p = path.join(dir, name), st = fs.statSync(p)
      if (st.isDirectory()) visit(p)
      else if (name.endsWith('.blood')) newest = Math.max(newest, st.mtimeMs)
    }
  }
  visit(root)
  return newest
}
if (!fs.existsSync(BIN) || fs.statSync(BIN).mtimeMs < newestSource()) {
  const built = spawnSync('blood', ['build', '-o', BIN], { cwd: root, encoding: 'utf8' })
  if (built.status !== 0) { console.error('build failed:', built.stderr || built.stdout); process.exit(2) }
}

const psql = (q, opts = {}) => execFileSync('docker',
  ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', DB, '-v', 'ON_ERROR_STOP=1', '-qAt'],
  { input: q, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts })
const sql = q => psql(q).trim()
const sqlRaw = (q, opts = {}) => psql(q, opts).trim()
const sqlFails = q => {
  try { psql(q, { stdio: ['pipe', 'pipe', 'pipe'] }); return false } catch (e) { return true }
}
const rows = q => { const t = sql(q); return t ? t.split('\n').map(l => l.split('|')) : [] }

const envFile = Object.fromEntries(fs.readFileSync(path.join(root, 'tools/dev.env'), 'utf8')
  .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#') && l.includes('='))
  .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
const baseEnv = {
  ...envFile,
  POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '5455', POSTGRES_DB: DB, POSTGRES_PASSWORD: 'spec',
  JWT_SECRET: 'reallyreallyreallyreallyverysafe',
  BLOODBASE_SETUP: 'false', BLOODBASE_SUPERVISE: 'false', BLOODBASE_REQUIRE_APIKEY: 'false',
  PGRST_DB_SCHEMAS: 'public', PGRST_DB_ANON_ROLE: 'anon', PGRST_DB_PRE_REQUEST: '', PGRST_DB_TX_END: 'commit',
  BLOODBASE_CRON: 'true',
}
const servers = []
async function startServer(port, extra = {}) {
  const store = path.join(os.tmpdir(), `bloodbase-cron-store-${process.pid}-${port}`)
  fs.mkdirSync(store, { recursive: true })
  const proc = spawn(BIN, [], {
    cwd: root,
    env: { ...baseEnv, ...extra, BLOODBASE_PORT: String(port), BLOODBASE_STORAGE_DIR: store },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  proc.stdout.on('data', d => { log += d })
  proc.stderr.on('data', d => { log += d })
  const srv = { proc, port, log: () => log, store }
  servers.push(srv)
  const base = `http://127.0.0.1:${port}`
  for (let i = 0; i < 120; i++) {
    if (proc.exitCode !== null) break
    try { if ((await fetch(base + '/health')).ok) { srv.base = base; return srv } } catch {}
    await SLEEP(100)
  }
  throw new Error(`server on ${port} did not start:\n${log}`)
}
async function stopServer(srv, signal = 'SIGTERM') {
  if (srv.proc.exitCode !== null) return
  const done = new Promise(r => srv.proc.once('exit', r))
  srv.proc.kill(signal)
  await Promise.race([done, SLEEP(4000)])
  if (srv.proc.exitCode === null) {
    try { srv.proc.kill('SIGKILL') } catch {}
    await Promise.race([done, SLEEP(1000)])
  }
}
async function waitFor(fn, timeoutMs = 6000, step = 80) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await SLEEP(step)
  }
  return null
}
function cpuTicks(pid) {
  const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
  const rest = s.slice(s.lastIndexOf(')') + 2).split(' ')
  return Number(rest[11]) + Number(rest[12])
}

const A_PORT = 8450, B_PORT = 8451, C_PORT = 8452
let A, B, C
try {
  // Fresh cron schema and test tables; only public names owned by this test are dropped.
  sql(`
    DROP SCHEMA IF EXISTS cron CASCADE;
    DROP FUNCTION IF EXISTS public.cron_wrap(text, text);
    DROP FUNCTION IF EXISTS public.cron_wrap0();
    DROP TABLE IF EXISTS public.cron_probe, public.cron_overlap, public.cron_long, public.cron_once, public.cron_active CASCADE;`)

  A = await startServer(A_PORT)

  check('schema cron was created with documented tables',
    sql(`SELECT to_regclass('cron.job') IS NOT NULL AND to_regclass('cron.job_run_details') IS NOT NULL AND
                to_regclass('cron.jobid_seq') IS NOT NULL AND to_regclass('cron.runid_seq') IS NOT NULL`) === 't')
  const jobCols = sql(`SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema='cron' AND table_name='job'`)
  check('cron.job has its documented columns',
    ['jobid', 'schedule', 'command', 'nodename', 'nodeport', 'database', 'username', 'active', 'jobname'].every(c => jobCols.split(',').includes(c)), jobCols)
  const runCols = sql(`SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema='cron' AND table_name='job_run_details'`)
  check('cron.job_run_details has its documented columns',
    ['jobid', 'runid', 'job_pid', 'database', 'username', 'command', 'status', 'return_message', 'start_time', 'end_time'].every(c => runCols.includes(c)), runCols)
  check('lesser roles have no rights on schema cron',
    sql(`SELECT NOT has_schema_privilege('anon','cron','USAGE') AND NOT has_schema_privilege('authenticated','cron','USAGE') AND
                NOT has_schema_privilege('service_role','cron','USAGE') AND NOT has_schema_privilege('authenticator','cron','USAGE') AND
                NOT EXISTS (SELECT 1 FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname='cron' AND a.grantee=0)`) === 't')

  // ---- runs, several statements, error recorded --------------------------------------------
  sql(`CREATE TABLE public.cron_probe(id bigserial PRIMARY KEY, note text NOT NULL);
       CREATE TABLE public.cron_long(id int PRIMARY KEY, running boolean NOT NULL DEFAULT false);
       INSERT INTO public.cron_long VALUES (1, false);
       CREATE TABLE public.cron_overlap(at timestamptz DEFAULT clock_timestamp());
       CREATE TABLE public.cron_once(occ timestamptz UNIQUE NOT NULL);`)
  const runId = Number(sql(`SELECT cron.schedule('runs', '1 seconds', $c$insert into public.cron_probe(note) values ('a'); insert into public.cron_probe(note) values ('b')$c$)`))
  const errId = Number(sql(`SELECT cron.schedule('err', '1 seconds', 'select 1/0')`))
  check('schedule returns job ids', runId > 0 && errId > runId, `${runId} ${errId}`)
  const ran = await waitFor(() => Number(sql(`SELECT count(*) FROM cron.job_run_details WHERE jobid=${runId} AND status='succeeded'`)) >= 2, 6000)
  const err = await waitFor(() => Number(sql(`SELECT count(*) FROM cron.job_run_details WHERE jobid=${errId} AND status='failed'`)) >= 1, 6000)
  check('seconds schedule runs', !!ran, sql(`SELECT count(*), min(status) FROM cron.job_run_details WHERE jobid=${runId}`))
  check('a non-zero error is recorded', !!err &&
    sql(`SELECT bool_and(return_message LIKE '%division by zero%' AND end_time IS NOT NULL AND job_pid IS NOT NULL) FROM cron.job_run_details WHERE jobid=${errId} AND status='failed'`) === 't')
  const pairs = sql(`SELECT count(*) FILTER (WHERE note = 'a') || ' ' || count(*) FILTER (WHERE note = 'b') FROM public.cron_probe`).split(' ').map(Number)
  check('several statements in one command all run', pairs[0] >= 2 && pairs[0] === pairs[1], pairs)
  check('job rows keep owner, database and schedule',
    sql(`SELECT bool_and(username='postgres' AND database='${DB}' AND active AND nodename='localhost' AND nodeport>0 AND schedule='1 seconds') FROM cron.job WHERE jobid IN (${runId},${errId})`) === 't')

  // ---- replace by name, alter and stop ------------------------------------------------------
  const replaced = Number(sql(`SELECT cron.schedule('runs', '2 seconds', $c$insert into public.cron_probe(note) values ('replaced')$c$)`))
  check('the same name replaces schedule and command with the same id',
    replaced === runId && sql(`SELECT count(*) = 1 AND min(schedule)='2 seconds' FROM cron.job WHERE jobname='runs'`) === 't',
    `${replaced} vs ${runId}`)
  await SLEEP(400) // a run that had begun before the replacement may end
  const oldBefore = Number(sql(`SELECT count(*) FROM public.cron_probe WHERE note='a'`))
  const replacedRan = await waitFor(() => Number(sql(`SELECT count(*) FROM cron.job_run_details WHERE jobid=${runId} AND command LIKE '%replaced%' AND status='succeeded'`)) >= 1, 6000)
  check('the replaced command runs', !!replacedRan)
  const oldAfter = Number(sql(`SELECT count(*) FROM public.cron_probe WHERE note='a'`))
  check('the old command stops after replacement', oldAfter === oldBefore, `${oldBefore} -> ${oldAfter}`)
  const namesId = Number(sql(`SELECT cron.schedule('names-check', '0 0 1 JAN-MAR MON-FRI', 'select 1')`))
  check('month and day names are accepted', namesId > 0 && sql(`SELECT cron.unschedule(${namesId})`) === 't')
  check('bad schedules are refused when set',
    sqlFails(`SELECT cron.schedule('bad-schedule', '60 * * * *', 'select 1')`) &&
    sqlFails(`SELECT cron.schedule('bad-sched2', '99 seconds', 'select 1')`) &&
    sqlFails(`SELECT cron.schedule('bad-sched3', '* * *', 'select 1')`) &&
    sqlFails(`SELECT cron.alter_job(${runId}, schedule := 'not a schedule')`) &&
    sqlFails(`SELECT cron.schedule_in_database('x', '1 seconds', 'select 1', 'postgres')`))
  check('unschedule by name removes the job and stops its runs',
    sql(`SELECT cron.unschedule('runs')`) === 't' && sql(`SELECT cron.unschedule('err')`) === 't' &&
    sql(`SELECT count(*) FROM cron.job WHERE jobid IN (${runId},${errId})`) === '0' && sqlFails(`SELECT cron.unschedule('runs')`))
  await SLEEP(300)
  const stoppedAt = Number(sql(`SELECT count(*) FROM cron.job_run_details WHERE jobid=${runId}`))
  await SLEEP(2200)
  check('unscheduled job stops', Number(sql(`SELECT count(*) FROM cron.job_run_details WHERE jobid=${runId}`)) === stoppedAt)
  const idStop = Number(sql(`SELECT cron.schedule('idstop', '1 seconds', 'select 1')`))
  await waitFor(() => Number(sql(`SELECT count(*) FROM cron.job_run_details WHERE jobid=${idStop}`)) >= 1, 4000)
  check('unschedule by id works', sql(`SELECT cron.unschedule(${idStop})`) === 't')
  const activeId = Number(sql(`SELECT cron.schedule('inactive', '1 seconds', 'select 1')`))
  sql(`SELECT cron.alter_job(${activeId}, active := false)`)
  await SLEEP(300)
  const inactiveAt = Number(sql(`SELECT count(*) FROM cron.job_run_details WHERE jobid=${activeId}`))
  await SLEEP(1200)
  check('alter_job can deactivate a job',
    Number(sql(`SELECT count(*) FROM cron.job_run_details WHERE jobid=${activeId}`)) === inactiveAt)
  sql(`SELECT cron.unschedule(${activeId})`)

  // ---- a long job does not overlap itself ---------------------------------------------------
  const longId = Number(sql(`SELECT cron.schedule('long', '1 seconds', $c$
    DO $body$ BEGIN
      IF (SELECT running FROM public.cron_long WHERE id = 1) THEN
        INSERT INTO public.cron_overlap DEFAULT VALUES;
      END IF;
      UPDATE public.cron_long SET running = true WHERE id = 1;
    END $body$;
    SELECT pg_sleep(1.5);
    UPDATE public.cron_long SET running = false WHERE id = 1;
  $c$)`))
  await waitFor(() => Number(sql(`SELECT count(*) FROM cron.job_run_details WHERE jobid=${longId} AND status='succeeded'`)) >= 2, 9000)
  const longRuns = Number(sql(`SELECT count(*) FROM cron.job_run_details WHERE jobid=${longId} AND status='succeeded'`))
  check('long job runs more than once', longRuns >= 2, String(longRuns))
  check('long job is not doubled',
    Number(sql(`SELECT count(*) FROM public.cron_overlap`)) === 0 &&
    sql(`SELECT bool_and(prev_end IS NULL OR start_time >= prev_end) FROM (
           SELECT start_time, lag(end_time) OVER (ORDER BY start_time) AS prev_end
           FROM cron.job_run_details WHERE jobid=${longId}) t`) === 't',
    sql(`SELECT count(*) FROM public.cron_overlap`))
  sql(`SELECT cron.unschedule(${longId})`)
  await SLEEP(200)

  // ---- two servers: every occurrence runs once ---------------------------------------------
  B = await startServer(B_PORT)
  const onceId = Number(sql(`SELECT cron.schedule('once', '1 seconds', $c$insert into public.cron_once(occ) values (date_trunc('second', clock_timestamp()))$c$)`))
  const t0 = Date.now()
  await SLEEP(3300)
  // Stop it and let a run that has begun end, so that all three counts see the same runs.
  sql(`SELECT cron.unschedule(${onceId})`)
  await SLEEP(500)
  const onceRuns = Number(sql(`SELECT count(*) FROM cron.job_run_details WHERE jobid=${onceId} AND status='succeeded'`))
  const onceFail = Number(sql(`SELECT count(*) FROM cron.job_run_details WHERE jobid=${onceId} AND status='failed'`))
  const onceRows = Number(sql(`SELECT count(*) FROM public.cron_once`))
  const elapsedS = (Date.now() - t0) / 1000
  check('two servers each occurrence runs once',
    onceRuns >= 2 && onceRuns <= Math.ceil(elapsedS) + 1 && onceFail === 0 && onceRows === onceRuns,
    `runs=${onceRuns} failed=${onceFail} rows=${onceRows} elapsed=${elapsedS.toFixed(1)}s`)

  // Many short runs that end while the other server looks for runs nobody is doing any more.
  sql(`SELECT cron.schedule('short' || g, '1 seconds', 'select pg_sleep(' || (g % 10) * 0.004 || ')') FROM generate_series(1, 40) g`)
  await SLEEP(Number(process.env.SHORT_RUNS_MS ?? 6000))
  sql(`SELECT cron.unschedule(jobname) FROM cron.job WHERE jobname LIKE 'short%'`)
  await SLEEP(700)
  const short = sql(`SELECT count(*) FILTER (WHERE status = 'succeeded') || ' ' || count(*) FILTER (WHERE status <> 'succeeded') || ' ' || coalesce(max(return_message) FILTER (WHERE status = 'failed'), '') FROM cron.job_run_details WHERE command LIKE 'select pg_sleep(0%' AND command <> 'select pg_sleep(30)'`)
  check('a run that has just ended is not taken for a dead one', Number(short.split(' ')[0]) >= 80 && short.split(' ')[1] === '0', short)
  await stopServer(B)

  // ---- a killed server's open run fails at the next start -----------------------------------
  const killJob = Number(sql(`SELECT cron.schedule('killjob', '1 seconds', 'select pg_sleep(30)')`))
  const running = await waitFor(() => {
    const r = rows(`SELECT runid, job_pid FROM cron.job_run_details WHERE jobid=${killJob} AND status='running'`)
    return r.length ? r[r.length - 1] : null
  }, 5000)
  check('a long job is marked running', !!running, JSON.stringify(running))
  sql(`SELECT cron.unschedule('killjob')`)
  const [runid, jobPid] = running || ['0', '0']
  const aExit = new Promise(r => A.proc.once('exit', r))
  A.proc.kill('SIGKILL')
  await aExit
  await SLEEP(400)
  C = await startServer(C_PORT)
  const failedAt = await waitFor(() => sql(`SELECT status FROM cron.job_run_details WHERE runid=${Number(runid)}`) === 'failed', 5000)
  check('the killed server open run is marked failed', !!failedAt,
    sql(`SELECT status, return_message FROM cron.job_run_details WHERE runid=${Number(runid)}`))
  const msg = sql(`SELECT return_message FROM cron.job_run_details WHERE runid=${Number(runid)}`)
  check('the failed run records a reason and end time',
    msg.length > 0 && sql(`SELECT end_time IS NOT NULL FROM cron.job_run_details WHERE runid=${Number(runid)}`) === 't', msg)
  check('the killed backend is terminated',
    sql(`SELECT count(*) FROM pg_stat_activity WHERE pid=${Number(jobPid)} AND query LIKE '%pg_sleep(30)%'`) === '0')

  // ---- lesser roles, SECURITY DEFINER and REST ----------------------------------------------
  sql(`CREATE FUNCTION public.cron_wrap(sch text, cmd text) RETURNS bigint
       LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, cron AS $f$ SELECT cron.schedule($1, $2) $f$;
       GRANT EXECUTE ON FUNCTION public.cron_wrap(text, text) TO PUBLIC;`)
  check('a lesser role cannot call cron.schedule directly', sqlFails(`SET ROLE anon; SELECT cron.schedule('1 seconds', 'select 1')`))
  sql(`GRANT USAGE ON SCHEMA cron TO service_role; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA cron TO service_role; GRANT ALL ON ALL TABLES IN SCHEMA cron TO service_role`)
  check('a grant on the schema is not enough to write jobs', sqlFails(`SET ROLE service_role; SELECT cron.schedule('1 seconds', 'select 1')`))
  sql(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA cron FROM service_role; REVOKE ALL ON ALL TABLES IN SCHEMA cron FROM service_role; REVOKE USAGE ON SCHEMA cron FROM service_role`)
  const psqlRun = (user, q) => {
    try {
      execFileSync('psql', ['-h', '127.0.0.1', '-p', '5455', '-U', user, '-d', DB, '-v', 'ON_ERROR_STOP=1', '-qAt', '-c', q],
        { env: { ...process.env, PGPASSWORD: 'spec' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      return { ok: true, out: '' }
    } catch (e) { return { ok: false, out: `${e.stderr || ''}${e.stdout || ''}` } }
  }
  const authDirect = psqlRun('authenticator', `SELECT cron.schedule('1 seconds', 'select 1')`)
  check('authenticator cannot enter cron', !authDirect.ok, authDirect.out)
  // A SECURITY DEFINER function of the administrator is the administrator's own decision.
  const rpc = await fetch(C.base + '/rest/v1/rpc/cron_wrap', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sch: '0 0 1 1 *', cmd: 'select 1' }),
  })
  const made = Number(await rpc.text())
  check('a function the administrator wrote for it can add a job, which runs as the administrator',
    rpc.status === 200 && sql(`SELECT username FROM cron.job WHERE jobid = ${made}`) === 'postgres', `${rpc.status} ${made}`)
  if (made) sql(`SELECT cron.unschedule(${made})`)
  const tbl = await fetch(C.base + '/rest/v1/cron.job', { headers: { accept: 'application/json' } })
  check('cron tables are not reachable by REST', tbl.status >= 400, String(tbl.status))

  // ---- a process id that now belongs to somebody else ---------------------------------------
  const other = spawn('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', DB, '-qAt'], { stdio: ['pipe', 'pipe', 'ignore'] })
  let otherOut = ''
  other.stdout.on('data', d => { otherOut += d })
  other.stdin.write('SELECT pg_backend_pid();\n')
  await waitFor(() => otherOut.trim(), 5000)
  sql(`INSERT INTO cron.job_run_details (jobid, job_pid, status, start_time) VALUES (999, ${Number(otherOut)}, 'running', now() - interval '1 hour'); NOTIFY bloodbase_cron`)
  const ended = await waitFor(() => sql(`SELECT status FROM cron.job_run_details WHERE jobid = 999`) === 'failed', 5000)
  check('an old run ends without hurting the connection that has its process id now', !!ended && sql(`SELECT count(*) FROM pg_stat_activity WHERE pid = ${Number(otherOut)}`) === '1')
  other.stdin.end()

  // ---- jobs start at their second -----------------------------------------------------------
  const exact = Number(sql(`SELECT cron.schedule('exact', '1 seconds', 'select 1')`))
  await SLEEP(4200)
  const lateMs = Number(sql(`SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY extract(milliseconds FROM start_time)::int % 1000) FROM cron.job_run_details WHERE jobid = ${exact}`))
  check('a job starts within 300 ms of its second', lateMs < 300, lateMs)
  sql(`SELECT cron.unschedule(${exact})`)

  // ---- a stop does not wait for a long job; the next start changes nothing in the schema -----
  sql(`SELECT cron.schedule('hour', '1 seconds', 'select pg_sleep(3600)')`)
  await waitFor(() => sql(`SELECT count(*) FROM cron.job_run_details WHERE status = 'running'`) === '1', 5000)
  sql(`SELECT cron.unschedule('hour'); GRANT USAGE ON SCHEMA cron TO service_role`)
  const stopFrom = Date.now()
  C.proc.kill('SIGTERM')
  await waitFor(() => C.proc.exitCode !== null, 9000)
  check('a server with an hour-long job stops within 5 seconds', C.proc.exitCode !== null && Date.now() - stopFrom < 5000, `${Date.now() - stopFrom} ms, exit ${C.proc.exitCode}`)
  check('the job it was doing is marked and ended', sql(`SELECT return_message FROM cron.job_run_details ORDER BY runid DESC LIMIT 1`) === 'the server stopped' &&
    sql(`SELECT count(*) FROM pg_stat_activity WHERE query LIKE '%pg_sleep(3600)%' AND pid <> pg_backend_pid()`) === '0', sql(`SELECT status, return_message FROM cron.job_run_details ORDER BY runid DESC LIMIT 1`))
  C = await startServer(C_PORT)
  await SLEEP(1000)
  check('a second start keeps the grants of the owner', sql(`SELECT has_schema_privilege('service_role', 'cron', 'USAGE')`) === 't')
  check('finished runs leave no owner rows', sql(`SELECT count(*) FROM cron._run_owner`) === '0')

  // ---- an idle server stays idle, no jobs ---------------------------------------------------
  sql(`TRUNCATE cron.job_run_details, cron._claims, cron._run_owner, cron.job RESTART IDENTITY`)
  await SLEEP(1000)
  const pid = C.proc.pid
  const tStart = Date.now()
  const ticks0 = cpuTicks(pid)
  await SLEEP(4000)
  const ticks1 = cpuTicks(pid)
  const pct = (ticks1 - ticks0) / 100 / ((Date.now() - tStart) / 1000) * 100
  check('idle processor use below 2% of a core', pct < 2, `${pct.toFixed(2)}% of a core`)

  // ---- a foreign cron schema is left alone and logged once --------------------------------
  await stopServer(C)
  sql(`DROP SCHEMA IF EXISTS cron CASCADE; CREATE SCHEMA cron; CREATE TABLE cron.keep_me(x int); INSERT INTO cron.keep_me VALUES (7);`)
  const foreign = await startServer(8454)
  await SLEEP(500)
  const foreignLines = foreign.log().split('\n').filter(l => l.includes('bloodbase cron:'))
  check('a foreign cron schema is left untouched and logged once',
    foreignLines.length === 1 && foreignLines[0].includes('not created by bloodbase') &&
    sql(`SELECT x FROM cron.keep_me`) === '7' && sql(`SELECT to_regclass('cron.job') IS NULL`) === 't',
    foreign.log())
  await stopServer(foreign)
  sql(`DROP SCHEMA IF EXISTS cron CASCADE`)

  // ---- BLOODBASE_CRON=false creates nothing ------------------------------------------------
  const off = await startServer(8453, { BLOODBASE_CRON: 'false' })
  await SLEEP(500)
  check('BLOODBASE_CRON=false leaves cron alone',
    sql(`SELECT to_regnamespace('cron') IS NULL`) === 't')
  await stopServer(off)
} catch (e) {
  check('the test ran to its end', false, `${e.stack || e.message}`)
} finally {
  for (const s of servers) { try { await stopServer(s) } catch {} }
  try {
    sql(`DROP FUNCTION IF EXISTS public.cron_wrap(text, text);
         DROP TABLE IF EXISTS public.cron_probe, public.cron_overlap, public.cron_long, public.cron_once, public.cron_active CASCADE;`)
  } catch {}
  for (const s of servers) { try { fs.rmSync(s.store, { recursive: true, force: true }) } catch {} }
}
console.log(`${passed}/${passed + failed} scheduled job checks`)
process.exit(failed ? 1 : 0)
