// Two or three servers that start at the same moment on a brand-new PostgreSQL server.
// Build first: blood build -o /tmp/bloodbase-start-two
// Usage: BLOOD_BIN=/tmp/bloodbase-start-two node tests/start_two.mjs   (ROUNDS=1 for a quick run)
// Starts its own container bb-start-two on 127.0.0.1:5472 and removes it at the end, also on failure.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BIN = process.env.BLOOD_BIN || '/tmp/bloodbase-start-two'
const CONTAINER = 'bb-start-two'
const PG_PORT = 5472
const PG_PASSWORD = 'spec'
const ROUNDS = Number(process.env.ROUNDS || 20)
const PUBLISHABLE = 'sb_publishable_start_two_0123456789'
const SECRET = 'sb_secret_start_two_0123456789abcdef'
const JWT_SECRET = 'reallyreallyreallyreallyverysafe'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const qid = s => '"' + String(s).replaceAll('"', '""') + '"'

let passed = 0, failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; return true }
  failed++
  console.log(`FAIL ${name}${detail ? '  ' + String(detail).replace(/\s+/g, ' ').slice(0, 600) : ''}`)
  return false
}

function psql(db, sql, user = 'postgres') {
  return execFileSync('docker', ['exec', '-i', '-e', 'PGOPTIONS=-c client_min_messages=warning',
    CONTAINER, 'psql', '-X', '-U', user, '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAt'], {
    input: sql, encoding: 'utf8', maxBuffer: 16 << 20, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim()
}

function waitContainer() {
  const end = Date.now() + 60000
  while (Date.now() < end) {
    try {
      execFileSync('docker', ['exec', CONTAINER, 'pg_isready', '-U', 'postgres', '-q'], { stdio: 'ignore' })
      psql('postgres', 'select 1')
      return true
    } catch {}
    execFileSync('sleep', ['0.2'])
  }
  return false
}

function resetState() {
  const dbs = psql('postgres', `select datname from pg_database where datistemplate = false and datname <> 'postgres'`)
    .split('\n').map(s => s.trim()).filter(Boolean)
  for (const db of dbs) psql('postgres', `drop database if exists ${qid(db)} with (force)`)
  for (const role of ['dashboard_user', 'supabase_storage_admin', 'supabase_auth_admin',
    'authenticator', 'service_role', 'authenticated', 'anon']) {
    psql('postgres', `drop role if exists ${qid(role)}`)
  }
}

const ROLES = {
  anon: { login: false, inherit: false, bypass: false, createdb: false, createrole: false, password: false },
  authenticated: { login: false, inherit: false, bypass: false, createdb: false, createrole: false, password: false },
  service_role: { login: false, inherit: false, bypass: true, createdb: false, createrole: false, password: false },
  authenticator: { login: true, inherit: false, bypass: false, createdb: false, createrole: false, password: true },
  supabase_auth_admin: { login: true, inherit: false, bypass: false, createdb: false, createrole: true, password: true },
  supabase_storage_admin: { login: true, inherit: false, bypass: false, createdb: false, createrole: true, password: true },
  dashboard_user: { login: false, inherit: true, bypass: false, createdb: true, createrole: true, password: false },
}
const MEMBERSHIPS = [
  'anon>authenticator', 'authenticated>authenticator', 'service_role>authenticator',
  'authenticator>supabase_storage_admin',
  'anon>postgres', 'authenticated>postgres', 'service_role>postgres', 'authenticator>postgres',
  'supabase_auth_admin>postgres', 'supabase_storage_admin>postgres',
]

function checkRoles(round, kind) {
  const rows = psql('postgres', `select rolname, rolcanlogin, rolinherit, rolbypassrls, rolcreatedb, rolcreaterole,
    rolpassword is not null from pg_authid where rolname in (${Object.keys(ROLES).map(r => `'${r}'`).join(',')})`)
    .split('\n').filter(Boolean)
  const got = new Map()
  for (const line of rows) {
    const [name, login, inherit, bypass, createdb, createrole, password] = line.split('|')
    got.set(name, { login: login === 't', inherit: inherit === 't', bypass: bypass === 't',
      createdb: createdb === 't', createrole: createrole === 't', password: password === 't' })
  }
  for (const [name, want] of Object.entries(ROLES)) {
    const have = got.get(name)
    if (!have) { check(`round ${round} (${kind}) role ${name} exists`, false, 'missing'); continue }
    const bad = Object.keys(want).filter(k => have[k] !== want[k])
    check(`round ${round} (${kind}) role ${name} attributes`, bad.length === 0,
      bad.map(k => `${k}=${have[k]} wanted ${want[k]}`).join(', '))
  }
  const members = psql('postgres', `select r.rolname || '>' || m.rolname from pg_auth_members am
    join pg_roles r on r.oid = am.roleid join pg_roles m on m.oid = am.member
    where r.rolname in (${Object.keys(ROLES).map(r => `'${r}'`).join(',')}, 'postgres')
      and m.rolname in (${Object.keys(ROLES).map(r => `'${r}'`).join(',')}, 'postgres')`)
    .split('\n').map(s => s.trim()).filter(Boolean).sort()
  const want = [...MEMBERSHIPS].sort()
  check(`round ${round} (${kind}) role memberships`, JSON.stringify(members) === JSON.stringify(want),
    `got ${members.join(',')} wanted ${want.join(',')}`)
}

function checkDatabase(round, kind, db, serverCount) {
  const out = psql(db, `select
    (to_regnamespace('auth') is not null),
    (to_regnamespace('storage') is not null),
    (to_regnamespace('extensions') is not null),
    (to_regnamespace('realtime') is not null),
    (to_regclass('auth.users') is not null),
    (to_regprocedure('auth.uid()') is not null),
    (select count(*) from auth.schema_migrations),
    (to_regclass('storage.buckets') is not null),
    (to_regclass('storage.objects') is not null),
    (to_regclass('realtime.messages') is not null),
    (to_regprocedure('realtime.send(jsonb,text,text,boolean)') is not null),
    (exists (select 1 from pg_publication where pubname = 'supabase_realtime')),
    (to_regclass('realtime.messages_' || to_char(now() at time zone 'utc', 'YYYY_MM_DD')) is not null),
    (select count(*) from pg_event_trigger where evtname in ('bloodbase_ddl', 'bloodbase_drop')),
    (select count(*) from pg_extension where extname in ('pgcrypto', 'uuid-ossp')),
    (to_regclass('realtime.bloodbase_relay') is not null),
    (select count(*) from storage.buckets)`)
  const c = out.split('|').map(s => s.trim())
  const tag = `round ${round} (${kind}) ${db}`
  check(`${tag} schemas and extensions`, c[0] === 't' && c[1] === 't' && c[2] === 't' && c[3] === 't' && c[14] === '2',
    `auth=${c[0]} storage=${c[1]} extensions=${c[2]} realtime=${c[3]} extensions=${c[14]}`)
  check(`${tag} auth schema`, c[4] === 't' && c[5] === 't' && Number(c[6]) > 0,
    `users=${c[4]} uid=${c[5]} migrations=${c[6]}`)
  check(`${tag} storage schema`, c[7] === 't' && c[8] === 't', `buckets=${c[7]} objects=${c[8]}`)
  check(`${tag} realtime schema and partition`,
    c[9] === 't' && c[10] === 't' && c[11] === 't' && c[12] === 't' && c[15] === 't',
    `messages=${c[9]} send=${c[10]} pub=${c[11]} today=${c[12]} relay=${c[15]}`)
  check(`${tag} event triggers`, c[13] === '2', `count=${c[13]}`)
  check(`${tag} buckets created`, Number(c[16]) === serverCount, `count=${c[16]} wanted ${serverCount}`)
}

function spawnServer(port, db, dir) {
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: String(PG_PORT), POSTGRES_DB: db,
    POSTGRES_PASSWORD: PG_PASSWORD, JWT_SECRET,
    BLOODBASE_PORT: String(port), BLOODBASE_WORKERS: '2',
    BLOODBASE_SUPERVISE: 'false', BLOODBASE_STORAGE_DIR: dir,
    SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE, SUPABASE_SECRET_KEY: SECRET,
    SITE_URL: 'http://localhost:3000', SUPABASE_PUBLIC_URL: `http://127.0.0.1:${port}`,
  }
  fs.mkdirSync(dir, { recursive: true })
  const child = spawn(BIN, [], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const s = { port, db, child, dir, log: '' }
  const add = d => { if (s.log.length < 200000) s.log += d.toString() }
  child.stdout.on('data', add)
  child.stderr.on('data', add)
  return s
}

function killServer(s) {
  if (s.child.exitCode === null && s.child.signalCode === null) {
    try { s.child.kill('SIGTERM') } catch {}
  }
}

async function waitExit(s, ms) {
  if (s.child.exitCode !== null || s.child.signalCode !== null) return true
  return await new Promise(resolve => {
    let done = false
    const timer = setTimeout(() => { if (!done) { done = true; resolve(false) } }, ms)
    s.child.once('exit', () => { if (!done) { done = true; clearTimeout(timer); resolve(true) } })
  })
}

async function stopServers(servers) {
  for (const s of servers) killServer(s)
  for (const s of servers) {
    if (!await waitExit(s, 3000)) {
      try { s.child.kill('SIGKILL') } catch {}
      await waitExit(s, 1000)
    }
  }
}

async function waitHealth(deadline) {
  while (Date.now() < deadline) {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return false
    const left = deadline - Date.now()
    if (left <= 0) break
    try {
      const r = await fetch(`http://127.0.0.1:${this.port}/health`, { signal: AbortSignal.timeout(Math.min(1000, left)) })
      if (r.status === 200) return true
    } catch {}
    await sleep(40)
  }
  return false
}

async function call(port, method, route, key, body) {
  const headers = { apikey: key }
  let payload
  if (body !== undefined) {
    payload = JSON.stringify(body)
    headers['content-type'] = 'application/json'
  }
  const r = await fetch(`http://127.0.0.1:${port}${route}`, {
    method, headers, body: payload, signal: AbortSignal.timeout(10000),
  })
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: r.status, text, json }
}

async function waitRest(port) {
  const end = Date.now() + 8000
  let last = null
  while (Date.now() < end) {
    try {
      last = await call(port, 'GET', '/rest/v1/start_two_check?select=note', PUBLISHABLE)
      if (last.status === 200 && Array.isArray(last.json) && last.json.some(r => r?.note === 'hello')) return { ok: true, last }
    } catch (e) { last = { status: 0, text: String(e) } }
    await sleep(100)
  }
  return { ok: false, last }
}

const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-start-two-'))
let containerStarted = false
let activeServers = []

async function runCase(round, kind, serverCount, portBase, sharedDb) {
  const tag = `round ${round} (${kind})`
  if (kind !== 'c') resetState()  // (c): a new database, the roles of the round before are there
  const dbs = []
  if (sharedDb) {
    psql('postgres', `create database bb_${kind}_${round}`)
    dbs.push(`bb_${kind}_${round}`)
    for (let i = 0; i < serverCount; i++) dbs.push(dbs[0])
  } else {
    for (let i = 0; i < serverCount; i++) {
      const db = `bb_${kind}_${round}_${i}`
      psql('postgres', `create database ${qid(db)}`)
      dbs.push(db)
    }
  }
  const servers = []
  const launchAt = Date.now()
  for (let i = 0; i < serverCount; i++) {
    const dir = path.join(rootTmp, `r${round}${kind}s${i}`)
    servers.push(spawnServer(portBase + i, dbs[i], dir))
  }
  activeServers = servers
  const deadline = launchAt + 20000
  try {
    const healthy = await Promise.all(servers.map(s => waitHealth.call(s, deadline)))
    for (let i = 0; i < servers.length; i++) {
      const s = servers[i]
      check(`${tag} server ${i} answers /health within 20 s`, healthy[i], s.log.slice(-1200))
    }
    if (!healthy.every(Boolean)) return

    checkRoles(round, kind)
    const uniqueDbs = [...new Set(dbs)]
    for (const db of uniqueDbs) {
      psql(db, `drop table if exists public.start_two_check;
        create table public.start_two_check (id bigint generated always as identity primary key, note text not null);
        insert into public.start_two_check(note) values ('hello')`)
    }

    const signups = await Promise.all(servers.map((s, i) =>
      call(s.port, 'POST', '/auth/v1/signup', PUBLISHABLE,
        { email: `start_${round}_${kind}_${Date.now()}_${i}@example.com`, password: 'correct horse 1' })
        .then(r => ({ s, i, r })).catch(e => ({ s, i, r: { status: 0, text: String(e), json: null } }))))
    for (const { s, i, r } of signups) {
      const ok = r.status === 200 && !!r.json?.access_token
      check(`${tag} server ${i} sign-up`, ok, `${r.status} ${r.text} log=${s.log.slice(-500)}`)
    }

    const buckets = await Promise.all(servers.map((s, i) =>
      call(s.port, 'POST', '/storage/v1/bucket', SECRET,
        { name: `b_${round}_${kind}_${i}`, public: true })
        .then(r => ({ s, i, r })).catch(e => ({ s, i, r: { status: 0, text: String(e), json: null } }))))
    for (const { s, i, r } of buckets) {
      check(`${tag} server ${i} storage bucket`, r.status === 200, `${r.status} ${r.text} log=${s.log.slice(-500)}`)
    }

    const rests = await Promise.all(servers.map(async (s, i) => ({ s, i, res: await waitRest(s.port) })))
    for (const { s, i, res } of rests) {
      check(`${tag} server ${i} REST read`, res.ok, `${res.last?.status} ${res.last?.text} log=${s.log.slice(-500)}`)
    }

    await sleep(200)
    for (let i = 0; i < servers.length; i++) {
      const s = servers[i]
      check(`${tag} server ${i} still runs`, s.child.exitCode === null && s.child.signalCode === null,
        `exit=${s.child.exitCode} signal=${s.child.signalCode} log=${s.log.slice(-1200)}`)
    }
    for (const db of uniqueDbs) checkDatabase(round, kind, db, servers.filter(s => s.db === db).length)
  } finally {
    await stopServers(servers)
    activeServers = []
  }
}

try {
  if (!fs.existsSync(BIN)) throw new Error(`binary not found: ${BIN}; build with blood build -o ${BIN}`)
  execFileSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' })
  execFileSync('docker', ['run', '-d', '--name', CONTAINER, '--memory', '512m',
    '-p', `127.0.0.1:${PG_PORT}:5432`, '-e', `POSTGRES_PASSWORD=${PG_PASSWORD}`,
    'postgres:17-alpine', '-c', 'wal_level=logical'], { stdio: 'ignore' })
  containerStarted = true
  if (!waitContainer()) throw new Error('PostgreSQL did not start in bb-start-two')

  for (let round = 1; round <= ROUNDS; round++) {
    await runCase(round, 'a', 2, 8350, false)
    await runCase(round, 'b', 3, 8352, true)
    await runCase(round, 'c', 3, 8352, true)
    console.log(`round ${round}/${ROUNDS} done: ${passed} passed, ${failed} failed`)
  }

  // An ordinary later start on a prepared database must not write anything or wait for setup.
  resetState()
  psql('postgres', `create database bb_fast`)
  const firstServers = [spawnServer(8355, 'bb_fast', path.join(rootTmp, 'fast1'))]
  activeServers = firstServers
  let firstOk = false
  try {
    firstOk = await waitHealth.call(firstServers[0], Date.now() + 20000)
    check('fast-path first start answers /health', firstOk, firstServers[0].log.slice(-1200))
  } finally {
    await stopServers(firstServers)
    activeServers = []
  }
  if (firstOk) {
    const lsnBefore = psql('postgres', 'select pg_current_wal_lsn()')
    const otherServers = [spawnServer(8356, 'bb_fast', path.join(rootTmp, 'fast2'))]
    activeServers = otherServers
    const started = Date.now()
    let otherOk = false
    try {
      otherOk = await waitHealth.call(otherServers[0], started + 20000)
      const elapsed = Date.now() - started
      check('ordinary later start answers /health within 20 s', otherOk, otherServers[0].log.slice(-1200))
      if (otherOk) {
        await sleep(200)
        const lsnAfter = psql('postgres', 'select pg_current_wal_lsn()')
        // On-access catalog pruning by PostgreSQL itself has transaction 0; a write from the
        // server (DDL or DML) would carry a real transaction id.
        let writes = []
        if (lsnBefore !== lsnAfter) {
          const raw = execFileSync('docker', ['exec', '-u', 'postgres', CONTAINER, 'pg_waldump',
            '-p', '/var/lib/postgresql/data/pg_wal', '-s', lsnBefore, '-e', lsnAfter],
            { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] })
          writes = raw.split('\n').filter(line => /(?:^|,)\s*tx:\s*[1-9]/.test(line))
        }
        check('ordinary later start writes nothing', writes.length === 0,
          `WAL ${lsnBefore} -> ${lsnAfter}: ${writes.slice(0, 3).join(' | ')}`)
        check('ordinary later start creates nothing', !otherServers[0].log.includes('created the roles and schemas'),
          otherServers[0].log.slice(-800))
        console.log(`ordinary later start: ${elapsed} ms, WAL ${lsnBefore} -> ${lsnAfter}, write records ${writes.length}`)
      }
    } finally {
      await stopServers(otherServers)
      activeServers = []
    }
  }
} catch (e) {
  check('the test ran to its end', false, e?.stack || String(e))
} finally {
  await stopServers(activeServers)
  if (containerStarted) {
    if (failed > 0) {
      try {
        const logs = execFileSync('docker', ['logs', '--tail', '30', CONTAINER], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
        if (logs.trim()) console.log(`--- ${CONTAINER} log ---\n${logs}`)
      } catch {}
    }
    try { execFileSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' }) } catch {}
  }
  fs.rmSync(rootTmp, { recursive: true, force: true })
}
console.log(`${passed}/${passed + failed} two-first-starts checks`)
process.exit(failed ? 1 : 0)
