// Realtime when PostgreSQL starts later than the server (issue 68).
// Needs `docker` with bloodbase-dev-db on 127.0.0.1:5455 and database realtime_late.
// Usage: node tests/realtime_late.mjs
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { RawWS, token, sleep, waitFor, ANON_KEY } from './realtime_lib.mjs'

const ROOT = new URL('..', import.meta.url)
const DB = 'realtime_late'
const CONTAINER = 'bloodbase-dev-db'
const PORT = 8490
const PROXY_PORT = 8491
const DOWN_PORT = 8492
const DOWN_PROXY = 8493
const WS = { port: PORT, wsPath: '/realtime/v1/socket/websocket' }
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodbase-late-'))
const BIN = process.env.BB_BIN || path.join(WORK, 'bloodbase')
const sleepMs = ms => new Promise(r => setTimeout(r, ms))
let passed = 0, failed = 0
const check = (name, ok, detail = '') => {
    if (ok) { passed++; return }
    failed++
    console.log(`FAIL ${name}${detail ? '  ' + String(detail).replace(/\s+/g, ' ').slice(0, 600) : ''}`)
}

function psql(sql) {
    return execFileSync('docker', ['exec', '-i', '-e', 'PGPASSWORD=spec', CONTAINER,
        'psql', '-X', '-U', 'postgres', '-d', DB, '-v', 'ON_ERROR_STOP=1', '-qAt'], {
        input: sql, encoding: 'utf8', maxBuffer: 32 << 20, stdio: ['pipe', 'pipe', 'pipe']
    }).trim()
}

function envFor(port, extra = {}) {
    const env = { ...process.env }
    for (const line of fs.readFileSync(new URL('tools/dev.env', ROOT), 'utf8').split('\n')) {
        const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim())
        if (m) env[m[1]] = m[2]
    }
    Object.assign(env, {
        POSTGRES_DB: DB,
        BLOODBASE_PORT: String(port),
        BLOODBASE_SETUP: 'false',
        BLOODBASE_SUPERVISE: 'false',
        PGRST_DB_SCHEMAS: 'public',
        PGRST_DB_PRE_REQUEST: '',
        PGRST_DB_ANON_ROLE: 'anon',
        PGRST_DB_EXTRA_SEARCH_PATH: 'public,extensions',
        PGRST_DB_TX_END: 'commit',
        ...extra
    })
    return env
}

async function waitHealth(port, child, timeout = 3000) {
    for (let i = 0; i < timeout / 50; i++) {
        if (child.exitCode !== null) throw new Error(`server ${port} exited with ${child.exitCode}`)
        try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return } catch {}
        await sleepMs(50)
    }
    throw new Error(`server ${port} did not answer /health in ${timeout} ms`)
}

function lines(log) {
    return () => fs.readFileSync(log, 'utf8').split('\n')
}

if (!ANON_KEY) { console.error('ANON_KEY not found'); process.exit(2) }
if (!process.env.BB_BIN) execFileSync('blood', ['build', '-o', BIN], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })

// Start from a database with none of the realtime schema.
psql(`
DROP SCHEMA IF EXISTS realtime CASCADE;
DROP PUBLICATION IF EXISTS supabase_realtime;
DROP PUBLICATION IF EXISTS supabase_realtime_messages_publication;
DROP TABLE IF EXISTS public.late_items, public.early_items;
`)

const log = path.join(WORK, 'late.log')
const fd = fs.openSync(log, 'w')
const t0 = Date.now()
const server = spawn(BIN, [], { env: envFor(PORT, { POSTGRES_PORT: String(PROXY_PORT) }), stdio: ['ignore', fd, fd] })
process.on('exit', () => { if (server.exitCode === null) server.kill('SIGKILL') })
await waitHealth(PORT, server)
const startMs = Date.now() - t0
check('the server starts before the database', startMs < 3000, `${startMs} ms`)
await sleepMs(700)
const early = lines(log)()
const failLines = early.filter(l => l.startsWith('bloodbase realtime: cannot prepare the schema yet'))
check('one line at the first failure', failLines.length === 1, early.filter(l => l.startsWith('bloodbase realtime:')).join(' | '))
check('no per-object errors while the database is away', !early.some(l => l.startsWith('bloodbase realtime: cannot create')))

