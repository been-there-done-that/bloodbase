// Resident memory of the storage service over 1 MiB uploads and downloads on one keep-alive
// connection. Starts its own server, database storage_b, folder under /dev/shm.
//   BIN=<binary> [PORT=8250] node tests/storage_rss.mjs
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'

const BIN = process.env.BIN
const PORT = Number(process.env.PORT ?? 8250)
if (!BIN) { console.error('set BIN to the server binary'); process.exit(2) }
const BASE = `http://127.0.0.1:${PORT}`
const B = `${BASE}/storage/v1`
const S = fs.readFileSync(new URL('storage_memory.mjs', import.meta.url), 'utf8').match(/eyJ[\w-]+\.[\w-]+\.[\w-]+/)[0]
const AUTH = { authorization: 'Bearer ' + S, apikey: S }
const SIZE = 1024 * 1024
const BODY = Buffer.alloc(SIZE, 0x61)
const DIR = fs.mkdtempSync('/dev/shm/bloodbase-rss-')
const env = { ...process.env, POSTGRES_DB: 'storage_b', PGRST_DB_PRE_REQUEST: '', PGRST_DB_ANON_ROLE: 'anon', BLOODBASE_STORAGE_DIR: DIR, BLOODBASE_PORT: String(PORT), BLOODBASE_SUPERVISE: 'false' }
for (const l of fs.readFileSync(new URL('../tools/dev.env', import.meta.url), 'utf8').split('\n')) {
  const m = l.match(/^(?:export )?([A-Z_0-9]+)=(.*)$/)
  if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2')
}

let srv
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const mem = () => {
  try {
    const st = fs.readFileSync(`/proc/${srv.pid}/status`, 'utf8')
    const kb = (k) => Number(st.match(new RegExp(`^${k}:\\s+(\\d+) kB$`, 'm'))?.[1] ?? 0)
    return { rss: kb('VmRSS'), anon: kb('RssAnon'), hwm: kb('VmHWM') }
  } catch { return { rss: 0, anon: 0, hwm: 0 } }
}
const show = (label, t0 = 0, n = 0, what = '') => {
  const m = mem()
  const rate = t0 ? ` ${what} ${(n / ((performance.now() - t0) / 1000)).toFixed(0)}/s` : ''
  console.log(`${label.padEnd(18)} VmRSS ${(m.rss / 1024).toFixed(1)} MB  RssAnon ${(m.anon / 1024).toFixed(1)} MB  VmHWM ${(m.hwm / 1024).toFixed(1)} MB${rate}`)
}
const req = (agent, method, path, body) => new Promise((resolve, reject) => {
  const headers = { ...AUTH }
  if (body !== undefined) { headers['content-type'] = 'application/octet-stream'; headers['content-length'] = String(body.length) }
  const r = http.request(BASE + path, { method, headers, agent, timeout: 30000 }, (res) => {
    const chunks = []
    res.on('data', (c) => chunks.push(c))
    res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
  })
  r.on('error', reject)
  r.on('timeout', () => r.destroy(new Error('timeout')))
  r.end(body)
})
const start = async () => {
  srv = spawn(BIN, [], { env, stdio: 'ignore' })
  for (let i = 0; i < 80; i++) {
    if (await fetch(BASE + '/health').then((r) => r.ok, () => false)) return
    if (srv.exitCode !== null) throw new Error(`server exited ${srv.exitCode}`)
    await wait(100)
  }
  throw new Error('server does not start')
}
const cleanup = () => {
  try { srv?.kill('SIGTERM') } catch {}
  for (const x of ['', '.tus', '.s3mp', '.spool']) fs.rmSync(DIR + x, { recursive: true, force: true })
}
process.on('exit', cleanup)
const timeout = setTimeout(() => { console.log('FAIL no end after 55 s'); cleanup(); process.exit(1) }, 55000)
timeout.unref()

