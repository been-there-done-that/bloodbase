// One very large transaction against realtime: bounded memory, order after commit, rollback and
// kill -9. Starts its own server on PORT (default 8280) with database realtime_b on
// 127.0.0.1:5455 and its own table/publication entry zz_big_tx.
//   BIN=<server binary> [PORT=8280] [BIG_N=300000] node tests/realtime_bigtx.mjs
// A much larger BIG_N writes more than max_slot_wal_keep_size (512 MB in Supabase's image):
// PostgreSQL then drops the slot and the test fails.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { token, sleep, waitFor, maskedFrame, ANON_KEY } from './realtime_lib.mjs'

const BIN = process.env.BIN
const PORT = Number(process.env.PORT || 8280)
const N = Number(process.env.BIG_N || 300000)
const ROLLBACK_N = Number(process.env.BIG_ROLLBACK_N || 100000)
const CRASH_N = Number(process.env.BIG_CRASH_N || 300000)
if (!BIN) { console.error('set BIN to the server binary'); process.exit(2) }
if (!ANON_KEY) { console.error('ANON_KEY not found'); process.exit(2) }

const TABLE = 'zz_big_tx'
const ROLLBACK_START = 400001
const CRASH_START = 1000001
const DB = { host: '127.0.0.1', port: 5455, user: 'postgres', password: 'spec', name: 'realtime_b' }
const logPath = path.join(os.tmpdir(), `rt-bigtx-${PORT}.log`)
let server = null
let serverLog = null
let storageDir = ''
let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) { failed++; console.log(`FAIL ${name}${detail ? '  ' + detail : ''}`) }
  else console.log(`ok   ${name}`)
}

function psqlArgs() {
  return ['-qAt', '-v', 'ON_ERROR_STOP=1', '-h', DB.host, '-p', String(DB.port), '-U', DB.user, '-d', DB.name]
}
function psql(sql) {
  const r = spawnSync('psql', psqlArgs(), { input: sql, env: { ...process.env, PGPASSWORD: DB.password }, encoding: 'utf8', maxBuffer: 16 << 20 })
  if (r.status !== 0) throw new Error((r.stderr || 'psql failed').trim())
  return r.stdout.trim()
}
function psqlAsync(sql) {
  return spawn('psql', psqlArgs(), { env: { ...process.env, PGPASSWORD: DB.password }, stdio: ['pipe', 'ignore', 'pipe'] })
}
function psqlRun(sql) {
  return new Promise((resolve, reject) => {
    const p = psqlAsync()
    let err = ''
    p.stderr.on('data', d => { err += d })
    p.on('exit', code => code === 0 ? resolve() : reject(new Error(err || `psql exited ${code}`)))
    p.stdin.end(sql)
  })
}

const devEnv = (() => {
  const out = {}
  for (const line of fs.readFileSync(new URL('../tools/dev.env', import.meta.url), 'utf8').split('\n')) {
    const m = line.match(/^(?:export )?([A-Z_0-9]+)=(.*)$/)
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2')
  }
  return out
})()

function serverEnv() {
  return {
    ...process.env, ...devEnv,
    POSTGRES_HOST: DB.host, POSTGRES_PORT: String(DB.port), POSTGRES_DB: DB.name, POSTGRES_PASSWORD: DB.password,
    JWT_SECRET: 'reallyreallyreallyreallyverysafe',
    BLOODBASE_PORT: String(PORT), BLOODBASE_SUPERVISE: 'false', BLOODBASE_SETUP: 'false',
    BLOODBASE_STORAGE_DIR: storageDir,
    PGRST_DB_PRE_REQUEST: '', PGRST_DB_ANON_ROLE: 'anon',
  }
}
async function startServer() {
  serverLog = fs.openSync(logPath, 'a')
  const child = spawn(BIN, [], { env: serverEnv(), cwd: os.tmpdir(), stdio: ['ignore', serverLog, serverLog] })
  server = child
  for (let i = 0; i < 120; i++) {
    await sleep(100)
    if (child.exitCode !== null) break
    try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) return child } catch {}
  }
  throw new Error('server did not start: ' + fs.readFileSync(logPath, 'utf8').slice(-2000))
}
async function stopServer(signal = 'SIGTERM') {
  if (!server || server.exitCode !== null) return
  const gone = new Promise(r => server.once('exit', r))
  server.kill(signal)
  await gone
  server = null
}
function rssKb() {
  if (!server || server.exitCode !== null) return 0
  try {
    const st = fs.readFileSync(`/proc/${server.pid}/status`, 'utf8')
    const m = /^VmRSS:\s+(\d+)\s+kB$/m.exec(st)
    return m ? Number(m[1]) : 0
  } catch { return 0 }
}

