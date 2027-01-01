// Two servers on one PostgreSQL database both get every change, broadcast and presence.
//   node tests/realtime_two.mjs [service key]
// Start both servers first, on the database below.
// Ports default to 8153 and 8154 (RT_PORT_A / RT_PORT_B override). Database defaults to
// realtime_b in the container bloodbase-dev-db (RT_CONTAINER, RT_DB override).
import fs from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { RawWS, token, sleep, waitFor, SECRET, SERVICE_KEY, ANON_KEY } from './realtime_lib.mjs'

const PORT_A = +(process.env.RT_PORT_A || 8153)
const PORT_B = +(process.env.RT_PORT_B || 8154)
const CONTAINER = process.env.RT_CONTAINER || 'bloodbase-dev-db'
const DB = process.env.RT_DB || 'realtime_b'
const CONTAINER_USER = process.env.RT_DB_USER || 'supabase_admin'
const K = process.argv[2] || SERVICE_KEY || ANON_KEY
const srvA = { port: PORT_A, wsPath: '/realtime/v1/socket/websocket' }
const srvB = { port: PORT_B, wsPath: '/realtime/v1/socket/websocket' }

function sql(q) {
  const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', CONTAINER_USER, '-d', DB, '-v', 'ON_ERROR_STOP=1', '-qAt'], {
    input: q, encoding: 'utf8', maxBuffer: 16 << 20 })
  if (r.status !== 0) throw new Error((r.stderr || 'psql failed').trim())
  return r.stdout.trim()
}

let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) { failed++; console.log(`FAIL ${name}${detail ? '  ' + String(detail).slice(0, 300) : ''}`) } else console.log(`ok   ${name}`)
}

// ---- 1. postgres_changes on both servers (the old 601-event test) ----------------------------
async function postgresChanges() {
  sql("drop table if exists public.zz_two; create table public.zz_two(id int primary key, v text); grant all on public.zz_two to service_role; alter publication supabase_realtime add table public.zz_two")
  const got = { a: [], b: [] }
  const open = async (n, port) => {
    const w = new RawWS(n === 'a' ? srvA : srvB, {})
    await w.connect()
    w.onMessage = m => {
      if (m.event !== 'postgres_changes') return
      const d = m.payload.data
      got[n].push(d.type + ':' + (d.record?.id ?? d.old_record?.id))
    }
    w.push('1', 'realtime:t', 'phx_join', {
      config: { broadcast: { self: false }, presence: { key: '' }, postgres_changes: [{ event: '*', schema: 'public', table: 'zz_two' }] },
      access_token: K
    })
    await waitFor(() => w.messages.some(m => m.event === 'system'), 8000)
    return w
  }
  const wa = await open('a', PORT_A)
  const wb = await open('b', PORT_B)
  sql("insert into zz_two select i,'x' from generate_series(1,500) i; update zz_two set v='y' where id<=100; delete from zz_two where id=7")
  await waitFor(() => got.a.length >= 601 && got.b.length >= 601, 20000)
  await sleep(300)
  const ok = x => x.length === 601 && new Set(x).size === 601
  const same = got.a.join() === got.b.join()
  check('postgres_changes: 601 events on both servers', ok(got.a) && ok(got.b), `${got.a.length}/${got.b.length}`)
  check('postgres_changes: same order', same)
  console.log(`server A ${got.a.length} server B ${got.b.length} of 601; same order ${same} ${ok(got.a) && ok(got.b) && same ? 'PASS' : 'FAIL'}`)
  wa.terminate(); wb.terminate()
  sql('drop table if exists public.zz_two')
}

