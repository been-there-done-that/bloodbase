// Sends every recorded REST request to the official PostgREST and to Bloodbase and compares
// status, headers and body. Needs tools/stack.sh up and a running Bloodbase for the config.
//   node tools/oracle.mjs --config base --port 8140 [--spec QuerySpec] [--show 5] [--methods GET,HEAD] [--min 100]
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1] }
const ports = { base: 8121, aggregates: 8122, plan: 8123, limited: 8124, schemas: 8125, paths: 8126, unicode: 8127, root: 8128, openapi: 8129, noopenapi: 8130 }
const config = arg('config', 'base'), port = +arg('port', 8140), only = arg('spec'), show = +arg('show', 0), min = +arg('min', 0)
const methods = arg('methods')?.split(',')
const file = process.env.ORACLE_CASES ?? new URL('../testdata/rest/postgrest_specs.json', import.meta.url)
const cases = JSON.parse(readFileSync(file, 'utf8')).filter(c => c.config === config && (!only || c.spec === only) && (!methods || methods.includes(c.method)))
const ignored = new Set(['date', 'server', 'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'server-timing'])
// The API document: names in a JSON object have no order, and the official one follows the order of
// its internal hash tables. Everything else in it has to be equal. Other answers: byte for byte.
const sorted = v => Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v
const comparable = (type, text) => {
  if (!(type ?? '').startsWith('application/openapi+json')) return text
  try { return JSON.stringify(sorted(JSON.parse(text))) } catch { return text }
}
const send = (port, prefix, c) => new Promise(done => {
  const headers = {}
  for (const [k, v] of c.headers) headers[k] = headers[k] ? headers[k] + ', ' + v : v
  const body = c.body ? Buffer.from(typeof c.body === 'string' ? c.body : JSON.stringify(c.body)) : null
  if (body) headers['Content-Length'] = body.length
  const path = prefix + c.path.replace(/[^\x21-\x7e]/g, encodeURIComponent)
  let r
  try {
    r = request({ host: '127.0.0.1', port, method: c.method, path, headers, timeout: 5000 }, res => {
      const parts = []
      res.on('data', d => parts.push(d)).on('end', () => {
        const h = Object.entries(res.headers).filter(([k]) => !ignored.has(k) && !k.startsWith('access-control-') && k !== 'vary').map(([k, v]) => `${k}: ${v}`.replaceAll(prefix || '\0', '')).sort()
        done({ status: res.statusCode, headers: h, body: comparable(res.headers['content-type'], Buffer.concat(parts).toString('latin1')) })
      })
    })
  } catch (e) { return done({ status: 'invalid ' + e.code, headers: [], body: '' }) }
  r.on('timeout', () => r.destroy(new Error('timeout'))).on('error', e => done({ status: 'error ' + e.message, headers: [], body: '' }))
  if (body) r.write(body)
  r.end()
})
const tally = {}
let shown = 0, dead = 0
for (const c of cases) {
  const a = await send(ports[config], '', c), b = await send(port, '/rest/v1', c)
  const t = tally[c.spec] ??= [0, 0]
  t[1]++
  if (typeof b.status === 'string') dead++
  if (JSON.stringify(a) === JSON.stringify(b)) t[0]++
  else if (shown < show) {
    shown++
    const cut = x => `${x.status}\n    ${x.headers.join('\n    ')}\n    ${x.body.slice(0, 400)}`
    console.log(`\n${c.spec}: ${c.name}\n  ${c.method} ${c.path} ${JSON.stringify(c.headers)} ${String(typeof c.body === 'string' ? c.body : JSON.stringify(c.body)).slice(0, 200)}\n  official ${cut(a)}\n  bloodbase ${cut(b)}`)
  }
}
let eq = 0, n = 0
for (const [k, [e, t]] of Object.entries(tally).sort()) { console.log(`${k.padEnd(32)} ${e}/${t}`); eq += e; n += t }
console.log(`${config} total ${eq}/${n}${dead ? `, ${dead} without an answer` : ''}`)
process.exit(eq < min ? 1 : 0)
