// Runs each check against the official proxy and our server, normalizes and compares them.
import { createClient, WebSocket } from './deps.mjs'
import { normalize, normalizeResult, eq } from './normalize.mjs'
import { resetData, resetRealtime } from './db.mjs'
import { createHash } from 'node:crypto'

export const ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjQxMDI0NDQ4MDB9.zsvbgjCvppxRZ28PhMPOiSUqXB40umlOfinFuYMcxEc'
export const SERVICE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.G3qXKTgldC9g7Uk6qu-EEtLT_Tf_Jz3FcEy-LaGCxu0'
export const KEY = { anon: ANON_KEY, service: SERVICE_KEY }
export const RUN_ID = 'zz_jsref_' + Date.now().toString(36)
function tagOf(check) {
  const h = createHash('sha1').update(`${check.method}|${check.kind}|${check.name}`).digest('hex').slice(0, 8)
  return `${RUN_ID}_${h}`
}

export function makeContext(baseUrl, opts = {}) {
  const statuses = []
  const requests = []
  const fetchCapture = async (input, init) => {
    const res = await fetch(input, init)
    statuses.push(res.status)
    requests.push({ url: typeof input === 'string' ? input : input?.url, method: init?.method || input?.method || 'GET' })
    return res
  }
  const clients = []
  const mk = (which = 'anon', extra = {}) => {
    const key = KEY[which]
    const c = createClient(baseUrl, key, {
      db: { schema: 'test', ...(extra.db || {}) },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, ...(extra.auth || {}) },
      global: { fetch: fetchCapture, ...(extra.global || {}) },
      realtime: { transport: WebSocket, params: { eventsPerSecond: 20 }, ...(extra.realtime || {}) },
      ...Object.fromEntries(Object.entries(extra).filter(([k]) => !['auth', 'global', 'realtime', 'db'].includes(k))),
    })
    clients.push(c)
    return c
  }
  return { baseUrl, statuses, requests, mk, anon: () => mk('anon'), service: () => mk('service'), opts, close: async () => {
    for (const c of clients) {
      try { await c.removeAllChannels() } catch {}
      try { await c.realtime.disconnect() } catch {}
    }
  } }
}

export async function runSide(check, side, baseUrl) {
  if (check.reset === 'db') resetData()
  if (check.reset === 'rt') resetRealtime()
  const ctx = makeContext(baseUrl, check.opts || {})
  ctx.side = side
  ctx.tag = tagOf(check)
  let result, thrown = null
  try {
    result = await check.run(ctx)
  } catch (e) {
    thrown = { name: e?.name || 'Error', message: e?.message || String(e), code: e?.code, details: e?.details, hint: e?.hint }
  }
  await ctx.close()
  const r = thrown ? { thrown } : normalizeResult(result)
  return { statuses: ctx.statuses, result: r }
}

export async function compareAll(checks, officialUrl, oursUrl, { filter = '', verbose = false } = {}) {
  const rows = []
  for (const check of checks) {
    if (filter && !`${check.method} ${check.name}`.toLowerCase().includes(filter.toLowerCase())) continue
    const a = await runSide(check, 'official', officialUrl)
    const b = await runSide(check, 'ours', oursUrl)
    let outcome
    const ncReason = typeof check.nc === 'function' ? check.nc(a, b) : check.nc
    if (ncReason) outcome = 'not comparable'
    else if (eq(a, b)) outcome = 'equal'
    else outcome = 'different'
    rows.push({ method: check.method, kind: check.kind, name: check.name, area: check.area, outcome, official: a, ours: b, nc: ncReason || null })
    if (verbose && outcome === 'different') {
      console.log(`\nDIFF [${check.method}] ${check.name}`)
      console.log('  official:', JSON.stringify(a).slice(0, 700))
      console.log('  ours    :', JSON.stringify(b).slice(0, 700))
    }
  }
  return rows
}

export function summarize(rows) {
  const areas = {}
  let equal = 0, different = 0, nc = 0
  for (const r of rows) {
    const area = r.area || 'all'
    areas[area] ??= { methods: new Set(), examples: 0, equal: 0, different: 0, nc: 0 }
    areas[area].methods.add(r.method)
    if (r.kind === 'example') areas[area].examples++
    if (r.outcome === 'equal') { areas[area].equal++; equal++ }
    else if (r.outcome === 'different') { areas[area].different++; different++ }
    else { areas[area].nc++; nc++ }
  }
  const methods = new Set(rows.map(r => `${r.area}:${r.method}`)).size
  const examples = rows.filter(r => r.kind === 'example').length
  return { methods, examples, total: rows.length, equal, different, nc, areas }
}