// ---- clients ---------------------------------------------------------------------------------
async function connect(port, opts = {}) {
  const c = new RawWS(port === PORT_A ? srvA : srvB, opts)
  await c.connect()
  c.n = 0
  c.join = async (topic, config = {}, extra = {}) => {
    const ref = String(++c.n)
    c.push(ref, 'realtime:' + topic, 'phx_join', { config, ...extra })
    await waitFor(() => c.messages.some(m => m.ref === ref), 5000)
    return c.messages.find(m => m.ref === ref)?.payload
  }
  c.pushMsg = (topic, event, payload, ref) => c.push(ref ?? null, 'realtime:' + topic, event, payload)
  c.reply = async (topic, event, payload) => {
    const ref = String(++c.n)
    c.push(ref, 'realtime:' + topic, event, payload)
    await waitFor(() => c.messages.some(m => m.ref === ref), 5000)
    return c.messages.find(m => m.ref === ref)?.payload
  }
  return c
}
const broadcasts = (c, event) => c.messages.filter(m => m.event === 'broadcast' && m.payload?.event === event)
const diffs = c => c.messages.filter(m => m.event === 'presence_diff')
const hasJoin = (c, key, field, value) => diffs(c).some(m => {
  const metas = m.payload?.joins?.[key]?.metas
  return Array.isArray(metas) && metas.some(meta => field === undefined ? true : meta[field] === value)
})
const hasLeave = (c, key) => diffs(c).some(m => m.payload?.leaves?.[key]?.metas?.length > 0)
const presenceState = (c, key) => c.messages.some(m => m.event === 'presence_state' && m.payload && Object.prototype.hasOwnProperty.call(m.payload, key))

// ---- 2. broadcast between servers ------------------------------------------------------------
async function broadcastAcross() {
  const room = `rt2_pub_${Date.now()}`
  const cfg = { broadcast: { self: true, ack: false } }
  const a = await connect(PORT_A), b = await connect(PORT_B)
  await a.join(room, cfg); await b.join(room, cfg)
  await sleep(500)
  a.pushMsg(room, 'broadcast', { type: 'broadcast', event: 'cross', payload: { from: 'a', n: 1 } })
  await waitFor(() => broadcasts(b, 'cross').length >= 1, 5000)
  await sleep(300)
  check('broadcast reaches the other server once', broadcasts(b, 'cross').length === 1 && broadcasts(a, 'cross').length === 1,
    `${broadcasts(b, 'cross').length}/${broadcasts(a, 'cross').length}`)
  b.pushMsg(room, 'broadcast', { type: 'broadcast', event: 'back', payload: { from: 'b', n: 2 } })
  await waitFor(() => broadcasts(a, 'back').length >= 1, 5000)
  await sleep(200)
  check('broadcast goes both ways once', broadcasts(a, 'back').length === 1 && broadcasts(b, 'back').length === 1,
    `${broadcasts(a, 'back').length}/${broadcasts(b, 'back').length}`)
  const big = 'z'.repeat(20000)
  a.pushMsg(room, 'broadcast', { type: 'broadcast', event: 'big', payload: { text: big } })
  await waitFor(() => broadcasts(b, 'big').length >= 1, 8000)
  await sleep(200)
  const got = broadcasts(b, 'big')[0]?.payload?.payload?.text
  check('a broadcast over 8000 bytes arrives whole and once', broadcasts(b, 'big').length === 1 && got === big,
    `count=${broadcasts(b, 'big').length} len=${got?.length}`)
  check('the large broadcast is also delivered locally once', broadcasts(a, 'big').length === 1)
  sql(`SELECT realtime.send('{"from":"sql"}'::jsonb, 'sqlbc', '${room}', false)`)
  await waitFor(() => broadcasts(a, 'sqlbc').length >= 1 && broadcasts(b, 'sqlbc').length >= 1, 8000)
  await sleep(400)
  check('a broadcast from SQL reaches both servers once',
    broadcasts(a, 'sqlbc').length === 1 && broadcasts(b, 'sqlbc').length === 1,
    `${broadcasts(a, 'sqlbc').length}/${broadcasts(b, 'sqlbc').length}`)
  a.terminate(); b.terminate()
}