const client = async () => {
    const c = new RawWS(WS)
    await c.connect()
    c.n = 0
    c.join = async (topic, config, extra = {}) => {
        const ref = String(++c.n)
        c.push(ref, 'realtime:' + topic, 'phx_join', { config, ...extra })
        await waitFor(() => c.messages.some(m => m.ref === ref), 5000)
        return c.messages.find(m => m.ref === ref)?.payload
    }
    return c
}

// A client that is there before the database: its subscription waits and is not refused. The table
// and its publication are old, as after a restart.
psql(`CREATE TABLE public.early_items (id int PRIMARY KEY); GRANT SELECT ON public.early_items TO anon, authenticated; CREATE PUBLICATION supabase_realtime FOR TABLE public.early_items`)
const first = await client()
const firstOk = await first.join('early', { postgres_changes: [{ event: 'INSERT', schema: 'public', table: 'early_items' }] })
check('a client may join before the database is there', firstOk?.status === 'ok' && !first.messages.some(m => m.event === 'system'), first.messages)

// The database answers only after three seconds.
const sockets = new Set()
let proxy = null
const timer = setTimeout(() => {
    proxy = net.createServer(a => {
        const b = net.connect(5455, '127.0.0.1')
        for (const x of [a, b]) { sockets.add(x); x.on('error', () => {}) }
        a.pipe(b).pipe(a)
    }).listen(PROXY_PORT, '127.0.0.1')
}, 3000)

let ready = false
for (let i = 0; i < 150 && !ready; i++) {
    await sleepMs(100)
    try {
        ready = psql("SELECT to_regclass('realtime.messages') IS NOT NULL AND to_regprocedure('realtime.send(jsonb,text,text,boolean)') IS NOT NULL AND to_regprocedure('realtime.authorize(text,text,text,text,text,text[],text[])') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') AND EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime_messages_publication') AND to_regclass('realtime.bloodbase_relay') IS NOT NULL") === 't'
    } catch {}
}
check('the schema and publications appear without a restart', ready)
const worked = await waitFor(() => lines(log)().filter(l => l === 'bloodbase realtime: the realtime schema is ready').length === 1, 5000, 50)
const after = lines(log)()
check('one line when preparation worked after a failure', worked, after.filter(l => l.startsWith('bloodbase realtime:')).join(' | '))
check('no second start of the server', after.filter(l => l.startsWith('bloodbase: ready on port')).length === 1)
check('the process is still the one that started', server.exitCode === null)

// Fixtures for the three subscriptions.
psql(`
CREATE TABLE public.late_items (id int PRIMARY KEY, body text);
ALTER TABLE public.late_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.late_items REPLICA IDENTITY FULL;
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT ON public.late_items TO anon, authenticated;
CREATE POLICY late_items_read ON public.late_items FOR SELECT TO anon, authenticated USING (true);
ALTER PUBLICATION supabase_realtime ADD TABLE public.late_items;
DROP POLICY IF EXISTS late_priv_r ON realtime.messages;
DROP POLICY IF EXISTS late_priv_w ON realtime.messages;
CREATE POLICY late_priv_r ON realtime.messages FOR SELECT TO authenticated USING (
  realtime.topic() = 'late-priv' AND current_setting('request.jwt.claim.sub', true) = 'late-u1');
CREATE POLICY late_priv_w ON realtime.messages FOR INSERT TO authenticated WITH CHECK (
  realtime.topic() = 'late-priv' AND current_setting('request.jwt.claim.sub', true) = 'late-u1');
`)

check('its subscription is confirmed when the database is', await waitFor(() => first.messages.some(m => m.event === 'system' && m.payload?.status === 'ok'), 8000), JSON.stringify(first.messages))
psql('INSERT INTO public.early_items VALUES (1)')
check('and it gets the change', await waitFor(() => first.messages.some(m => m.event === 'postgres_changes'), 5000), JSON.stringify(first.messages))

