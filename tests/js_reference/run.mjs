// Entry point: node tests/js_reference/run.mjs [--area name] [--filter text] [--show] [--json out]
import { startOfficialProxy, startOursProxy } from './proxy.mjs'
import { setupDb, cleanupDb, cleanupAuth, cleanupStorage, cleanupRealtime, setupRealtime } from './db.mjs'
import { compareAll, summarize } from './harness.mjs'
import { writeFileSync } from 'node:fs'

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : (process.argv[i + 1] || true) }
const area = arg('area', '')
const filter = arg('filter', '')
const show = process.argv.includes('--show')
const oursRest = process.env.BLOODBASE_REST_URL || 'http://127.0.0.1:8191'
const oursServices = process.env.BLOODBASE_SERVICES_URL || 'http://127.0.0.1:8192'
const keep = process.argv.includes('--keep')
const setup = !process.argv.includes('--no-setup')

const MODULES = [
  ['database', './database.mjs'], ['filters', './filters.mjs'], ['modifiers', './modifiers.mjs'],
  ['auth', './auth.mjs'], ['auth_admin', './auth_admin.mjs'], ['mfa', './mfa.mjs'],
  ['storage', './storage.mjs'], ['realtime', './realtime.mjs'], ['functions', './functions.mjs'],
]

const areas = area ? MODULES.filter(([n]) => n === area) : MODULES
let checks = []
for (const [name, file] of areas) {
  const m = await import(file)
  for (const c of m.checks) checks.push({ ...c, area: name })
}

if (setup) { setupDb(); cleanupAuth(); cleanupStorage(); cleanupRealtime(); setupRealtime(); await new Promise(r => setTimeout(r, 400)) }
const proxy = await startOfficialProxy()
const oursProxy = await startOursProxy(Number(new URL(oursRest).port), Number(new URL(oursServices).port))
let exitCode = 0
try {
  console.log(`supabase-js ${(await import('./deps.mjs')).pkgVersion}; official ${proxy.url}; ours ${oursProxy.url}; ${checks.length} checks`)
  const rows = await compareAll(checks, proxy.url, oursProxy.url, { filter, verbose: show })
  const sum = summarize(rows)
  console.log('\narea          methods examples equal different not-comparable')
  for (const [n, a] of Object.entries(sum.areas)) {
    console.log(`${n.padEnd(13)} ${String(a.methods.size).padStart(7)} ${String(a.examples).padStart(8)} ${String(a.equal).padStart(5)} ${String(a.different).padStart(9)} ${String(a.nc).padStart(14)}`)
  }
  console.log('\nfinal table:')
  console.log(`methods ${sum.methods}`)
  console.log(`examples ${sum.examples}`)
  console.log(`equal ${sum.equal}`)
  console.log(`different ${sum.different}`)
  console.log(`not comparable ${sum.nc}`)
  console.log(`\nmethods        examples equal different not-comparable`)
  console.log(`${String(sum.methods).padStart(7)} ${String(sum.examples).padStart(15)} ${String(sum.equal).padStart(5)} ${String(sum.different).padStart(9)} ${String(sum.nc).padStart(14)}`)
  const diffs = rows.filter(r => r.outcome === 'different')
  if (diffs.length) {
    console.log('\ndifferent checks:')
    for (const d of diffs) console.log(`  [${d.area}] ${d.method} / ${d.kind}: ${d.name}`)
  }
  const out = arg('json', '')
  if (out) writeFileSync(out, JSON.stringify({ summary: { ...sum, areas: Object.fromEntries(Object.entries(sum.areas).map(([k, v]) => [k, { ...v, methods: v.methods.size }])) }, rows }, null, 1))
  if (sum.different > 0) exitCode = 1
} finally {
  await proxy.close()
  await oursProxy.close()
  if (setup && !keep) { cleanupDb(); cleanupAuth(); cleanupStorage(); cleanupRealtime() }
}
process.exit(exitCode)
