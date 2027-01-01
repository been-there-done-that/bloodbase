// Realtime reference checks: channels, broadcasts, presence, postgres changes and client helpers.
import { WebSocketFactory } from './deps.mjs'
import { psql, REALTIME_DBS } from './db.mjs'

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function waitFor(cond, ms = 4000, step = 30) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await sleep(step)
  }
  return cond()
}
function method(m, fn, extra = {}) { return { method: m, kind: 'method', name: `${m} method`, ...extra, run: fn } }
function ex(m, name, fn, extra = {}) { return { method: m, kind: 'example', name, ...extra, run: fn } }
function topic(ctx, suffix = 'c') { return `zz-jsref-${ctx.tag.replace(/_/g, '-')}-${suffix}` }

function subscribeWait(ch) {
  return new Promise(resolve => {
    let done = false
    const timer = setTimeout(() => { if (!done) { done = true; resolve({ status: 'TIMEOUT', err: null }) } }, 5000)
    ch.subscribe((status, err) => {
      if (!done && (status === 'SUBSCRIBED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED')) {
        done = true
        clearTimeout(timer)
        resolve({ status, err: err ? { message: err.message || String(err), code: err.code } : null })
      }
    })
  })
}

function cleanMeta(list) {
  return (list || []).map(m => {
    const o = {}
    for (const k of Object.keys(m || {}).sort()) {
      if (k === 'presence_ref' || k === 'phx_ref' || k === 'phx_ref_prev') continue
      o[k] = m[k]
    }
    return o
  })
}

