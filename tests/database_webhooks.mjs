// Database webhooks, server side: trigger queue, LISTEN/NOTIFY delivery, two servers, crash
// takeover, security, and idle CPU. Starts its own receiver on 127.0.0.1:8449 and servers on
// 8440/8441 against database webhooks_w.
//   blood build -o /tmp/bloodbase-webhooks
//   node tests/database_webhooks.mjs
// Runs with the tools/dev.env PostgreSQL (127.0.0.1:5455, postgres/spec).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn, spawnSync, execFileSync } from 'node:child_process'

const BIN = process.env.BLOODBASE_BIN || path.join(os.tmpdir(), 'bloodbase-webhooks')
const PORT_A = 8440
const PORT_B = 8441
const DEAD_PORT = 8448
const SLOW_PORT = 8447 // the same receiver under a second address
const LATE_PORT = 8446 // a way to PostgreSQL that opens only after the server has started
const RECEIVER_PORT = 8449
const DB = process.env.POSTGRES_DB || 'webhooks_w'
const PG = {
  host: process.env.POSTGRES_HOST || '127.0.0.1',
  port: String(process.env.POSTGRES_PORT || '5455'),
  user: process.env.POSTGRES_USER || 'postgres',
  password: process.env.POSTGRES_PASSWORD || 'spec',
}
const SECRET = process.env.JWT_SECRET || 'reallyreallyreallyreallyverysafe'
const STORAGE_DIR = path.join(os.tmpdir(), 'bloodbase-webhooks-storage')

if (!fs.existsSync(BIN)) {
  console.error(`missing server binary ${BIN}; build it with: blood build -o ${BIN}`)
  process.exit(2)
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
let passed = 0, failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`ok   ${name}`) }
  else { failed++; console.log(`FAIL ${name}${detail ? '  ' + String(detail).slice(0, 500) : ''}`) }
}

function sql(query) {
  const r = spawnSync('psql', ['-h', PG.host, '-p', PG.port, '-U', PG.user, '-d', DB, '-X', '-qAt', '-v', 'ON_ERROR_STOP=1'], {
    input: query.trimEnd() + '\n', encoding: 'utf8', env: { ...process.env, PGPASSWORD: PG.password }, maxBuffer: 16 << 20,
  })
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'psql failed').trim())
  return r.stdout.trim()
}
function sqlJson(query) {
  return JSON.parse(sql(query))
}
function sqlFails(role, query) {
  const r = spawnSync('psql', ['-h', PG.host, '-p', PG.port, '-U', PG.user, '-d', DB, '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', `SET ROLE ${role}; ${query}`], {
    encoding: 'utf8', env: { ...process.env, PGPASSWORD: PG.password },
  })
  return r.status !== 0
}
function quote(value) {
  return "'" + String(value).replaceAll("'", "''") + "'"
}

