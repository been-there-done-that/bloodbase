// Runs the same scripted realtime sessions against the official server and Bloodbase and compares
// normalized protocol transcripts. No packages: raw HTTP and RFC 6455 frames over node:net.
//   node tests/realtime_compare.mjs [--port 8149] [--show 10] [--only group]
import net from 'node:net'
import crypto from 'node:crypto'
import { execSync, spawnSync } from 'node:child_process'
import { ANON_KEY, SERVICE_KEY, sleep, token, maskedFrame, RawWS, binaryPush, httpRequest, waitFor } from './realtime_lib.mjs'

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1] }
const OURS_PORT = +arg('port', 8149)
const SHOW = +arg('show', 5)
const ONLY = arg('only', '')
if (!ANON_KEY) { console.error('ANON_KEY not found'); process.exit(2) }

// ---- normalization --------------------------------------------------------------------------
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TS_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}(:?\d{2})?)?$/

function deepMask(value, keyHint) {
  if (typeof value === 'string') {
    if (keyHint === 'phx_ref' || keyHint === 'phx_ref_prev') return '<ref:string>'
    if (keyHint === 'commit_timestamp') return '<timestamp:string>'
    if (UUID_RE.test(value)) return '<uuid:string>'
    if (TS_RE.test(value)) return '<timestamp:string>'
    return value
  }
  if (Array.isArray(value)) return value.map(v => deepMask(v, keyHint))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      const key = UUID_RE.test(k) ? '<uuid:string>' : k
      if (k === 'phx_ref' || k === 'phx_ref_prev') {
        if (typeof v !== 'string') throw new Error('phx_ref is not a string')
        out[k] = '<ref:string>'
      } else if (k === 'commit_timestamp') {
        if (typeof v !== 'string') throw new Error('commit_timestamp is not a string')
        out[k] = '<timestamp:string>'
      } else {
        out[key] = deepMask(v, k)
      }
    }
    return out
  }
  return value
}

function normalizePayload(event, payload) {
  if (!payload || typeof payload !== 'object') return payload
  if (event === 'phx_reply' && Array.isArray(payload.response?.postgres_changes)) {
    payload.response.postgres_changes = payload.response.postgres_changes.map(e => {
      if (typeof e.id !== 'number') throw new Error('subscription id is not a number')
      return { ...deepMask(e), id: '<id:number>' }
    })
  }
  if (event === 'postgres_changes') {
    if (Array.isArray(payload.ids)) {
      for (const id of payload.ids) if (typeof id !== 'number') throw new Error('event id is not a number')
      payload.ids = payload.ids.map(() => '<id:number>')
    }
    if (payload.data && typeof payload.data.commit_timestamp !== 'string') throw new Error('commit_timestamp missing')
  }
  if (event === 'system' && typeof payload.message === 'string') {
    payload.message = payload.message.replace(/^Token has expired \d+ seconds ago$/, 'Token has expired <n> seconds ago')
  }
  return deepMask(payload)
}

function normalizeMessage(parsed) {
  if (Array.isArray(parsed)) {
    const [join_ref, ref, topic, event, payload] = parsed
    return [join_ref, ref, topic, event, normalizePayload(event, payload)]
  }
  return { ref: parsed.ref ?? null, event: parsed.event, payload: normalizePayload(parsed.event, parsed.payload), topic: parsed.topic }
}

function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}'
  return JSON.stringify(v)
}

RawWS.prototype.normalize = function (parsed) { return normalizeMessage(parsed) }

// ---- scenarios ------------------------------------------------------------------------------
const OFFICIAL = { name: 'official', port: 8135, wsPath: '/socket/websocket', apiPath: '/api/broadcast' }
const OURS = { name: 'ours', port: OURS_PORT, wsPath: '/realtime/v1/socket/websocket', apiPath: '/realtime/v1/api/broadcast' }

const groups = {}
function group(name, fn, options = {}) { groups[name] = { fn, ...options } }

