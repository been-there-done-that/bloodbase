// Starts on a real Supabase PostgreSQL (supabase/postgres:17.6.1.136): the configured role
// postgres may not create objects in schema realtime. Must print ONE clear line with the missing
// right and its GRANT, use Supabase's own realtime.messages/send/topic, create only what is
// allowed, and relay across two servers using realtime.messages for large payloads.
//   node tests/realtime_supabase.mjs
import fs from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { RawWS, token, sleep, waitFor, SERVICE_KEY } from './realtime_lib.mjs'

const PORT_A = +(process.env.RT_PORT_A || 8157)
const PORT_B = +(process.env.RT_PORT_B || 8158)
const CONTAINER = 'bb-rtshared'
const DB_PORT = 5492
const BIN = process.env.BB_BIN || '/tmp/bloodbase-8157'
let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) { failed++; console.log(`FAIL ${name}${detail ? '  ' + String(detail).slice(0, 300) : ''}`) }
  else console.log(`ok   ${name}`)
}
const docker = (args, input) => spawnSync('docker', args, { input, encoding: 'utf8', maxBuffer: 32 << 20 })
const psql = (sql, user = 'supabase_admin') => {
  const r = docker(['exec', '-i', '-e', 'PGPASSWORD=spec', CONTAINER, 'psql', '-h', '127.0.0.1', '-U', user, '-d', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1'], sql)
  if (r.status !== 0) throw new Error((r.stderr || 'psql failed').trim())
  return r.stdout.trim()
}

const FIXTURE = `
CREATE TABLE realtime.messages (
    topic text NOT NULL,
    extension text NOT NULL,
    payload jsonb,
    event text,
    private boolean DEFAULT false,
    updated_at timestamp without time zone NOT NULL DEFAULT (timezone('utc', clock_timestamp())),
    inserted_at timestamp without time zone NOT NULL DEFAULT (timezone('utc', clock_timestamp())),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    binary_payload bytea,
    skip_broadcast boolean NOT NULL DEFAULT false,
    expires_at timestamp without time zone,
    CONSTRAINT messages_payload_exclusive CHECK (payload IS NULL OR binary_payload IS NULL),
    PRIMARY KEY (id, inserted_at)
) PARTITION BY RANGE (inserted_at);
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON realtime.messages TO anon, authenticated, service_role;
GRANT ALL ON TABLE realtime.messages TO postgres;
GRANT USAGE ON SCHEMA realtime TO anon, authenticated, service_role, postgres;
CREATE FUNCTION realtime.to_regrole(role_name text) RETURNS regrole LANGUAGE sql IMMUTABLE AS $$ SELECT role_name::regrole $$;
CREATE FUNCTION realtime.topic() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('realtime.topic', true), '') $$;
CREATE FUNCTION realtime.send(payload jsonb, event text, topic text, private boolean DEFAULT true) RETURNS void LANGUAGE plpgsql AS $$
DECLARE message_id uuid := gen_random_uuid(); out_payload jsonb := payload;
BEGIN
  BEGIN
    IF jsonb_typeof(payload) = 'object' AND NOT (payload ? 'id') THEN out_payload := jsonb_set(payload, '{id}', to_jsonb(message_id), true); END IF;
    PERFORM set_config('realtime.topic', topic, true);
    INSERT INTO realtime.messages (id, payload, event, topic, private, extension) VALUES (message_id, out_payload, event, topic, private, 'broadcast');
  EXCEPTION WHEN OTHERS THEN RAISE WARNING 'WarnSendingBroadcastMessage: %', SQLERRM; END;
END; $$;
CREATE FUNCTION realtime.authorize(
    role_name text, topic_name text, claims text, sub text, headers text,
    read_extensions text[], write_extensions text[],
    OUT read_allowed boolean[], OUT write_allowed boolean[]
) RETURNS record LANGUAGE plpgsql AS $$
DECLARE
    at timestamp without time zone := (now() AT TIME ZONE 'utc');
    probe_ids uuid[] := '{}'; n int; i int; ok boolean; visible boolean;
BEGIN
    read_allowed := '{}'; write_allowed := '{}';
    n := coalesce(array_length(read_extensions, 1), 0);
    BEGIN
        FOR i IN 1..n LOOP probe_ids := array_append(probe_ids, gen_random_uuid()); END LOOP;
        IF n > 0 THEN
            INSERT INTO realtime.messages (id, topic, extension, inserted_at, updated_at)
            SELECT p, topic_name, e, at, at FROM unnest(probe_ids, read_extensions) AS probes(p, e);
        END IF;
        PERFORM set_config('role', role_name, true);
        PERFORM set_config('realtime.topic', topic_name, true);
        PERFORM set_config('request.jwt.claims', coalesce(claims, '{}'), true);
        PERFORM set_config('request.jwt.claim.sub', coalesce(sub, ''), true);
        PERFORM set_config('request.jwt.claim.role', coalesce(role_name, ''), true);
        PERFORM set_config('request.headers', coalesce(headers, '{}'), true);
        FOR i IN 1..n LOOP
            SELECT EXISTS (SELECT 1 FROM realtime.messages m WHERE m.id = probe_ids[i]) INTO visible;
            read_allowed := array_append(read_allowed, visible);
        END LOOP;
        n := coalesce(array_length(write_extensions, 1), 0);
        FOR i IN 1..n LOOP
            BEGIN INSERT INTO realtime.messages (topic, extension, inserted_at, updated_at) VALUES (topic_name, write_extensions[i], at, at); ok := true;
            EXCEPTION WHEN OTHERS THEN ok := false; END;
            write_allowed := array_append(write_allowed, ok);
        END LOOP;
        RAISE EXCEPTION USING ERRCODE = 'RT001';
    EXCEPTION WHEN SQLSTATE 'RT001' THEN NULL;
    WHEN OTHERS THEN read_allowed := '{}'; write_allowed := '{}';
    END;
END; $$;
DO $part$
DECLARE today date := (now() AT TIME ZONE 'utc')::date; d date;
BEGIN
  FOR i IN -1..7 LOOP
    d := today + i;
    BEGIN
      EXECUTE format('CREATE TABLE realtime.%I PARTITION OF realtime.messages FOR VALUES FROM (%L) TO (%L)',
        'messages_' || to_char(d, 'YYYY_MM_DD'), d, d + 1);
    EXCEPTION WHEN duplicate_table OR invalid_object_definition THEN NULL;
    END;
  END LOOP;
END $part$;
DROP PUBLICATION IF EXISTS supabase_realtime;
CREATE PUBLICATION supabase_realtime;
CREATE PUBLICATION supabase_realtime_messages_publication FOR TABLE realtime.messages WHERE (NOT skip_broadcast) WITH (publish = 'insert', publish_via_partition_root = true);
DROP POLICY IF EXISTS sup_read ON realtime.messages;
CREATE POLICY sup_read ON realtime.messages FOR SELECT TO authenticated USING (realtime.topic() = 'sup_room');
DROP POLICY IF EXISTS sup_write ON realtime.messages;
CREATE POLICY sup_write ON realtime.messages FOR INSERT TO authenticated WITH CHECK (realtime.topic() = 'sup_room');
`

let children = []
function startServer(port, logPath) {
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: String(DB_PORT), POSTGRES_USER: 'postgres',
    POSTGRES_PASSWORD: 'spec', POSTGRES_DB: 'postgres',
    JWT_SECRET: 'reallyreallyreallyreallyverysafe', BLOODBASE_PORT: String(port),
    BLOODBASE_SUPERVISE: 'false', BLOODBASE_REQUIRE_APIKEY: 'false',
  }
  const log = fs.openSync(logPath, 'w')
  const child = spawn(BIN, [], { env, cwd: '/tmp', stdio: ['ignore', log, log] })
  children.push(child)
  return child
}
async function waitUp(port) {
  for (let i = 0; i < 100; i++) {
    await sleep(100)
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return true } catch {}
  }
  return false
}
async function stopAll() {
  for (const c of children) if (c.exitCode === null) {
    const gone = new Promise(r => c.once('exit', r))
    c.kill('SIGTERM')
    await Promise.race([gone, sleep(2000)])
    if (c.exitCode === null) c.kill('SIGKILL')
  }
  children = []
}
const realtimeLines = logPath => fs.readFileSync(logPath, 'utf8').split('\n').filter(l => l.startsWith('bloodbase realtime:'))
const hasGrant = lines => lines.length === 1 && /lacks CREATE on schema realtime/.test(lines[0]) &&
  lines[0].includes('GRANT USAGE, CREATE ON SCHEMA realtime TO postgres')

