// Broadcast replay of stored messages on private channels.
//   node tests/broadcast_replay.mjs <program> [<old program>]
// Starts the program itself on ports 8670-8679 against database replay_w in bloodbase-dev-db.
// Uses supabase-js for the client contract and a raw WebSocket for protocol edges.
import { createRequire } from 'node:module'
import { spawn, spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { RawWS, token, sleep, waitFor, ANON_KEY, SERVICE_KEY } from './realtime_lib.mjs'

const req = createRequire('/tmp/bb-jsref/package.json')
const { createClient } = req('@supabase/supabase-js')
const WebSocket = req('ws')

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const BIN = path.resolve(process.argv[2] || path.join(ROOT, 'target', 'bloodbase'))
const OLD = process.argv[3] || process.env.OLD_BIN || path.join(os.homedir(), '.cache', 'bloodbase-upgrade', 'v0.1.3', 'bloodbase')
const PORT = 8670
const PORT_OLD = 8671
const BASE = `http://127.0.0.1:${PORT}`
const WS_PATH = '/realtime/v1/websocket'
const CONTAINER = process.env.RT_CONTAINER || 'bloodbase-dev-db'
const DB = process.env.RT_DB || 'replay_w'
const SECRET = 'reallyreallyreallyreallyverysafe'

let passed = 0, failed = 0
const check = (name, ok, detail = '') => {
  ok ? passed++ : failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : '  ' + String(detail).slice(0, 400)}`)
}
const b64 = x => Buffer.from(x).toString('base64url')
function jwt(claims) {
  const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const p = b64(JSON.stringify({ role: 'authenticated', iss: 'supabase', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, ...claims }))
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`
}
const ALLOW = jwt({ sub: '11111111-1111-4111-8111-111111111111', email: 'replay-ok@example.com' })
const DENY = jwt({ sub: '22222222-2222-4222-8222-222222222222', email: 'replay-no@example.com' })
const EXPIRED = (() => {
  const past = Math.floor(Date.now() / 1000) - 600
  const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const p = b64(JSON.stringify({ role: 'authenticated', iss: 'supabase', iat: past - 3600, exp: past, email: 'replay-ok@example.com' }))
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`
})()

function sql(text) {
  const r = spawnSync('docker', ['exec', '-i', '-e', 'PGPASSWORD=spec', CONTAINER, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', DB, '-qAt', '-v', 'ON_ERROR_STOP=1'], {
    input: text.trimEnd() + '\n', encoding: 'utf8', maxBuffer: 64 << 20,
  })
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'psql failed').trim())
  return r.stdout.trim()
}
const sendSql = (n, topic, event = 'evt', payload = null) => {
  const body = payload ?? `jsonb_build_object('n', ${n})`
  return sql(`select realtime.send(${body}, '${event}', $tag$${topic}$tag$, true);`)
}

const procs = []
function start(program, port) {
  const env = {
    ...process.env,
    BLOODBASE_PORT: String(port),
    POSTGRES_HOST: '127.0.0.1',
    POSTGRES_PORT: '5455',
    POSTGRES_DB: DB,
    POSTGRES_PASSWORD: 'spec',
    JWT_SECRET: SECRET,
    BLOODBASE_SETUP: 'true',
    BLOODBASE_SUPERVISE: 'false',
    SUPABASE_PUBLISHABLE_KEY: ANON_KEY,
    SUPABASE_SECRET_KEY: SERVICE_KEY,
    ANON_KEY,
    SERVICE_KEY,
  }
  const p = spawn(program, [], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  p.stdout.on('data', d => { log += d.toString() })
  p.stderr.on('data', d => { log += d.toString() })
  p.log = () => log
  procs.push(p)
  return p
}
async function waitHealth(port, p) {
  for (let i = 0; i < 120; i++) {
    if (p.exitCode !== null) throw new Error(`server exited ${p.exitCode}: ${p.log()}`)
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return } catch {}
    await sleep(100)
  }
  throw new Error(`port ${port} never became healthy: ${p.log()}`)
}
function stop(p) {
  if (!p || p.exitCode !== null) return
  p.kill('SIGTERM')
  const end = Date.now() + 5000
  while (p.exitCode === null && Date.now() < end) { /* wait */ }
  if (p.exitCode === null) p.kill('SIGKILL')
}

async function joinRaw(port, topic, config, accessToken = ALLOW, vsn = '2.0.0', tag = '1') {
  const ws = new RawWS({ port, wsPath: WS_PATH }, { vsn, key: ANON_KEY })
  await ws.connect()
  const payload = { config, ...(accessToken ? { access_token: accessToken } : {}) }
  ws.sendText(ws.vsn === '2.0.0' ? ws.v2(tag, tag, `realtime:${topic}`, 'phx_join', payload) : ws.v1(tag, `realtime:${topic}`, 'phx_join', payload))
  const end = Date.now() + 8000
  while (Date.now() < end) {
    const reply = ws.messages.find(m => m.event === 'phx_reply')
    if (reply) return { ws, reply }
    await sleep(20)
  }
  return { ws, reply: null }
}
const waitBcast = async (ws, n, timeout = 8000) => {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const got = ws.messages.filter(m => m.event === 'broadcast')
    if (got.length >= n) return got
    await sleep(20)
  }
  return ws.messages.filter(m => m.event === 'broadcast')
}
// Waits until the server has read everything written so far. A row it reads only after a client
// joined is a live message for that client, whatever its replay asked for.
const settled = async write => {
  const { ws } = await joinRaw(PORT, 'replay:settle', { private: true })
  write()
  sendSql(0, 'replay:settle')
  if ((await waitBcast(ws, 1)).length === 0) throw new Error('the server did not read the written rows')
  ws.terminate()
}
const broadcasts = ws => ws.messages.filter(m => m.event === 'broadcast')
const payloadIds = frames => frames.map(f => f.payload?.payload?.n)

async function main() {
  const t0 = Date.now()
  // --- 0. a database created by the last release ------------------------------------------------
  sql('drop publication if exists supabase_realtime_messages_publication; drop publication if exists supabase_realtime; drop schema if exists realtime cascade; drop table if exists public.replay_rest;')
  sql(`create table public.replay_rest(id int primary key, v text); grant select on public.replay_rest to anon, authenticated;`)
  sql(`insert into public.replay_rest values (1, 'ok')`)

  let upgraded = false
  if (OLD && (await import('node:fs')).existsSync(OLD)) {
    const old = start(OLD, PORT_OLD)
    try {
      await waitHealth(PORT_OLD, old)
      sql("select realtime.send(jsonb_build_object('n', 'from-old-release'), 'old', 'replay:upgrade', true)")
      upgraded = true
    } catch (e) { console.log('WARN old release could not seed replay_w:', String(e).slice(0, 200)) }
    stop(old)
  }
  const p = start(BIN, PORT)
  await waitHealth(PORT, p)

  // Row security: a user who may read, a user who may not, row-level ownership, and writes.
  sql(`
    drop policy if exists replay_read on realtime.messages;
    drop policy if exists replay_write on realtime.messages;
    create policy replay_read on realtime.messages for select to authenticated using (
      (realtime.topic() like 'replay:%' and (current_setting('request.jwt.claims', true)::jsonb ->> 'email') = 'replay-ok@example.com'
       and (payload->>'owner' is null or payload->>'owner' = 'replay-ok@example.com'))
      or realtime.topic() = $tag$replay:weird"%'topic$tag$
    );
    create policy replay_write on realtime.messages for insert to authenticated with check (realtime.topic() like 'replay:%');
  `)

  // --- 1. upgrade from the last release's database ----------------------------------------------
  if (upgraded) {
    const { ws, reply } = await joinRaw(PORT, 'replay:upgrade', { private: true, broadcast: { replay: { since: 0, limit: 10 } } })
    const got = await waitBcast(ws, 1)
    check('database created by the last release replays its stored messages',
      reply?.payload?.status === 'ok' && got.length === 1 && got[0].payload.payload.n === 'from-old-release' && got[0].payload.meta?.replayed === true,
      JSON.stringify({ reply, got }))
    ws.terminate()
  } else {
    check('database created by the last release replays its stored messages', false, 'old release binary not found')
  }

  // --- 2. edges, order, defaults ---------------------------------------------------------------
  sql(`delete from realtime.messages where topic like 'replay:%'`)
  const baseMs = Date.now()
  for (let i = 1; i <= 30; i++) sendSql(i, 'replay:edges', 'evt', `jsonb_build_object('n', ${i}, 'owner', 'replay-ok@example.com')`)
  for (let i = 101; i <= 105; i++) sendSql(i, 'replay:other', 'evt', `jsonb_build_object('n', ${i})`)
  sql(`insert into realtime.messages (topic, extension, event, payload, private, expires_at) values ('replay:edges', 'broadcast', 'expired', '{"n":999}'::jsonb, true, now() - interval '1 hour')`)

  const cases = [
    ['since 0, limit 10 -> 10 newest oldest first', { since: 0, limit: 10 }, [21, 22, 23, 24, 25, 26, 27, 28, 29, 30]],
    ['negative since, limit 5', { since: -999999, limit: 5 }, [26, 27, 28, 29, 30]],
    ['limit over maximum clamps, no error', { since: 0, limit: 1000 }, Array.from({ length: 30 }, (_, i) => i + 1)],
    ['limit omitted defaults to 25', { since: 0 }, Array.from({ length: 25 }, (_, i) => i + 6)],
    ['since in the future returns nothing', { since: Date.now() + 3_600_000, limit: 10 }, []],
    ['stored rows arrive oldest first with meta.replayed', { since: 0, limit: 30 }, Array.from({ length: 30 }, (_, i) => i + 1)],
    ['since before first message with limit 3', { since: baseMs - 1000, limit: 3 }, [28, 29, 30]],
  ]
  for (const [name, replay, want] of cases) {
    const { ws, reply } = await joinRaw(PORT, 'replay:edges', { private: true, broadcast: { replay } })
    const got = await waitBcast(ws, want.length, 3000)
    await sleep(120)
    const all = broadcasts(ws)
    check(name, reply?.payload?.status === 'ok' && payloadIds(all).join(',') === want.join(',') && all.every(m => m.payload.meta?.replayed === true && m.payload.type === 'broadcast'),
      JSON.stringify({ reply, got: payloadIds(all) }))
    ws.terminate()
  }
  for (const [name, replay] of [
    ['text since is rejected', { since: '0', limit: 10 }],
    ['text limit is rejected', { since: 0, limit: '10' }],
    ['fractional limit is rejected', { since: 0, limit: 1.5 }],
    ['non-object replay is rejected', []],
  ]) {
    const { ws, reply } = await joinRaw(PORT, 'replay:edges', { private: true, broadcast: { replay } })
    check(name, reply?.payload?.status === 'error' && reply.payload.response.reason === 'UnableToReplayMessages: Replay params are not valid' && broadcasts(ws).length === 0,
      JSON.stringify(reply))
    ws.terminate()
  }
  {
    // Exact millisecond boundary: stored rows spaced 10 ms apart, no clock ambiguity.
    await settled(() => sql(`insert into realtime.messages (topic, extension, event, payload, private, inserted_at, updated_at)
         select 'replay:boundary', 'broadcast', 'b', jsonb_build_object('n', n), true,
                (date_trunc('hour', now() AT TIME ZONE 'utc') + (n * 10) * interval '1 millisecond'),
                (date_trunc('hour', now() AT TIME ZONE 'utc') + (n * 10) * interval '1 millisecond')
         from generate_series(1, 5) n`))
    const firstMs = Number(sql(`select (extract(epoch from min(inserted_at)) * 1000)::int8::text from realtime.messages where topic = 'replay:boundary'`))
    const sinceMs = firstMs + 20
    const { ws } = await joinRaw(PORT, 'replay:boundary', { private: true, broadcast: { replay: { since: sinceMs, limit: 10 } } })
    const got = await waitBcast(ws, 3, 3000)
    check('since at exact stored millisecond includes that message', payloadIds(got).join(',') === '3,4,5', JSON.stringify({ firstMs, sinceMs, got: payloadIds(got) }))
    ws.terminate()
  }

  // --- 3. another topic, public channel, unauthorized, expired token ----------------------------
  {
    const { ws } = await joinRaw(PORT, 'replay:other', { private: true, broadcast: { replay: { since: 0, limit: 10 } } })
    const got = await waitBcast(ws, 5)
    check('another topic gets only its own stored messages', payloadIds(got).join(',') === '101,102,103,104,105', JSON.stringify(payloadIds(got)))
    ws.terminate()
  }
  {
    const { ws, reply } = await joinRaw(PORT, 'replay:edges', { private: false, broadcast: { replay: { since: 0, limit: 5 } } })
    check('raw public join with replay gets the documented error',
      reply?.payload?.status === 'error' && reply.payload.response.reason === 'UnableToReplayMessages: Replay is not allowed for public channels' && broadcasts(ws).length === 0,
      JSON.stringify(reply))
    ws.terminate()
    let threw = ''
    try {
      const cli = createClient(BASE, ANON_KEY, { realtime: { transport: WebSocket } })
      cli.channel('replay:edges', { config: { private: false, broadcast: { replay: { since: 0 } } } })
    } catch (e) { threw = e.message }
    check('supabase-js refuses replay on a public channel', threw.includes('tried to use replay on public channel'), threw)
  }
  {
    const { ws, reply } = await joinRaw(PORT, 'replay:edges', { private: true, broadcast: { replay: { since: 0, limit: 5 } } }, DENY)
    check('user without read rights gets no replay',
      reply?.payload?.status === 'error' && String(reply.payload.response.reason).includes('Unauthorized') && broadcasts(ws).length === 0,
      JSON.stringify(reply))
    ws.terminate()
  }
  {
    const { ws, reply } = await joinRaw(PORT, 'replay:edges', { private: true, broadcast: { replay: { since: 0, limit: 5 } } }, EXPIRED)
    await sleep(200)
    check('expired token gets no replay', broadcasts(ws).length === 0 && reply?.payload?.status !== 'ok', JSON.stringify(reply))
    ws.terminate()
  }
  {
    // Row-level restriction: allowed user sees only rows whose payload.owner matches.
    await settled(() => sql(`insert into realtime.messages (topic, extension, event, payload, private) values ('replay:rowrls', 'broadcast', 'row', '{"n":1,"owner":"replay-ok@example.com"}'::jsonb, true), ('replay:rowrls', 'broadcast', 'row', '{"n":2,"owner":"someone-else"}'::jsonb, true)`))
    const { ws } = await joinRaw(PORT, 'replay:rowrls', { private: true, broadcast: { replay: { since: 0, limit: 10 } } })
    const got = await waitBcast(ws, 1)
    await sleep(150)
    check('row level security filters replayed rows', got.length === 1 && got[0].payload.payload.n === 1, JSON.stringify(payloadIds(got)))
    ws.terminate()
  }

  // --- 4. topic with quotes and % -------------------------------------------------------------
  {
    const weird = `replay:weird"%'topic`
    for (let i = 1; i <= 3; i++) sendSql(i, weird, 'weird', `jsonb_build_object('n', ${i})`)
    const { ws, reply } = await joinRaw(PORT, weird, { private: true, broadcast: { replay: { since: 0, limit: 10 } } })
    const got = await waitBcast(ws, 3)
    check('topic with quotes and % replays correctly', reply?.payload?.status === 'ok' && payloadIds(got).join(',') === '1,2,3', JSON.stringify({ reply, got: payloadIds(got) }))
    ws.terminate()
  }

  // --- 5. supabase-js contract ----------------------------------------------------------------
  {
    sql(`delete from realtime.messages where topic = 'replay:js'`)
    for (let i = 1; i <= 5; i++) sendSql(i, 'replay:js')
    const cli = createClient(BASE, ANON_KEY, { realtime: { transport: WebSocket } })
    await cli.realtime.setAuth(ALLOW)
    const got = []
    const ch = cli.channel('replay:js', { config: { private: true, broadcast: { replay: { since: 0, limit: 5 } } } })
      .on('broadcast', { event: '*' }, m => got.push(m))
    const status = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('js channel timed out')), 8000)
      ch.subscribe(s => { if (s === 'SUBSCRIBED' || s === 'CHANNEL_ERROR' || s === 'TIMED_OUT') { clearTimeout(timer); resolve(s) } })
    })
    const end = Date.now() + 4000
    while (Date.now() < end && got.length < 5) await sleep(20)
    check('supabase-js receives replay with meta.replayed', status === 'SUBSCRIBED' && got.length === 5 && got.every(m => m.meta?.replayed === true) && got.map(m => m.payload?.n).join(',') === '1,2,3,4,5',
      JSON.stringify({ status, got: got.map(m => m.payload?.n) }))
    await cli.removeAllChannels()
  }

  // --- 6. payload near the size limit ---------------------------------------------------------
  {
    const big = 'x'.repeat(900_000)
    sql(`insert into realtime.messages (topic, extension, event, payload, private) values ('replay:big', 'broadcast', 'big', jsonb_build_object('n', 777, 's', '${big}'), true)`)
    const { ws, reply } = await joinRaw(PORT, 'replay:big', { private: true, broadcast: { replay: { since: 0, limit: 5 } } })
    const got = await waitBcast(ws, 1, 8000)
    check('payload near the size limit replays intact', reply?.payload?.status === 'ok' && got.length === 1 && got[0].payload.payload.s.length === 900_000,
      JSON.stringify({ status: reply?.payload?.status, len: got[0]?.payload?.payload?.s?.length }))
    ws.terminate()
  }

  // --- 7. 200 messages sent during the join: each exactly once ---------------------------------
  {
    const topic = 'replay:handoff'
    sql(`delete from realtime.messages where topic = '${topic}'`)
    const ws = new RawWS({ port: PORT, wsPath: WS_PATH }, { vsn: '2.0.0', key: ANON_KEY })
    await ws.connect()
    const since = Date.now() - 100
    ws.sendText(ws.v2('1', '1', `realtime:${topic}`, 'phx_join', {
      config: { private: true, broadcast: { replay: { since, limit: 100 } } },
      access_token: ALLOW,
    }))
    // Send 200 database broadcasts while the join's replay is being read.
    const inserts = []
    for (let i = 1; i <= 200; i++) inserts.push(`select realtime.send(jsonb_build_object('n', ${i}), 'live', '${topic}', true);`)
    const runner = spawnSync('docker', ['exec', '-i', '-e', 'PGPASSWORD=spec', CONTAINER, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', DB, '-qAt', '-v', 'ON_ERROR_STOP=1'], {
      input: inserts.join('\n') + '\n', encoding: 'utf8', maxBuffer: 8 << 20,
    })
    if (runner.status !== 0) throw new Error(runner.stderr || 'psql inserts failed')
    const got = await waitBcast(ws, 200, 15000)
    await sleep(300)
    const all = broadcasts(ws)
    const ids = payloadIds(all)
    check('200 messages sent during the join arrive exactly once',
      ids.length === 200 && new Set(ids).size === 200 && ids.every((n, i) => n === i + 1),
      `count=${ids.length} distinct=${new Set(ids).size} first=${ids.slice(0, 5)} last=${ids.slice(-5)}`)
    ws.terminate()
  }

  // --- 7b. A transaction open during the join: its message is older than the replay, but committed later ---
  {
    const topic = 'replay:open-transaction'
    sql(`delete from realtime.messages where topic = '${topic}'`)
    sendSql(1, topic)
    const open = spawn('docker', ['exec', '-i', '-e', 'PGPASSWORD=spec', CONTAINER, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', DB, '-qAt', '-v', 'ON_ERROR_STOP=1'], { stdio: ['pipe', 'ignore', 'inherit'] })
    const closed = new Promise(r => open.once('close', r))
    open.stdin.write(`begin; select realtime.send('{"n": 2}'::jsonb, 'evt', '${topic}', true);\n`)
    await sleep(700)
    sendSql(3, topic)
    const { ws } = await joinRaw(PORT, topic, { private: true, broadcast: { replay: { since: 0, limit: 10 } } })
    await waitBcast(ws, 2)
    await sleep(300)
    open.stdin.end('commit;\n')
    await closed
    await waitBcast(ws, 3, 4000)
    await sleep(500)
    const ids = payloadIds(broadcasts(ws))
    check('a message committed after the join arrives once, though its time is before it', ids.join() === '1,3,2', ids)
    ws.terminate()
  }

  // --- 8. 200 clients joining at once while a REST read stays under 300 ms ---------------------
  {
    const topic = 'replay:load'
    sql(`delete from realtime.messages where topic = '${topic}'`)
    for (let i = 1; i <= 5; i++) sendSql(i, topic)
    const since = 0
    const sockets = []
    const connecting = []
    const tJoin = Date.now()
    for (let i = 0; i < 200; i++) {
      const ws = new RawWS({ port: PORT, wsPath: WS_PATH }, { vsn: '1.0.0', key: ANON_KEY })
      sockets.push(ws)
      connecting.push((async () => {
        await ws.connect()
        ws.sendText(ws.v1('1', `realtime:${topic}`, 'phx_join', {
          config: { private: true, broadcast: { replay: { since, limit: 10 } } },
          access_token: ALLOW,
        }))
      })())
    }
    await Promise.all(connecting)
    const t0 = Date.now()
    const rest = await fetch(`${BASE}/rest/v1/replay_rest?id=eq.1`, { headers: { apikey: ANON_KEY } })
    const body = await rest.text()
    const restMs = Date.now() - t0
    check('REST read stays under 300 ms while 200 clients join', rest.status === 200 && body.includes('"ok"') && restMs < 300, `${rest.status} ${restMs}ms ${body.slice(0, 120)}`)
    const end = Date.now() + 15000
    let good = 0
    while (Date.now() < end) {
      good = sockets.filter(s => s.messages.some(m => m.event === 'phx_reply' && m.payload.status === 'ok') && broadcasts(s).length === 5).length
      if (good === 200) break
      await sleep(40)
    }
    check('200 simultaneous replay joins all get their 5 messages', good === 200, `${good}/200 in ${Date.now() - tJoin}ms`)
    for (const s of sockets) s.terminate()
  }

  // --- 9. two servers on one database behave the same ------------------------------------------
  {
    const topic = 'replay:two'
    sql(`delete from realtime.messages where topic = '${topic}'`)
    for (let i = 1; i <= 4; i++) sendSql(i, topic)
    const second = start(BIN, PORT_OLD)
    await waitHealth(PORT_OLD, second)
    const a = await joinRaw(PORT, topic, { private: true, broadcast: { replay: { since: 0, limit: 10 } } })
    const b = await joinRaw(PORT_OLD, topic, { private: true, broadcast: { replay: { since: 0, limit: 10 } } })
    const ga = await waitBcast(a.ws, 4)
    const gb = await waitBcast(b.ws, 4)
    check('two servers on one database replay the same messages',
      a.reply?.payload?.status === 'ok' && b.reply?.payload?.status === 'ok' &&
      payloadIds(ga).join(',') === '1,2,3,4' && payloadIds(gb).join(',') === '1,2,3,4' &&
      ga.every(m => m.payload.meta?.replayed === true) && gb.every(m => m.payload.meta?.replayed === true),
      JSON.stringify({ a: payloadIds(ga), b: payloadIds(gb) }))
    a.ws.terminate(); b.ws.terminate()
    stop(second)
  }

  // --- 10. 1,000 clients joining at once after a restart ---------------------------------------
  {
    stop(p)
    await sleep(200)
    const fresh = start(BIN, PORT)
    await waitHealth(PORT, fresh)
    const topic = 'replay:thousand'
    sql(`delete from realtime.messages where topic = '${topic}'`)
    for (let i = 1; i <= 3; i++) sendSql(i, topic)
    const sockets = []
    const connecting = []
    const startAt = Date.now()
    for (let i = 0; i < 1000; i++) {
      const ws = new RawWS({ port: PORT, wsPath: WS_PATH }, { vsn: '1.0.0', key: ANON_KEY })
      sockets.push(ws)
      connecting.push((async () => {
        await ws.connect()
        ws.sendText(ws.v1('1', `realtime:${topic}`, 'phx_join', {
          config: { private: true, broadcast: { replay: { since: 0, limit: 10 } } },
          access_token: ALLOW,
        }))
      })())
    }
    await Promise.all(connecting)
    const t0 = Date.now()
    const rest = await fetch(`${BASE}/rest/v1/replay_rest?id=eq.1`, { headers: { apikey: ANON_KEY } })
    const body = await rest.text()
    const restMs = Date.now() - t0
    check('REST read stays under 300 ms while 1,000 clients join', rest.status === 200 && body.includes('"ok"') && restMs < 300, `${rest.status} ${restMs}ms`)
    const end = Date.now() + 25000
    let good = 0
    while (Date.now() < end) {
      good = sockets.filter(s => s.messages.some(m => m.event === 'phx_reply' && m.payload.status === 'ok') && broadcasts(s).length === 3).length
      if (good === 1000) break
      await sleep(100)
    }
    check('1,000 simultaneous replay joins all finish with their 3 messages', good === 1000, `${good}/1000 in ${Date.now() - startAt}ms`)
    for (const s of sockets) s.terminate()
  }

  console.log(`passed=${passed} failed=${failed} elapsed=${((Date.now() - t0) / 1000).toFixed(1)}s`)
  process.exitCode = failed ? 1 : 0
}

try {
  await main()
} catch (e) {
  console.error('ERROR', e)
  process.exitCode = 1
} finally {
  for (const p of procs) stop(p)
}
