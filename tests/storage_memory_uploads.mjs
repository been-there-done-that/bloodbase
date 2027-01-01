// Memory check for large POST /object uploads: bodies over 1 MiB are spooled to disk so
// server memory does not grow with the number of simultaneous uploads.
//   node tests/storage_memory_uploads.mjs <port> <pid> [count] [sizeMB]
import { readFileSync } from 'node:fs'

const PORT = Number(process.argv[2] ?? 8155)
const PID = process.argv[3]
const COUNT = Number(process.argv[4] ?? 20)
const MB = Number(process.argv[5] ?? 20)
// The client keeps every body in memory and /tmp is memory too: larger runs have stopped the whole computer.
if (COUNT * MB > 1000) { console.error('refused: count * sizeMB must stay at or below 1000'); process.exit(2) }
const BASE = `http://127.0.0.1:${PORT}/storage/v1`
const S = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.G3qXKTgldC9g7Uk6qu-EEtLT_Tf_Jz3FcEy-LaGCxu0'
const tag = Date.now().toString(36)
const bucket = `memup-${tag}`
const stat = () => {
  const raw = readFileSync(`/proc/${PID}/status`, 'utf8')
  const rss = Number(raw.match(/VmRSS:\s+(\d+)/)?.[1] ?? 0)
  const hwm = Number(raw.match(/VmHWM:\s+(\d+)/)?.[1] ?? 0)
  return { rss, hwm }
}
let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 200))) }
const headers = { apikey: S, authorization: 'Bearer ' + S }
const before = stat()
const r = await fetch(`${BASE}/bucket`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ name: bucket, public: true }) })
check('create bucket', r.status === 200)
const size = MB * 1024 * 1024
const body = Buffer.alloc(size, 0x42)
const t0 = Date.now()
const results = await Promise.all(Array.from({ length: COUNT }, (_, i) =>
  fetch(`${BASE}/object/${bucket}/f${i}.bin`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/octet-stream' },
    body,
    signal: AbortSignal.timeout(180000),
  }).then(async x => ({ status: x.status, text: (await x.text()).slice(0, 120) })).catch(e => ({ status: 0, text: String(e) }))
))
const elapsed = Date.now() - t0
const after = stat()
const good = results.filter(x => x.status === 200).length
check(`${COUNT} concurrent ${MB} MiB uploads succeed`, good === COUNT, `${good}/${COUNT} ${results.find(x => x.status !== 200)?.text ?? ''}`)
console.log(`uploads=${COUNT} size=${MB}MiB elapsed_ms=${elapsed} rss_before_kB=${before.rss} rss_after_kB=${after.rss} peak_hwm_kB=${after.hwm}`)
check('server memory does not grow with the number of uploads', after.hwm - before.hwm < 400_000, `hwm grew ${after.hwm - before.hwm} kB`)
// Check one object really has the full size and remove them all.
const head = await fetch(`${BASE}/object/${bucket}/f0.bin`, { method: 'HEAD', headers })
check('uploaded object size', head.status === 200 && Number(head.headers.get('content-length')) === size, `${head.status} ${head.headers.get('content-length')}`)
const cors = await fetch(`${BASE}/object/${bucket}/cors.bin`, {
  method: 'POST', headers: { ...headers, 'content-type': 'application/octet-stream', origin: 'http://app.test' }, body: Buffer.alloc(2 * 1024 * 1024, 0x41),
})
check('streamed upload keeps CORS headers', cors.status === 200 && cors.headers.get('access-control-allow-origin') === 'http://app.test', `${cors.status} ${cors.headers.get('access-control-allow-origin')}`)
await fetch(`${BASE}/bucket/${bucket}/empty`, { method: 'POST', headers })
await fetch(`${BASE}/bucket/${bucket}`, { method: 'DELETE', headers })
console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
