// Message queues (pgmq in plain SQL + optional pgmq_public REST API).
// Needs `sh tools/stack.sh db` and database queues_w on 127.0.0.1:5455.
// Usage: node tests/queues.mjs   (builds its own binary; uses ports 8460-8463)
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'

const root = new URL('..', import.meta.url)
const db = 'queues_w'
const container = 'bloodbase-dev-db'
const secret = 'reallyreallyreallyreallyverysafe'
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodbase-queues-'))
const bin = path.join(work, 'bloodbase')
const sleep = ms => new Promise(r => setTimeout(r, ms))
let passed = 0, failed = 0, skipped = 0
const check = (name, ok, detail = '') => {
    if (ok) { passed++; return }
    failed++
    console.log(`FAIL ${name}${detail ? '  ' + String(detail).replace(/\s+/g, ' ').slice(0, 500) : ''}`)
}
const b64 = s => Buffer.from(s).toString('base64url')
function jwt(role) {
    const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
    const p = b64(JSON.stringify({ role, iss: 'supabase', iat: 1700000000, exp: 4102444800 }))
    return `${h}.${p}.${crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')}`
}
const TOKEN = { anon: jwt('anon'), authenticated: jwt('authenticated'), service_role: jwt('service_role') }

function psql(sql, role = 'postgres') {
    const input = role === 'postgres' ? sql : `SET ROLE ${role};\n${sql}`
    return execFileSync('docker', ['exec', '-i', '-e', 'PGOPTIONS=-c client_min_messages=warning',
        container, 'psql', '-X', '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAt'], {
        input, encoding: 'utf8', maxBuffer: 32 << 20, stdio: ['pipe', 'pipe', 'pipe']
    }).trim()
}
function psqlTry(sql, role = 'service_role') {
    try { return { ok: true, out: psql(sql, role) } }
    catch (e) { return { ok: false, out: String(e.stderr ?? e.message) } }
}