group('handshake', async (server) => {
  const out = {}
  const upgrade = async (queryKey, headerKey, version = '13') => new Promise(resolve => {
    const s = net.connect(server.port, '127.0.0.1', () => {
      const q = `${queryKey !== undefined ? '?apikey=' + encodeURIComponent(queryKey) + '&vsn=1.0.0' : '?vsn=1.0.0'}`
      const h = [`GET ${server.wsPath}${q} HTTP/1.1`, 'Host: realtime-dev.localhost', 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', `Sec-WebSocket-Version: ${version}`]
      if (headerKey !== undefined) h.push('apikey: ' + headerKey)
      s.write(h.join('\r\n') + '\r\n\r\n')
    })
    let buf = Buffer.alloc(0)
    const timer = setTimeout(() => { s.destroy(); resolve({ status: 'timeout' }) }, 8000)
    s.on('data', d => {
      buf = Buffer.concat([buf, d])
      const end = buf.indexOf('\r\n\r\n')
      if (end >= 0) {
        clearTimeout(timer)
        const lines = buf.slice(0, end).toString('latin1').split('\r\n')
        const status = +(lines[0].split(' ')[1] || 0)
        const headers = {}
        for (const line of lines.slice(1)) { const i = line.indexOf(':'); if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim() }
        const rest = buf.slice(end + 4)
        if (status === 101) { s.destroy(); resolve({ status, accept: headers['sec-websocket-accept'] }); return }
        const cl = +(headers['content-length'] || 0)
        if (rest.length >= cl) { s.destroy(); resolve({ status, body: rest.slice(0, cl).toString() }); return }
        s.once('data', d2 => { s.destroy(); resolve({ status, body: Buffer.concat([rest, d2]).slice(0, cl).toString() }) })
      }
    })
    s.on('error', e => { clearTimeout(timer); resolve({ status: 'error ' + e.message }) })
  })
  out.validQuery = await upgrade(ANON_KEY)
  out.missing = await upgrade(undefined, undefined)
  out.empty = await upgrade('', undefined)
  out.bad = await upgrade('bad', undefined)
  out.version12 = await (async () => { const r = await upgrade(ANON_KEY, undefined, '12'); return { status: r.status } })()
  const post = (body, headers) => httpRequest(server, 'POST', server.apiPath, body, headers)
  const pick = r => ({ status: r.status, body: r.body, rated: r.headers['x-rate-limit'] !== undefined && r.headers['x-rate-limit-remaining'] !== undefined, ct: (r.headers['content-type'] || '').toLowerCase() })
  out.apiValid = pick(await post({ messages: [{ topic: 't', event: 'e', payload: { a: 1 } }] }, { apikey: ANON_KEY, 'Content-Type': 'application/json' }))
  out.apiBadKey = pick(await post({ messages: [] }, { apikey: 'bad', 'Content-Type': 'application/json' }))
  out.apiMissing = pick(await post({ messages: [] }, { 'Content-Type': 'application/json' }))
  out.apiQueryKeyOnly = pick(await post({ messages: [] }, { 'Content-Type': 'application/json' }))
  out.apiBearer = (await post({ messages: [{ topic: 't', event: 'e', payload: { a: 1 } }] }, { Authorization: 'Bearer ' + SERVICE_KEY, 'Content-Type': 'application/json' })).status
  out.apiBadJson = pick(await post('not json', { apikey: ANON_KEY, 'Content-Type': 'application/json' }))
  out.apiEmpty = pick(await post({}, { apikey: ANON_KEY, 'Content-Type': 'application/json' }))
  out.apiInvalid = pick(await post({ messages: [{ topic: 't' }] }, { apikey: ANON_KEY, 'Content-Type': 'application/json' }))
  out.apiGet = await (async () => { const r = await httpRequest(server, 'GET', server.apiPath, undefined, { apikey: ANON_KEY }); return { status: r.status, body: r.body } })()
  return out
})

async function protocolScenario(server) {
  const out = {}
  // v1 lifecycle
  {
    const m = []
    const c = new RawWS(server, { vsn: '1.0.0' })
    await c.connect()
    c.onMessage = n => m.push(n)
    c.push('1', 'realtime:t1', 'phx_join', { config: { broadcast: { ack: true, self: true }, presence: { key: 'k1' } } })
    await waitFor(() => m.some(x => x.event === 'phx_reply' && x.ref === '1'))
    c.push('2', 'phoenix', 'heartbeat', {})
    await waitFor(() => m.some(x => x.event === 'phx_reply' && x.ref === '2'))
    c.push('3', 'phx', 'heartbeat', {})
    await waitFor(() => m.some(x => x.event === 'phx_reply' && x.ref === '3'))
    c.push('4', 'realtime:t1', 'unknown_event', {})
    c.sendRaw(Buffer.from('not json'))
    c.sendRaw(Buffer.from('{}'))
    c.push('5', 'test', 'phx_join', { config: {} })
    await waitFor(() => m.some(x => x.event === 'phx_reply' && x.ref === '5'))
    c.push('6', 'realtime:t1', 'phx_join', { config: {} })
    await waitFor(() => m.some(x => x.event === 'phx_reply' && x.ref === '6' && x.payload.status === 'ok'))
    c.push('7', 'realtime:t1', 'phx_leave', {})
    await waitFor(() => m.some(x => x.event === 'phx_reply' && x.ref === '7'))
    c.push('8', 'realtime:t1', 'phx_leave', {})
    await waitFor(() => m.some(x => x.event === 'phx_reply' && x.ref === '8'))
    c.push('9', 'realtime:t1', 'broadcast', { type: 'broadcast', event: 'x', payload: {} })
    await waitFor(() => m.some(x => x.event === 'phx_reply' && x.ref === '9'))
    c.push('10', 'realtime:t1', 'phx_join', { config: { broadcast: { ack: true, self: true } } })
    await waitFor(() => m.some(x => x.event === 'phx_reply' && x.ref === '10'))
    c.push('11', 'realtime:t1', 'broadcast', { event: 'e' })
    c.push('12', 'realtime:t1', 'broadcast', { type: 'broadcast', event: 'e', payload: null })
    c.push('13', 'realtime:t1', 'phx_close', {})
    c.push('14', 'phoenix', 'heartbeat', {})
    await waitFor(() => m.some(x => x.event === 'phx_reply' && x.ref === '14'))
    await sleep(120)
    c.terminate()
    out.v1 = m
  }
  // v2 lifecycle + broadcast
  {
    const m = []
    const c = new RawWS(server, { vsn: '2.0.0' })
    await c.connect()
    c.onMessage = n => m.push(n)
    c.sendText(c.v2('1', '1', 'realtime:t2', 'phx_join', { config: { broadcast: { ack: true, self: true } } }))
    await waitFor(() => m.some(x => Array.isArray(x) && x[1] === '1' && x[3] === 'phx_reply'))
    c.sendText(c.v2(null, '2', 'phoenix', 'heartbeat', {}))
    await waitFor(() => m.some(x => Array.isArray(x) && x[1] === '2'))
    c.sendText(c.v2('1', '3', 'realtime:t2', 'broadcast', { type: 'broadcast', event: 'hi', payload: { a: 1 } }))
    await waitFor(() => m.some(x => Array.isArray(x) && x[1] === '3' && x[3] === 'phx_reply'))
    await waitFor(() => m.some(x => Array.isArray(x) && x[3] === 'broadcast'))
    await sleep(100)
    c.terminate()
    out.v2 = m
  }
  // 100 channel cap
  {
    const c = new RawWS(server, { vsn: '1.0.0' })
    await c.connect()
    let replies = 0, errors = 0
    c.onMessage = n => { if (n.event === 'phx_reply') { replies++; if (n.payload.status !== 'ok') errors++ } }
    for (let i = 0; i < 101; i++) c.sendText(c.v1(String(i + 1), `realtime:room${i}`, 'phx_join', { config: {} }))
    await waitFor(() => replies >= 100, 3000)
    await sleep(200)
    out.channelCap = { replies, errors }
    c.terminate()
  }
  return out
}
group('protocol', protocolScenario)

group('broadcast', async (server) => {
  const out = {}
  {
    const a = new RawWS(server, {}), b = new RawWS(server, {})
    await a.connect(); await b.connect()
    a.push('1', 'realtime:b1', 'phx_join', { config: { broadcast: { ack: true, self: true } } })
    b.push('1', 'realtime:b1', 'phx_join', { config: { broadcast: { ack: false, self: true } } })
    await waitFor(() => a.messages.length >= 1 && b.messages.length >= 1)
    a.push('2', 'realtime:b1', 'broadcast', { type: 'broadcast', event: 'fromA', payload: { x: 1 } })
    await waitFor(() => a.messages.filter(m => m.event === 'phx_reply').length >= 2 && b.messages.some(m => m.event === 'broadcast'), 1500)
    b.push('2', 'realtime:b1', 'broadcast', { type: 'broadcast', event: 'fromB', payload: { y: 2 } })
    await waitFor(() => a.messages.length >= 5 && b.messages.length >= 4, 1500)
    await sleep(100)
    out.twoClients = { a: a.messages, b: b.messages }
    a.terminate(); b.terminate()
  }
  {
    const a = new RawWS(server, { vsn: '2.0.0' }), b = new RawWS(server, {})
    await a.connect(); await b.connect()
    a.sendText(a.v2('1', '1', 'realtime:bin', 'phx_join', { config: { broadcast: { ack: true, self: true } } }))
    b.push('1', 'realtime:bin', 'phx_join', { config: { broadcast: { ack: true, self: true } } })
    await waitFor(() => a.messages.length >= 1 && b.messages.length >= 1)
    a.sendBinary(binaryPush(3, '1', '2', 'realtime:bin', 'hi', { x: 1 }, 1))
    await waitFor(() => a.messages.some(x => x.binary) && b.messages.some(x => x.event === 'broadcast'), 1500)
    a.sendBinary(binaryPush(3, '1', '3', 'realtime:bin', 'rawhi', Buffer.from([1, 2, 3, 4, 255, 0]), 0))
    await waitFor(() => a.messages.filter(x => x.binary).length >= 2, 1500)
    await sleep(100)
    out.binary = { a: a.messages, b: b.messages }
    a.terminate(); b.terminate()
  }
  {
    const a = new RawWS(server, { vsn: '1.0.0' }), b = new RawWS(server, { vsn: '2.0.0' })
    await a.connect(); await b.connect()
    a.push('1', 'realtime:rest1', 'phx_join', { config: { broadcast: { ack: true, self: true } } })
    b.sendText(b.v2('1', '1', 'realtime:rest1', 'phx_join', { config: { broadcast: { ack: true, self: true } } }))
    await waitFor(() => a.messages.length >= 1 && b.messages.length >= 1)
    await httpRequest(server, 'POST', server.apiPath, { messages: [
      { topic: 'rest1', event: 'hello', payload: { a: 1 } },
      { topic: 'rest1', event: 'hello2', payload: { b: 2 } },
    ] }, { apikey: ANON_KEY, 'Content-Type': 'application/json' })
    await waitFor(() => a.messages.filter(m => m.event === 'broadcast').length >= 2 && b.messages.filter(m => Array.isArray(m) && m[3] === 'broadcast').length >= 2, 2500)
    await sleep(150)
    out.rest = { a: a.messages, b: b.messages }
    a.terminate(); b.terminate()
  }
  return out
})

group('presence', async (server) => {
  const a = new RawWS(server, {}), b = new RawWS(server, {})
  await a.connect(); await b.connect()
  a.push('1', 'realtime:p1', 'phx_join', { config: { presence: { key: 'userA', enabled: true } } })
  await waitFor(() => a.messages.length >= 2, 1500)
  b.push('1', 'realtime:p1', 'phx_join', { config: { presence: { key: 'userB', enabled: true } } })
  await waitFor(() => b.messages.length >= 2, 1500)
  a.push('2', 'realtime:p1', 'presence', { type: 'presence', event: 'track', payload: { online: true } })
  await waitFor(() => a.messages.filter(m => m.event === 'presence_diff').length >= 1 && b.messages.some(m => m.event === 'presence_diff'), 1500)
  a.push('3', 'realtime:p1', 'presence', { type: 'presence', event: 'track', payload: { online: true, x: 2 } })
  await waitFor(() => a.messages.filter(m => m.event === 'presence_diff').length >= 2, 1500)
  b.push('4', 'realtime:p1', 'presence', { type: 'presence', event: 'untrack', payload: {} })
  await waitFor(() => b.messages.some(m => m.ref === '4'), 1500)
  b.push('5', 'realtime:p1', 'presence', { type: 'presence', event: 'track', payload: { b: 1 } })
  await waitFor(() => b.messages.filter(m => m.event === 'presence_diff').length >= 1 && a.messages.some(m => m.payload?.joins?.userB), 1500)
  b.terminate()
  await waitFor(() => a.messages.some(m => m.payload?.leaves?.userB), 1500)
  a.push('6', 'realtime:p1', 'phx_leave', {})
  await waitFor(() => a.messages.some(m => m.ref === '6'), 1500)
  await sleep(150)
  const out = { a: a.messages.slice().sort((x, y) => canonical(x).localeCompare(canonical(y))), b: b.messages.slice().sort((x, y) => canonical(x).localeCompare(canonical(y))) }
  a.terminate()
  return out
})

group('tokens', async (server) => {
  const out = {}
  {
    const short = token('anon', undefined, 2)
    const c = new RawWS(server, {})
    await c.connect()
    c.push('1', 'realtime:tok4', 'phx_join', { config: {}, access_token: short })
    await waitFor(() => c.messages.some(m => m.event === 'phx_close'), 7000)
    await sleep(150)
    out.expiry = c.messages
    c.terminate()
  }
  {
    const short = token('anon', undefined, 2)
    const long = token('anon', undefined, 3600)
    const c = new RawWS(server, {})
    await c.connect()
    c.push('1', 'realtime:tok5', 'phx_join', { config: {}, access_token: short })
    await waitFor(() => c.messages.some(m => m.ref === '1'), 5000)
    await sleep(250)
    c.push('2', 'realtime:tok5', 'access_token', { access_token: long })
    await sleep(2300)
    c.push('3', 'phoenix', 'heartbeat', {})
    await waitFor(() => c.messages.some(m => m.ref === '3'), 1500)
    await sleep(100)
    out.refresh = c.messages
    c.terminate()
  }
  return out
})

group('private-deny', async (server) => {
  const u = token('authenticated', 'u1')
  const c1 = new RawWS(server, {}), c2 = new RawWS(server, {})
  await c1.connect(); await c2.connect()
  c1.push('1', 'realtime:denied-x', 'phx_join', { config: { private: true } })
  c2.push('1', 'realtime:denied-y', 'phx_join', { config: { private: true }, access_token: u })
  await waitFor(() => c1.messages.length >= 1 && c2.messages.length >= 1, 8000)
  await sleep(150)
  const out = { anon: c1.messages, user: c2.messages }
  c1.terminate(); c2.terminate()
  return out
})

group('postgres-invalid', async (server) => {
  const c = new RawWS(server, {})
  await c.connect()
  c.push('1', 'realtime:w2', 'phx_join', { config: { postgres_changes: [
    { event: 'UPDATE', schema: 'public', table: 'missing_table_xyz', filter: 'id=eq.1' },
  ] } })
  await waitFor(() => c.messages.some(m => m.event === 'system'), 8000)
  await sleep(200)
  const out = { messages: c.messages }
  c.terminate()
  return out
})

// Bloodbase-only RLS, SQL send and slot lifecycle checks.
group('postgres-rls', async (server) => {
  const psql = (sql) => {
    const r = spawnSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', '5455', '-U', 'postgres', '-d', 'realtime_b'], { input: sql, env: { ...process.env, PGPASSWORD: 'spec' }, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(r.stderr || 'psql failed')
    return r.stdout
  }
  psql(`DROP TABLE IF EXISTS public.rt_items CASCADE;
CREATE TABLE public.rt_items (id serial primary key, name text, owner text);
ALTER TABLE public.rt_items ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT ON public.rt_items TO anon, authenticated;
DROP POLICY IF EXISTS sel_own_anon ON public.rt_items;
DROP POLICY IF EXISTS sel_own_auth ON public.rt_items;
CREATE POLICY sel_own_anon ON public.rt_items FOR SELECT TO anon USING (owner = current_setting('request.jwt.claim.sub', true));
CREATE POLICY sel_own_auth ON public.rt_items FOR SELECT TO authenticated USING (owner = current_setting('request.jwt.claim.sub', true));
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname='supabase_realtime' AND schemaname='public' AND tablename='rt_items') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.rt_items;
  END IF;
END $$;
DROP POLICY IF EXISTS rt_read ON realtime.messages;
DROP POLICY IF EXISTS rt_write ON realtime.messages;
CREATE POLICY rt_read ON realtime.messages FOR SELECT TO authenticated USING (
  (realtime.topic() LIKE 'user-%' AND realtime.topic() = 'user-' || current_setting('request.jwt.claim.sub', true))
  OR realtime.topic() IN ('privroom', 'sqlroom', 'readonly')
);
CREATE POLICY rt_write ON realtime.messages FOR INSERT TO authenticated WITH CHECK (
  (realtime.topic() LIKE 'user-%' AND realtime.topic() = 'user-' || current_setting('request.jwt.claim.sub', true))
  OR realtime.topic() IN ('privroom', 'sqlroom', 'writeonly')
);`)
  const out = {}
  const u1 = token('authenticated', 'u1'), u2 = token('authenticated', 'u2')
  {
    const a = new RawWS(server, {}), b = new RawWS(server, {})
    await a.connect(); await b.connect()
    a.push('1', 'realtime:pg1', 'phx_join', { config: { postgres_changes: [{ event: '*', schema: 'public', table: 'rt_items' }] }, access_token: u1 })
    b.push('1', 'realtime:pg2', 'phx_join', { config: { postgres_changes: [{ event: 'INSERT', schema: 'public', table: 'rt_items', filter: 'name=eq.alpha' }] }, access_token: u2 })
    await waitFor(() => a.messages.some(m => m.event === 'system') && b.messages.some(m => m.event === 'system'), 4000)
    const activeSlots = execSync(`PGPASSWORD=spec psql -qAt -h 127.0.0.1 -p 5455 -U postgres -d realtime_b -c "SELECT count(*) FROM pg_replication_slots WHERE slot_name LIKE 'bloodbase\\_rt\\_%'"`, { encoding: 'utf8' }).trim()
    out.slotActiveWhileSubscribed = Number(activeSlots) >= 1
    psql(`TRUNCATE public.rt_items RESTART IDENTITY`)
    psql(`INSERT INTO public.rt_items (name, owner) VALUES ('alpha','u1')`)
    await waitFor(() => a.messages.some(m => m.event === 'postgres_changes'), 2000)
    psql(`INSERT INTO public.rt_items (name, owner) VALUES ('beta','u1'), ('alpha','u2')`)
    await waitFor(() => a.messages.filter(m => m.event === 'postgres_changes').length >= 3 && b.messages.filter(m => m.event === 'postgres_changes').length >= 2, 2500)
    psql(`UPDATE public.rt_items SET name='alpha2' WHERE owner='u1' AND name='alpha'`)
    await waitFor(() => a.messages.some(m => m.event === 'postgres_changes' && m.payload?.data?.type === 'UPDATE'), 2000)
    psql(`DELETE FROM public.rt_items WHERE owner='u2' AND name='alpha'`)
    await waitFor(() => a.messages.some(m => m.event === 'postgres_changes' && m.payload?.data?.type === 'DELETE'), 2000)
    await sleep(250)
    out.rls = { a: a.messages, b: b.messages }
    a.terminate(); b.terminate()
  }
  {
    const a = new RawWS(server, {}), b = new RawWS(server, {})
    await a.connect(); await b.connect()
    a.push('1', 'realtime:user-u1', 'phx_join', { config: { private: true, broadcast: { ack: true, self: true } }, access_token: u1 })
    b.push('1', 'realtime:user-u1', 'phx_join', { config: { private: true, broadcast: { ack: true, self: true } }, access_token: u2 })
    await waitFor(() => a.messages.length >= 1 && b.messages.length >= 1, 3000)
    a.push('2', 'realtime:user-u1', 'broadcast', { type: 'broadcast', event: 'hi', payload: { x: 1 } })
    await waitFor(() => a.messages.some(m => m.event === 'broadcast'), 1500)
    await sleep(150)
    out.private = { a: a.messages, b: b.messages }
    a.terminate(); b.terminate()
  }
  {
    const c = new RawWS(server, {}), w = new RawWS(server, {})
    await c.connect(); await w.connect()
    c.push('1', 'realtime:readonly', 'phx_join', { config: { private: true, broadcast: { ack: true, self: true } }, access_token: u1 })
    await waitFor(() => c.messages.some(m => m.ref === '1'), 3000)
    c.push('2', 'realtime:readonly', 'broadcast', { type: 'broadcast', event: 'denied', payload: {} })
    await waitFor(() => c.messages.some(m => m.ref === '2'), 2000)
    c.push('3', 'realtime:readonly', 'presence', { type: 'presence', event: 'track', payload: {} })
    await waitFor(() => c.messages.some(m => m.ref === '3'), 2000)
    w.push('1', 'realtime:writeonly', 'phx_join', { config: { private: true }, access_token: u1 })
    await waitFor(() => w.messages.some(m => m.ref === '1'), 3000)
    await sleep(150)
    out.policies = { readonly: c.messages, writeonly: w.messages }
    c.terminate(); w.terminate()
  }
  {
    const a = new RawWS(server, {}), b = new RawWS(server, {})
    await a.connect(); await b.connect()
    a.push('1', 'realtime:sqlroom', 'phx_join', { config: { broadcast: { ack: true, self: true } }, access_token: u1 })
    b.push('1', 'realtime:sqlroom', 'phx_join', { config: { broadcast: { ack: true, self: true }, private: true }, access_token: u1 })
    await waitFor(() => a.messages.length >= 1 && b.messages.length >= 1, 3000)
    psql(`SELECT realtime.send('{"x":1}'::jsonb, 'ev', 'sqlroom', false)`)
    await waitFor(() => a.messages.filter(m => m.event === 'broadcast').length >= 1, 2500)
    psql(`SELECT realtime.broadcast_changes('sqlroom','bc','INSERT','rt_items','public', r, NULL::public.rt_items) FROM public.rt_items r LIMIT 1`)
    await waitFor(() => b.messages.some(m => m.event === 'broadcast' && m.payload?.event === 'bc'), 2500)
    await sleep(200)
    out.sql = { a: a.messages, b: b.messages }
    a.terminate(); b.terminate()
  }
  // The slot is kept for two seconds after the last client has gone.
  await sleep(3000)
  const slots = execSync(`PGPASSWORD=spec psql -qAt -h 127.0.0.1 -p 5455 -U postgres -d realtime_b -c "SELECT count(*) FROM pg_replication_slots WHERE slot_name LIKE 'bloodbase\\_rt\\_%'"`, { encoding: 'utf8' }).trim()
  out.slotDropped = slots === '0'
  const u1Events = out.rls.a.filter(m => m.event === 'postgres_changes')
  const u2Events = out.rls.b.filter(m => m.event === 'postgres_changes')
  const okJoin = out.private.a.some(m => m.ref === '1' && m.payload?.status === 'ok')
  const deniedJoin = out.private.b.some(m => m.ref === '1' && m.payload?.status === 'error' && m.payload.response.reason.startsWith('Unauthorized'))
  const readOnlyJoin = out.policies.readonly.some(m => m.ref === '1' && m.payload?.status === 'ok')
  const writeDenied = out.policies.readonly.some(m => m.ref === '2' && m.payload?.status === 'error') && out.policies.readonly.some(m => m.ref === '3' && m.payload?.status === 'error')
  const writeOnlyDeniedJoin = out.policies.writeonly.some(m => m.ref === '1' && m.payload?.status === 'error' && m.payload.response.reason.startsWith('Unauthorized'))
  const sqlPublic = out.sql.a.filter(m => m.event === 'broadcast').length
  const sqlPrivate = out.sql.b.filter(m => m.event === 'broadcast').length
  const bcOk = out.sql.b.some(m => m.event === 'broadcast' && m.payload?.event === 'bc' && m.payload?.payload?.operation === 'INSERT')
  const checks = {
    slotActiveWhileSubscribed: out.slotActiveWhileSubscribed,
    slotDroppedWhenIdle: out.slotDropped,
    u1SawOwnChangesOnly: u1Events.length === 4 && u1Events.filter(m => m.payload.data.type !== 'DELETE').every(m => m.payload.data.record.owner === 'u1'),
    u2SawOwnFilteredInsert: u2Events.length === 1 && u2Events[0].payload.data.record.owner === 'u2',
    deleteCarriesOnlyPk: u1Events.filter(m => m.payload.data.type === 'DELETE').every(m => Object.keys(m.payload.data.old_record).join(',') === 'id'),
    privateReadAllowedWriteDenied: okJoin && deniedJoin && writeDenied,
    writerWithoutReadDeniedJoin: writeOnlyDeniedJoin,
    // A public send stays in the public room, a private one in the private room.
    sqlSendPublicAndPrivate: sqlPublic === 1 && sqlPrivate === 1 && bcOk,
  }
  out.checks = checks
  out.passed = Object.values(checks).filter(Boolean).length
  out.total = Object.keys(checks).length
  return out
}, { oursOnly: true })

group('hostile', async (server) => {
  const out = {}
  const raw = (name, bytes, waitMs = 1500) => new Promise(resolve => {
    const s = net.connect(server.port, '127.0.0.1', () => {
      s.write(`GET ${server.wsPath}?apikey=${ANON_KEY}&vsn=1.0.0 HTTP/1.1\r\nHost: realtime-dev.localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`)
    })
    let buf = Buffer.alloc(0), up = false
    const finish = code => { s.destroy(); resolve({ status: 'closed', close: code }) }
    s.on('data', d => {
      buf = Buffer.concat([buf, d])
      if (!up && buf.includes('\r\n\r\n')) {
        const idx = buf.indexOf('\r\n\r\n'); buf = buf.slice(idx + 4); up = true
        if (bytes) s.write(bytes)
        else finish(null)
      } else if (up && buf.length >= 4) {
        const op = buf[0] & 0x0f, len = buf[1] & 0x7f
        if (op === 8 && len >= 2) finish(buf.readUInt16BE(2))
        else if (op === 8) finish(1005)
      }
    })
    s.on('close', () => resolve({ status: 'closed', close: null }))
    s.on('error', () => {})
    setTimeout(() => { s.destroy(); resolve({ status: 'open-until-timeout' }) }, waitMs)
  })
  const join = JSON.stringify({ topic: 'realtime:h', event: 'phx_join', payload: { config: {} }, ref: '1' })
  out.unmasked = await raw('unmasked', maskedFrame(1, join, { mask: false }))
  out.rsv = await raw('rsv', maskedFrame(1, join, { rsv: 1 }))
  // Invalid UTF-8 is checked in realtime_security.mjs: we answer 1007 (RFC 6455), the official server differs.
  const hugeRes = await raw('huge', maskedFrame(1, Buffer.alloc(5_000_001, 0x61)), 3000)
  out.huge = { closed: hugeRes.status === 'closed' }
  // fragmented join + interleaved ping
  out.fragmented = await new Promise(resolve => {
    const s = net.connect(server.port, '127.0.0.1', () => {
      s.write(`GET ${server.wsPath}?apikey=${ANON_KEY}&vsn=1.0.0 HTTP/1.1\r\nHost: realtime-dev.localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`)
    })
    let buf = Buffer.alloc(0), up = false, gotReply = false, gotPong = false
    s.on('data', d => {
      buf = Buffer.concat([buf, d])
      if (!up && buf.includes('\r\n\r\n')) {
        const idx = buf.indexOf('\r\n\r\n'); buf = buf.slice(idx + 4); up = true
        const bytes = Buffer.from(join)
        s.write(maskedFrame(1, bytes.slice(0, 10), { fin: false }))
        s.write(maskedFrame(9, Buffer.from('x')))
        s.write(maskedFrame(0, bytes.slice(10), { fin: true }))
        setTimeout(() => { s.destroy(); resolve({ status: 'done', gotReply, gotPong }) }, 400)
      } else if (up && buf.length >= 2) {
        const op = buf[0] & 0x0f
        if (op === 1) gotReply = true
        if (op === 10) gotPong = true
      }
    })
    s.on('error', () => {})
  })
  // mid-frame disconnect, then verify the server still answers a normal session
  await raw('midframe', maskedFrame(1, join.slice(0, 5)).slice(0, 7), 100)
  const check = new RawWS(server, {})
  await check.connect()
  check.push('1', 'realtime:after-hostile', 'phx_join', { config: {} })
  await waitFor(() => check.messages.some(m => m.ref === '1'), 2000)
  out.alive = check.messages.some(m => m.ref === '1' && m.payload.status === 'ok')
  check.terminate()
  return out
})

group('hostile-extra', async (server) => {
  const out = {}
  // Thousands of joins on one connection do not grow past the channel limit.
  {
    const c = new RawWS(server, {})
    await c.connect()
    let replies = 0
    c.onMessage = n => { if (n.event === 'phx_reply') replies++ }
    for (let i = 0; i < 10000; i++) {
      const join = JSON.stringify({ topic: `realtime:spam${i}`, event: 'phx_join', payload: { config: {} }, ref: '1' })
      const frame = maskedFrame(1, join)
      if (!c.socket.write(frame)) await new Promise(r => c.socket.once('drain', r))
    }
    await waitFor(() => replies >= 1, 3000)
    await sleep(400)
    out.joins = { replies, connectionsAlive: !c.closed }
    const check = new RawWS(server, {})
    await check.connect()
    check.push('1', 'realtime:alive-after-joins', 'phx_join', { config: {} })
    await waitFor(() => check.messages.some(m => m.ref === '1'), 2000)
    out.joins.serverAlive = check.messages.some(m => m.payload?.status === 'ok')
    check.terminate(); c.terminate()
  }
  // A client that stops reading is dropped; a healthy client keeps receiving.
  {
    const stalled = new RawWS(server, {}), sender = new RawWS(server, {}), healthy = new RawWS(server, {})
    await stalled.connect(); await sender.connect(); await healthy.connect()
    stalled.push('1', 'realtime:flood', 'phx_join', { config: {} })
    sender.push('1', 'realtime:flood', 'phx_join', { config: { broadcast: { ack: false } } })
    healthy.push('1', 'realtime:flood', 'phx_join', { config: {} })
    await waitFor(() => stalled.messages.length >= 1 && sender.messages.length >= 1 && healthy.messages.length >= 1, 2000)
    stalled.socket.pause()
    const big = 'x'.repeat(400_000)
    for (let i = 0; i < 80; i++) {
      const frame = maskedFrame(1, Buffer.from(JSON.stringify({ topic: 'realtime:flood', event: 'broadcast', payload: { type: 'broadcast', event: 'flood', payload: { i, big } }, ref: String(10 + i) })))
      if (!sender.socket.write(frame)) await new Promise(r => sender.socket.once('drain', r))
    }
    await sleep(600)
    stalled.socket.resume()
    await waitFor(() => stalled.closed !== null, 2000)
    await sleep(300)
    let healthyBroadcast = healthy.messages.some(m => m.event === 'broadcast')
    const probe = new RawWS(server, {})
    await probe.connect()
    probe.push('1', 'realtime:probe', 'phx_join', { config: {} })
    await waitFor(() => probe.messages.some(m => m.ref === '1'), 2000)
    out.slowClient = { stalledClosed: stalled.closed !== null, healthyGotBroadcast: healthyBroadcast, serverAlive: probe.messages.some(m => m.payload?.status === 'ok') }
    probe.terminate(); stalled.terminate(); sender.terminate(); healthy.terminate()
  }
  // Huge declared length is rejected without allocating.
  {
    const h = Buffer.alloc(10); h[0] = 0x81; h[1] = 0xff; h.writeBigUInt64BE(0x7fffffffffffffffn, 2)
    const c = new RawWS(server, {})
    await c.connect()
    c.sendRaw(h)
    await waitFor(() => c.closed !== null, 2000)
    out.hugeHeader = c.closed ? { closed: true, code: c.closed.code } : { closed: false }
    c.terminate()
  }
  return out
}, { oursOnly: true })

group('wiring', async (server) => {
  const probe = (path, headers) => new Promise(resolve => {
    const s = net.connect(server.port, '127.0.0.1', () => {
      const h = [`GET ${path} HTTP/1.1`, 'Host: realtime-dev.localhost', 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', ...headers]
      s.write(h.join('\r\n') + '\r\n\r\n')
    })
    let buf = Buffer.alloc(0)
    const timer = setTimeout(() => { s.destroy(); resolve({ status: 'timeout' }) }, 4000)
    s.on('data', d => {
      buf = Buffer.concat([buf, d])
      const end = buf.indexOf('\r\n\r\n')
      if (end < 0) return
      clearTimeout(timer)
      const lines = buf.slice(0, end).toString('latin1').split('\r\n')
      const status = +(lines[0].split(' ')[1] || 0)
      const headers = {}
      for (const line of lines.slice(1)) { const i = line.indexOf(':'); if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim() }
      if (status === 101) { s.destroy(); resolve({ status, accept: headers['sec-websocket-accept'] }); return }
      const cl = +(headers['content-length'] || 0)
      const body = buf.slice(end + 4, end + 4 + cl).toString()
      s.destroy(); resolve({ status, body })
    })
    s.on('error', e => { clearTimeout(timer); resolve({ status: 'error ' + e.message }) })
  })
  return {
    aliasQuery: await probe(`/realtime/v1/websocket?apikey=${ANON_KEY}&vsn=1.0.0`, []),
    aliasHeader: await probe('/realtime/v1/websocket?vsn=1.0.0', ['apikey: ' + ANON_KEY]),
    aliasHeaderOnly: await probe('/realtime/v1/websocket', ['apikey: ' + ANON_KEY]),
    missing: await probe('/realtime/v1/websocket?vsn=1.0.0', []),
    socketHeader: await probe('/realtime/v1/socket/websocket?vsn=1.0.0', ['apikey: ' + ANON_KEY]),
  }
}, { oursOnly: true })

async function runGroup(name, server) {
  const timeout = name === 'handshake' ? 20000 : 20000
  return Promise.race([
    groups[name].fn(server),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`group ${name} timed out`)), timeout)),
  ])
}

