// Review faults for log drains: 30 s configuration polling, keeping the last good
// configuration while PostgreSQL cannot be read, a 15 s receiver outage with 300 ordered
// entries, Retry-After and 413 splitting, independent drains with a hanging one, 2,000/s
// delivery, new/paused/deleted drains, the test button, UUID ids, self-drain prevention and
// secrets in answers, errors, logs and SQL history.
//   node tests/log_drains_faults.mjs <program>
// Uses ports 8680-8689 and the database drains_w.
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const BIN = process.argv[2] && path.resolve(process.argv[2])
const PORT = Number(process.env.PORT ?? 8680)
if (!BIN || PORT < 8680 || PORT > 8680) { console.error('usage: node tests/log_drains_faults.mjs <program> (PORT 8680)'); process.exit(2) }
const BASE = `http://127.0.0.1:${PORT}`
const FAST = PORT + 1, OK = PORT + 2, SPLIT = PORT + 3, DROP = PORT + 4, DOWN = PORT + 5, HANG = PORT + 6, BAD = PORT + 7, RETRY = PORT + 8
const sleep = ms => new Promise(r => setTimeout(r, ms))
let ok = 0, failed = 0
const check = (name, pass, detail = '') => {
  pass ? ok++ : failed++
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${pass ? '' : '  ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 500)}`)
}
const wait = async (fn, ms = 8000, step = 60) => {
  const end = Date.now() + ms
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() >= end) return null; await sleep(step) }
}
const DEV = Object.fromEntries(fs.readFileSync(new URL('../tools/dev.env', import.meta.url), 'utf8')
  .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#') && l.includes('='))
  .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
const sql = (db, q) => execFileSync('psql', ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', DEV.POSTGRES_HOST || '127.0.0.1',
  '-p', DEV.POSTGRES_PORT || '5455', '-U', 'postgres', '-d', db], {
  input: q.trimEnd() + '\n', encoding: 'utf8', env: { ...process.env, PGPASSWORD: DEV.POSTGRES_PASSWORD || 'spec' }, maxBuffer: 16 << 20
}).trim()
function envOf(port, db) {
  const env = { ...process.env, ...DEV }
  for (const k of Object.keys(env)) if (k.startsWith('BLOODBASE_LOG_DRAIN_')) delete env[k]
  return { ...env, BLOODBASE_PORT: String(port), BLOODBASE_SUPERVISE: 'false', BLOODBASE_SETUP: 'true',
    BLOODBASE_REQUIRE_APIKEY: 'false', BLOODBASE_STORAGE_DIR: path.join(os.tmpdir(), `bb-drains-faults-${process.pid}`),
    POSTGRES_DB: db, PGRST_DB_PRE_REQUEST: '', PGRST_DB_ANON_ROLE: 'anon', PGRST_DB_EXTRA_SEARCH_PATH: '',
    DASHBOARD_USERNAME: 'owner', DASHBOARD_PASSWORD: 'correct-horse-battery' }
}
const servers = []
const receiver = (port, handler) => { const s = http.createServer(handler); s.listen(port, '127.0.0.1'); servers.push(s); return s }
const readBody = req => new Promise((resolve, reject) => {
  const chunks = []; req.on('data', d => chunks.push(d)); req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))); req.on('error', reject)
})
let seq = 0
const allHits = []
for (const [port, name] of [[FAST, 'fast'], [OK, 'ok']]) {
  receiver(port, async (req, res) => {
    try { const body = await readBody(req); let entries = []; try { entries = JSON.parse(body) } catch {}
      const h = { port, name, t: Date.now(), body, entries }; allHits.push(h); res.writeHead(200); res.end('ok') }
    catch (e) { res.writeHead(400); res.end() }
  })
}
receiver(SPLIT, async (req, res) => { const body = await readBody(req); let arr = []; try { arr = JSON.parse(body) } catch {}
  allHits.push({ port: SPLIT, name: 'split', t: Date.now(), body, entries: arr }); res.writeHead(413); res.end('big') })
