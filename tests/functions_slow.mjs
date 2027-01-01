// Slow uploads to Edge Functions: one address cannot take every place, slow uploads give their
// place back when places are scarce, and a slow client on a quiet server is left alone.
// Starts its own fake runtime (8157) and server (8156). Takes about 75 s.
import http from 'node:http'
import net from 'node:net'
import { spawnSync } from 'node:child_process'
const ROOT = new URL('..', import.meta.url).pathname, PORT = 8156
const sleep = ms => new Promise(r => setTimeout(r, ms))
let failed = 0
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : '  ' + detail}`) }
const runtime = http.createServer((q, r) => { let n = 0; q.on('data', d => { n += d.length }); q.on('end', () => r.end(JSON.stringify({ n }))); q.on('error', () => {}) })
await new Promise((ok, no) => { runtime.once('error', no); runtime.listen(8157, '127.0.0.1', ok) })
const started = spawnSync('sh', ['tools/dev.sh', String(PORT), 'FUNCTIONS_URL=http://127.0.0.1:8157', 'FUNCTIONS_NO_VERIFY_JWT=open', 'FUNCTIONS_TIMEOUT_MS=600000',
  'FUNCTIONS_MAX_IN_FLIGHT=256', 'RATE_LIMIT_HEADER=X-Forwarded-For'], { cwd: ROOT, encoding: 'utf8' })
const pid = +started.stdout.trim().split('\n').pop()
const open = []
// An upload that sends 100 bytes each second and never ends by itself.
const slow = (address, total = 1e6) => new Promise(done => {
  const c = { got: '', at: 0, sent: 0 }, s = net.connect(PORT, '127.0.0.1'); c.s = s; open.push(s)
  s.on('error', () => {}); s.on('data', d => { if (!c.got) c.at = Date.now(); c.got += d })
  s.on('connect', () => {
    s.write(`POST /functions/v1/open HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: ${address}\r\nContent-Type: text/plain\r\nContent-Length: ${total}\r\n\r\n`)
    c.t = setInterval(() => { if (s.destroyed || c.sent >= total) return clearInterval(c.t); const n = Math.min(100, total - c.sent); s.write('x'.repeat(n)); c.sent += n }, 1000); done(c)
  })
})
const status = c => +(c.got.match(/^HTTP\/1\.1 (\d+)/)?.[1] ?? 0)
const count = (list, s) => list.filter(c => status(c) === s).length
const drop = async list => { for (const c of list) { clearInterval(c.t); c.s.destroy() } await sleep(1500) }
const call = address => fetch(`http://127.0.0.1:${PORT}/functions/v1/open`, { method: 'POST', headers: { 'X-Forwarded-For': address }, body: 'hello' }).then(r => r.status)
try {
  const control = await call('10.0.0.1'); check('an ordinary call works', control === 200, String(control))
  const one = await Promise.all(Array.from({ length: 300 }, () => slow('10.9.9.9'))); await sleep(2500)
  check('one address holds 64 of 256 places, the rest is refused', count(one, 503) === 236 && count(one, 0) === 64, `503: ${count(one, 503)}, open: ${count(one, 0)}`)
  const beside = await call('10.0.0.1'); check('others are served meanwhile', beside === 200, String(beside))
  await drop(one)
  const again = await call('10.9.9.9'); check('closing gives the places back', again === 200, String(again))

  const honest = await slow('10.0.0.2', 3800), begun = Date.now(); await sleep(42000)
  check('a slow client on a quiet server finishes after 38 s', status(honest) === 200 && honest.at - begun > 33000, `${status(honest)} ${honest.at - begun} ms`)

  const many = await Promise.all(Array.from({ length: 300 }, (_, i) => slow('10.1.' + (i >> 8) + '.' + (i & 255)))), t = Date.now(); await sleep(2500)
  check('many addresses together fill the places', count(many, 503) === 44, String(count(many, 503)))
  await sleep(30500)
  check('slow uploads give places back after 30 s', count(many, 504) >= 128, `504: ${count(many, 504)}`)
  const after = await call('10.0.0.1'); check('others are served again', after === 200, String(after))
  console.log(`numbers: 504 for ${count(many, 504)}, first after ${Math.min(...many.filter(c => status(c) === 504).map(c => c.at)) - t} ms`)
  await drop(many)
} catch (e) { check('finished', false, e.stack) } finally { for (const s of open) s.destroy(); if (pid) try { process.kill(pid) } catch {} ; runtime.close() }
console.log(failed ? `FAILED ${failed}` : 'ALL PASS'); process.exit(failed ? 1 : 0)