// ---- the receiver ---------------------------------------------------------------------------
const events = []
const timers = new Set()
let server
const receiver = http.createServer((req, res) => {
  let body = ''
  req.on('data', d => { body += d })
  req.on('end', () => {
    let url
    try { url = new URL(req.url, `http://127.0.0.1:${RECEIVER_PORT}`) } catch { res.writeHead(400); res.end(); return }
    const path = url.pathname
    const event = { path, method: req.method, rawUrl: req.url, query: Object.fromEntries(url.searchParams), headers: req.headers, body, at: Date.now() }
    events.push(event)
    if (path === '/stall') {
      const t = setTimeout(() => { timers.delete(t); try { res.writeHead(200); res.end('late') } catch {} }, 3000)
      timers.add(t)
      return
    }
    if (path === '/hold') {
      const t = setTimeout(() => { timers.delete(t); try { res.writeHead(200); res.end('held') } catch {} }, 1000)
      timers.add(t)
      return
    }
    if (path === '/redirect') {
      res.writeHead(302, { Location: `http://127.0.0.1:${RECEIVER_PORT}/redirect-target` })
      res.end('moved')
      return
    }
    if (path === '/500') {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end('receiver failed')
      return
    }
    if (path === '/big') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('B'.repeat(70_000))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
})

function eventsFor(path) { return events.filter(e => e.path === path) }
async function waitFor(fn, timeoutMs, label) {
  const end = Date.now() + timeoutMs
  for (;;) {
    if (await fn()) return true
    if (Date.now() >= end) throw new Error(`timed out waiting for ${label}`)
    await sleep(40)
  }
}

// ---- servers --------------------------------------------------------------------------------
const children = new Set()
function serverEnv(port, more = {}) {
  return {
    PATH: process.env.PATH, HOME: process.env.HOME,
    POSTGRES_HOST: PG.host, POSTGRES_PORT: PG.port, POSTGRES_DB: DB, POSTGRES_PASSWORD: PG.password,
    POSTGRES_USER: PG.user,
    JWT_SECRET: SECRET,
    BLOODBASE_PORT: String(port),
    BLOODBASE_WORKERS: '4',
    BLOODBASE_SUPERVISE: 'false',
    BLOODBASE_SETUP: 'false',
    BLOODBASE_REQUIRE_APIKEY: 'false',
    BLOODBASE_STORAGE_DIR: STORAGE_DIR,
    PGRST_DB_SCHEMAS: 'public,supabase_functions',
    PGRST_DB_ANON_ROLE: 'anon',
    PGRST_DB_EXTRA_SEARCH_PATH: '',
    SITE_URL: 'http://127.0.0.1:3000',
    SUPABASE_PUBLIC_URL: `http://127.0.0.1:${port}`,
    ...more,
  }
}
async function healthy(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(400) })
    return r.ok
  } catch { return false }
}
async function startServer(port, more = {}) {
  if (await healthy(port)) throw new Error(`port ${port} is already in use`)
  const child = spawn(BIN, [], { env: serverEnv(port, more), stdio: ['ignore', 'ignore', 'pipe'] })
  children.add(child)
  let log = ''
  child.stderr.on('data', d => { log += d.toString() })
  child.once('exit', () => children.delete(child))
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error(`server on ${port} exited: ${log.slice(0, 600)}`)
    if (await healthy(port)) return { child, port, log: () => log }
    await sleep(100)
  }
  try { child.kill('SIGKILL') } catch {}
  throw new Error(`server on ${port} did not start: ${log.slice(0, 600)}`)
}
async function stopServer(s, signal = 'SIGTERM') {
  if (!s || s.child.exitCode !== null) return
  const exited = new Promise(r => s.child.once('exit', r))
  s.child.kill(signal)
  await Promise.race([exited, sleep(4000)])
  if (s.child.exitCode === null) { s.child.kill('SIGKILL'); await Promise.race([exited, sleep(1000)]) }
}
async function killServer(s) {
  if (!s || s.child.exitCode !== null) return
  const exited = new Promise(r => s.child.once('exit', r))
  s.child.kill('SIGKILL')
  await Promise.race([exited, sleep(2000)])
}