// Minimal streaming WebSocket client: does not retain frames, so 600k changes stay bounded here.
class Sub {
  constructor(label) {
    this.label = label
    this.buf = Buffer.alloc(0)
    this.sock = null
    this.handshook = false
    this.closeCode = null
    this.replies = new Map()
    this.system = []
    this.onChange = null
    this.count = 0
  }
  connect() {
    return new Promise((resolve, reject) => {
      const sock = net.connect(PORT, '127.0.0.1', () => {
        sock.write(`GET /realtime/v1/socket/websocket?apikey=${encodeURIComponent(ANON_KEY)}&vsn=1.0.0 HTTP/1.1\r\nHost: realtime-dev.localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`)
      })
      this.sock = sock
      sock.setNoDelay(true)
      sock.on('error', e => { if (!this.handshook) reject(e) })
      sock.on('close', () => { this.closeCode = this.closeCode ?? 1006 })
      sock.on('data', d => {
        this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d
        if (!this.handshook) {
          const end = this.buf.indexOf('\r\n\r\n')
          if (end < 0) return
          const head = this.buf.subarray(0, end).toString('latin1')
          const status = +(head.split('\r\n')[0].split(' ')[1] || 0)
          this.buf = this.buf.subarray(end + 4)
          if (status !== 101) { reject(new Error(`handshake ${status}`)); return }
          this.handshook = true
          resolve()
        }
        this.drain()
      })
    })
  }
  drain() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0], b1 = this.buf[1]
      let len = b1 & 0x7f, at = 2
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); at = 4 }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); at = 10 }
      if (this.buf.length < at + len) return
      const op = b0 & 0x0f
      const payload = this.buf.subarray(at, at + len)
      this.buf = this.buf.subarray(at + len)
      if (op === 8) {
        this.closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
        this.sock.end()
      } else if (op === 9) {
        this.sock.write(maskedFrame(10, payload))
      } else if (op === 1) {
        this.onText(payload.toString())
      }
    }
  }
  onText(text) {
    // Fast path for the many row events, without building the whole JSON tree.
    if (this.onChange && text.indexOf('"event":"postgres_changes"') >= 0) {
      const typeAt = text.indexOf('"type":"')
      let dataAt = text.indexOf('"record":')
      if (dataAt < 0) dataAt = text.indexOf('"old_record":')
      if (typeAt >= 0 && dataAt >= 0) {
        const typeStart = typeAt + 8
        const typeEnd = text.indexOf('"', typeStart)
        const idAt = text.indexOf('"id":', dataAt)
        if (typeEnd > typeStart && idAt >= 0) {
          let i = idAt + 5
          while (i < text.length && text.charCodeAt(i) === 32) i++
          let neg = false
          if (text.charCodeAt(i) === 45) { neg = true; i++ }
          let id = 0, digits = 0
          while (i < text.length) {
            const c = text.charCodeAt(i)
            if (c < 48 || c > 57) break
            id = id * 10 + (c - 48); digits++; i++
          }
          if (digits > 0) {
            this.count++
            this.onChange({ type: text.slice(typeStart, typeEnd), record: { id: neg ? -id : id } })
            return
          }
        }
      }
    }
    let parsed
    try { parsed = JSON.parse(text) } catch { return }
    let topic, event, payload, ref
    if (Array.isArray(parsed)) {
      const a = parsed
      ref = a[1]; topic = a[2]; event = a[3]; payload = a[4]
    } else {
      ref = parsed.ref; topic = parsed.topic; event = parsed.event; payload = parsed.payload
    }
    if (event === 'phx_reply' && ref !== undefined && ref !== null) {
      this.replies.set(String(ref), payload)
      return
    }
    if (event === 'system') {
      this.system.push(payload)
      return
    }
    if (event === 'postgres_changes' && this.onChange) {
      this.count++
      this.onChange(payload.data)
    }
  }
  push(ref, topic, event, payload) {
    this.sock.write(maskedFrame(1, Buffer.from(JSON.stringify({ topic, event, payload, ref }))))
  }
  async join(topic, config) {
    const ref = String(this.replies.size + 1)
    this.push(ref, 'realtime:' + topic, 'phx_join', { config, access_token: token('authenticated', 'zz-big-u') })
    const ok = await waitFor(() => this.replies.has(ref), 5000)
    if (!ok) throw new Error(`${this.label}: no join reply`)
    return this.replies.get(ref)
  }
  terminate() { try { this.sock?.destroy() } catch {} }
}