try {
  docker(['rm', '-f', CONTAINER])
  const run = docker(['run', '-d', '--name', CONTAINER, '-e', 'POSTGRES_PASSWORD=spec', '-p', `127.0.0.1:${DB_PORT}:5432`, 'supabase/postgres:17.6.1.136'])
  if (run.status !== 0) throw new Error(run.stderr)
  for (let i = 0; i < 60; i++) {
    try { psql('select 1'); break } catch { await sleep(500) }
  }
  await sleep(1500)
  psql("alter role authenticator password 'spec'; alter role supabase_auth_admin password 'spec'; alter role supabase_storage_admin password 'spec';")

  // 1. Bare Supabase image: schema realtime exists, owned by another role, without our objects.
  startServer(PORT_A, '/tmp/bb-supabase-a.log')
  const up1 = await waitUp(PORT_A)
  check('bare Supabase image: server starts', up1)
  await stopAll()
  const fresh = realtimeLines('/tmp/bb-supabase-a.log')
  check('bare Supabase image: exactly one line names the missing right and its GRANT', hasGrant(fresh), fresh.join(' | '))

  // 2. Supabase's own objects exist, still owned by supabase_admin and postgres cannot create in realtime.
  psql(FIXTURE)
  const shape = () => psql("select md5(string_agg(p.proname || pg_get_functiondef(p.oid), '' order by p.proname, p.oid)) from pg_proc p where pronamespace = 'realtime'::regnamespace")
  const beforeShape = shape()
  startServer(PORT_A, '/tmp/bb-supabase-a.log')
  startServer(PORT_B, '/tmp/bb-supabase-b.log')
  const upA = await waitUp(PORT_A), upB = await waitUp(PORT_B)
  check('Supabase-shaped database: two servers start', upA && upB)
  const linesA = realtimeLines('/tmp/bb-supabase-a.log')
  const linesB = realtimeLines('/tmp/bb-supabase-b.log')
  check('Supabase-shaped database: one copy of the GRANT line per server', hasGrant(linesA) && hasGrant(linesB), `${linesA.length}/${linesB.length}`)

  const srv = port => ({ port, wsPath: '/realtime/v1/socket/websocket' })
  const client = async port => {
    const c = new RawWS(srv(port), {})
    await c.connect()
    const join = async (topic, config, extra = {}) => {
      const ref = String(Math.random())
      c.push(ref, 'realtime:' + topic, 'phx_join', { config, ...extra })
      await waitFor(() => c.messages.some(m => m.ref === ref), 5000)
      return c.messages.find(m => m.ref === ref)?.payload
    }
    return { c, join }
  }
  const a = await client(PORT_A), b = await client(PORT_B)
  const pubA = await a.join('sup_pub', { broadcast: { self: true } })
  const pubB = await b.join('sup_pub', { broadcast: { self: true } })
  check('existing realtime.messages accepts a public join', pubA?.status === 'ok' && pubB?.status === 'ok')
  const user = token('authenticated', 'sup-u1')
  const privCfg = { private: true, broadcast: { self: true, ack: true } }
  const invA = await a.join('sup_room', privCfg, { access_token: user })
  const invB = await b.join('sup_room', privCfg, { access_token: user })
  check('private channel works through existing realtime.authorize and realtime.topic', invA?.status === 'ok' && invB?.status === 'ok', JSON.stringify([invA, invB]))
  await sleep(700)
  const big = 'q'.repeat(20000)
  a.c.push('10', 'realtime:sup_pub', 'broadcast', { type: 'broadcast', event: 'big', payload: { text: big } })
  a.c.push('11', 'realtime:sup_room', 'broadcast', { type: 'broadcast', event: 'secret', payload: { x: 1 } })
  await waitFor(() => b.c.messages.some(m => m.event === 'broadcast' && m.payload?.event === 'big') &&
    b.c.messages.some(m => m.event === 'broadcast' && m.payload?.event === 'secret'), 8000)
  const gotBig = b.c.messages.find(m => m.event === 'broadcast' && m.payload?.event === 'big')?.payload?.payload?.text
  check('a large broadcast over 8 kB crosses servers through realtime.messages', gotBig === big)
  check('a private broadcast crosses servers with existing policies', b.c.messages.filter(m => m.event === 'broadcast' && m.payload?.event === 'secret').length === 1)
  psql("select realtime.send('{\"s\":1}'::jsonb, 'sqlsup', 'sup_pub', false);")
  await waitFor(() => b.c.messages.some(m => m.event === 'broadcast' && m.payload?.event === 'sqlsup'), 8000)
  check('existing realtime.send reaches the other server', b.c.messages.filter(m => m.event === 'broadcast' && m.payload?.event === 'sqlsup').length === 1)
  check('no relay table was created without CREATE on schema realtime', psql("select (to_regclass('realtime.bloodbase_relay') is null)::text") === 'true')
  check('the large message was stored in realtime.messages as a short-lived relay row',
    +psql("select count(*) from realtime.messages where extension = 'bloodbase_relay'") >= 1)
  check('existing realtime functions were not changed', shape() === beforeShape)
  await stopAll()
  check('Supabase-shaped database: one GRANT line after the run too',
    hasGrant(realtimeLines('/tmp/bb-supabase-a.log')), realtimeLines('/tmp/bb-supabase-a.log').join(' | '))
} catch (e) {
  check('supabase test finished', false, e.stack || e.message)
} finally {
  await stopAll()
  docker(['rm', '-f', CONTAINER])
}
console.log(failed ? `\nFAILED ${failed} check(s)` : '\nALL PASS')
process.exit(failed ? 1 : 0)
