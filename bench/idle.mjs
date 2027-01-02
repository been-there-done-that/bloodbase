// Idle wakeups of a Bloodbase program against an empty database.
//   node bench/idle.mjs <program> [wait-seconds] [measure-seconds]
// Starts <program> on IDLE_PORT (8790), waits for /health, waits (20 s by default)
// and measures (30 s by default): voluntary context switches per second over all
// threads, share of one core, thread count, private memory (RssAnon), and a table
// per thread wave (threads created together by one subsystem) with its wakeups.
// Uses IDLE_DB (idle_w1 by default), which is dropped and created empty first.
// The PostgreSQL settings come from tools/dev.env, overridable from the environment.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const program = process.argv[2]
const waitS = Number(process.argv[3] ?? 20)
const measureS = Number(process.argv[4] ?? 30)
if (!program) { console.error('usage: node bench/idle.mjs <program> [wait-seconds] [measure-seconds]'); process.exit(2) }
const BIN = path.resolve(program)
const PORT = Number(process.env.IDLE_PORT ?? 8790)
const DB = process.env.IDLE_DB ?? 'idle_w1'
const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-idle-store-'))
const sleep = ms => new Promise(r => setTimeout(r, ms))

const DEV = Object.fromEntries(fs.readFileSync(path.join(ROOT, 'tools/dev.env'), 'utf8')
  .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#') && l.includes('='))
  .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
const PG = {
  host: DEV.POSTGRES_HOST || '127.0.0.1',
  port: DEV.POSTGRES_PORT || '5455',
  password: DEV.POSTGRES_PASSWORD || 'spec',
}
const psql = (db, q) => {
  const r = spawnSync('psql', ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', PG.host, '-p', PG.port,
    '-U', 'postgres', '-d', db], { input: q, encoding: 'utf8', env: { ...process.env, PGPASSWORD: PG.password } })
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'psql failed').trim())
  return r.stdout.trim()
}
psql('postgres', `DROP DATABASE IF EXISTS ${DB} WITH (FORCE);\nCREATE DATABASE ${DB} TEMPLATE template0;`)
// Age of the Linux scheduler clock, to place thread births relative to the start.
const CLK_TCK = Number(spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).stdout.trim() || 100)

const env = { ...process.env, ...DEV }
for (const k of Object.keys(env)) if (k.startsWith('BLOODBASE_LOG_DRAIN_')) delete env[k]
Object.assign(env, {
  POSTGRES_HOST: PG.host, POSTGRES_PORT: PG.port, POSTGRES_DB: DB, POSTGRES_PASSWORD: PG.password,
  POSTGRES_USER: 'postgres', JWT_SECRET: DEV.JWT_SECRET || 'reallyreallyreallyreallyverysafe',
  BLOODBASE_PORT: String(PORT), BLOODBASE_SUPERVISE: 'false', BLOODBASE_SETUP: 'true',
  BLOODBASE_STORAGE_DIR: STORE, BLOODBASE_REQUIRE_APIKEY: 'false',
  PGRST_DB_PRE_REQUEST: '', PGRST_DB_ANON_ROLE: 'anon', PGRST_DB_EXTRA_SEARCH_PATH: '',
})
const child = spawn(BIN, [], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
let output = ''
child.stdout.on('data', d => { output += d })
child.stderr.on('data', d => { output += d })
let exited = false
child.on('exit', () => { exited = true })
const cleanup = () => {
  try { if (!exited) child.kill('SIGTERM') } catch {}
  try { fs.rmSync(STORE, { recursive: true, force: true }) } catch {}
}
process.on('exit', cleanup)
process.on('SIGINT', () => { cleanup(); process.exit(130) })
const t0 = Date.now()
for (;;) {
  if (exited) { console.error(`server ended before it was ready:\n${output}`); cleanup(); process.exit(1) }
  try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) break } catch {}
  if (Date.now() - t0 > 30000) { console.error(`server did not become ready:\n${output}`); cleanup(); process.exit(1) }
  await sleep(100)
}
const startMs = Date.now() - t0
await sleep(waitS * 1000)