function envFor(port, extra = {}) {
    const env = { ...process.env }
    for (const line of fs.readFileSync(new URL('tools/dev.env', root), 'utf8').split('\n')) {
        const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim())
        if (m) env[m[1]] = m[2]
    }
    Object.assign(env, {
        BLOODBASE_PORT: String(port),
        POSTGRES_DB: db,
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

const running = []
async function start(port, extra = {}) {
    const log = path.join(work, `server-${port}.log`)
    const fd = fs.openSync(log, 'w')
    const proc = spawn(bin, [], { env: envFor(port, extra), stdio: ['ignore', fd, fd] })
    const entry = { proc, log, port }
    running.push(entry)
    const base = `http://127.0.0.1:${port}`
    for (let i = 0; i < 100; i++) {
        if (proc.exitCode !== null) break
        try { if ((await fetch(base + '/health')).ok) { await prepared(entry, extra); return entry } } catch {}
        await sleep(50)
    }
    throw new Error(`server ${port} did not start: ${fs.readFileSync(log, 'utf8')}`)
}
// The schema is made beside the other background tasks, so a server answers before it is there.
async function prepared(entry, extra) {
    if (extra.BLOODBASE_QUEUES === 'false') return sleep(1000)
    const want = extra.BLOODBASE_QUEUES_API === 'true' ? 't' : 'f'
    for (let i = 0; i < 60; i++) {
        if (lines(entry).some(l => l.includes('using it as is'))) return
        const r = psqlTry('SELECT pgmq.bloodbase_api_enabled()', 'postgres')
        if (r.ok && r.out === want) return sleep(300)
        await sleep(100)
    }
}
async function stop(entry) {
    if (entry.proc.exitCode === null) {
        const gone = new Promise(resolve => entry.proc.once('close', resolve))
        entry.proc.kill('SIGTERM')
        await Promise.race([gone, sleep(1000)])
        if (entry.proc.exitCode === null) entry.proc.kill('SIGKILL')
    }
}
function lines(entry) { return fs.readFileSync(entry.log, 'utf8').split('\n').filter(Boolean) }

async function rpc(port, fn, body, role = 'service_role', profile = 'pgmq_public') {
    const r = await fetch(`http://127.0.0.1:${port}/rest/v1/rpc/${fn}`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${TOKEN[role]}`,
            'content-type': 'application/json',
            'accept-profile': profile,
            prefer: 'return=representation'
        },
        body: JSON.stringify(body)
    })
    const text = await r.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: r.status, json, text }
}

function reset() {
    psql('DROP SCHEMA IF EXISTS pgmq CASCADE; DROP SCHEMA IF EXISTS pgmq_public CASCADE;')
    psqlTry('DROP EXTENSION IF EXISTS pgmq CASCADE', 'postgres')
}

try {
    execFileSync('blood', ['build', '-o', bin], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    reset()

    // 1. Install, then a second start costs nothing.
    let s1 = await start(8460, { BLOODBASE_QUEUES_API: 'true' })
    check('installs the pgmq schema on a clean database', lines(s1).some(l => l.includes('created the pgmq schema')), lines(s1))
    check('schema comment marks ownership', psql("SELECT obj_description('pgmq'::regnamespace::oid, 'pg_namespace')") === 'bloodbase-queues-1')
    await stop(s1)
    s1 = await start(8460, { BLOODBASE_QUEUES_API: 'true' })
    const second = lines(s1)
    check('a second start does no DDL and does not warn', !second.some(l => l.includes('created the pgmq schema') || l.includes('unowned pgmq')), second)

    // 2. Queue lifecycle and documented table names, RLS, and refused partitioning.
    check('create', psql("SET ROLE service_role; SELECT pgmq.create('basic')") === '')
    check('create_unlogged', psql("SET ROLE service_role; SELECT pgmq.create_unlogged('fast')") === '')
    const listed = psql("SELECT queue_name || ':' || is_partitioned || ':' || is_unlogged FROM pgmq.list_queues() ORDER BY 1").split('\n')
    check('list_queues', listed.join(',') === 'basic:false:false,fast:false:true', listed.join(','))
    const tables = psql("SELECT relname || ':' || relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'pgmq' AND relname LIKE '%basic' ORDER BY 1").split('\n')
    check('q_ and a_ tables exist with row security on', tables.join(',') === 'a_basic:true,q_basic:true', tables.join(','))
    check('create_partitioned is refused clearly', /partitioned queues are not supported/.test(psqlTry("SELECT pgmq.create_partitioned('p')").out))
    check('47-character name works', psql(`SELECT pgmq.create('${'a'.repeat(47)}'); SELECT pgmq.drop_queue('${'a'.repeat(47)}')`, 'service_role') === 't')
    check('48-character name is refused', !psqlTry(`SELECT pgmq.create('${'a'.repeat(48)}')`).ok)
    check('drop_queue', psql("SELECT pgmq.drop_queue('fast');\nSELECT pgmq.drop_queue('fast')", 'service_role').split('\n').join(':') === 't:f')

    // 3. Every function with its documented result, visibility time and delay.
    const sendVariants = psql(`SELECT pgmq.send('basic','{"k":1}')::text;
        SELECT pgmq.send('basic','{"k":2}',1)::text;
        SELECT pgmq.send('basic','{"k":3}','{"h":"v"}'::jsonb,0)::text;
        SELECT pgmq.send('basic','{"k":4}',now() + interval '1 hour')::text;
        SELECT pgmq.send('basic','{"k":5}','{"h":"w"}'::jsonb,now() + interval '1 hour')::text`, 'service_role').split('\n')
    check('send overloads (delay, headers, time) return ids', sendVariants.join(',') === '1,2,3,4,5', sendVariants.join(','))
    check('send_batch returns ids in order', psql("SELECT string_agg(x::text, ',') FROM pgmq.send_batch('basic', ARRAY['{\"b\":1}'::jsonb,'{\"b\":2}'::jsonb]) x", 'service_role') === '6,7')
    check('send_batch with headers', psql("SELECT string_agg(x::text, ',') FROM pgmq.send_batch('basic', ARRAY['{\"b\":3}'::jsonb,'{\"b\":4}'::jsonb], ARRAY['{\"h\":1}'::jsonb,'{\"h\":2}'::jsonb], 0) x", 'service_role') === '8,9')
    check('send_batch with time', psql("SELECT string_agg(x::text, ',') FROM pgmq.send_batch('basic', ARRAY['{\"b\":5}'::jsonb], now() + interval '1 hour') x", 'service_role') === '10')
    check('send_batch with headers and time', psql("SELECT string_agg(x::text, ',') FROM pgmq.send_batch('basic', ARRAY['{\"b\":6}'::jsonb], ARRAY['{\"h\":3}'::jsonb], now() + interval '1 hour') x", 'service_role') === '11')
    check('send_batch rejects mismatched headers', !psqlTry("SELECT * FROM pgmq.send_batch('basic', ARRAY['{\"b\":1}'::jsonb], ARRAY[]::jsonb[])").ok)
    check('delayed messages are invisible now', psql("SELECT count(*) FROM pgmq.q_basic WHERE vt <= now()", 'service_role') === '6')
    const rec = psql("SELECT msg_id || '|' || read_ct || '|' || message || '|' || coalesce(headers::text,'-') FROM pgmq.read('basic', 30, 1)", 'service_role').split('|')
    check('read returns message_record fields in msg_id order', rec[0] === '1' && rec[1] === '1' && rec[2] === '{"k": 1}' && rec[3] === '-', rec.join('|'))
    const hiddenCount = psql("SELECT count(*) FROM pgmq.read('basic', 30, 20)", 'service_role')
    check('read hides the message for its visibility time', hiddenCount === '5', hiddenCount)
    psql("SELECT pgmq.set_vt('basic', 1, 0)", 'service_role')
    const ct = psql("SELECT read_ct FROM pgmq.read('basic', 0, 1) WHERE msg_id = 1", 'service_role')
    check('read increments read_ct', ct === '2', ct)
    await sleep(1300)
    check('delayed message becomes visible after its delay', psql("SELECT count(*) FROM pgmq.q_basic WHERE msg_id = 2 AND vt <= now()", 'service_role') === '1')
    const vt1 = psql("SELECT msg_id || ':' || (vt > now()) FROM pgmq.set_vt('basic', 1, 60)", 'service_role')
    check('set_vt with seconds returns the message', vt1 === '1:true', vt1)
    const vt2 = psql("SELECT msg_id || ':' || (vt > now()) FROM pgmq.set_vt('basic', 1, now() - interval '1 second')", 'service_role')
    check('set_vt with a timestamp returns the message', vt2 === '1:false', vt2)
    const vt3 = psql("SELECT string_agg(msg_id::text, ',' ORDER BY msg_id) FROM (SELECT * FROM pgmq.set_vt('basic', ARRAY[1,3]::bigint[], 30)) x", 'service_role')
    check('set_vt batch returns updated records', vt3 === '1,3', vt3)
    const vt4 = psql("SELECT string_agg(msg_id::text, ',' ORDER BY msg_id) FROM (SELECT * FROM pgmq.set_vt('basic', ARRAY[1,3]::bigint[], now() - interval '1 second')) x", 'service_role')
    check('set_vt batch with a timestamp', vt4 === '1,3', vt4)
    const popped = psql("SELECT string_agg(msg_id::text, ',') FROM pgmq.pop('basic', 1) x", 'service_role')
    check('pop returns and deletes visible messages', popped === '1', popped)
    const a1 = psql("SELECT pgmq.archive('basic', 3) || ':' || pgmq.archive('basic', 999)", 'service_role')
    check('archive one', a1 === 'true:false', a1)
    const am = psql("SELECT string_agg(x::text, ',') FROM pgmq.archive('basic', ARRAY[4,999]::bigint[]) x", 'service_role')
    check('archive batch returns existing ids', am === '4', am)
    check('archived rows land in a_basic', psql("SELECT string_agg(msg_id::text, ',') FROM pgmq.a_basic") === '3,4')
    const d1 = psql("SELECT pgmq.delete('basic', 5) || ':' || pgmq.delete('basic', 999)", 'service_role')
    check('delete one', d1 === 'true:false', d1)
    const dm = psql("SELECT string_agg(x::text, ',') FROM pgmq.delete('basic', ARRAY[6,999]::bigint[]) x", 'service_role')
    check('delete batch returns existing ids', dm === '6', dm)
    const met = psql("SELECT queue_name || ':' || queue_length || ':' || total_messages FROM pgmq.metrics('basic')", 'service_role')
    check('metrics reports length and total', /^basic:\d+:\d+$/.test(met), met)
    check('metrics_all lists queues', psql("SELECT count(*) FROM pgmq.metrics_all()", 'service_role') === '1')
    check('purge_queue returns the deleted count', psql("SELECT pgmq.purge_queue('basic')", 'service_role') === '6')
    psql("SELECT pgmq.create('poll_q'); SELECT pgmq.create('poll_q2'); SELECT pgmq.create('load_q'); SELECT pgmq.create('api_q');", 'service_role')
    const waited = await psqlPoll()
    check('read_with_poll waits when empty', waited >= 700, waited)
    const arrived = await psqlPollArrival()
    check('read_with_poll returns a message that arrives', arrived, arrived)

    // 4. Twenty concurrent readers over 2,000 messages within one visibility window.
    await rpc(8460, 'send_batch', {
        queue_name: 'load_q',
        messages: Array.from({ length: 2000 }, (_, i) => ({ i })),
        sleep_seconds: 0
    }, 'service_role')
    const reads = await Promise.all(Array.from({ length: 20 }, () => rpc(8460, 'read', { queue_name: 'load_q', sleep_seconds: 60, n: 500 }, 'service_role')))
    const seen = new Set()
    let dupes = 0
    for (const r of reads) {
        if (r.status !== 200) { dupes++; continue }
        for (const m of r.json) {
            if (seen.has(m.msg_id)) dupes++
            seen.add(m.msg_id)
        }
    }
    check('20 readers over 2,000 messages: no message read twice', dupes === 0 && seen.size === 2000, `unique ${seen.size}, dupes ${dupes}`)
    const readCt = psql("SELECT coalesce(max(read_ct),0) FROM pgmq.q_load_q")
    check('read_ct counts every read once', readCt === '1', readCt)
    check('metrics_all sees load_q', psql("SET ROLE service_role; SELECT queue_length || ':' || total_messages FROM pgmq.metrics('load_q')") === '2000:2000')

    // 5. Hostile queue names.
    const hostile = ['a"; drop table x; --', '-lead', 'ünicode', 'a'.repeat(60), 'a'.repeat(48), '', '.hidden', 'a b']
    check('sentinel table exists before hostile names', psql('CREATE TABLE IF NOT EXISTS public.x (id int); SELECT count(*) FROM public.x') === '0')
    for (const name of hostile) {
        const s = psqlTry(`SET ROLE service_role; SELECT pgmq.create(${q(name)})`)
        check(`hostile name refused in SQL: ${name.slice(0, 24)}`, !s.ok && /invalid queue name/.test(s.out), s.out)
        const r = await rpc(8460, 'send', { queue_name: name, message: { a: 1 } }, 'service_role')
        check(`hostile name refused in REST: ${name.slice(0, 24)}`, r.status === 400 && /invalid queue name/.test(r.text), r.text)
    }
    check('sentinel table survived', psql('SELECT count(*) FROM public.x') === '0')
    check('no queue created by hostile names', psql("SELECT count(*) FROM pgmq.meta WHERE queue_name NOT IN ('basic','load_q','poll_q','poll_q2','api_q')") === '0')

    // 6. Rights with the API on.
    check('anon has no EXECUTE on pgmq functions', psql("SELECT has_function_privilege('anon','pgmq.send(text,jsonb,integer)','EXECUTE')") === 'f')
    check('authenticated has no EXECUTE on pgmq management functions', psql("SELECT has_function_privilege('authenticated','pgmq.drop_queue(text)','EXECUTE') OR has_function_privilege('authenticated','pgmq.purge_queue(text)','EXECUTE')") === 'f')
    check('service_role has EXECUTE on pgmq', psql("SELECT has_function_privilege('service_role','pgmq.create(text)','EXECUTE')") === 't')
    const six = {
        send: { queue_name: 'api_q', message: { n: 1 }, sleep_seconds: 0 },
        send_batch: { queue_name: 'api_q', messages: [{ n: 2 }], sleep_seconds: 0 },
        read: { queue_name: 'api_q', sleep_seconds: 30, n: 10 },
        pop: { queue_name: 'api_q' },
        archive: { queue_name: 'api_q', message_id: 1 },
        delete: { queue_name: 'api_q', message_id: 2 }
    }
    await rpc(8460, 'send', { queue_name: 'api_q', message: { n: 0 }, sleep_seconds: 0 }, 'service_role')
    // Without a policy of the owner a signed-in user gets nothing.
    const peek = await rpc(8460, 'read', { queue_name: 'api_q', sleep_seconds: 0, n: 10 }, 'authenticated')
    check('no policy: a signed-in user sees no message', peek.status === 200 && peek.json?.length === 0, peek.text)
    const gone = await rpc(8460, 'delete', { queue_name: 'api_q', message_id: 1 }, 'authenticated')
    check('no policy: a signed-in user deletes nothing', gone.json === false && psql('SELECT count(*) FROM pgmq.q_api_q') === '1', gone.text)
    const push = await rpc(8460, 'send', { queue_name: 'api_q', message: {}, sleep_seconds: 0 }, 'authenticated')
    check('no policy: a signed-in user cannot send', push.status === 403 && /row-level security/.test(push.text), push.text)
    // `postgres` owns the tables, as on Supabase, so SQL from the dashboard may write the policies.
    psql("SET ROLE postgres; CREATE POLICY p ON pgmq.q_api_q FOR ALL TO authenticated USING (true) WITH CHECK (true); CREATE POLICY p ON pgmq.a_api_q FOR ALL TO authenticated USING (true) WITH CHECK (true)")
    for (const [fn, body] of Object.entries(six)) {
        const anon = await rpc(8460, fn, body, 'anon')
        check(`API on: anon refused ${fn}`, anon.status === 401 || anon.status === 403, anon.text)
        const auth = await rpc(8460, fn, body, 'authenticated')
        check(`API on: authenticated can call ${fn}`, auth.status === 200, auth.text)
        const adm = await rpc(8460, fn, body, 'service_role')
        check(`API on: service_role can call ${fn}`, adm.status === 200, adm.text)
    }
    check('anon cannot read queue tables', psqlTry('SET ROLE anon; SELECT count(*) FROM pgmq.q_api_q', 'postgres').ok === false)

    // supabase-js when available.
    let createClient = null
    try { ({ createClient } = await import('./js_reference/deps.mjs')) } catch {}
    if (createClient) {
        const client = createClient(`http://127.0.0.1:8460`, TOKEN.authenticated, { global: { headers: { apikey: TOKEN.authenticated } } })
        const sent = await client.schema('pgmq_public').rpc('send', { queue_name: 'api_q', message: { via: 'js' }, sleep_seconds: 0 })
        const read = await client.schema('pgmq_public').rpc('read', { queue_name: 'api_q', sleep_seconds: 30, n: 10 })
        const ids = (read.data ?? []).map(m => m.msg_id)
        const done = sent.error === null && ids.includes(sent.data?.[0])
        if (done) {
            const del = await client.schema('pgmq_public').rpc('delete', { queue_name: 'api_q', message_id: sent.data[0] })
            check('supabase-js schema(pgmq_public).rpc(...) works', del.error === null && del.data === true, JSON.stringify(del))
        } else {
            check('supabase-js schema(pgmq_public).rpc(...) works', false, JSON.stringify({ sent, read }))
        }
    } else {
        skipped++
        console.log('skip supabase-js check (package not available)')
    }

    await stop(s1)

    // 7. Rights with the API off (a separate server on port 8461).
    const s2 = await start(8461, { BLOODBASE_QUEUES_API: 'false' })
    const hidden = await rpc(8461, 'send', { queue_name: 'api_q', message: { n: 1 } }, 'service_role')
    check('API off: pgmq_public not served', hidden.status === 406 && /PGRST106/.test(hidden.text), hidden.text)
    check('API off: anon and authenticated have no rights on pgmq',
        psql("SELECT has_schema_privilege('anon','pgmq','USAGE') OR has_schema_privilege('authenticated','pgmq','USAGE') OR has_function_privilege('authenticated','pgmq.send(text,jsonb,integer)','EXECUTE')") === 'f')
    check('API off: queue tables still have RLS on', psql("SELECT relrowsecurity FROM pg_class WHERE relname = 'q_api_q'") === 't')
    check('API off: service_role still owns the queue functions', psql("SELECT has_function_privilege('service_role','pgmq.send(text,jsonb,integer)','EXECUTE')") === 't')
    await stop(s2)

    // The clock, not the start of the transaction; the order of a read; rights on the helpers.
    psql("SELECT pgmq.create('clock')", 'service_role')
    check('a message that comes back inside one transaction is seen', psql("BEGIN; SELECT pgmq.send('clock', '{}', 1) IS NULL; SELECT count(*) FROM pgmq.read_with_poll('clock', 30, 1, 3, 50); COMMIT", 'service_role').split('\n').pop() === '1')
    psql("SELECT pgmq.purge_queue('clock'); SELECT count(*) FROM pgmq.send_batch('clock', (SELECT array_agg('{}'::jsonb) FROM generate_series(1, 500)))", 'service_role')
    psql("UPDATE pgmq.q_clock SET read_ct = 5 WHERE msg_id % 3 = 0")
    check('read gives messages in the order of msg_id', psql("SELECT array_agg(msg_id) = (SELECT array_agg(x ORDER BY x) FROM unnest(array_agg(msg_id)) x) FROM pgmq.read('clock', 30, 400)", 'service_role') === 't')
    check('metrics counts the visible ones apart', psql("SELECT queue_length || ':' || queue_visible_length FROM pgmq.metrics('clock')", 'service_role') === '500:100')
    check('service_role cannot switch the API or create in the schema', psql("SELECT has_function_privilege('service_role', 'pgmq.bloodbase_grant_api(text)', 'EXECUTE') OR has_function_privilege('service_role', 'pgmq.bloodbase_revoke_api(text)', 'EXECUTE') OR has_schema_privilege('service_role', 'pgmq', 'CREATE')") === 'f')
    check('upper case means the same queue', psql("SELECT pgmq.create('MyQueue'); SELECT pgmq.send('MYQUEUE', '{}'); SELECT count(*) FROM pgmq.q_myqueue", 'service_role').split('\n').pop() === '1')

    // A server that starts before its database: a proxy in front of PostgreSQL that opens later.
    reset()
    const late = spawn(bin, [], { env: envFor(8461, { POSTGRES_PORT: '8464', BLOODBASE_SETUP: 'false' }), stdio: ['ignore', 'pipe', 'pipe'] })
    let said = ''
    for (const o of [late.stdout, late.stderr]) o.on('data', d => { said += d })
    await sleep(1500)
    const sockets = new Set()
    const proxy = net.createServer(a => { const b = net.connect(Number(envFor(0).POSTGRES_PORT), '127.0.0.1'); for (const x of [a, b]) { sockets.add(x); x.on('error', () => {}) } a.pipe(b).pipe(a) }).listen(8464, '127.0.0.1')
    let there = false
    for (let i = 0; i < 80 && !there; i++) { await sleep(100); there = psql("SELECT to_regprocedure('pgmq.metrics_all()') IS NOT NULL") === 't' }
    check('a database that starts late gets its queues without a restart', there && (said.match(/queues: cannot prepare/g) ?? []).length <= 1, said)
    late.kill('SIGTERM'); await sleep(300); for (const x of sockets) x.destroy(); proxy.close()

    // 8. Two servers starting together on a brand-new schema.
    reset()
    const [a, c] = await Promise.all([start(8462, { BLOODBASE_QUEUES_API: 'false' }), start(8463, { BLOODBASE_QUEUES_API: 'false' })])
    const created = lines(a).filter(l => l.includes('created the pgmq schema')).length + lines(c).filter(l => l.includes('created the pgmq schema')).length
    check('two servers starting together create the schema once', created === 1, `created lines: ${created}; ${lines(a).join(' | ')} / ${lines(c).join(' | ')}`)
    psql("SELECT pgmq.create('api_q'); SELECT pgmq.send('api_q', '{\"x\":1}');", 'service_role')
    check('both servers share the installed schema', psql("SELECT count(*) FROM pgmq.q_api_q", 'service_role') === '1')
    await stop(a); await stop(c)

    // 9. An unowned pgmq schema and an installed pgmq extension: do nothing, one log line.
    reset()
    psql('CREATE SCHEMA pgmq; CREATE TABLE pgmq.foreign_table (id int);')
    const f = await start(8460, { BLOODBASE_QUEUES_API: 'true' })
    const fskip = lines(f).filter(l => l.includes('pgmq extension or an unowned pgmq schema'))
    check('unowned pgmq schema: one skip line and nothing created', fskip.length === 1 && psql("SELECT to_regprocedure('pgmq.send(text,jsonb,integer)') IS NULL") === 't', lines(f))
    await stop(f)
    reset()
    psql('CREATE EXTENSION pgmq;')
    const e = await start(8460, { BLOODBASE_QUEUES_API: 'true' })
    const eskip = lines(e).filter(l => l.includes('pgmq extension or an unowned pgmq schema'))
    check('installed pgmq extension: one skip line and nothing changed', eskip.length === 1 && psql("SELECT count(*) FROM pg_extension WHERE extname = 'pgmq'") === '1', lines(e))
    await stop(e)
    reset()

    // 10. BLOODBASE_QUEUES=false installs nothing.
    const off = await start(8460, { BLOODBASE_QUEUES: 'false', BLOODBASE_QUEUES_API: 'true' })
    check('BLOODBASE_QUEUES=false installs nothing', psql("SELECT to_regnamespace('pgmq') IS NULL") === 't' && !lines(off).some(l => l.includes('created the pgmq schema')), lines(off))
    await stop(off)
} catch (e) {
    check('the test ran to its end', false, `${e.message}\n${e.stack ?? ''}`)
} finally {
    for (const e of running) await stop(e)
    try { reset() } catch {}
    fs.rmSync(work, { recursive: true, force: true })
}
console.log(`${passed}/${passed + failed} queue checks${skipped ? `, ${skipped} skipped` : ''}`)
process.exit(failed ? 1 : 0)

function q(s) { return "'" + String(s).replaceAll("'", "''") + "'" }
async function psqlPoll() {
    const t0 = Date.now()
    const r = psql("SET ROLE service_role; SELECT count(*) FROM pgmq.read_with_poll('poll_q', 30, 1, 1, 50)")
    return Date.now() - t0
}
async function psqlPollArrival() {
    const proc = spawn('docker', ['exec', '-i', '-e', 'PGOPTIONS=-c client_min_messages=warning',
        container, 'psql', '-X', '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAt'],
        { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    proc.stdout.on('data', d => { out += d })
    proc.stdin.end("SET ROLE service_role; SELECT count(*) FROM pgmq.read_with_poll('poll_q2', 30, 1, 5, 50);\n")
    await sleep(300)
    psql("SET ROLE service_role; SELECT pgmq.send('poll_q2', '{\"arrived\":true}')")
    await new Promise(resolve => proc.on('close', resolve))
    return out.trim() === '1' ? true : `got "${out.trim()}"`
}