// ---- tables and triggers --------------------------------------------------------------------
let tableSeq = 0
function hookTable(path, { method = 'POST', url, headers = '{}', params = '{}', timeout = '2000' } = {}) {
  tableSeq++
  const table = `wh_${String(tableSeq).padStart(2, '0')}`
  const target = url || `http://127.0.0.1:${RECEIVER_PORT}${path}`
  sql(`
    drop table if exists public.${table} cascade;
    create table public.${table} (id integer primary key, name text);
    grant select, insert, update, delete on public.${table} to anon, authenticated;
    create trigger wh_trigger after insert or update or delete on public.${table}
      for each row execute function supabase_functions.http_request(
        ${quote(target)}, ${quote(method)}, ${quote(headers)}, ${quote(params)}, ${quote(timeout)});
  `)
  return table
}
function latestResult() {
  const row = sql(`select jsonb_build_object('id', id, 'queue_id', queue_id, 'status', status, 'error', error, 'response', response)::text
    from supabase_functions.webhook_results order by id desc limit 1`)
  return row ? JSON.parse(row) : null
}
function resultCount() { return Number(sql('select count(*) from supabase_functions.webhook_results')) }
async function waitResultAfter(count, timeoutMs = 6000) {
  await waitFor(() => resultCount() > count, timeoutMs, 'a result row')
  return latestResult()
}
function jwt(role, sub) {
  const b64 = x => Buffer.from(x).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = b64(JSON.stringify({ role, sub, aud: 'authenticated', iss: 'supabase', iat: now, exp: now + 3600 }))
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`
}

let srvA = null, srvB = null
try {
  if (!fs.existsSync(STORAGE_DIR)) fs.mkdirSync(STORAGE_DIR, { recursive: true })
  await new Promise((resolve, reject) => {
    server = receiver.listen(RECEIVER_PORT, '127.0.0.1', resolve)
    server.once('error', reject)
  })
  // A clean schema so the server creates supabase_functions itself.
  sql(`
    drop schema if exists supabase_functions cascade;
    do $$ declare t text; begin
      for t in select tablename from pg_tables where schemaname = 'public' and tablename like 'wh\\_%' loop
        execute format('drop table if exists public.%I cascade', t);
      end loop;
    end $$;
  `)

  srvA = await startServer(PORT_A)
  await waitFor(() => sql("select to_regprocedure('supabase_functions.http_request()') is not null") === 't', 8000, 'schema setup')
  check('server creates supabase_functions.http_request', sql("select to_regprocedure('supabase_functions.http_request()') is not null") === 't')

  // ---- insert, update, delete -------------------------------------------------------------
  const crud = hookTable('/crud')
  sql(`insert into public.${crud} values (1, 'first')`)
  await waitFor(() => eventsFor('/crud').length >= 1, 5000, 'insert webhook')
  let ev = eventsFor('/crud')[0]
  let payload = JSON.parse(ev.body)
  check('insert sends POST with the row payload', ev.method === 'POST' && ev.headers['content-type'] === 'application/json' &&
    payload.type === 'INSERT' && payload.table === crud && payload.schema === 'public' &&
    payload.record.id === 1 && payload.record.name === 'first' && payload.old_record === null, ev.body)

  sql(`update public.${crud} set name = 'second' where id = 1`)
  await waitFor(() => eventsFor('/crud').length >= 2, 5000, 'update webhook')
  ev = eventsFor('/crud')[1]
  payload = JSON.parse(ev.body)
  check('update sends both record and old_record', payload.type === 'UPDATE' &&
    payload.record.name === 'second' && payload.old_record.name === 'first', ev.body)

  sql(`delete from public.${crud} where id = 1`)
  await waitFor(() => eventsFor('/crud').length >= 3, 5000, 'delete webhook')
  ev = eventsFor('/crud')[2]
  payload = JSON.parse(ev.body)
  check('delete sends record null and old_record', payload.type === 'DELETE' &&
    payload.record === null && payload.old_record.name === 'second', ev.body)

  // ---- rollback sends nothing -------------------------------------------------------------
  const roll = hookTable('/rollback')
  sql(`begin; insert into public.${roll} values (1, 'gone'); rollback;`)
  await sleep(1200)
  check('a rolled-back transaction sends nothing', eventsFor('/rollback').length === 0, eventsFor('/rollback').length)

  // ---- GET parameters, headers ------------------------------------------------------------
  const getTable = hookTable('/get', {
    method: 'GET',
    url: `http://127.0.0.1:${RECEIVER_PORT}/get?fixed=1`,
    params: '{"a":"hello world","token":"x&y","n":7}',
    headers: '{"X-Get":"yes"}',
  })
  sql(`insert into public.${getTable} values (3, 'get')`)
  await waitFor(() => eventsFor('/get').length >= 1, 5000, 'GET webhook')
  ev = eventsFor('/get')[0]
  check('GET puts params in the address and sends no body', ev.method === 'GET' && ev.body === '' &&
    ev.query.fixed === '1' && ev.query.a === 'hello world' && ev.query.token === 'x&y' && ev.query.n === '7' &&
    ev.headers['x-get'] === 'yes', `${ev.method} ${ev.rawUrl} ${ev.body}`)

  const hdrTable = hookTable('/headers', {
    headers: '{"X-Custom":"value","Authorization":"Bearer secret-token","Content-Type":"application/vnd.test+json"}',
  })
  sql(`insert into public.${hdrTable} values (4, 'headers')`)
  await waitFor(() => eventsFor('/headers').length >= 1, 5000, 'headers webhook')
  ev = eventsFor('/headers')[0]
  check('custom headers arrive unchanged', ev.headers['x-custom'] === 'value' &&
    ev.headers.authorization === 'Bearer secret-token' &&
    ev.headers['content-type'] === 'application/vnd.test+json' && JSON.parse(ev.body).record.id === 4,
    JSON.stringify(ev.headers))

  // A trigger with CR, LF or NUL in a header is stored but refused before any request.
  const badHeader = hookTable('/badheader', { headers: '{"X-Bad":"a\\r\\nInjected: 1"}' })
  let before = resultCount()
  sql(`insert into public.${badHeader} values (5, 'bad')`)
  let res = await waitResultAfter(before)
  check('a header with CR or LF is refused and the write still succeeds', eventsFor('/badheader').length === 0 &&
    res.status === null && res.error === 'invalid header', JSON.stringify(res))

  // ---- timeout ----------------------------------------------------------------------------
  const timed = hookTable('/stall', { timeout: '250' })
  before = resultCount()
  const t0 = Date.now()
  sql(`insert into public.${timed} values (6, 'slow')`)
  res = await waitResultAfter(before, 4000)
  const elapsed = Date.now() - t0
  check('a slow receiver times out at the trigger timeout', res.status === null &&
    (res.error || '').includes('timeout') && elapsed < 2500, `${elapsed}ms ${JSON.stringify(res)}`)
  await sleep(600)
  check('the timed-out call is not retried', eventsFor('/stall').length === 1, eventsFor('/stall').length)

  // ---- receiver down, 500, redirect, big body ---------------------------------------------
  const down = hookTable('', { url: `http://127.0.0.1:${DEAD_PORT}/down`, timeout: '1000' })
  before = resultCount()
  sql(`insert into public.${down} values (7, 'down')`)
  res = await waitResultAfter(before)
  check('a write succeeds when the receiver is down and the failure is recorded', res.status === null &&
    (res.error || '').length > 0, JSON.stringify(res))

  const five = hookTable('/500')
  before = resultCount()
  sql(`insert into public.${five} values (8, '500')`)
  res = await waitResultAfter(before)
  check('a 500 answer is recorded with its status and body', res.status === 500 && res.error === null &&
    (res.response || '').includes('receiver failed'), JSON.stringify(res))

  const redir = hookTable('/redirect')
  before = resultCount()
  sql(`insert into public.${redir} values (9, 'redirect')`)
  res = await waitResultAfter(before)
  await sleep(400)
  check('a redirect is not followed', res.status === 302 && eventsFor('/redirect').length === 1 &&
    eventsFor('/redirect-target').length === 0, JSON.stringify(res))

  const big = hookTable('/big')
  before = resultCount()
  sql(`insert into public.${big} values (10, 'big')`)
  res = await waitResultAfter(before)
  check('a receiver answer is cut to a short snippet', res.status === 200 && (res.response || '').length === 512 &&
    res.response.startsWith('BBBB'), JSON.stringify({ status: res.status, len: (res.response || '').length }))

  // ---- 200 rows in one statement with two servers running ---------------------------------
  srvB = await startServer(PORT_B)
  await waitFor(() => sql("select count(*) from pg_stat_activity where application_name = 'bloodbase'") !== '0', 3000, 'second server').catch(() => {})
  const bulk = hookTable('/bulk')
  sql(`insert into public.${bulk}(id, name) select g, 'n' || g from generate_series(1, 200) g`)
  await waitFor(() => eventsFor('/bulk').length >= 200, 15000, '200 bulk webhooks')
  await sleep(700)
  const bulkEvents = eventsFor('/bulk')
  const ids = new Set(bulkEvents.map(e => JSON.parse(e.body).record.id))
  check('200 rows in one statement arrive once each with two servers', bulkEvents.length === 200 && ids.size === 200,
    `${bulkEvents.length} events, ${ids.size} unique`)

  // ---- many rows at once, and a slow receiver beside a fast one ----------------------------
  const many = hookTable('/many', { headers: '{}' })
  sql(`insert into public.${many}(id, name) select g, 'm' || g from generate_series(1, 5000) g`)
  await waitFor(() => eventsFor('/many').length >= 5000, 25000, '5000 webhooks')
  await sleep(300)
  check('5,000 rows in one statement arrive once each', eventsFor('/many').length === 5000 && new Set(eventsFor('/many').map(e => JSON.parse(e.body).record.id)).size === 5000, eventsFor('/many').length)
  const slowReceiver = http.createServer((req, res) => { req.resume(); setTimeout(() => res.end('slow'), 1500).unref() })
  await new Promise(r => slowReceiver.listen(SLOW_PORT, '127.0.0.1', r))
  const slowTable = hookTable('', { url: `http://127.0.0.1:${SLOW_PORT}/slow`, timeout: '5000' })
  const fastTable = hookTable('/fast')
  sql(`insert into public.${slowTable}(id, name) select g, 's' from generate_series(1, 24) g`)
  await sleep(300)
  const asked = Date.now()
  sql(`insert into public.${fastTable}(id, name) values (1, 'f')`)
  await waitFor(() => eventsFor('/fast').length > 0, 15000, 'the fast receiver')
  check('a slow receiver does not hold up another one', Date.now() - asked < 1200, `${Date.now() - asked} ms`)
  sql(`delete from supabase_functions.webhook_queue where url like '%/slow'`)

  // ---- a start leaves running writes alone --------------------------------------------------
  await stopServer(srvB)
  const open = spawn('psql', ['-h', PG.host, '-p', PG.port, '-U', PG.user, '-d', DB, '-X', '-q'], { env: { ...process.env, PGPASSWORD: PG.password }, stdio: ['pipe', 'ignore', 'ignore'] })
  open.stdin.write(`begin; insert into public.${fastTable}(id, name) values (2, 'open');\n`)
  await sleep(400)
  srvB = await startServer(PORT_B)
  await sleep(700)
  const wrote = Date.now()
  sql(`set statement_timeout = '4s'; insert into public.${fastTable}(id, name) values (3, 'meanwhile')`)
  check('a starting server does not block writes', Date.now() - wrote < 1000, `${Date.now() - wrote} ms`)
  open.stdin.end('rollback;\n')
  await new Promise(r => open.once('exit', r))

  // ---- the database comes up after the server -----------------------------------------------
  await stopServer(srvB)
  await stopServer(srvA)
  srvB = await startServer(PORT_B, { POSTGRES_PORT: String(LATE_PORT) }).catch(e => { console.log(`     ${e.message}`); return null })
  const pipe = net.createServer(a => { const b = net.connect(Number(PG.port), PG.host); a.pipe(b).pipe(a); a.on('error', () => b.destroy()); b.on('error', () => a.destroy()) })
  await new Promise(r => pipe.listen(LATE_PORT, '127.0.0.1', r))
  const earlier = eventsFor('/fast').length
  sql(`insert into public.${fastTable}(id, name) values (4, 'late')`)
  const late = await waitFor(() => eventsFor('/fast').length > earlier, 12000, 'x').catch(() => false)
  check('webhooks start when the database comes up later', late === true, srvB?.log())
  await stopServer(srvB)
  pipe.close(); slowReceiver.close(); slowReceiver.closeAllConnections()
  srvB = null
  srvA = await startServer(PORT_A)

  // ---- server killed with queued calls ----------------------------------------------------
  await stopServer(srvB)
  const killTable = hookTable('/hold', { timeout: '1500' })
  sql(`insert into public.${killTable}(id, name) select g, 'k' || g from generate_series(1, 20) g`)
  await waitFor(() => eventsFor('/hold').length >= 1 && Number(sql('select count(*) from supabase_functions.webhook_queue')) >= 1, 5000, 'first held call')
  await killServer(srvA)
  srvA = null
  srvB = await startServer(PORT_B)
  await waitFor(() => new Set(eventsFor('/hold').map(e => JSON.parse(e.body).record.id)).size === 20, 18000, 'all held calls after takeover')
  const holdIds = new Set(eventsFor('/hold').map(e => JSON.parse(e.body).record.id))
  check('a killed server leaves queued calls for the other server', holdIds.size === 20,
    `${holdIds.size} unique in ${eventsFor('/hold').length} requests`)
  await waitFor(() => sql('select count(*) from supabase_functions.webhook_queue') === '0', 5000, 'queue drain after kill')

  // ---- security: anon and a signed-in user cannot read queue or results --------------------
  const rls = sql(`select relrowsecurity::text from pg_class where oid = 'supabase_functions.webhook_queue'::regclass`) === 'true' &&
    sql(`select relrowsecurity::text from pg_class where oid = 'supabase_functions.webhook_results'::regclass`) === 'true'
  const priv = sql(`select
      has_schema_privilege('anon', 'supabase_functions', 'USAGE')::text || '|' ||
      has_schema_privilege('authenticated', 'supabase_functions', 'USAGE')::text || '|' ||
      has_table_privilege('anon', 'supabase_functions.webhook_queue', 'SELECT')::text || '|' ||
      has_table_privilege('authenticated', 'supabase_functions.webhook_queue', 'SELECT')::text || '|' ||
      has_table_privilege('anon', 'supabase_functions.webhook_results', 'SELECT')::text || '|' ||
      has_table_privilege('authenticated', 'supabase_functions.webhook_results', 'SELECT')::text`)
  check('queue and results have RLS on and no API role privileges', rls && priv === 'false|false|false|false|false|false', priv)
  check('anon cannot select queue or results in SQL', sqlFails('anon', 'select count(*) from supabase_functions.webhook_queue') &&
    sqlFails('anon', 'select count(*) from supabase_functions.webhook_results'))
  check('authenticated cannot select queue or results in SQL', sqlFails('authenticated', 'select count(*) from supabase_functions.webhook_queue') &&
    sqlFails('authenticated', 'select count(*) from supabase_functions.webhook_results'))
  const anonQueue = await fetch(`http://127.0.0.1:${PORT_B}/rest/v1/webhook_queue?select=*`, { headers: { 'Accept-Profile': 'supabase_functions' } })
  const anonResults = await fetch(`http://127.0.0.1:${PORT_B}/rest/v1/webhook_results?select=*`, { headers: { 'Accept-Profile': 'supabase_functions' } })
  check('anon cannot read queue or results through REST', !anonQueue.ok && !anonResults.ok,
    `${anonQueue.status}/${anonResults.status}`)
  const userToken = jwt('authenticated', '00000000-0000-4000-8000-000000000001')
  const userQueue = await fetch(`http://127.0.0.1:${PORT_B}/rest/v1/webhook_queue?select=*`, {
    headers: { 'Accept-Profile': 'supabase_functions', Authorization: `Bearer ${userToken}` },
  })
  const userResults = await fetch(`http://127.0.0.1:${PORT_B}/rest/v1/webhook_results?select=*`, {
    headers: { 'Accept-Profile': 'supabase_functions', Authorization: `Bearer ${userToken}` },
  })
  check('a signed-in user cannot read queue or results through REST', !userQueue.ok && !userResults.ok,
    `${userQueue.status}/${userResults.status}`)

  // ---- old results are deleted in small batches -------------------------------------------
  sql(`insert into supabase_functions.webhook_results (queue_id, created_at, status, error, response)
       values (999999, pg_catalog.now() - interval '7 hours', 200, null, 'old')`)
  await waitFor(() => sql("select count(*) from supabase_functions.webhook_results where queue_id = 999999") === '0', 5000, 'old result cleanup')
  check('result rows older than six hours are deleted', true)

  // ---- idle CPU ---------------------------------------------------------------------------
  await sleep(500)
  const ticks = () => {
    const stat = fs.readFileSync(`/proc/${srvB.child.pid}/stat`, 'utf8')
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    return Number(rest[11]) + Number(rest[12])
  }
  const hz = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim()) || 100
  const c0 = ticks(), w0 = Date.now()
  await sleep(3000)
  const c1 = ticks(), seconds = (Date.now() - w0) / 1000
  const pct = ((c1 - c0) / hz) / seconds * 100
  console.log(`     idle CPU ${pct.toFixed(2)}% (${c1 - c0} ticks in ${seconds.toFixed(2)}s)`)
  check('an idle server uses less than 5% of one core', pct < 5, `${pct.toFixed(2)}% (${c1 - c0} ticks in ${seconds.toFixed(2)}s)`)

  // ---- an existing Supabase pg_net http_request is left alone ------------------------------
  await stopServer(srvB)
  sql(`drop schema supabase_functions cascade;
       create schema supabase_functions;
       create function supabase_functions.http_request() returns trigger language plpgsql as $$
       begin return new; end $$;`)
  srvB = await startServer(PORT_B)
  await waitFor(() => srvB.log().includes('already exists and is not Bloodbase'), 5000, 'foreign function notice')
  const untouched = srvB.log().split('already exists and is not Bloodbase').length - 1 === 1 &&
    sql("select to_regclass('supabase_functions.webhook_queue') is null") === 't' &&
    sql("select prosrc like '%return new%' from pg_proc where oid = 'supabase_functions.http_request()'::regprocedure") === 't'
  check('an existing Supabase http_request is left alone with one log line', untouched, srvB.log().slice(0, 500))
  if (failed > 0) console.log(srvB.log().slice(0, 1000))
  // Leave the test database without the fake function or test tables.
  await stopServer(srvB)
  srvB = null
  sql(`drop schema if exists supabase_functions cascade;
       do $$ declare t text; begin
         for t in select tablename from pg_tables where schemaname = 'public' and tablename like 'wh\\_%' loop
           execute format('drop table if exists public.%I cascade', t);
         end loop;
       end $$;`)
} catch (err) {
  failed++
  console.log(`FAIL ${err.message}`)
} finally {
  try { await stopServer(srvA) } catch {}
  try { await stopServer(srvB) } catch {}
  for (const t of timers) clearTimeout(t)
  if (server) {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
