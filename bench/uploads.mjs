// Small uploads: how many a second, and how many times the disk has to flush for each one.
// Uploads are limited by the disk, and a disk's speed changes from second to second. So the servers
// take turns in short rounds, and the flushes come from the kernel's own count, which does not vary.
//
//   SERVICE_KEY=... node bench/uploads.mjs old=http://127.0.0.1:8365/storage/v1 new=http://127.0.0.1:8366/storage/v1
//   DISK=nvme0n1 ROUNDS=5 SECONDS=2 SIZE=10240
//
// The servers' files and the database have to be on DISK, and nothing else should be writing to it.
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const servers = process.argv.slice(2).map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)])
const { SERVICE_KEY: key, DISK = 'nvme0n1', ROUNDS = 5, SECONDS = 2, SIZE = 10240 } = process.env
if (!servers.length || !key) { console.error('usage: SERVICE_KEY=... node bench/uploads.mjs name=url [name=url...]'); process.exit(2) }
const headers = { authorization: `Bearer ${key}`, apikey: key }
const body = randomBytes(+SIZE)
const bucket = 'bench-uploads'
const flushes = () => {
  const line = readFileSync('/proc/diskstats', 'utf8').split('\n').map(l => l.trim().split(/\s+/)).find(l => l[2] === DISK)
  if (!line) throw new Error(`no disk ${DISK} in /proc/diskstats`)
  return +line[18]
}
const median = v => [...v].sort((a, b) => a - b)[v.length >> 1]
const call = async (url, options) => { const r = await fetch(url, options); const text = await r.text(); return { status: r.status, text } }

async function round(url, clients) {
  // What another server left unwritten would be charged to this one's first flush.
  execFileSync('sync')
  const names = [], end = Date.now() + SECONDS * 1000, before = flushes(), started = performance.now()
  await Promise.all(Array.from({ length: clients }, async () => {
    while (Date.now() < end) {
      const name = randomBytes(8).toString('hex')
      const r = await call(`${url}/object/${bucket}/${name}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/octet-stream' }, body })
      if (r.status !== 200) throw new Error(`${url}: ${r.status} ${r.text.slice(0, 200)}`)
      names.push(name)
    }
  }))
  const seconds = (performance.now() - started) / 1000, flushed = flushes() - before
  for (let i = 0; i < names.length; i += 500)
    await call(`${url}/object/${bucket}`, { method: 'DELETE', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ prefixes: names.slice(i, i + 500) }) })
  return { rate: names.length / seconds, flushes: flushed / names.length }
}

for (const [, url] of servers)
  await call(`${url}/bucket`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ id: bucket, name: bucket, public: false }) })
// First round not counted: a new store makes its folders with the first thousand files.
for (const [, url] of servers) await round(url, 16)
for (const clients of [1, 16]) {
  const got = Object.fromEntries(servers.map(([name]) => [name, []]))
  for (let r = 0; r < ROUNDS; r++)
    for (const [name, url] of r % 2 ? [...servers].reverse() : servers) got[name].push(await round(url, clients))
  for (const [name, v] of Object.entries(got)) {
    const rates = v.map(x => x.rate)
    console.log(`${clients} client${clients > 1 ? 's' : ''}  ${name.padEnd(10)} ${median(v.map(x => x.flushes)).toFixed(2)} flushes per upload, ${median(rates).toFixed(0)} uploads a second (${Math.min(...rates).toFixed(0)} to ${Math.max(...rates).toFixed(0)})`)
  }
}
for (const [, url] of servers) await call(`${url}/bucket/${bucket}`, { method: 'DELETE', headers })
