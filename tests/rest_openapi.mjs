// Compares GET / OpenAPI documents as parsed JSON (key order is not part of JSON semantics).
// Usage: node tests/rest_openapi.mjs --port 8161 --config base [--show N]
import { request } from 'node:http'

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1] }
const port = +arg('port', 8140)
const config = arg('config', 'base')
const show = +arg('show', 3)
const author = 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoicG9zdGdyZXN0X3Rlc3RfYXV0aG9yIn0.Xod-F15qsGL0WhdOCr2j3DdKuTw9QJERVgoFD3vGaWA'

const allCases = [
  { name: 'base anon', config: 'base', official: 8121, headers: {} },
  { name: 'base author', config: 'base', official: 8121, headers: { Authorization: author } },
  { name: 'ignore-privileges', config: 'openapi', official: 8129, headers: {} },
  { name: 'schemas v1', config: 'schemas', official: 8125, headers: { 'Accept-Profile': 'v1' } },
  { name: 'schemas v2', config: 'schemas', official: 8125, headers: { 'Accept-Profile': 'v2' } }
]
const cases = allCases.filter(c => config === 'all' || c.config === config)

const get = (p, c, path) => new Promise(done => {
  const headers = Object.assign({ Accept: 'application/openapi+json' }, c.headers)
  const r = request({ host: '127.0.0.1', port: p, path, method: 'GET', headers, timeout: 15000 }, res => {
    const parts = []
    res.on('data', d => parts.push(d)).on('end', () => {
      try { done({ status: res.statusCode, json: JSON.parse(Buffer.concat(parts).toString('utf8')) }) }
      catch (e) { done({ status: res.statusCode, error: e.message }) }
    })
  })
  r.on('timeout', () => r.destroy(new Error('timeout'))).on('error', e => done({ status: 'error', error: e.message }))
  r.end()
})

const diff = (a, b, path = '$') => {
  if (JSON.stringify(a) === JSON.stringify(b)) return []
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return [`${path}: official=${JSON.stringify(a)} ours=${JSON.stringify(b)}`]
  let out = []
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!(k in a)) out.push(`${path}.${k}: missing in official`)
    else if (!(k in b)) out.push(`${path}.${k}: missing in ours`)
    else out = out.concat(diff(a[k], b[k], `${path}.${k}`))
  }
  return out
}

let pass = 0, shown = 0
for (const c of cases) {
  const a = await get(c.official, c, '/'), b = await get(port, c, '/rest/v1/')
  const d = (a.error || b.error) ? [`status official=${a.status} ours=${b.status} error=${a.error || b.error}`] : diff(a.json, b.json)
  if (d.length === 0) { pass++; console.log(`ok   ${c.name}`) }
  else {
    console.log(`FAIL ${c.name} (${d.length} differences)`)
    if (shown < show) { shown++; for (const line of d.slice(0, 10)) console.log('  ' + line.slice(0, 300)) }
  }
}
console.log(`${config} openapi parsed-JSON ${pass}/${cases.length}`)