// ---- 3. private broadcast with policies, checked on each server ------------------------------
async function privateAcross() {
  const topic = `rt2_priv_${Date.now()}`
  const roTopic = `rt2_ro_${Date.now()}`
  const user = token('authenticated', 'rt2-user')
  sql(`DROP POLICY IF EXISTS rt2_priv_read ON realtime.messages;
CREATE POLICY rt2_priv_read ON realtime.messages FOR SELECT TO authenticated USING (realtime.topic() = '${topic}');
DROP POLICY IF EXISTS rt2_priv_write ON realtime.messages;
CREATE POLICY rt2_priv_write ON realtime.messages FOR INSERT TO authenticated WITH CHECK (realtime.topic() = '${topic}');
DROP POLICY IF EXISTS rt2_ro_read ON realtime.messages;
CREATE POLICY rt2_ro_read ON realtime.messages FOR SELECT TO authenticated USING (realtime.topic() = '${roTopic}');`)
  const privCfg = { private: true, broadcast: { self: true, ack: true } }
  const a = await connect(PORT_A), b = await connect(PORT_B), pub = await connect(PORT_B), denied = await connect(PORT_B)
  const ja = await a.join(topic, privCfg, { access_token: user })
  const jb = await b.join(topic, privCfg, { access_token: user })
  const jp = await pub.join(topic, { broadcast: { self: true, ack: false } })
  const jd = await denied.join(topic, { private: true }, { access_token: token('anon', 'rt2-anon') })
  check('private join allowed with the policy on both servers', ja?.status === 'ok' && jb?.status === 'ok', JSON.stringify([ja, jb]))
  check('private join refused without the policy on the other server', jd?.status === 'error', JSON.stringify(jd))
  check('same topic public channel is separate', jp?.status === 'ok', JSON.stringify(jp))
  await sleep(400)
  a.pushMsg(topic, 'broadcast', { type: 'broadcast', event: 'secret', payload: { x: 1 } })
  await waitFor(() => broadcasts(b, 'secret').length >= 1, 5000)
  await sleep(300)
  check('private broadcast reaches the authorized client on the other server once', broadcasts(b, 'secret').length === 1)
  check('private broadcast reaches the local authorized client once', broadcasts(a, 'secret').length === 1)
  check('public channel on the same name gets no private broadcast', broadcasts(pub, 'secret').length === 0)

  // Read-only policy: join succeeds, writing is refused on that server.
  const ro = await connect(PORT_A)
  const jro = await ro.join(roTopic, { private: true, broadcast: { self: true, ack: true } }, { access_token: user })
  check('read-only private join allowed', jro?.status === 'ok', JSON.stringify(jro))
  const reply = await ro.reply(roTopic, 'broadcast', { type: 'broadcast', event: 'nope', payload: {} })
  await sleep(200)
  check('private write without INSERT policy refused', reply?.status === 'error' && broadcasts(ro, 'nope').length === 0, JSON.stringify(reply))
  a.terminate(); b.terminate(); pub.terminate(); denied.terminate(); ro.terminate()
  sql('DROP POLICY IF EXISTS rt2_priv_read ON realtime.messages; DROP POLICY IF EXISTS rt2_priv_write ON realtime.messages; DROP POLICY IF EXISTS rt2_ro_read ON realtime.messages;')
}

