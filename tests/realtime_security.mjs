// Security checks of the realtime service, one for each review finding. Bloodbase only.
//   node tests/realtime_security.mjs [--port 8149] [--only A,B]
// Start the server with REALTIME_MAX_PARTIAL_MB=8 REALTIME_PARTIAL_TIMEOUT_S=3 (check I).
// Fixtures are made with psql in the database $RT_DB (default realtime_b) as $RT_DB_USER
// (default postgres) on port $RT_DB_PORT (default 5455). They all start with rtsec.
import { spawnSync } from 'node:child_process'
import { sleep, token, maskedFrame, RawWS, waitFor, ANON_KEY } from './realtime_lib.mjs'

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1] }
const OURS = { name: 'ours', port: +arg('port', 8149), wsPath: '/realtime/v1/socket/websocket' }
const ONLY = arg('only', '').split(',').filter(Boolean)
if (!ANON_KEY) { console.error('ANON_KEY not found'); process.exit(2) }

export function psql(sql) {
  const r = spawnSync('psql', ['-qAt', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', process.env.RT_DB_PORT || '5455',
    '-U', process.env.RT_DB_USER || 'postgres', '-d', process.env.RT_DB || 'realtime_b'],
    { input: sql, env: { ...process.env, PGPASSWORD: 'spec' }, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(r.stderr || 'psql failed')
  return r.stdout.trim()
}

const results = []
const check = (id, what, ok, detail) => results.push({ id, what, ok: !!ok, detail: ok ? '' : JSON.stringify(detail)?.slice(0, 300) })

const u1 = token('authenticated', 'rtsec-u1')
const u2 = token('authenticated', 'rtsec-u2')

async function client(opts = {}) {
  const c = new RawWS(OURS, opts)
  await c.connect()
  c.n = 0
  c.join = async (topic, config = {}, extra = {}) => {
    const ref = String(++c.n)
    c.push(ref, 'realtime:' + topic, 'phx_join', { config, ...extra })
    await waitFor(() => c.messages.some(m => m.ref === ref), 4000)
    return c.messages.find(m => m.ref === ref)?.payload
  }
  c.send = async (topic, event, payload, wait = 700) => {
    const ref = String(++c.n)
    c.push(ref, 'realtime:' + topic, event, payload)
    await waitFor(() => c.messages.some(m => m.ref === ref), wait)
    return c.messages.find(m => m.ref === ref)?.payload
  }
  c.broadcast = (topic, event) => c.send(topic, 'broadcast', { type: 'broadcast', event, payload: {} })
  c.track = (topic, payload) => c.send(topic, 'presence', { type: 'presence', event: 'track', payload }, 1500)
  c.got = event => c.messages.some(m => m.event === 'broadcast' && m.payload?.event === event)
  c.text = () => JSON.stringify(c.messages)
  return c
}

const priv = (extra = {}) => ({ private: true, broadcast: { ack: true, self: true }, ...extra })

const groups = {}

groups.A = async () => {
  const p = await client(), q = await client()
  const joined = await p.join('rtsec-room', priv({ presence: { enabled: true, key: 'privkey' } }), { access_token: u1 })
  check('A', 'setup: the private join is allowed', joined?.status === 'ok', joined)
  await q.join('rtsec-room', { broadcast: { ack: true, self: true }, presence: { enabled: true, key: 'pubkey' } })
  await q.broadcast('rtsec-room', 'from_public')
  await q.track('rtsec-room', { who: 'public' })
  await sleep(300)
  check('A', 'a public broadcast does not reach the private channel', !p.got('from_public'), p.messages)
  check('A', 'a public track does not reach the private presence', !p.text().includes('pubkey'), p.messages)
  await p.broadcast('rtsec-room', 'from_private')
  await p.track('rtsec-room', { who: 'private' })
  await sleep(300)
  check('A', 'a private broadcast does not reach the public channel', !q.got('from_private'), q.messages)
  check('A', 'private presence does not reach the public channel', !q.text().includes('privkey'), q.messages)
  p.terminate(); q.terminate()
}

groups.B = async () => {
  const bonly = await client(), writer = await client()
  await writer.join('rtsec-both', priv({ presence: { enabled: true, key: 'writerkey' } }), { access_token: u1 })
  await writer.track('rtsec-both', { secret: 'rtsec-presence' })
  // u2 may only read broadcasts of this topic.
  const joined = await bonly.join('rtsec-both', priv({ presence: { enabled: true, key: 'bkey' } }), { access_token: u2 })
  check('B', 'setup: a reader of broadcasts only may join', joined?.status === 'ok', joined)
  await writer.track('rtsec-both', { secret: 'rtsec-presence-2' })
  await sleep(300)
  check('B', 'presence_state and diffs need read_presence', !bonly.text().includes('rtsec-presence'), bonly.messages)
  const reply = await bonly.track('rtsec-both', { intruder: 'rtsec-intruder' })
  await sleep(200)
  check('B', 'track needs write_presence', reply?.status === 'error' && !writer.text().includes('rtsec-intruder'), reply)
  bonly.terminate(); writer.terminate()
}

groups.C = async () => {
  const c = await client()
  await c.join('rtsec-cols', { postgres_changes: [{ event: '*', schema: 'public', table: 'rtsec_cols' }] }, { access_token: u1 })
  await waitFor(() => c.messages.some(m => m.event === 'system'), 6000)
  psql(`INSERT INTO public.rtsec_cols VALUES (1, 'visible', 'rtsec-hidden-1')`)
  await waitFor(() => c.messages.some(m => m.event === 'postgres_changes'), 3000)
  psql(`UPDATE public.rtsec_cols SET name = 'visible2', secret = 'rtsec-hidden-2' WHERE id = 1`)
  await waitFor(() => c.messages.filter(m => m.event === 'postgres_changes').length >= 2, 3000)
  const n = c.messages.filter(m => m.event === 'postgres_changes').length
  check('C', 'columns without SELECT are absent from record and old_record', n === 2 && c.text().includes('visible2') && !c.text().includes('rtsec-hidden'), c.messages)
  const f = await client()
  await f.join('rtsec-cols2', { postgres_changes: [{ event: '*', schema: 'public', table: 'rtsec_cols', filter: 'secret=eq.rtsec-hidden-2' }] }, { access_token: u1 })
  await waitFor(() => f.messages.some(m => m.event === 'system'), 4000)
  check('C', 'a filter on a column without SELECT is refused', f.messages.some(m => m.event === 'system' && m.payload.status === 'error'), f.messages)
  c.terminate(); f.terminate()
}

groups.D = async () => {
  const p = await client(), w = await client()
  await p.join('rtsec-room', priv(), { access_token: u1 })
  await w.join('rtsec-room', priv(), { access_token: u1 })
  p.messages = []
  p.push('50', 'realtime:rtsec-room', 'access_token', { access_token: u2 })
  p.push('51', 'realtime:rtsec-room', 'broadcast', { type: 'broadcast', event: 'as_u2', payload: {} })
  await w.broadcast('rtsec-room', 'right_after')
  await sleep(600)
  await w.broadcast('rtsec-room', 'later')
  await sleep(300)
  check('D', 'a refused token closes the channel', p.messages.some(m => m.event === 'phx_close'), p.messages)
  check('D', 'no broadcast is received under the refused identity', !p.got('right_after') && !p.got('later'), p.messages)
  check('D', 'no broadcast is sent under the refused identity', !w.got('as_u2'), w.messages)
  const g = await client()
  await g.join('rtsec-pub', {})
  g.push('60', 'realtime:rtsec-pub', 'access_token', { access_token: 'garbage' })
  await waitFor(() => g.messages.some(m => m.event === 'phx_close'), 2000)
  check('D', 'an invalid token closes the channel', g.messages.some(m => m.event === 'phx_close'), g.messages)
  // Changes read for one user must not arrive after the channel became another user's.
  const o = await client()
  await o.join('rtsec-own', { postgres_changes: [{ event: 'INSERT', schema: 'public', table: 'rtsec_own' }] }, { access_token: u1 })
  await waitFor(() => o.messages.some(m => m.event === 'system'), 6000)
  o.push('70', 'realtime:rtsec-own', 'access_token', { access_token: u2 })
  await sleep(500)
  psql(`INSERT INTO public.rtsec_own (owner, v) VALUES ('rtsec-u1', 'for-u1'), ('rtsec-u2', 'for-u2')`)
  await waitFor(() => o.text().includes('for-u2'), 3000)
  check('D', 'row changes follow the new identity', o.text().includes('for-u2') && !o.text().includes('for-u1'), o.messages)
  p.terminate(); w.terminate(); g.terminate(); o.terminate()
}

// The close code the server answers to these bytes.
async function closeCode(frames) {
  const c = await client()
  for (const f of frames) c.sendRaw(f)
  await waitFor(() => c.closed !== null, 2000)
  c.terminate()
  return c.closed?.code ?? 'open'
}

groups.M = async () => {
  const bad = Buffer.from([0xc3, 0x28])
  const closeWith = code => { const b = Buffer.alloc(2); b.writeUInt16BE(code); return maskedFrame(8, b) }
  const cases = [
    ['invalid UTF-8 is 1007', [maskedFrame(1, bad)], 1007],
    ['invalid UTF-8 across fragments is 1007', [maskedFrame(1, Buffer.from([0x22, 0xc3]), { fin: false }), maskedFrame(0, Buffer.from([0x28]))], 1007],
    ['a new text frame inside a fragmented one is 1002', [maskedFrame(1, 'a', { fin: false }), maskedFrame(1, 'b')], 1002],
    ['a ping with FIN=0 is 1002', [maskedFrame(9, 'x', { fin: false })], 1002],
    ['a ping of 126 bytes is 1002', [maskedFrame(9, Buffer.alloc(126, 1))], 1002],
    ['close code 999 is 1002', [closeWith(999)], 1002],
    ['close code 1005 is 1002', [closeWith(1005)], 1002],
    ['close code 2999 is 1002', [closeWith(2999)], 1002],
    ['a one byte close payload is 1002', [maskedFrame(8, 'x')], 1002],
  ]
  const got = await Promise.all(cases.map(c => closeCode(c[1])))
  cases.forEach((c, i) => check('M', c[0], got[i] === c[2], got[i]))
}

groups.I = async () => {
  const half = () => maskedFrame(1, Buffer.alloc(4_000_000, 0x61)).subarray(0, 3_000_000)
  const held = await Promise.all([0, 1, 2, 3].map(() => client()))
  for (const c of held) c.sendRaw(half())
  await sleep(1200)
  const early = held.filter(c => c.closed !== null).length
  check('I', 'unfinished frames over all connections are bounded (8 MB set)', early >= 1, { closedAfter1s: early })
  const slow = await client()
  slow.sendRaw(maskedFrame(1, Buffer.alloc(1000, 0x61)).subarray(0, 100))
  await waitFor(() => slow.closed !== null, 6000)
  check('I', 'an unfinished frame has a deadline (3 s set)', slow.closed !== null, 'still open after 6 s')
  const ok = await client()
  check('I', 'the server still answers', (await ok.join('rtsec-alive'))?.status === 'ok')
  for (const c of [...held, slow, ok]) c.terminate()
}

groups.L = async () => {
  const entry = { event: '*', schema: 'public', table: 'rtsec_cols' }
  const c = await client()
  const many = await c.join('rtsec-many', { postgres_changes: Array.from({ length: 101 }, () => entry) })
  check('L', '101 postgres_changes entries are refused', many?.status === 'error', many?.status)
  const a = await c.join('rtsec-m1', { postgres_changes: Array.from({ length: 60 }, () => entry) })
  const b = await c.join('rtsec-m2', { postgres_changes: Array.from({ length: 60 }, () => entry) })
  check('L', 'the limit of 100 entries is for the connection', a?.status === 'ok' && b?.status === 'error', [a?.status, b?.status])
  const p = await client()
  await p.join('rtsec-big', { presence: { enabled: true, key: 'big' } })
  const big = await p.track('rtsec-big', { blob: 'x'.repeat(200_000) })
  check('L', 'a presence payload of 200 kB is refused', big?.status === 'error', big?.status)
  const trackers = await Promise.all(Array.from({ length: 30 }, () => client()))
  await Promise.all(trackers.map(async (t, i) => {
    await t.join('rtsec-crowd', { presence: { enabled: true, key: 'k' + i } })
    await t.track('rtsec-crowd', { blob: 'y'.repeat(60_000) })
  }))
  const late = await client()
  await late.join('rtsec-crowd', { presence: { enabled: true, key: 'late' } })
  await waitFor(() => late.messages.some(m => m.event === 'presence_state'), 3000)
  await sleep(500)
  const state = late.messages.find(m => m.event === 'presence_state')
  check('L', 'a large presence_state does not cut off the joining client',
    state && late.closed === null && (await late.send('rtsec-crowd', 'broadcast', { type: 'broadcast', event: 'e', payload: {} }, 100), late.closed === null),
    { closed: late.closed, state: !!state })
  for (const x of [c, p, late, ...trackers]) x.terminate()
}

groups.NO = async () => {
  const p = await client()
  await p.join('rtsec-ref', { presence: { enabled: true, key: 'k' } })
  await p.track('rtsec-ref', { phx_ref: 'rtsec-forged', phx_ref_prev: 'rtsec-forged2', a: 1 })
  await sleep(300)
  check('O', 'a client cannot set phx_ref', !p.text().includes('rtsec-forged'), p.messages)
  // A token that arrives while the private join is being checked counts.
  const n = await client()
  n.push('1', 'realtime:rtsec-room', 'phx_join', { config: priv(), access_token: u1 })
  n.push('2', 'realtime:rtsec-room', 'access_token', { access_token: u2 })
  await sleep(1000)
  const joined = n.messages.find(m => m.ref === '1')?.payload
  const closed = n.messages.some(m => m.event === 'phx_close')
  check('N', 'access_token during a waiting private join is not lost', joined?.status === 'error' || closed, n.messages)
  p.terminate(); n.terminate()
}

groups.E = async () => {
  const c = await client()
  for (let i = 0; i < 300; i++) {
    c.push(String(2 * i + 1), 'realtime:rtsec-churn' + (i % 5), 'phx_join', { config: { postgres_changes: [{ event: '*', schema: 'public', table: 'rtsec_cols' }] } })
    c.push(String(2 * i + 2), 'realtime:rtsec-churn' + (i % 5), 'phx_leave', {})
  }
  await sleep(1500)
  const probe = await client()
  const ok = await probe.join('rtsec-churn-probe', priv(), { access_token: u1 })
  check('E', 'after 300 join/leave pairs a private join still answers', ok !== undefined, ok)
  c.terminate(); probe.terminate()
}

psql(`
DROP TABLE IF EXISTS public.rtsec_cols, public.rtsec_own;
CREATE TABLE public.rtsec_cols (id int PRIMARY KEY, name text, secret text);
ALTER TABLE public.rtsec_cols REPLICA IDENTITY FULL;
REVOKE ALL ON public.rtsec_cols FROM anon, authenticated;
GRANT SELECT (id, name) ON public.rtsec_cols TO anon, authenticated;
CREATE TABLE public.rtsec_own (id serial PRIMARY KEY, owner text, v text);
ALTER TABLE public.rtsec_own ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.rtsec_own TO anon, authenticated;
CREATE POLICY own ON public.rtsec_own FOR SELECT TO authenticated USING (owner = current_setting('request.jwt.claim.sub', true));
ALTER PUBLICATION supabase_realtime ADD TABLE public.rtsec_cols, public.rtsec_own;
DROP POLICY IF EXISTS rtsec_r ON realtime.messages;
DROP POLICY IF EXISTS rtsec_w ON realtime.messages;
CREATE POLICY rtsec_r ON realtime.messages FOR SELECT TO authenticated USING (
  (realtime.topic() IN ('rtsec-room','rtsec-both') AND current_setting('request.jwt.claim.sub', true) = 'rtsec-u1')
  OR (realtime.topic() = 'rtsec-both' AND current_setting('request.jwt.claim.sub', true) = 'rtsec-u2' AND extension = 'broadcast'));
CREATE POLICY rtsec_w ON realtime.messages FOR INSERT TO authenticated WITH CHECK (
  (realtime.topic() IN ('rtsec-room','rtsec-both') AND current_setting('request.jwt.claim.sub', true) = 'rtsec-u1')
  OR (realtime.topic() = 'rtsec-both' AND current_setting('request.jwt.claim.sub', true) = 'rtsec-u2' AND extension = 'broadcast'));
`)

const names = Object.keys(groups).filter(n => !ONLY.length || ONLY.includes(n))
const run = async name => {
  try {
    await Promise.race([groups[name](), sleep(40000).then(() => { throw new Error('timed out') })])
  } catch (e) { check(name, 'the group ran', false, e.message) }
}
// I and M look at what closes, so they do not run beside the floods of E and L.
await Promise.all(names.filter(n => !['I', 'E', 'L'].includes(n)).map(run))
for (const n of ['I', 'L', 'E'].filter(n => names.includes(n))) await run(n)

try {
  psql(`DROP TABLE IF EXISTS public.rtsec_cols, public.rtsec_own; DROP POLICY IF EXISTS rtsec_r ON realtime.messages; DROP POLICY IF EXISTS rtsec_w ON realtime.messages;`)
} catch (e) { console.log('cleanup: ' + e.message) }
results.sort((a, b) => a.id.localeCompare(b.id))
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.id}  ${r.what}${r.detail ? '  ' + r.detail : ''}`)
const passed = results.filter(r => r.ok).length
console.log(`\n${passed}/${results.length} security checks passed`)
process.exit(passed < results.length ? 1 : 0)
