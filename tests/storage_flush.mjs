// An answered upload survives a power cut: the file and its folder were flushed to the disk before
// the answer. Watches the server's system calls, so it needs strace (Linux).
//   BIN=<binary> SERVICE_KEY=... ANON_KEY=... node tests/storage_flush.mjs [port]     (database storage_b of the dev stack)
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'

const port = process.argv[2] ?? 8365, key = process.env.SERVICE_KEY, base = `http://127.0.0.1:${port}/storage/v1`
if (!process.env.BIN || !key) { console.error('BIN and SERVICE_KEY are needed'); process.exit(2) }
const dir = mkdtempSync(`${tmpdir()}/bb-flush-`), trace = `${dir}/trace`
const sleep = ms => new Promise(r => setTimeout(r, ms))
const headers = { authorization: `Bearer ${key}`, apikey: key }
let bad = 0, done = 0
const check = (name, ok, detail = '') => { done++; if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' ' + detail}`) }
const server = spawn('strace', ['-f', '-y', '-e', 'trace=fsync', '-o', trace, process.env.BIN], {
  detached: true, stdio: 'ignore',
  env: { ...process.env, POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '5455', POSTGRES_PASSWORD: 'spec', POSTGRES_DB: 'storage_b', JWT_SECRET: process.env.JWT_SECRET ?? 'reallyreallyreallyreallyverysafe',
    PGRST_DB_PRE_REQUEST: '', PGRST_DB_ANON_ROLE: 'anon', BLOODBASE_PORT: String(port), BLOODBASE_SUPERVISE: 'false', BLOODBASE_STORAGE_DIR: `${dir}/files` },
})
const bucket = `flush-${randomBytes(4).toString('hex')}`
const ask = async (path, options = {}) => { const r = await fetch(base + path, { ...options, headers: { ...headers, ...options.headers } }); return { status: r.status, text: await r.text(), headers: r.headers } }
const json = { 'content-type': 'application/json' }
const inFiles = () => readFileSync(trace, 'utf8').split('\n').filter(l => l.includes(`<${dir}/files/`) && /= 0/.test(l))
async function flushed(name, upload) {
  const before = inFiles().length, r = await upload()
  // strace writes its lines before the call returns to the server, so nothing has to be waited for.
  const lines = inFiles().slice(before), files = lines.filter(l => /files\/[0-9a-f]{2}\/\.?[0-9a-f]{64}/.test(l)), folders = lines.filter(l => /files\/[0-9a-f]{2}>/.test(l))
  check(name, r.status < 300 && files.length >= 1 && folders.length >= 1, `${r.status} ${r.text} file ${files.length} folder ${folders.length}`)
}
try {
  for (let i = 0; i < 60 && !await fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok, () => false); i++) await sleep(200)
  await ask('/bucket', { method: 'POST', headers: json, body: JSON.stringify({ id: bucket, name: bucket, public: false }) })
  const small = randomBytes(10240), large = randomBytes(30_000_000)
  await flushed('10 KB', () => ask(`/object/${bucket}/small`, { method: 'POST', body: small }))
  await flushed('10 KB over an existing file', () => ask(`/object/${bucket}/small`, { method: 'PUT', body: small }))
  await flushed('an empty file', () => ask(`/object/${bucket}/empty`, { method: 'POST', body: '' , headers: { 'content-type': 'text/plain' } }))
  await flushed('30 MB', () => ask(`/object/${bucket}/large`, { method: 'POST', body: large }))
  await flushed('a copy', () => ask('/object/copy', { method: 'POST', headers: json, body: JSON.stringify({ bucketId: bucket, sourceKey: 'large', destinationKey: 'copy' }) }))
  await flushed('a resumable upload', () => ask('/upload/resumable', { method: 'POST', body: small, headers: { 'tus-resumable': '1.0.0', 'upload-length': String(small.length), 'content-type': 'application/offset+octet-stream',
    'upload-metadata': ['bucketName', bucket, 'objectName', 'tus', 'contentType', 'text/plain'].map((v, i, a) => i % 2 ? '' : `${v} ${Buffer.from(a[i + 1]).toString('base64')}`).filter(Boolean).join(',') } }))
  const back = Buffer.from(await (await fetch(`${base}/object/${bucket}/large`, { headers })).arrayBuffer())
  check('the large file reads back the same', back.equals(large))
  await ask(`/bucket/${bucket}/empty`, { method: 'POST' }); await ask(`/bucket/${bucket}`, { method: 'DELETE' })
} finally {
  try { process.kill(-server.pid, 'SIGTERM') } catch {}
  await sleep(500); rmSync(dir, { recursive: true, force: true })
}
console.log(`${done - bad}/${done} ok`); process.exit(bad ? 1 : 0)