function changeId(data) {
  return data?.record?.id ?? data?.old_record?.id
}

async function main() {
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-bigtx-store-'))
  try {
    if (await fetch(`http://127.0.0.1:${PORT}/health`).then(() => true, () => false)) {
      console.error(`port ${PORT} is in use`); process.exit(2)
    }
    // Own table and publication entry, removed at the end.
    psql(`
DROP TABLE IF EXISTS public.${TABLE};
CREATE TABLE public.${TABLE} (id int PRIMARY KEY, v text);
GRANT SELECT ON public.${TABLE} TO anon, authenticated, service_role;
ALTER PUBLICATION supabase_realtime ADD TABLE public.${TABLE};
`)
    await startServer()
    await sleep(500)

    const filtered = new Sub('filtered')
    const all = new Sub('all')
    await filtered.connect()
    await all.connect()
    const fjoin = await filtered.join('big', { postgres_changes: [{ event: 'INSERT', schema: 'public', table: TABLE, filter: 'id=lt.3' }] })
    const ajoin = await all.join('big', { postgres_changes: [{ event: '*', schema: 'public', table: TABLE }] })
    check('both subscribers join', fjoin?.status === 'ok' && ajoin?.status === 'ok', JSON.stringify([fjoin, ajoin]))
    await waitFor(() => filtered.system.some(s => s?.status === 'ok') && all.system.some(s => s?.status === 'ok'), 5000)
    check('both subscriptions are confirmed', filtered.system.some(s => s?.status === 'ok') && all.system.some(s => s?.status === 'ok'), JSON.stringify([filtered.system, all.system]))

    const fOrder = []
    filtered.onChange = data => fOrder.push(data.type + ':' + changeId(data))
    const st = { ins: 0, upd: 0, small: false, done: false, errors: [] }
    all.onChange = data => {
      const id = changeId(data)
      const type = data.type
      if (type === 'INSERT') {
        if (id === -1) {
          if (st.ins !== N || st.upd !== N || st.small) st.errors.push(`small at ${st.ins}/${st.upd}`)
          st.small = true
          st.done = true
        } else if (st.ins < N && id === st.ins + 1 && st.upd === 0 && !st.small) {
          st.ins = id
        } else {
          st.errors.push(`insert ${id} after ${st.ins}/${st.upd}`)
          if (st.errors.length > 5) st.errors.length = 6
        }
      } else if (type === 'UPDATE') {
        if (st.ins !== N || st.small || st.upd >= N || id !== st.upd + 1) {
          st.errors.push(`update ${id} after ${st.ins}/${st.upd}`)
          if (st.errors.length > 5) st.errors.length = 6
        } else {
          st.upd = id
        }
      } else {
        st.errors.push(`unexpected ${type} ${id}`)
      }
    }

    // Idle baseline after the subscriptions exist.
    await sleep(300)
    const before = rssKb()
    let peak = before
    const monitor = setInterval(() => { const v = rssKb(); if (v > peak) peak = v }, 15)
    const t0 = performance.now()
    await psqlRun(`BEGIN; INSERT INTO public.${TABLE} SELECT i, repeat('x', 200) FROM generate_series(1, ${N}) i; COMMIT;`)
    const tIns = performance.now()
    await psqlRun(`BEGIN; UPDATE public.${TABLE} SET v = repeat('y', 200) WHERE id BETWEEN 1 AND ${N}; COMMIT;`)
    const tUpd = performance.now()
    await psqlRun(`INSERT INTO public.${TABLE} VALUES (-1, 'small')`)
    const tSmall = performance.now()
    await waitFor(() => st.done && filtered.count >= 3, 180000, 50)
    await sleep(300)
    const duringPeak = peak
    clearInterval(monitor)

    check('filtered subscriber receives the few matching INSERTs', filtered.count === 3 && fOrder.join(',') === 'INSERT:1,INSERT:2,INSERT:-1', `${filtered.count} ${fOrder.slice(0, 6).join(',')}`)
    check('unfiltered subscriber receives all inserts, updates and the small one in order',
      all.count === 2 * N + 1 && st.ins === N && st.upd === N && st.small && st.errors.length === 0,
      `count=${all.count} expect=${2 * N + 1} ins=${st.ins} upd=${st.upd} small=${st.small} errors=${st.errors.slice(0, 3).join('; ')}`)
    check('the small transaction arrives after both large ones', filtered.count === 3 && fOrder[2] === 'INSERT:-1' && st.done)
    check('server memory during the large transactions is bounded', duringPeak - before <= 60 * 1024,
      `${(duringPeak / 1024).toFixed(1)} MB - ${(before / 1024).toFixed(1)} MB = ${((duringPeak - before) / 1024).toFixed(1)} MB`)

    // Rolled back after many rows: nothing of it may reach a client.
    const counts = [filtered.count, all.count]
    await psqlRun(`BEGIN; INSERT INTO public.${TABLE} SELECT ${ROLLBACK_START} - 1 + i, repeat('r', 200) FROM generate_series(1, ${ROLLBACK_N}) i; ROLLBACK;`)
    await sleep(800)
    check('a rolled back transaction reaches no client',
      filtered.count === counts[0] && all.count === counts[1],
      `${counts.join('/')} -> ${filtered.count}/${all.count}`)
    filtered.terminate(); all.terminate()
    await sleep(200)

    // Kill -9 in the middle of a large transaction, then start again.
    const crashOld = new Sub('crash-old')
    await crashOld.connect()
    const cjoin = await crashOld.join('bigcrash', { postgres_changes: [{ event: '*', schema: 'public', table: TABLE }] })
    await waitFor(() => crashOld.system.some(s => s?.status === 'ok'), 5000)
    check('crash test subscriber joins', cjoin?.status === 'ok')
    const crashState = { seen: 0, last: 0, dups: 0, outOfRange: 0, firstSeen: false }
    crashOld.onChange = data => {
      const id = changeId(data)
      if (id >= CRASH_START && id < CRASH_START + CRASH_N) {
        crashState.seen++
        if (id <= crashState.last) crashState.dups++
        else crashState.last = id
        if (!crashState.firstSeen) crashState.firstSeen = true
      } else {
        crashState.outOfRange++
      }
    }
    const crashWriter = psqlAsync()
    crashWriter.stdin.end(`BEGIN; INSERT INTO public.${TABLE} SELECT ${CRASH_START} - 1 + i, repeat('c', 200) FROM generate_series(1, ${CRASH_N}) i; COMMIT;`)
    const crashDone = new Promise(r => crashWriter.once('exit', r))
    const waitStart = Date.now()
    while (Date.now() - waitStart < 180000 && !crashState.firstSeen && crashWriter.exitCode === null) await sleep(20)
    if (!crashState.firstSeen) {
      const firstEnd = Date.now() + 1500
      while (Date.now() < firstEnd && !crashState.firstSeen) await sleep(20)
    }
    const killedAt = crashState.seen
    await stopServer('SIGKILL')
    crashOld.terminate()
    await crashDone
    await sleep(400)
    let slots = psql("SELECT count(*) FROM pg_replication_slots WHERE slot_name LIKE 'bloodbase_rt_%'")
    check('kill -9 leaves no temporary replication slot behind', slots === '0', `slots=${slots}`)
    await startServer()
    const crashNew = new Sub('crash-new')
    await crashNew.connect()
    const njoin = await crashNew.join('bigcrash2', { postgres_changes: [{ event: '*', schema: 'public', table: TABLE }] })
    await waitFor(() => crashNew.system.some(s => s?.status === 'ok'), 5000)
    check('the restarted server accepts a subscription', njoin?.status === 'ok')
    const newSeen = []
    crashNew.onChange = data => newSeen.push(data.type + ':' + changeId(data))
    psql(`INSERT INTO public.${TABLE} VALUES (-7, 'after-restart')`)
    await waitFor(() => newSeen.length >= 1, 5000)
    await sleep(500)
    check('after the restart a new change arrives once and old changes do not repeat',
      newSeen.length === 1 && newSeen[0] === 'INSERT:-7', JSON.stringify(newSeen.slice(0, 5)))
    check('no crash transaction change reached the old client twice', crashState.dups === 0 && crashState.outOfRange === 0,
      `seen=${crashState.seen}/${CRASH_N} dups=${crashState.dups} other=${crashState.outOfRange}`)
    console.log(`crash: old subscriber received ${killedAt} of ${CRASH_N} changes before the kill; rest lost with the temporary slot`)
    crashNew.terminate()
    await sleep(50)

    const after = rssKb()
    console.log(`VmRSS: before ${(before / 1024).toFixed(1)} MB, highest ${(duringPeak / 1024).toFixed(1)} MB, after ${(after / 1024).toFixed(1)} MB (rise ${((duringPeak - before) / 1024).toFixed(1)} MB)`)
    console.log(`transactions: ${N} inserts ${((tIns - t0) / 1000).toFixed(1)} s, ${N} updates ${((tUpd - tIns) / 1000).toFixed(1)} s, small ${((tSmall - tUpd) / 1000).toFixed(1)} s`)
    console.log(`changes received: filtered ${filtered.count}, unfiltered ${all.count}, small arrived after them ${st.small && fOrder[2] === 'INSERT:-1'}`)
    console.log(`rollback: nothing delivered (${counts.join('/')} remained); crash: ${crashState.seen} of ${CRASH_N} delivered before kill, new change once`)
  } finally {
    try { await stopServer('SIGTERM') } catch {}
    try { if (server && server.exitCode === null) process.kill(server.pid, 'SIGKILL') } catch {}
    try {
      psql(`DROP TABLE IF EXISTS public.${TABLE};`)
    } catch (e) { console.log('cleanup: ' + e.message) }
    try { if (serverLog !== null) fs.closeSync(serverLog) } catch {}
    try { fs.rmSync(storageDir, { recursive: true, force: true }) } catch {}
    try { fs.rmSync(logPath, { force: true }) } catch {}
  }
}

try { await main() } catch (e) { check('test ran to the end', false, e?.stack || String(e)) }
console.log(failed ? `FAILED ${failed} check(s)` : 'all big transaction checks passed')
process.exit(failed ? 1 : 0)
