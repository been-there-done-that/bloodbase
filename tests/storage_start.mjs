// Servers that start while others work on the same database: nobody's request fails, and a database
// that has the tables already is not touched.
//   BIN=<binary> SERVICE_KEY=... ANON_KEY=... node tests/storage_start.mjs     (ports 8370-8372; makes and drops zz_storage_start)
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const { BIN, SERVICE_KEY: key } = process.env, db = 'zz_storage_start', ROUNDS = +(process.env.ROUNDS ?? 12)
if (!BIN || !key) { console.error('BIN and SERVICE_KEY are needed'); process.exit(2) }
const sql = (text, name = db) => execFileSync('psql', ['-h', '127.0.0.1', '-p', '5455', '-U', 'supabase_admin', '-d', name, '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', text], { env: { ...process.env, PGPASSWORD: 'spec' }, encoding: 'utf8' }).trim()
const dir = mkdtempSync(`${tmpdir()}/bb-ststart-`), sleep = ms => new Promise(r => setTimeout(r, ms)), running = new Set()
let bad = 0, done = 0
const check = (name, ok, detail = '') => { done++; if (!ok) { bad++; console.log(`FAIL ${name} ${String(detail).slice(0, 1400)}`) } }
const headers = { authorization: `Bearer ${key}`, apikey: key }
async function start(port) {
  const s = { port, log: '' }
  s.child = spawn(BIN, [], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '5455', POSTGRES_PASSWORD: 'spec', POSTGRES_DB: db, POSTGRES_USER: 'supabase_admin',
    JWT_SECRET: process.env.JWT_SECRET ?? 'reallyreallyreallyreallyverysafe', PGRST_DB_PRE_REQUEST: '', PGRST_DB_ANON_ROLE: 'anon', BLOODBASE_PORT: String(port), BLOODBASE_SUPERVISE: 'false', BLOODBASE_SETUP: 'true', BLOODBASE_STORAGE_DIR: `${dir}/files` } })
  for (const o of [s.child.stdout, s.child.stderr]) o.on('data', d => { s.log += d })
  running.add(s)
  for (let i = 0; i < 100 && !await fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok, () => false); i++) await sleep(100)
  return s
}
const stop = async s => { running.delete(s); const gone = new Promise(r => s.child.once('exit', r)); s.child.kill('SIGTERM'); await Promise.race([gone, sleep(8000)]); s.child.kill('SIGKILL') }
const ask = async (port, path, options = {}) => { const r = await fetch(`http://127.0.0.1:${port}/storage/v1${path}`, { ...options, headers: { ...headers, ...options.headers } }); return { status: r.status, text: await r.text() } }
const json = { 'content-type': 'application/json' }
const shape = () => sql("select string_agg(oid::text, ',' order by oid) from pg_trigger where tgrelid in ('storage.objects'::regclass, 'storage.buckets'::regclass) and not tgisinternal")
const drop = () => sql(`drop database if exists ${db} with (force)`, 'postgres')
try {
  drop(); sql(`create database ${db} template template0`, 'postgres')
  // A new database: three servers get their first storage request at the same moment.
  const three = await Promise.all([8370, 8371, 8372].map(start))
  const first = await Promise.all(three.flatMap(s => Array.from({ length: 4 }, () => ask(s.port, '/bucket'))))
  check('first requests of three servers on a new database', first.every(r => r.status === 200), JSON.stringify(first.filter(r => r.status !== 200)) + three.map(s => s.log).join())
  const said = three.map(s => s.log).join().split('\n').filter(l => /cannot create|already exists/.test(l))
  check('no server complains about what another one made', said.length === 0, said.join('\n'))
  await ask(8370, '/bucket', { method: 'POST', headers: json, body: JSON.stringify({ id: 'b', name: 'b', public: false }) })
  await Promise.all([stop(three[1]), stop(three[2])])
  const before = shape()
  // One server works without a break; two others start again and again.
  let working = true, count = 0, slowest = 0
  const failures = [], work = Array.from({ length: 6 }, async (_, k) => {
    for (let i = 0; working; i++) {
      const n = `${k}-${i % 20}`
      let began = performance.now()
      for (const r of [await ask(8370, `/object/b/${n}`, { method: 'POST', headers: { 'x-upsert': 'true' }, body: 'x'.repeat(500) }), await ask(8370, `/object/b/${n}`, { method: 'DELETE' })]) { count++; if (r.status !== 200) failures.push(r); slowest = Math.max(slowest, performance.now() - began); began = performance.now() }
    }
  })
  for (let round = 1; round <= ROUNDS; round++) {
    // Every third round the tables count as made by another version, so that the change really runs.
    const change = round % 3 === 0
    if (change) sql("comment on function storage.update_updated_at_column() is 'another version'")
    const two = await Promise.all([8371, 8372].map(start))
    const r = await Promise.all(two.flatMap(s => Array.from({ length: 4 }, () => ask(s.port, '/bucket'))))
    check(`round ${round}: first requests`, r.every(x => x.status === 200), JSON.stringify(r.filter(x => x.status !== 200)) + two.map(s => s.log).join())
    await Promise.all(two.map(stop))
    if (!change && round < 3) check(`round ${round}: nothing was made again`, shape() === before)
  }
  working = false; await Promise.all(work)
  check(`the working server's ${count} requests`, failures.length === 0, `${failures.length} failed, ${JSON.stringify(failures[0])} ${three[0].log.slice(-900)}`)
  console.log(`${count} requests while others started, the slowest took ${slowest.toFixed(0)} ms`)
} finally {
  await Promise.all([...running].map(stop)); drop(); rmSync(dir, { recursive: true, force: true })
}
console.log(`${done - bad}/${done} ok`); process.exit(bad ? 1 : 0)