function cleanPresence(state) {
  const metas = []
  for (const k of Object.keys(state || {})) metas.push(...cleanMeta(state[k]))
  return metas.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

function cleanPg(ev) {
  const o = { eventType: ev.eventType, schema: ev.schema, table: ev.table }
  if (ev.new && Object.keys(ev.new).length) o.new = ev.new
  if (ev.old && Object.keys(ev.old).length) o.old = ev.old
  return o
}

async function presenceJoinLeave(ctx, kind) {
  const c = ctx.mk()
  const name = topic(ctx, kind)
  const seen = []
  const obs = c.channel(name)
  obs.on('presence', { event: kind }, p => seen.push(cleanMeta(kind === 'join' ? p.newPresences : p.leftPresences)))
  const st1 = await subscribeWait(obs)
  if (st1.status !== 'SUBSCRIBED') return { st1 }
  const c2 = ctx.mk()
  const tracker = c2.channel(name)
  const st2 = await subscribeWait(tracker)
  if (st2.status !== 'SUBSCRIBED') return { st1, st2 }
  const tr = await tracker.track({ online_at: '2027-01-01T00:00:00.000Z' })
  if (kind === 'join') {
    await waitFor(() => seen.length > 0, 2000)
    return { st1, st2, track: tr, seen }
  }
  await waitFor(() => seen.length > 0, 2000)
  seen.length = 0
  const un = await tracker.untrack()
  await waitFor(() => seen.length > 0, 2000)
  return { st1, st2, track: tr, untrack: un, seen }
}

async function pgChange(ctx, opts, actions) {
  const c = ctx.mk()
  const ch = c.channel(topic(ctx, opts.suffix || 'pg'))
  const events = []
  ch.on('postgres_changes', opts.filter, p => events.push(cleanPg(p)))
  const sub = await subscribeWait(ch)
  if (sub.status === 'SUBSCRIBED') {
    for (const sql of actions) {
      psql(REALTIME_DBS[ctx.side], sql)
    }
    await waitFor(() => events.length >= (opts.min || 1), 5000)
    if (opts.settle) await sleep(opts.settle)
  }
  return { status: sub.status, err: sub.err, events }
}

const PG = (extra, actions, min = 1, settle = 0) => ({ reset: 'rt', run: async (ctx) => pgChange(ctx, { suffix: ctx.tag.slice(-6), filter: extra, min, settle }, actions) })

export const checks = [
  method('channel', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'm'))
    return { topic: ch.topic, state: ch.state }
  }),
  method('connect', async (ctx) => {
    const c = ctx.mk()
    await c.realtime.connect()
    await waitFor(() => c.realtime.isConnected(), 3000)
    return { connected: c.realtime.isConnected(), state: c.realtime.connectionState() }
  }),
  method('connectionState', async (ctx) => {
    const c = ctx.mk()
    const before = c.realtime.connectionState()
    const ch = c.channel(topic(ctx, 'm'))
    const sub = await subscribeWait(ch)
    return { before, sub: sub.status, after: c.realtime.connectionState() }
  }),
  method('disconnect', async (ctx) => {
    const c = ctx.mk()
    await c.realtime.connect()
    await waitFor(() => c.realtime.isConnected(), 3000)
    await c.realtime.disconnect()
    await waitFor(() => !c.realtime.isConnected(), 3000)
    return { state: c.realtime.connectionState(), connected: c.realtime.isConnected() }
  }),
  method('endpointURL', async (ctx) => ({ url: ctx.mk().realtime.endpointURL() })),
  method('getChannels', async (ctx) => {
    const c = ctx.mk()
    c.channel(topic(ctx, 'a'))
    c.channel(topic(ctx, 'b'))
    const out = c.realtime.getChannels().map(ch => ({ topic: ch.topic, state: ch.state })).sort((a, b) => a.topic.localeCompare(b.topic))
    return out
  }),
  method('getWebSocketConstructor', async () => {
    const WS = WebSocketFactory.getWebSocketConstructor()
    return { constructor: typeof WS, supported: WebSocketFactory.isWebSocketSupported() }
  }),
  method('hasLogger', async (ctx) => ({ custom: ctx.mk().realtime.hasLogger(), withLogger: ctx.mk('anon', { realtime: { logger: () => {} } }).realtime.hasLogger() })),
  method('httpSend', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'm'))
    return ch.httpSend('method-event', { a: 1 })
  }),
  method('isConnected', async (ctx) => {
    const c = ctx.mk()
    const before = c.realtime.isConnected()
    await c.realtime.connect()
    await waitFor(() => c.realtime.isConnected(), 3000)
    return { before, after: c.realtime.isConnected() }
  }),
  method('isConnecting', async (ctx) => {
    const c = ctx.mk()
    const before = c.realtime.isConnecting()
    await c.realtime.connect()
    await waitFor(() => c.realtime.isConnected(), 3000)
    return { before, after: c.realtime.isConnecting() }
  }),
  method('isDisconnecting', async (ctx) => {
    const c = ctx.mk()
    const before = c.realtime.isDisconnecting()
    await c.realtime.connect()
    await waitFor(() => c.realtime.isConnected(), 3000)
    return { before, after: c.realtime.isDisconnecting() }
  }),
  method('isWebSocketSupported', async () => ({ supported: WebSocketFactory.isWebSocketSupported() })),
  method('log', async (ctx) => {
    const logged = []
    const c = ctx.mk('anon', { realtime: { logger: (kind, msg) => logged.push([kind, msg]) } })
    c.realtime.log('debug', 'zz-jsref-message')
    return logged
  }),
  method('on', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'm'), { config: { broadcast: { self: true } } })
    const got = []
    const ret = ch.on('broadcast', { event: 'method-ping' }, p => got.push(p))
    const sub = await subscribeWait(ch)
    await ch.send({ type: 'broadcast', event: 'method-ping', payload: { n: 1 } })
    await waitFor(() => got.length > 0, 2000)
    return { chained: ret === ch, sub: sub.status, got }
  }),
  method('onHeartbeat', async (ctx) => {
    const c = ctx.mk()
    c.realtime.onHeartbeat(() => {})
    return 'registered'
  }),
  method('presenceState', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'm'))
    const sub = await subscribeWait(ch)
    await ch.track({ online_at: '2027-01-01T00:00:00.000Z' })
    await waitFor(() => cleanPresence(ch.presenceState()).length > 0, 2000)
    return { sub: sub.status, state: cleanPresence(ch.presenceState()) }
  }),
  method('push', async (ctx) => {
    const c = ctx.mk()
    c.realtime.push({ topic: 'realtime:zz-jsref-queued', event: 'phx_join', payload: { config: {} }, ref: '1' })
    await c.realtime.disconnect()
    return 'queued'
  }),
  method('removeAllChannels', async (ctx) => {
    const c = ctx.mk()
    await subscribeWait(c.channel(topic(ctx, 'a')))
    await subscribeWait(c.channel(topic(ctx, 'b')))
    const before = c.realtime.getChannels().length
    await c.removeAllChannels()
    return { before, after: c.realtime.getChannels().length }
  }),
  method('removeChannel', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'm'))
    await subscribeWait(ch)
    const ret = await c.removeChannel(ch)
    return { ret, channels: c.realtime.getChannels().length, state: ch.state }
  }),
  method('send', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'm'), { config: { broadcast: { self: true } } })
    const got = []
    ch.on('broadcast', { event: 'method-send' }, p => got.push(p))
    const sub = await subscribeWait(ch)
    const sent = await ch.send({ type: 'broadcast', event: 'method-send', payload: { v: 2 } })
    await waitFor(() => got.length > 0, 2000)
    return { sub: sub.status, sent, got }
  }),
  method('sendHeartbeat', async (ctx) => {
    const c = ctx.mk()
    await c.realtime.connect()
    await waitFor(() => c.realtime.isConnected(), 3000)
    const r = await c.realtime.sendHeartbeat()
    return { result: r === undefined ? 'void' : r, connected: c.realtime.isConnected() }
  }),
  method('setAuth', async (ctx) => {
    const c = ctx.mk()
    const a = await c.realtime.setAuth('my-custom-jwt')
    const b = await c.realtime.setAuth()
    return { first: a === undefined ? 'void' : a, second: b === undefined ? 'void' : b }
  }),
  method('subscribe', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'm'))
    const events = []
    const p = new Promise(resolve => {
      ch.subscribe((s, e) => { events.push(s); if (s === 'SUBSCRIBED' || s === 'CHANNEL_ERROR' || s === 'TIMED_OUT') resolve(s) })
    })
    const status = await Promise.race([p, sleep(4000).then(() => 'TIMEOUT')])
    return { status, events }
  }),
  method('teardown', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'm'))
    await subscribeWait(ch)
    const r = await ch.teardown()
    return { result: r === undefined ? 'void' : r, state: ch.state, closed: ch.isClosed }
  }),
  method('track', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'm'))
    const sub = await subscribeWait(ch)
    const tr = await ch.track({ online_at: '2027-01-01T00:00:00.000Z' })
    await waitFor(() => cleanPresence(ch.presenceState()).length > 0, 2000)
    return { sub: sub.status, track: tr, state: cleanPresence(ch.presenceState()) }
  }),
  method('unsubscribe', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'm'))
    await subscribeWait(ch)
    const r = await ch.unsubscribe()
    return { result: r === undefined ? 'void' : r, state: ch.state }
  }),
  method('untrack', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'm'))
    const sub = await subscribeWait(ch)
    await ch.track({ online_at: '2027-01-01T00:00:00.000Z' })
    await waitFor(() => cleanPresence(ch.presenceState()).length > 0, 2000)
    const un = await ch.untrack()
    await waitFor(() => cleanPresence(ch.presenceState()).length === 0, 2000)
    return { sub: sub.status, untrack: un, state: cleanPresence(ch.presenceState()) }
  }),
  method('updateJoinPayload', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'm'))
    const r = ch.updateJoinPayload({ zz_jsref: true })
    const sub = await subscribeWait(ch)
    return { result: r === undefined ? 'void' : r, sub: sub.status }
  }),

  ex('getWebSocketConstructor', 'Example with error handling', async () => {
    try {
      const WS = WebSocketFactory.getWebSocketConstructor()
      const socket = new WS('ws://127.0.0.1:1/socket')
      socket.on?.('error', () => {})
      try { socket.close?.() } catch {}
      return { got: typeof WS, supported: WebSocketFactory.isWebSocketSupported() }
    } catch (error) { return { error: error.message } }
  }),
  ex('isWebSocketSupported', 'Example in a Node.js script', async () => ({
    supported: WebSocketFactory.isWebSocketSupported(),
    exitCode: WebSocketFactory.isWebSocketSupported() ? 0 : 1,
  })),
  ex('on', 'Listen to broadcast messages', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'e1'), { config: { broadcast: { self: true } } })
    const got = []
    ch.on('broadcast', { event: 'cursor-pos' }, p => got.push(p))
    const sub = await subscribeWait(ch)
    if (sub.status === 'SUBSCRIBED') {
      await ch.send({ type: 'broadcast', event: 'cursor-pos', payload: { x: 0.25, y: 0.75 } })
      await waitFor(() => got.length > 0, 2000)
    }
    return { sub: sub.status, got }
  }),
  ex('on', 'Listen to presence sync', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'e2'))
    const seen = []
    ch.on('presence', { event: 'sync' }, () => seen.push(cleanPresence(ch.presenceState())))
    const sub = await subscribeWait(ch)
    if (sub.status === 'SUBSCRIBED') {
      await ch.track({ online_at: '2027-01-01T00:00:00.000Z' })
      await waitFor(() => seen.some(s => s.length > 0), 2000)
    }
    const nonEmpty = seen.filter(s => s.length > 0)
    return { sub: sub.status, states: nonEmpty }
  }),
  ex('on', 'Listen to presence join', async (ctx) => presenceJoinLeave(ctx, 'join')),
  ex('on', 'Listen to presence leave', async (ctx) => presenceJoinLeave(ctx, 'leave')),
  ex('on', 'Listen to all database changes', PG({ event: '*', schema: '*' }, ["insert into public.zz_jsref_rt_countries (id, name) values (4, 'Delta')"])),
  ex('on', 'Listen to a specific table', PG({ event: '*', schema: 'public', table: 'zz_jsref_rt_countries' }, ["update public.zz_jsref_rt_countries set name = 'Beta2' where id = 2"])),
  ex('on', 'Listen to inserts', PG({ event: 'INSERT', schema: 'public', table: 'zz_jsref_rt_countries' }, ["insert into public.zz_jsref_rt_countries (id, name) values (4, 'Delta')"])),
  ex('on', 'Listen to updates', PG({ event: 'UPDATE', schema: 'public', table: 'zz_jsref_rt_countries' }, ["update public.zz_jsref_rt_countries set name = 'Beta2' where id = 2"])),
  ex('on', 'Listen to deletes', PG({ event: 'DELETE', schema: 'public', table: 'zz_jsref_rt_countries' }, ["delete from public.zz_jsref_rt_countries where id = 3"])),
  ex('on', 'Listen to multiple events', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'e7'))
    const got = []
    const handleRecordInserted = p => got.push(cleanPg(p))
    const handleRecordDeleted = p => got.push(cleanPg(p))
    ch.on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'zz_jsref_rt_countries' }, handleRecordInserted)
    ch.on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'zz_jsref_rt_countries' }, handleRecordDeleted)
    const sub = await subscribeWait(ch)
    if (sub.status === 'SUBSCRIBED') {
      psql(REALTIME_DBS[ctx.side], "insert into public.zz_jsref_rt_countries (id, name) values (4, 'Delta')")
      psql(REALTIME_DBS[ctx.side], "delete from public.zz_jsref_rt_countries where id = 3")
      await waitFor(() => got.length >= 2, 5000)
    }
    return { status: sub.status, events: got }
  }),
  ex('on', 'Listen to row level changes', PG({ event: 'UPDATE', schema: 'public', table: 'zz_jsref_rt_countries', filter: 'id=eq.200' },
    ["update public.zz_jsref_rt_countries set name = 'Other' where id = 2", "update public.zz_jsref_rt_countries set name = 'Filtered' where id = 200"], 1, 600)),
  ex('send', 'Send a message via websocket', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'e8'), { config: { broadcast: { self: true } } })
    const got = []
    ch.on('broadcast', { event: 'cursor-pos' }, p => got.push(p))
    let sent = null
    const sub = await new Promise(resolve => {
      const timer = setTimeout(() => resolve({ status: 'TIMEOUT' }), 5000)
      ch.subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
          sent = await ch.send({ type: 'broadcast', event: 'cursor-pos', payload: { x: 0.5, y: 0.5 } })
          clearTimeout(timer)
          resolve({ status })
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') { clearTimeout(timer); resolve({ status }) }
      })
    })
    await waitFor(() => got.length > 0, 2000)
    return { sub: sub.status, sent, got }
  }),
  ex('send', 'Send a message via REST', async (ctx) => {
    const c = ctx.mk()
    const name = topic(ctx, 'e9')
    const receiver = c.channel(name)
    const got = []
    receiver.on('broadcast', { event: 'cursor-pos' }, p => got.push(p))
    const sub = await subscribeWait(receiver)
    const ch = c.channel(name)
    try {
      const r = await ch.httpSend('cursor-pos', { x: 0.5, y: 0.5 })
      await waitFor(() => got.length > 0, 2500)
      return { ok: true, sub: sub.status, r, got }
    } catch (e) {
      return { ok: false, sub: sub.status, error: { message: e.message, name: e.name } }
    } finally {
      await c.removeChannel(ch)
    }
  }),
  ex('setAuth', 'Example 1', async (ctx) => {
    const c = ctx.mk()
    const a = await c.realtime.setAuth('my-custom-jwt')
    const b = await c.realtime.setAuth()
    return { first: a === undefined ? 'void' : a, second: b === undefined ? 'void' : b }
  }),
  ex('subscribe', 'Handling errors', async (ctx) => {
    const c = ctx.mk()
    const ch = c.channel(topic(ctx, 'e10'))
    const events = []
    const status = await new Promise(resolve => {
      const timer = setTimeout(() => resolve('TIMEOUT'), 5000)
      ch.subscribe((s, e) => {
        events.push({ s, err: e ? { message: e.message || String(e), code: e.code } : null })
        if (s === 'SUBSCRIBED' || s === 'CHANNEL_ERROR' || s === 'TIMED_OUT') { clearTimeout(timer); resolve(s) }
      })
    })
    return { status, events }
  }),
]