let bucket = ''
try {
  if (await fetch(BASE + '/health').then(() => true, () => false)) { console.log('port in use'); process.exit(2) }
  await start()
  await wait(500)
  show('idle')
  bucket = 'rss' + Date.now()
  const created = await fetch(B + '/bucket', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body: JSON.stringify({ name: bucket, public: false }) })
  if (!created.ok) throw new Error(`create bucket: ${created.status} ${await created.text()}`)

  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  const uploads = async (from, to, prevAt) => {
    for (let i = from; i < to; i++) {
      const r = await req(agent, 'POST', `/storage/v1/object/${bucket}/u-${i}.bin`, BODY)
      if (r.status !== 200) throw new Error(`upload ${i}: ${r.status} ${r.body}`)
      if (i + 1 === 40) { show('after 40 uploads', prevAt, 40, 'uploads'); prevAt = performance.now() }
      if (i + 1 === 120) { show('after 120 uploads', prevAt, 80, 'uploads'); prevAt = performance.now() }
      if (i + 1 === 400) { show('after 400 uploads', prevAt, 280, 'uploads'); prevAt = performance.now() }
    }
    return prevAt
  }
  let t = performance.now()
  t = await uploads(0, 400, t)

  const downloads = async (from, to, prevAt) => {
    for (let i = from; i < to; i++) {
      const r = await req(agent, 'GET', `/storage/v1/object/${bucket}/u-${i}.bin`)
      if (r.status !== 200 || r.body.length !== SIZE) throw new Error(`download ${i}: ${r.status} ${r.body.length}`)
      if (i + 1 === 40) { show('after 40 downloads', prevAt, 40, 'downloads'); prevAt = performance.now() }
      if (i + 1 === 120) { show('after 120 downloads', prevAt, 80, 'downloads'); prevAt = performance.now() }
      if (i + 1 === 400) { show('after 400 downloads', prevAt, 280, 'downloads'); prevAt = performance.now() }
    }
    return prevAt
  }
  t = performance.now()
  t = await downloads(0, 400, t)

  const agents = Array.from({ length: 8 }, () => new http.Agent({ keepAlive: true, maxSockets: 1 }))
  let tc = performance.now()
  await Promise.all(agents.map(async (a, j) => {
    const r = await req(a, 'POST', `/storage/v1/object/${bucket}/c-${j}.bin`, BODY)
    if (r.status !== 200) throw new Error(`parallel upload ${j}: ${r.status} ${r.body}`)
  }))
  await Promise.all(agents.map(async (a, j) => {
    const r = await req(a, 'GET', `/storage/v1/object/${bucket}/c-${j}.bin`)
    if (r.status !== 200 || r.body.length !== SIZE) throw new Error(`parallel download ${j}: ${r.status} ${r.body.length}`)
  }))
  console.log(`8 clients at once 16 upload+download ${(16 / ((performance.now() - tc) / 1000)).toFixed(0)}/s`)
  show('after 8 clients')
  for (const a of agents) a.destroy()
  agent.destroy()
  await wait(10000)
  show('10 s after end')

  await fetch(`${B}/bucket/${bucket}/empty`, { method: 'POST', headers: AUTH })
  const del = await fetch(`${B}/bucket/${bucket}`, { method: 'DELETE', headers: AUTH })
  if (!del.ok) console.log('bucket delete failed', del.status, await del.text())
  bucket = ''
} catch (e) {
  console.log('FAIL', e.message)
  try { if (bucket) await fetch(`${B}/bucket/${bucket}/empty`, { method: 'POST', headers: AUTH }) } catch {}
  try { if (bucket) await fetch(`${B}/bucket/${bucket}`, { method: 'DELETE', headers: AUTH }) } catch {}
  clearTimeout(timeout)
  cleanup()
  process.exit(1)
}
clearTimeout(timeout)
const pid = srv.pid
srv.kill('SIGTERM')
for (let i = 0; i < 30 && srv.exitCode === null; i++) await wait(100)
try { process.kill(pid, 'SIGKILL') } catch {}
srv = null
cleanup()
