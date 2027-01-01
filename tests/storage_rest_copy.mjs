// REST /object/copy and /object/move with destinationBucket and rights in both buckets.
//   node tests/storage_rest_copy.mjs [port]
import { execFileSync } from 'node:child_process'

const PORT = Number(process.argv[2] ?? 8145)
const BASE = `http://127.0.0.1:${PORT}/storage/v1`
const S = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMjQ0NDgwMH0.G3qXKTgldC9g7Uk6qu-EEtLT_Tf_Jz3FcEy-LaGCxu0'
const A = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjQxMDI0NDQ4MDB9.zsvbgjCvppxRZ28PhMPOiSUqXB40umlOfinFuYMcxEc'
let ok = 0, bad = 0
const check = (name, yes, seen = '') => { yes ? ok++ : (bad++, console.log('FAIL', name, String(seen).slice(0, 260))) }
const api = async (method, path, { key = S, body, headers = {} } = {}) => {
  const json = body !== undefined && !(body instanceof Uint8Array) && typeof body !== 'string'
  const h = { ...(key ? { apikey: key, authorization: `Bearer ${key}` } : {}), ...(json ? { 'content-type': 'application/json' } : {}), ...headers }
  const r = await fetch(BASE + path, { method, headers: h, body: json ? JSON.stringify(body) : body, signal: AbortSignal.timeout(60000) })
  return { status: r.status, text: await r.text(), headers: r.headers }
}
const psql = db => sql => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-d', db, '-q', '-c', sql], { encoding: 'utf8' })
const tag = Date.now().toString(36)
const src = `rc-src-${tag}`, dst = `rc-dst-${tag}`, priv = `rc-priv-${tag}`

try {
  for (const b of [src, dst, priv]) check(`create ${b}`, (await api('POST', '/bucket', { body: { name: b } })).status === 200)
  const payload = Buffer.from('cross-bucket bytes with é and \x00'.replace('\x00', ''))
  check('upload source', (await api('POST', `/object/${src}/a.txt`, { body: payload, headers: { 'content-type': 'text/plain' } })).status === 200)

  let r = await api('POST', '/object/copy', { body: { bucketId: src, sourceKey: 'a.txt', destinationBucket: dst, destinationKey: 'b.txt' } })
  check('copy to destinationBucket', r.status === 200 && r.text.includes(`"Key":"${dst}/b.txt"`), r.status + ' ' + r.text.slice(0, 240))
  r = await api('GET', `/object/${dst}/b.txt`)
  check('copied bytes exact', r.status === 200 && Buffer.from(r.text).equals(payload), r.status + ' ' + r.text)
  check('copied row belongs to destination bucket', (await api('GET', `/object/info/${dst}/b.txt`)).status === 200)

  r = await api('POST', '/object/move', { body: { bucketId: dst, sourceKey: 'b.txt', destinationBucket: src, destinationKey: 'c.txt' } })
  check('move from destinationBucket', r.status === 200, r.status + ' ' + r.text.slice(0, 240))
  check('moved bytes exact', (await api('GET', `/object/${src}/c.txt`)).text === payload.toString())
  check('move source gone', (await api('GET', `/object/${dst}/b.txt`)).status >= 400)

  // Rights in both buckets: anon with no policies gets nothing.
  check('anon copy refused', (await api('POST', '/object/copy', { key: A, body: { bucketId: src, sourceKey: 'c.txt', destinationBucket: dst, destinationKey: 'nope.txt' } })).status >= 400)
  check('anon move refused', (await api('POST', '/object/move', { key: A, body: { bucketId: src, sourceKey: 'c.txt', destinationBucket: dst, destinationKey: 'nope.txt' } })).status >= 400)

  // Grant SELECT on source objects only: copy into destination still refused.
  psql('storage_b')(`create policy p_sel_${tag} on storage.objects for select to anon using (bucket_id = '${src}');`)
  r = await api('POST', '/object/copy', { key: A, body: { bucketId: src, sourceKey: 'c.txt', destinationBucket: dst, destinationKey: 'nope.txt' } })
  check('copy needs destination rights', r.status >= 400, r.status + ' ' + r.text.slice(0, 200))
  psql('storage_b')(`create policy p_ins_${tag} on storage.objects for insert to anon with check (bucket_id = '${dst}');`)
  r = await api('POST', '/object/copy', { key: A, body: { bucketId: src, sourceKey: 'c.txt', destinationBucket: dst, destinationKey: 'anon.txt' } })
  check('copy succeeds with rights in both buckets', r.status === 200 && (await api('GET', `/object/${dst}/anon.txt`)).text === payload.toString(), r.status + ' ' + r.text.slice(0, 200))

  // Large copy/move through the piece-by-piece path (12 MiB).
  const big = Buffer.alloc(12 * 1024 * 1024, 0x5a)
  check('upload 12 MiB', (await api('POST', `/object/${src}/big.bin`, { body: big, headers: { 'content-type': 'application/octet-stream' } })).status === 200)
  check('copy 12 MiB', (await api('POST', '/object/copy', { body: { bucketId: src, sourceKey: 'big.bin', destinationBucket: dst, destinationKey: 'big.bin' } })).status === 200)
  const gr = await fetch(`${BASE}/object/${dst}/big.bin`, { headers: { apikey: S, authorization: `Bearer ${S}` } })
  check('copied 12 MiB byte-exact', gr.status === 200 && Buffer.from(await gr.arrayBuffer()).equals(big), gr.status)
  check('move 12 MiB', (await api('POST', '/object/move', { body: { bucketId: dst, sourceKey: 'big.bin', destinationBucket: src, destinationKey: 'big-moved.bin' } })).status === 200)
  const mr = await fetch(`${BASE}/object/${src}/big-moved.bin`, { headers: { apikey: S, authorization: `Bearer ${S}` } })
  check('moved 12 MiB byte-exact', mr.status === 200 && Buffer.from(await mr.arrayBuffer()).equals(big), mr.status)
} catch (e) {
  check('rest copy/move run', false, e.stack)
} finally {
  psql('storage_b')(`drop policy if exists p_sel_${tag} on storage.objects; drop policy if exists p_ins_${tag} on storage.objects;`)
  for (const b of [src, dst, priv]) await api('DELETE', `/bucket/${b}`)
}
console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