// ---- main ------------------------------------------------------------------------------------
const names = Object.keys(groups).filter(n => (!ONLY || n === ONLY) && !groups[n].oursOnly)
let equal = 0, total = 0
for (const name of names) {
  let a, b
  try { a = await runGroup(name, OFFICIAL) } catch (e) { a = { error: e.message } }
  try { b = await runGroup(name, OURS) } catch (e) { b = { error: e.message } }
  const ca = canonical(a), cb = canonical(b)
  total++
  if (ca === cb) equal++
  else if (SHOW > 0) {
    console.log(`\nDIFF ${name}`)
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    let shown = 0
    for (const k of keys) {
      const ka = canonical(a[k]), kb = canonical(b[k])
      if (ka === kb) continue
      console.log(`  ${k}:\n    official ${JSON.stringify(a[k])}\n    bloodbase ${JSON.stringify(b[k])}`)
      if (++shown >= SHOW) break
    }
  }
}
console.log(`\ncompared ${equal}/${total} groups equal`)
const oursOnly = Object.keys(groups).filter(n => (!ONLY || n === ONLY) && groups[n].oursOnly)
for (const name of oursOnly) {
  try {
    const res = await runGroup(name, OURS)
    console.log(`\n[ours-only] ${name}: ${JSON.stringify(res, null, 1)}`)
  } catch (e) {
    console.log(`\n[ours-only] ${name}: ERROR ${e.message}`)
  }
}
process.exit(equal < total ? 1 : 0)