// ---- 4. 200 messages a second in order, none twice, none lost --------------------------------
// Any database login can LISTEN and NOTIFY on the shared channel: it must learn and change nothing.
async function busIsSealed() {
  const a = await connect(PORT_A), b = await connect(PORT_B)
  await a.join('sealed', { broadcast: { self: true } }); await b.join('sealed', {})
  await sleep(600)
  const ear = spawn('docker', ['exec', '-i', CONTAINER, 'psql', '-U', CONTAINER_USER, '-d', DB, '-qAt'], { stdio: ['pipe', 'pipe', 'ignore'] })
  let heard = ''; ear.stdout.on('data', d => { heard += d })
  ear.stdin.write('LISTEN bloodbase_realtime;\n'); await sleep(400)
  a.pushMsg('sealed', 'broadcast', { type: 'broadcast', event: 'whisper', payload: { word: 'zz-very-private' } })
  a.pushMsg('sealed', 'broadcast', { type: 'broadcast', event: 'whisper', payload: { word: 'zz-very-private', fill: 'x'.repeat(20000) } })
  await waitFor(() => broadcasts(b, 'whisper').length >= 2, 5000)
  ear.stdin.write('select 1;\n'); await sleep(600)
  check('messages reach the other server, small and large', broadcasts(b, 'whisper').length === 2, broadcasts(b, 'whisper').length)
  const caught = [...heard.matchAll(/notification "bloodbase_realtime" with payload "([^\n]*)" received/g)].map(m => m[1])
  check('a listening database user hears only sealed text', caught.length >= 2 && !/zz-very-private|whisper|sealed/.test(heard), heard.slice(0, 200))
  const forged = [1, 900000000].map(s => JSON.stringify({ f: 'stranger', s, n: 200, k: 'b', t: 'sealed', q: false, e: 'forged', d: { x: 1 } })).concat(JSON.stringify({ f: 'stranger', s: 900000001, n: 200, k: 'b', t: 'realtime:sealed', q: false, e: 'forged', d: { x: 1 } }))
  for (const f of [...forged, '1.stranger.AAAA', '1..', 'x'.repeat(7000), ...caught]) sql(`select pg_notify('bloodbase_realtime', $q$${f}$q$)`)
  await sleep(700)
  check('forged messages are ignored', broadcasts(a, 'forged').length + broadcasts(b, 'forged').length === 0)
  check('repeated messages are ignored', broadcasts(b, 'whisper').length === 2, broadcasts(b, 'whisper').length)
  a.pushMsg('sealed', 'broadcast', { type: 'broadcast', event: 'after', payload: {} })
  await waitFor(() => broadcasts(b, 'after').length >= 1, 5000)
  check('real messages still arrive afterwards', broadcasts(b, 'after').length === 1)
  ear.stdin.end('\\q\n'); ear.kill()
}

async function orderedBurst() {
  const room = `rt2_seq_${Date.now()}`
  const N = 1000, RATE = 200
  const a = await connect(PORT_A), b = await connect(PORT_B)
  await a.join(room, { broadcast: { self: true, ack: false } })
  await b.join(room, { broadcast: { self: false } })
  await sleep(400)
  const start = Date.now()
  for (let i = 0; i < N; i++) {
    const due = start + Math.floor((i * 1000) / RATE)
    const wait = due - Date.now()
    if (wait > 0) await sleep(wait)
    a.pushMsg(room, 'broadcast', { type: 'broadcast', event: 'seq', payload: { i } })
  }
  await waitFor(() => broadcasts(b, 'seq').length >= N, 15000)
  await sleep(300)
  const got = broadcasts(b, 'seq').map(m => m.payload?.payload?.i)
  let ordered = got.length === N
  for (let i = 0; ordered && i < N; i++) if (got[i] !== i) ordered = false
  check('200/s for 5s: all 1000 messages arrive once in order', ordered, `got=${got.length} first=${got.slice(0, 5)} last=${got.slice(-3)}`)
  a.terminate(); b.terminate()
}

// ---- 5. presence joins, merges, leaves, and cleans up a killed server ------------------------
function serverPid(port) {
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const cmd = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').replace(/\0/g, ' ')
      if (cmd.includes(`bloodbase-${port}`) && !cmd.includes('node')) return +entry
    } catch {}
  }
  // Fallback: the inode of the listening socket belongs to the server.
  try {
    const inoHex = fs.readFileSync('/proc/net/tcp', 'utf8').trim().split('\n').slice(1).map(l => l.trim().split(/\s+/))
      .filter(p => p.length > 9 && parseInt(p[1].split(':')[1], 16) === port && p[3] === '0A').map(p => p[9])[0]
    if (!inoHex) return 0
    const target = `socket:[${inoHex}]`
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue
      try {
        for (const fd of fs.readdirSync(`/proc/${entry}/fd`)) {
          if (fs.readlinkSync(`/proc/${entry}/fd/${fd}`) === target) return +entry
        }
      } catch {}
    }
  } catch {}
  return 0
}

