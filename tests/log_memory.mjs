// Keeps 400,000 requests flowing through the default request log and checks that anonymous
// memory stops growing. Starts its own server on the logmem_w database; use ports 8650-8659.
//   node tests/log_memory.mjs <program>
// Optional: PORT=8650 (default), BLOODBASE_WORKERS if the server should use another width.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'

const BIN = process.argv[2]
const PORT = Number(process.env.PORT ?? 8650)
if (!BIN) { console.error('usage: node tests/log_memory.mjs <program>'); process.exit(2) }
if (PORT < 8650 || PORT > 8659) { console.error('PORT must be 8650..8659'); process.exit(2) }
const BASE = `http://127.0.0.1:${PORT}`
const TOTAL = 400_000
const PORTS = 8
const env = {
  ...process.env,
  BLOODBASE_PORT: String(PORT),
  BLOODBASE_SUPERVISE: 'false',
  BLOODBASE_SETUP: 'false',
  BLOODBASE_REQUIRE_APIKEY: 'false',
  POSTGRES_DB: 'logmem_w',
  PGRST_DB_PRE_REQUEST: '',
  PGRST_DB_ANON_ROLE: 'anon',
  PGRST_DB_EXTRA_SEARCH_PATH: '',
}
for (const l of fs.readFileSync(new URL('../tools/dev.env', import.meta.url), 'utf8').split('\n')) {
  const m = l.match(/^(?:export )?([A-Z_0-9]+)=(.*)$/)
  if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2')
}
// The default log is part of the measurement: never set LOGS_KEEP or LOGS_MAX_BYTES here.
delete env.LOGS_KEEP
delete env.LOGS_MAX_BYTES

let srv
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const rssAnon = () => {
  try {
    const st = fs.readFileSync(`/proc/${srv.pid}/status`, 'utf8')
    return Number(st.match(/^RssAnon:\s+(\d+) kB$/m)?.[1] ?? 0)
  } catch { return 0 }
}
const cleanup = () => {
  try { if (srv && srv.exitCode === null) srv.kill('SIGTERM') } catch {}
}
process.on('exit', cleanup)

const timeout = setTimeout(() => {
  console.log('FAIL no end within 60 s')
  cleanup()
  process.exit(1)
}, 58_000)
timeout.unref()

const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
const paths = ['/health', '/health/check', '/nope/a', '/api/unknown/route']
// One parameter with a long name keeps the sanitised query as long as the sent one: a long
// value alone is cut to 180 bytes by the sanitiser.
const queries = Array.from({ length: 64 }, (_, k) => {
  const len = 5 + Math.round((k * 1495) / 63)
  return 'q'.repeat(len - 2) + '=1'
})
const request = (agent, i) => new Promise((resolve, reject) => {
  const method = methods[i % methods.length]
  const path = paths[(i >> 2) % paths.length] + '?' + queries[i % queries.length]
  const req = http.request(BASE + path, { method, headers: { connection: 'keep-alive' }, agent }, (res) => {
    res.on('data', () => {})
    res.on('end', () => resolve(res.statusCode))
    res.on('error', reject)
  })
  req.on('error', reject)
  req.end()
})

try {
  if (await fetch(BASE + '/health').then((r) => r.ok, () => false)) {
    console.log('port in use')
    process.exit(2)
  }
  srv = spawn(BIN, [], { env, stdio: 'ignore' })
  let up = false
  for (let i = 0; i < 100; i++) {
    if (await fetch(BASE + '/health').then((r) => r.ok, () => false)) { up = true; break }
    if (srv.exitCode !== null) throw new Error(`server exited ${srv.exitCode}`)
    await wait(100)
  }
  if (!up) throw new Error('server does not start')
  await wait(200)

  let done = 0
  const marks = new Map()
  const milestones = [100_000, 200_000, 300_000, 400_000]
  const t0 = performance.now()
  const agents = Array.from({ length: PORTS }, () => new http.Agent({ keepAlive: true, maxSockets: 1 }))
  const per = TOTAL / PORTS
  await Promise.all(agents.map(async (agent, worker) => {
    const start = worker * per
    for (let i = 0; i < per; i++) {
      await request(agent, start + i)
      done++
      if (milestones.includes(done)) {
        marks.set(done, rssAnon())
        console.log(`${String(done).padStart(7)} requests  RssAnon ${(marks.get(done) / 1024).toFixed(1)} MB  ${((performance.now() - t0) / 1000).toFixed(1)} s`)
      }
    }
  }))
  for (const a of agents) a.destroy()
  if (done !== TOTAL) throw new Error(`sent ${done} requests`)
  const grow = marks.get(400_000) - marks.get(200_000)
  console.log(`RssAnon growth 200k..400k: ${grow >= 0 ? '+' : ''}${(grow / 1024).toFixed(2)} MB (limit 0.25 MB)`)
  const ok = grow <= 256
  console.log(ok ? 'log memory check passed' : 'log memory check FAILED')
  clearTimeout(timeout)
  const pid = srv.pid
  srv.kill('SIGTERM')
  for (let i = 0; i < 30 && srv.exitCode === null; i++) await wait(100)
  try { process.kill(pid, 'SIGKILL') } catch {}
  srv = null
  process.exit(ok ? 0 : 1)
} catch (e) {
  console.log('FAIL', e.message)
  clearTimeout(timeout)
  cleanup()
  process.exit(1)
}