const changes = await client()
const changesOk = await changes.join('late-changes', { postgres_changes: [{ event: 'INSERT', schema: 'public', table: 'late_items' }] })
check('postgres_changes joins after the late schema', changesOk?.status === 'ok', changesOk)
const subscribed = await waitFor(() => changes.messages.some(m => m.event === 'system' && m.payload?.status === 'ok' && m.payload?.message === 'Subscribed to PostgreSQL'), 5000)
check('the replication slot opens after the late schema', subscribed, JSON.stringify(changes.messages))
psql("INSERT INTO public.late_items VALUES (1, 'late row')")
check('a table change arrives by WebSocket', await waitFor(() => changes.messages.some(m => m.event === 'postgres_changes' && m.payload?.data?.record?.body === 'late row'), 5000), JSON.stringify(changes.messages))

const bcast = await client()
const bcastOk = await bcast.join('late-bcast', { broadcast: { ack: true, self: true } })
check('broadcast joins after the late schema', bcastOk?.status === 'ok', bcastOk)
psql("SELECT realtime.send('{\"from\":\"sql\"}'::jsonb, 'late_ev', 'late-bcast', false)")
check('a broadcast from SQL arrives', await waitFor(() => bcast.messages.some(m => m.event === 'broadcast' && m.payload?.event === 'late_ev' && m.payload?.payload?.from === 'sql'), 5000), JSON.stringify(bcast.messages))

const priv = await client()
const privOk = await priv.join('late-priv', { private: true, broadcast: { ack: true, self: true } }, { access_token: token('authenticated', 'late-u1') })
check('a private channel with a policy can be joined', privOk?.status === 'ok', privOk)
psql("SELECT realtime.send('{\"secret\":true}'::jsonb, 'priv_ev', 'late-priv')")
check('a private broadcast from SQL arrives', await waitFor(() => priv.messages.some(m => m.event === 'broadcast' && m.payload?.event === 'priv_ev'), 5000), JSON.stringify(priv.messages))

const denied = await client()
const deniedOk = await denied.join('late-priv', { private: true }, { access_token: token('authenticated', 'other') })
check('a private channel without a matching policy is refused', deniedOk?.status === 'error', deniedOk)

for (const c of [changes, bcast, priv, denied]) c.terminate()
await sleepMs(200)
check('no restart throughout the test', lines(log)().filter(l => l.startsWith('bloodbase: ready on port')).length === 1 && server.exitCode === null)

// A server stopped while PostgreSQL is still away must go away promptly.
const downLog = path.join(WORK, 'down.log')
const downFd = fs.openSync(downLog, 'w')
const down = spawn(BIN, [], { env: envFor(DOWN_PORT, { POSTGRES_PORT: String(DOWN_PROXY) }), stdio: ['ignore', downFd, downFd] })
try {
    await waitHealth(DOWN_PORT, down)
    await sleepMs(1200)
    check('the dying server logged one preparation failure', lines(downLog)().filter(l => l.startsWith('bloodbase realtime: cannot prepare the schema yet')).length === 1, lines(downLog)().join(' | '))
    const stopAt = Date.now()
    down.kill('SIGTERM')
    let ended = false
    while (Date.now() - stopAt < 3000 && !ended) { await sleepMs(50); ended = down.exitCode !== null }
    const stopMs = Date.now() - stopAt
    check('stops within 3 seconds while the database is away', ended && stopMs < 3000, `${ended ? stopMs + ' ms' : 'still running'}`)
} finally {
    if (down.exitCode === null) down.kill('SIGKILL')
}

clearTimeout(timer)
server.kill('SIGTERM')
await sleepMs(300)
if (server.exitCode === null) server.kill('SIGKILL')
for (const s of sockets) s.destroy()
if (proxy) proxy.close()
fs.closeSync(fd)
fs.closeSync(downFd)
console.log(`${passed}/${passed + failed} late-database checks passed`)
process.exit(failed ? 1 : 0)