// The bus connection of each server is cut while somebody leaves: nobody may stay behind as a ghost.
async function busLoss() {
  const room = `rt2_loss_${Date.now()}`
  const cfg = key => ({ presence: { enabled: true, key }, broadcast: { self: true } })
  const a = await connect(PORT_A), b = await connect(PORT_B), c = await connect(PORT_B)
  await a.join(room, cfg('ka')); await b.join(room, cfg('kb')); await c.join(room, cfg('kc'))
  await b.reply(room, 'presence', { type: 'presence', event: 'track', payload: { who: 'b' } })
  await waitFor(() => hasJoin(a, 'kb', 'who', 'b'), 5000)
  const cut = sql("select count(pg_terminate_backend(pid)) from pg_locks where locktype = 'advisory' and classid = 16978 and granted and database = (select oid from pg_database where datname = current_database())")
  check('the bus connections were cut', +cut >= 2, cut) // another server may share the database
  await b.reply(room, 'presence', { type: 'presence', event: 'untrack', payload: {} })
  await c.reply(room, 'presence', { type: 'presence', event: 'track', payload: { who: 'c' } })
  await waitFor(() => hasLeave(a, 'kb') && hasJoin(a, 'kc', 'who', 'c'), 10000)
  check('leaving while the bus is down reaches the other server', hasLeave(a, 'kb'))
  check('coming while the bus is down reaches the other server', hasJoin(a, 'kc', 'who', 'c'))
  a.terminate(); b.terminate(); c.terminate()
}

async function presenceFlow() {
  const room = `rt2_pres_${Date.now()}`
  const cfg = key => ({ presence: { enabled: true, key }, broadcast: { self: true } })
  const a = await connect(PORT_A), b = await connect(PORT_B)
  await a.join(room, cfg('ka'))
  await b.join(room, cfg('kb'))
  await sleep(400)
  await a.reply(room, 'presence', { type: 'presence', event: 'track', payload: { who: 'a', v: 1 } })
  await waitFor(() => hasJoin(b, 'ka', 'who', 'a'), 5000)
  check('presence track reaches the other server', hasJoin(b, 'ka', 'who', 'a'))
  await b.reply(room, 'presence', { type: 'presence', event: 'track', payload: { who: 'b', v: 2 } })
  await waitFor(() => hasJoin(a, 'kb', 'who', 'b'), 5000)
  check('presence track goes the other way', hasJoin(a, 'kb', 'who', 'b'))

  const later = await connect(PORT_B)
  await later.join(room, cfg('kc'))
  await waitFor(() => presenceState(later, 'ka') && presenceState(later, 'kb'), 5000)
  check('a later join gets the merged presence state', presenceState(later, 'ka') && presenceState(later, 'kb'),
    JSON.stringify(later.messages.filter(m => m.event === 'presence_state')))

  await b.reply(room, 'presence', { type: 'presence', event: 'untrack', payload: {} })
  await waitFor(() => hasLeave(a, 'kb'), 5000)
  check('presence untrack reaches the other server', hasLeave(a, 'kb'))
  await b.reply(room, 'presence', { type: 'presence', event: 'track', payload: { who: 'b', v: 3 } })
  await waitFor(() => diffs(a).filter(m => m.payload?.joins?.kb).length >= 1, 5000)
  await sleep(400)
  const before = diffs(a).filter(m => m.payload?.leaves?.kb?.metas?.length > 0).length

  const pidB = +(process.env.RT_PID_B || 0) || serverPid(PORT_B)
  check('found the second server process to kill', pidB > 0, `pid=${pidB}`)
  const killedAt = Date.now()
  if (pidB > 0) try { process.kill(pidB, 'SIGKILL') } catch (e) { check('kill -9 second server', false, e.message) }
  const gone = await waitFor(() => diffs(a).filter(m => m.payload?.leaves?.kb?.metas?.length > 0).length > before, 30000, 50)
  const elapsed = Date.now() - killedAt
  check('presence of a kill -9 server is cleaned up within 30 s', gone && elapsed <= 30000, `elapsed=${elapsed}ms`)
  later.terminate(); a.terminate()
}

try {
  await postgresChanges()
  await broadcastAcross()
  await privateAcross()
  await busIsSealed()
  await orderedBurst()
  await busLoss()
  await presenceFlow()
} catch (e) {
  check('test run finished', false, e.stack || e.message)
}
console.log(failed ? `\nFAILED ${failed} check(s)` : '\nALL PASS')
process.exit(failed ? 1 : 0)