const readStatus = (dir, name) => {
  try { return fs.readFileSync(path.join(dir, name), 'utf8') } catch { return '' }
}
const statLine = tid => {
  const s = readStatus(`/proc/${child.pid}/task/${tid}`, 'stat')
  const end = s.lastIndexOf(')')
  if (end < 0) return null
  return s.slice(end + 2).split(' ')
}
// rest[] after "(comm) ": index 0=state, 1=ppid, ... 11=utime, 12=stime, 19=starttime
const snapshot = () => {
  const out = new Map()
  let tids = []
  try { tids = fs.readdirSync(`/proc/${child.pid}/task`) } catch {}
  for (const tid of tids) {
    const status = readStatus(`/proc/${child.pid}/task/${tid}`, 'status')
    const vol = Number(status.match(/^voluntary_ctxt_switches:\s*(\d+)/m)?.[1] ?? 0)
    const comm = status.match(/^Name:\s*(.*)$/m)?.[1] ?? '?'
    const stat = statLine(tid)
    if (!stat) continue
    let wchan = '?'
    try { wchan = fs.readFileSync(`/proc/${child.pid}/task/${tid}/wchan`, 'utf8').trim() || '?' } catch {}
    out.set(tid, {
      tid: Number(tid), comm, vol,
      ticks: Number(stat[11]) + Number(stat[12]),
      start: Number(stat[19] ?? 0),
      wchan,
    })
  }
  return out
}
const procStat = () => {
  const s = fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8')
  const rest = s.slice(s.lastIndexOf(')') + 2).split(' ')
  return Number(rest[11]) + Number(rest[12])
}
const threads = () => { try { return fs.readdirSync(`/proc/${child.pid}/task`).length } catch { return 0 } }
const privateMB = () => {
  const m = readStatus(`/proc/${child.pid}`, 'status').match(/^RssAnon:\s*(\d+) kB/m)
  return m ? Number(m[1]) / 1024 : 0
}

const mainStat = fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8')
const mainRest = mainStat.slice(mainStat.lastIndexOf(')') + 2).split(' ')
const processStart = Number(mainRest[19] ?? 0)
const before = snapshot()
const ticks0 = procStat()
const m0 = Date.now()
await sleep(measureS * 1000)
const m1 = Date.now()
const after = snapshot()
const ticks1 = procStat()
const secs = (m1 - m0) / 1000
if (exited) { console.error(`server ended during the measurement:\n${output}`); cleanup(); process.exit(1) }

let volDelta = 0, tickDelta = 0
const tidRows = []
for (const [tid, a] of after) {
  const b = before.get(tid)
  const dVol = a.vol - (b?.vol ?? 0)
  const dTicks = a.ticks - (b?.ticks ?? 0)
  volDelta += dVol
  tickDelta += dTicks
  tidRows.push({ ...a, dVol, dTicks, born: Math.max(0, (a.start - processStart) / CLK_TCK) })
}
const fmt = (x, d = 2) => x.toFixed(d)
console.log(`program ${BIN}`)
console.log(`database ${DB}  port ${PORT}  ready in ${(startMs / 1000).toFixed(2)} s`)
console.log(`measured ${secs} s after ${waitS} s idle wait`)
console.log(`wakeups/s          ${fmt(volDelta / secs, 1)}  (${volDelta} voluntary context switches)`)
console.log(`core share         ${fmt((ticks1 - ticks0) / CLK_TCK / secs * 100, 2)}%`)
console.log(`threads            ${threads()}`)
console.log(`private memory     ${fmt(privateMB(), 1)} MB (RssAnon)`)
console.log('')
// Group threads born within the same scheduler tick (one subsystem starting its threads).
const groups = new Map()
for (const t of tidRows) {
  const key = t.start
  if (!groups.has(key)) groups.set(key, [])
  groups.get(key).push(t)
}
const gs = [...groups.entries()].map(([start, list]) => ({
  born: list[0].born, list,
  dVol: list.reduce((s, x) => s + x.dVol, 0),
  dTicks: list.reduce((s, x) => s + x.dTicks, 0),
  wchans: [...new Set(list.map(x => x.wchan))].join(','),
})).sort((a, b) => a.born - b.born)
console.log('thread waves (creation order):')
console.log('  born(s)  threads  wakeups/s  core%   wchan')
for (const g of gs) {
  console.log(`  ${fmt(g.born, 2).padStart(7)}  ${String(g.list.length).padStart(7)}  ${fmt(g.dVol / secs, 1).padStart(9)}  ${fmt((g.dTicks / CLK_TCK / secs * 100), 2).padStart(5)}   ${g.wchans}`)
}
console.log('')
console.log('threads with at least 0.5 wakeups/s or some CPU time:')
console.log('  tid        born(s)  wakeups/s  core%   wchan')
for (const t of tidRows.filter(x => x.dVol / secs >= 0.5 || x.dTicks > 0).sort((a, b) => b.dVol - a.dVol)) {
  console.log(`  ${String(t.tid).padEnd(10)} ${fmt(t.born, 2).padStart(7)}  ${fmt(t.dVol / secs, 1).padStart(9)}  ${fmt((t.dTicks / CLK_TCK / secs * 100), 2).padStart(5)}   ${t.wchan}`)
}
cleanup()
