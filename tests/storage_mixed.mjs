// Many clients read and replace files of different sizes at once: every answer must carry exactly
// the bytes of its own file, never a part of another reply.
// With S3 as the store about one answer in several thousand may still break off: the old version is
// deleted there before our request for it arrives.
//   node tests/storage_mixed.mjs [port]
import { createHash } from 'node:crypto'
import fs from 'node:fs'
const port = process.argv[2] ?? 8145, url = `http://127.0.0.1:${port}/storage/v1`
const key = fs.readFileSync(new URL('storage_memory.mjs', import.meta.url), 'utf8').match(/eyJ[\w-]+\.[\w-]+\.[\w-]+/)[0]
const h = { authorization: `Bearer ${key}`, apikey: key }, bucket = `mixed-${Date.now().toString(36)}`
const sizes = [0, 1, 100, 65535, 65536, 65537, 200000, 524288, 1048575, 1048576, 1048577, 3000000]
// Each file repeats its own number, so foreign bytes are seen at once.
const body = (i, v) => Buffer.alloc(sizes[i % sizes.length], `<${i}:${v}>`)
const sum = (b) => createHash('sha256').update(b).digest('hex')
const files = 36, seen = Array.from({ length: files }, () => new Set())
let bad = 0, cut = 0, reads = 0, ranges = 0
const put = async (i, v) => {
  const b = body(i, v); seen[i].add(sum(b))
  const r = await fetch(`${url}/object/${bucket}/f${i}`, { method: 'POST', headers: { ...h, 'x-upsert': 'true', 'content-type': 'application/octet-stream' }, body: b })
  if (r.status !== 200) { bad++; console.log('upload', i, r.status, (await r.text()).slice(0, 200)) } else await r.arrayBuffer()
}
const made = await fetch(`${url}/bucket`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ id: bucket, name: bucket }) })
if (made.status !== 200) { console.log('no bucket', made.status, await made.text()); process.exit(1) }
await Promise.all(Array.from({ length: files }, (_, i) => put(i, 0)))
const until = Date.now() + 20000
await Promise.all(Array.from({ length: 32 }, async (_, c) => {
  for (let n = 0; Date.now() < until; n++) {
    const i = (c * 7 + n * 5) % files
    if (c < 4) { await put((c * 9 + n) % files, n * 4 + c + 1); continue }
    const part = n % 4 === 0 && sizes[i % sizes.length] > 1000
    const r = await fetch(`${url}/object/authenticated/${bucket}/f${i}`, { headers: { ...h, ...(part ? { range: 'bytes=10-909' } : {}) } })
    let b
    try { b = Buffer.from(await r.arrayBuffer()) } catch (e) { bad++; cut++; console.log('cut off', i, sizes[i % sizes.length], e.cause?.code ?? String(e)); continue }
    if (part) {
      ranges++
      const own = b.toString('latin1').match(/<(\d+):/g) ?? []
      if (r.status !== 206 || b.length !== 900 || !own.length || own.some((x) => x !== `<${i}:`)) { bad++; console.log('range', i, r.status, b.length) }
    } else { reads++; if (r.status !== 200 || !seen[i].has(sum(b))) { bad++; console.log('read', i, r.status, b.length, b.subarray(0, 40).toString('latin1')) } }
    if (bad > 10) process.exit(1)
  }
}))
await fetch(`${url}/bucket/${bucket}/empty`, { method: 'POST', headers: h }); const gone = await fetch(`${url}/bucket/${bucket}`, { method: 'DELETE', headers: h })
console.log(`${reads} reads, ${ranges} ranges, ${bad} wrong (${cut} cut off); bucket removed ${gone.status}`)
process.exit(bad || !reads ? 1 : 0)