receiver(DROP, async (req, res) => { const body = await readBody(req); allHits.push({ port: DROP, name: 'drop', t: Date.now(), body }); res.writeHead(400); res.end('bad') })
receiver(HANG, (req, res) => { req.resume() })
let badStatus = 500
receiver(BAD, async (req, res) => { const body = await readBody(req); allHits.push({ port: BAD, name: 'bad', t: Date.now(), body }); res.writeHead(badStatus, { 'content-type': 'text/plain' }); res.end('bad') })
let retryCount = 0
const retryTimes = []
receiver(RETRY, async (req, res) => { await readBody(req); retryTimes.push(Date.now()); retryCount++
  if (retryCount === 1) { res.writeHead(429, { 'retry-after': '2' }); res.end('slow') } else { res.writeHead(200); res.end('ok') } })

const procs = []
function startServer(port, db) {
  const log = fs.openSync(path.join(os.tmpdir(), `bb-drains-faults-${port}.log`), 'w')
  const p = spawn(BIN, [], { env: envOf(port, db), stdio: ['ignore', log, log] })
  procs.push(p); return p
}
async function waitUp(port) {
  const up = await wait(async () => { try { return (await fetch(`http://127.0.0.1:${port}/health`)).ok } catch { return false } }, 8000)
  if (!up) throw new Error(`server on ${port} did not start`)
}
async function stopServer(p) {
  if (!p || p.exitCode !== null) return
  p.kill('SIGTERM')
  for (let i = 0; i < 60 && p.exitCode === null; i++) await sleep(100)
  if (p.exitCode === null) { try { process.kill(p.pid, 'SIGKILL') } catch {} }
}
let cookie = ''
async function api(path, body) {
  const h = cookie ? { cookie, 'x-bloodbase': '1' } : { 'x-bloodbase': '1' }
  if (body !== undefined) h['content-type'] = 'application/json'
  const r = await fetch(BASE + path, { method: body === undefined ? 'GET' : 'POST', headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: r.status, data: await r.json().catch(() => null) }
}
async function login() {
  const r = await fetch(BASE + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' },
    body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) })
  cookie = (r.headers.get('set-cookie') ?? '').split(';')[0]
}
async function save(d) { const r = await api('/api/log-drains/save', d); if (r.status !== 200) throw new Error(`save failed ${r.status} ${JSON.stringify(r.data)}`); return r.data.id }
async function clearDrains() { for (const d of ((await api('/api/log-drains')).data?.drains ?? [])) await api('/api/log-drains/delete', { id: d.id, name: d.name }) }
async function get(path) { return fetch(BASE + path) }
const agent = () => new http.Agent({ keepAlive: true, maxSockets: 1 })
async function load(total, tag) {
  const agents = Array.from({ length: 8 }, agent), per = Math.floor(total / 8), extra = total % 8
  await Promise.all(agents.map(async (a, w) => {
    const count = per + (w < extra ? 1 : 0), start = w * per + Math.min(w, extra)
    for (let i = 0; i < count; i++) {
      const n = start + i
      await new Promise((resolve, reject) => {
        const req = http.request(`${BASE}/health?m=${tag}${n}`, { agent: a }, res => { res.resume(); res.on('end', resolve) })
        req.on('error', reject); req.end()
      })
    }
  }))
  for (const a of agents) a.destroy()
}
const deadline = setTimeout(() => { console.log('FAIL did not finish within 140 s'); for (const s of servers) try { s.close() } catch {}; process.exit(1) }, 140_000)
deadline.unref()
let srv = null
try {
  sql('drains_w', 'drop table if exists bloodbase.log_drains; drop table if exists bloodbase.log_drains_off')
  let hasStats = false
  try { sql('drains_w', 'create extension if not exists pg_stat_statements'); hasStats = true } catch {}
  srv = startServer(PORT, 'drains_w'); await waitUp(PORT); await login()
  const serverStart = Date.now()
  if (hasStats) {
    await sleep(1000)
    const count = () => Number(sql('drains_w', "select coalesce(sum(calls),0) from pg_stat_statements where query ilike '%bloodbase.log_drains%' and query not ilike '%pg_stat_statements%'"))
    const before = count(); await sleep(20000); const after = count()
    check('no drain: at most one configuration query per 30 s (20 s count)', after - before <= 1, `${before} -> ${after}`)
  } else {
    console.log('skipped configuration query count: pg_stat_statements unavailable')
  }

  // Fault 2 + 3: rename the table right after the drain is published, so the 30 s reload fails
  // while a 15 s receiver outage holds a 300-entry batch.
  await clearDrains()
  const downId = await save({ kind: 'http', name: 'outage', url: `http://127.0.0.1:${DOWN}/in` })
  // wait for the supervisor to publish the new drain using one small request
  await fetch(`${BASE}/health?m=probe-1`)
  await sleep(600)
  sql('drains_w', 'drop table if exists bloodbase.log_drains_off; alter table bloodbase.log_drains rename to log_drains_off')
  for (let i = 0; i < 300; i++) await get(`/health?m=outage-${i}`)
  await sleep(15000)
  // receiver appears after the outage
  let downSrv = http.createServer(async (req, res) => {
    const body = await readBody(req); let arr = []; try { arr = JSON.parse(body) } catch {}
    allHits.push({ port: DOWN, name: 'down', t: Date.now(), body, entries: arr }); res.writeHead(200); res.end('ok')
  })
  await new Promise(r => downSrv.listen(DOWN, '127.0.0.1', r)); servers.push(downSrv)
  const upAt = Date.now()
  const allDown = () => allHits.filter(h => h.port === DOWN).flatMap(h => h.entries).filter(e => (e.query || '').includes('m=outage-'))
  const got300 = await wait(() => allDown().length >= 300, 20000, 100)
  const entries = allDown()
  const nums = entries.map(e => Number((e.query.match(/m=outage-(\d+)/) || [])[1]))
  check('receiver down 15 s while 300 arrive: all 300 arrive in order, none twice',
    !!got300 && nums.length === 300 && new Set(nums).size === 300 && nums.every((v, i) => v === i),
    `${entries.length} distinct ${new Set(nums).size} up ${Date.now() - upAt} ms`)
  // wait past the failed 30 s configuration read, then make sure the last good drain still sends
  const remain = Math.max(0, 32000 - (Date.now() - serverStart))
  if (remain > 0) await sleep(remain)
  allHits.length = 0
  for (let i = 0; i < 5; i++) await get(`/health?m=kept-${i}`)
  const kept = await wait(() => allHits.filter(h => h.port === DOWN).flatMap(h => h.entries).filter(e => (e.query || '').includes('m=kept-')).length >= 5, 6000)
  check('failed configuration read keeps the last good drain', !!kept)
  sql('drains_w', 'alter table bloodbase.log_drains_off rename to log_drains')
  await clearDrains()

  // Fault 3 details: 413 splits down to single entries; 400 drops the batch; 429 Retry-After.
  await save({ kind: 'http', name: 'split', url: `http://127.0.0.1:${SPLIT}/in` })
  for (let i = 0; i < 8; i++) await get(`/health?m=split-${i}`)
  const splitHits = await wait(() => {
    const hs = allHits.filter(h => h.port === SPLIT)
    return hs.length >= 15 ? hs : null
  }, 8000, 100)
  const splitSizes = (splitHits || []).map(h => h.entries.length)
  check('413 splits a batch in halves down to one entry', !!splitHits && Math.min(...splitSizes) === 1 && splitSizes.some(n => n > 1), splitSizes)
  await clearDrains()
  allHits.length = 0
  await save({ kind: 'http', name: 'drop', url: `http://127.0.0.1:${DROP}/in` })
  for (let i = 0; i < 3; i++) await get(`/health?m=drop-${i}`)
  await sleep(2500)
  const st = (await api('/api/log-drains')).data.drains.find(d => d.name === 'drop')
  check('400 drops the batch and counts it', st?.dropped > 0 && st?.failed > 0 && st?.last_status === 400, st)
  await clearDrains()
  retryTimes.length = 0; retryCount = 0
  await save({ kind: 'http', name: 'retry', url: `http://127.0.0.1:${RETRY}/in` })
  await get('/health?m=retry-1')
  await wait(() => retryTimes.length >= 2, 9000, 50)
  check('Retry-After seconds are respected', retryTimes.length >= 2 && retryTimes[1] - retryTimes[0] >= 1900, retryTimes)
  await clearDrains()

  // Fault 4 and 7: hanging destination beside a fast one, 2,000/s delivery, batch limits.
  allHits.length = 0
  await save({ kind: 'http', name: 'hang', url: `http://127.0.0.1:${HANG}/in` })
  await save({ kind: 'http', name: 'fast', url: `http://127.0.0.1:${FAST}/in` })
  // ready: wait for both configs to be published before load
  await sleep(600)
  for (let i = 0; i < 4000; i++) await get(`/health?m=fast-${i}`)
  const gotFast = await wait(() => allHits.filter(h => h.port === FAST).flatMap(h => h.entries).filter(e => (e.query || '').includes('m=fast-')).length >= 4000, 8000, 50)
  const fastHits = allHits.filter(h => h.port === FAST)
  const maxBatch = Math.max(...fastHits.map(h => h.entries.length))
  check('fast drain delivers 4,000 requests beside a hanging drain, batches <= 1,000', !!gotFast && maxBatch <= 1000, `${fastHits.length} batches max ${maxBatch}`)
  // compare first healthy batch arrival with and without the hanging drain
  await clearDrains(); allHits.length = 0
  await save({ kind: 'http', name: 'fast2', url: `http://127.0.0.1:${FAST}/in` })
  await sleep(500)
  const t0 = Date.now(); await get('/health?m=lat-a')
  await wait(() => allHits.some(h => h.port === FAST), 5000, 20)
  const baseMs = allHits.find(h => h.port === FAST)?.t - t0
  await clearDrains(); allHits.length = 0
  await save({ kind: 'http', name: 'fast3', url: `http://127.0.0.1:${FAST}/in` })
  await save({ kind: 'http', name: 'hang2', url: `http://127.0.0.1:${HANG}/in` })
  await sleep(500)
  const t1 = Date.now(); await get('/health?m=lat-b')
  await wait(() => allHits.some(h => h.port === FAST), 5000, 20)
  const hangMs = allHits.find(h => h.port === FAST)?.t - t1
  check(`hanging drain delays another by <= 100 ms (${baseMs} ms vs ${hangMs} ms)`, baseMs >= 0 && hangMs >= 0 && Math.abs(hangMs - baseMs) <= 100, `${baseMs} ${hangMs}`)
  await clearDrains()

  // Fault 5, 8, 9, 10: new drain skips old entries, pause/resume, delete, UUID, test outcome,
  // self address, secrets and host changes.
  for (let i = 0; i < 100; i++) await get(`/health?m=old-${i}`)
  allHits.length = 0
  try { await api('/api/sql/snippets') } catch {}
  const id = await save({ kind: 'http', name: 'new', url: `http://127.0.0.1:${OK}/in`,
    headers: [{ name: 'X-Secret-Head', value: 'HEADERSECRET-777' }], token: 'TOKENSECRET-888' })
  check('stored drain ids are database UUIDs', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id), id)
  for (let i = 0; i < 5; i++) await get(`/health?m=new-${i}`)
  await wait(() => allHits.filter(h => h.port === OK).flatMap(h => h.entries).filter(e => (e.query || '').includes('m=new-')).length >= 5, 6000)
  const got = allHits.filter(h => h.port === OK).flatMap(h => h.entries)
  check('new drain starts from now, not with old ring entries',
    got.filter(e => (e.query || '').includes('m=old-')).length === 0 && got.filter(e => (e.query || '').includes('m=new-')).length === 5,
    { old: got.filter(e => (e.query || '').includes('m=old-')).length, nw: got.filter(e => (e.query || '').includes('m=new-')).length })
  // pause/resume
  await api('/api/log-drains/switch', { id, paused: true }); allHits.length = 0
  for (let i = 0; i < 10; i++) await get(`/health?m=pause-${i}`)
  await sleep(2500)
  await api('/api/log-drains/switch', { id, paused: false })
  for (let i = 0; i < 3; i++) await get(`/health?m=resume-${i}`)
  await wait(() => allHits.filter(h => h.port === OK).flatMap(h => h.entries).filter(e => (e.query || '').includes('m=resume-')).length >= 3, 6000)
  const pausedGot = allHits.filter(h => h.port === OK).flatMap(h => h.entries)
  check('paused drain keeps nothing; resumed drain starts from now',
    pausedGot.filter(e => (e.query || '').includes('m=pause-')).length === 0 && pausedGot.filter(e => (e.query || '').includes('m=resume-')).length === 3)
  // secrets list, same-host keep, host-change refusal, error/log/history leakage
  const list = await api('/api/log-drains')
  check('no secret in any dashboard answer', !JSON.stringify(list.data).includes('TOKENSECRET-888') && !JSON.stringify(list.data).includes('HEADERSECRET-777'))
  const sameHost = await api('/api/log-drains/save', { id, kind: 'http', name: 'new', url: `http://127.0.0.1:${OK}/other`,
    headers: [{ name: 'X-Secret-Head', value: '' }], token: '' })
  check('empty secret on the same host is kept', sameHost.status === 200)
  const changed = await api('/api/log-drains/save', { id, kind: 'http', name: 'new', url: `http://127.0.0.1:${DROP}/in`,
    headers: [{ name: 'X-Secret-Head', value: '' }], token: '' })
  check('host change requires entering the secret again', changed.status === 400 && !JSON.stringify(changed.data).includes('TOKENSECRET-888') && !JSON.stringify(changed.data).includes('HEADERSECRET-777'))
  // test button real outcome and untouched counters
  const beforeTest = (await api('/api/log-drains')).data.drains.find(d => d.id === id)
  await api('/api/log-drains/switch', { id, paused: true })
  const tTest = Date.now()
  const tr = await api('/api/log-drains/test', { id })
  const testMs = Date.now() - tTest
  const afterTest = (await api('/api/log-drains')).data.drains.find(d => d.id === id)
  check('test button answers with the real outcome within 5 s and leaves counters alone',
    tr.status === 200 && tr.data?.ok === true && tr.data?.status === 200 && testMs < 5000 &&
    afterTest.sent === beforeTest.sent && afterTest.dropped === beforeTest.dropped,
    { tr, testMs, beforeTest, afterTest })
  // bad receiver outcome
  await api('/api/log-drains/switch', { id, paused: true })
  await clearDrains(); badStatus = 500
  const badId = await save({ kind: 'http', name: 'bad', url: `http://127.0.0.1:${BAD}/in` })
  await api('/api/log-drains/switch', { id: badId, paused: true })
  const badReply = await api('/api/log-drains/test', { id: badId })
  check('test button reports the real error status', badReply.data?.ok === false && badReply.data?.status === 500 && String(badReply.data?.error || '') !== '', badReply)
  await clearDrains()
  // self address refusal and direct SQL row skipped
  const selfRefused = await api('/api/log-drains/save', { kind: 'http', name: 'self', url: `http://127.0.0.1:${PORT}/rest/v1/` })
  check('self drain address is refused when saved', selfRefused.status === 400)
  const logText = fs.readFileSync(path.join(os.tmpdir(), `bb-drains-faults-${PORT}.log`), 'utf8')
  const hasHist = sql('drains_w', "select to_regclass('bloodbase.sql_history') is not null") === 't'
  const hist = hasHist ? sql('drains_w', "select coalesce(string_agg(coalesce(body,'')||' '||coalesce(error,''), ' '),'') from bloodbase.sql_history") : ''
  check('no secret in server log or SQL history', !logText.includes('TOKENSECRET-888') && !logText.includes('HEADERSECRET-777') && !hist.includes('TOKENSECRET-888') && !hist.includes('HEADERSECRET-777'))
  // direct SQL self row: no endless drain -> no own request entries in the log
  await stopServer(srv)
  sql('drains_w', "insert into bloodbase.log_drains (name, kind, url) values ('self', 'http', 'http://127.0.0.1:" + PORT + "/rest/v1/')")
  srv = startServer(PORT, 'drains_w'); await waitUp(PORT); await login()
  for (let i = 0; i < 10; i++) await get(`/health?m=self-${i}`)
  await sleep(5000)
  const selfCounts = (await api('/api/log-drains')).data.drains.find(d => d.name === 'self')
  check('a stored self drain sends nothing and causes no loop', selfCounts && selfCounts.sent === 0 && selfCounts.failed === 0, selfCounts)
  await clearDrains()
} catch (e) {
  check('the test ran to its end', false, e.stack || e.message)
} finally {
  clearTimeout(deadline)
  for (const p of procs) await stopServer(p)
  for (const s of servers) try { s.close() } catch {}
}
console.log(`${ok}/${ok + failed} log drain fault checks`)
process.exit(failed ? 1 : 0)
