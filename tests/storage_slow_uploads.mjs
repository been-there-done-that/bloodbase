// Slow large uploads must never hold a worker or another upload: 4, 50 and 300 clients send
// one body byte and wait. A normal 2 MB upload stays fast for 4 and 50; with 300 the extra
// uploads get 503 with Retry-After at once by the bounded limit. After the slow clients leave,
// another upload succeeds.
//   node tests/storage_slow_uploads.mjs <port>
import net from 'node:net'
import fs from 'node:fs'

const port = Number(process.argv[2] ?? 8145)
const S = fs.readFileSync('tests/storage_memory.mjs', 'utf8').match(/eyJ[\w-]+\.[\w-]+\.[\w-]+/)[0]
const B = `http://127.0.0.1:${port}/storage/v1`
const H = { authorization: 'Bearer ' + S, apikey: S }
let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 200))) }
const finish = () => { console.log(`${ok}/${ok + bad} ok`); process.exit(bad ? 1 : 0) }

const bucket = 'slow-' + Date.now()
check('create bucket', (await fetch(B + '/bucket', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ name: bucket }) })).status === 200)
const body = Buffer.alloc(2 * 1024 * 1024, 0x42)
const upload = async (name, timeoutMs = 10000) => {
  const t = Date.now()
  try {
    const r = await fetch(`${B}/object/${bucket}/${name}`, { method: 'POST', headers: { ...H, 'content-type': 'application/octet-stream' }, body, signal: AbortSignal.timeout(timeoutMs) })
    await r.arrayBuffer()
    return { status: r.status, ms: Date.now() - t, retry: r.headers.get('retry-after') }
  } catch (e) {
    return { status: 0, ms: Date.now() - t, err: e.name }
  }
}
const health = async () => {
  const t = Date.now()
  const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) })
  await r.arrayBuffer()
  return { status: r.status, ms: Date.now() - t }
}
const slowClients = (count) => {
  const socks = []
  for (let i = 0; i < count; i++) {
    const s = net.connect(port, '127.0.0.1')
    s.on('error', () => {})
    s.on('data', () => {})
    s.write(`POST /storage/v1/object/${bucket}/s${i} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${S}\r\napikey: ${S}\r\nContent-Type: application/octet-stream\r\nContent-Length: 2000000\r\n\r\nx`)
    socks.push(s)
  }
  return socks
}

const baseline = await upload('base')
check('baseline 2 MB upload', baseline.status === 200 && baseline.ms < 5000, JSON.stringify(baseline))

for (const count of [4, 50]) {
  const socks = slowClients(count)
  await new Promise((r) => setTimeout(r, 400))
  const during = await upload('during-' + count)
  check(`${count} slow clients: normal upload succeeds quickly`, during.status === 200 && during.ms < 3000, JSON.stringify(during))
  const h = await health()
  check(`${count} slow clients: health stays fast`, h.status === 200 && h.ms < 500, JSON.stringify(h))
  socks.forEach((s) => s.destroy())
  await new Promise((r) => setTimeout(r, 300))
  const after = await upload('after-' + count)
  check(`${count} slow clients: upload works after they leave`, after.status === 200, JSON.stringify(after))
}

{
  const socks = slowClients(300)
  await new Promise((r) => setTimeout(r, 600))
  const h = await health()
  check('300 slow clients: health stays fast', h.status === 200 && h.ms < 500, JSON.stringify(h))
  const during = await upload('during-300', 5000)
  check('300 slow clients: over the limit answers 503 with Retry-After at once',
    during.status === 503 && during.retry === '1' && during.ms < 2000, JSON.stringify(during))
  socks.forEach((s) => s.destroy())
  await new Promise((r) => setTimeout(r, 700))
  const after = await upload('after-300')
  check('300 slow clients: upload works after they leave', after.status === 200, JSON.stringify(after))
}

await fetch(`${B}/bucket/${bucket}/empty`, { method: 'POST', headers: H })
await fetch(`${B}/bucket/${bucket}`, { method: 'DELETE', headers: H })
finish()
