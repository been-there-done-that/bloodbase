// `bloodbase grant-realtime` on a Supabase-shaped database: its own database zz_grant on
// 127.0.0.1:5455, its own server on 8290, and a role of its own so no existing role's
// attributes or memberships are changed.
//   node tests/grant_realtime.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { RawWS, token, sleep, waitFor, SERVICE_KEY } from './realtime_lib.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const BIN = path.join(os.tmpdir(), `bloodbase-grant-realtime-${process.pid}`)
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-grant-realtime-'))
const ADMIN_URL = 'postgres://supabase_admin:spec@127.0.0.1:5455/postgres?sslmode=disable'
const DB_URL = 'postgres://zz_grant_role:spec@127.0.0.1:5455/zz_grant?sslmode=disable'
const PORT = 8290
const DB = 'zz_grant'
const ROLE = 'zz_grant_role'
const PASS = 'spec'
const SECRET = 'reallyreallyreallyreallyverysafe'
let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`PASS ${name}`) }
  else { fail++; console.log(`FAIL ${name}${detail ? '  ' + String(detail).slice(0, 400) : ''}`) }
}
const psql = (db, sql, user = 'supabase_admin') => {
  const r = execFileSync('psql', ['-h', '127.0.0.1', '-p', '5455', '-U', user, '-d', db, '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
    env: { ...process.env, PGPASSWORD: PASS }, encoding: 'utf8', maxBuffer: 16 << 20
  })
  return r.trim()
}
const run = (args, extra = {}) => {
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '5455', POSTGRES_USER: ROLE,
    POSTGRES_PASSWORD: PASS, POSTGRES_DB: DB, JWT_SECRET: SECRET,
    ...extra
  }
  return spawnSync(BIN, args, { env, encoding: 'utf8', maxBuffer: 4 << 20 })
}
const ADMIN_ENV = { BLOODBASE_ADMIN_DB_URL: ADMIN_URL }

// Full catalogue view of anon/authenticated rights plus our role's memberships.
const CATALOG = `
SELECT md5(coalesce(string_agg(x, '' ORDER BY x), '')) FROM (
  SELECT 'role|' || rolname || '|' || rolsuper || '|' || rolinherit || '|' || rolcreaterole ||
    '|' || rolcreatedb || '|' || rolcanlogin || '|' || rolreplication || '|' || rolbypassrls ||
    '|' || coalesce(rolconfig::text, '') AS x FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
  UNION ALL
  SELECT 'member|' || r.rolname || '|' || m.rolname || '|' || am.admin_option || '|' ||
    am.inherit_option || '|' || am.set_option FROM pg_auth_members am
    JOIN pg_roles r ON r.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
    WHERE r.rolname IN ('anon', 'authenticated') OR m.rolname IN ('anon', 'authenticated')
  UNION ALL
  SELECT 'acl|ns|' || n.nspname || '|' || g.rolname || '|' || a.privilege_type || '|' || a.is_grantable
    FROM pg_namespace n, aclexplode(n.nspacl) a JOIN pg_roles g ON g.oid = a.grantee
    WHERE g.rolname IN ('anon', 'authenticated')
  UNION ALL
  SELECT 'acl|rel|' || n.nspname || '.' || c.relname || '|' || g.rolname || '|' ||
    a.privilege_type || '|' || a.is_grantable
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
    JOIN pg_roles g ON g.oid = a.grantee WHERE g.rolname IN ('anon', 'authenticated')
  UNION ALL
  SELECT 'acl|fn|' || n.nspname || '.' || p.proname || '|' || g.rolname || '|' ||
    a.privilege_type || '|' || a.is_grantable
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace, aclexplode(p.proacl) a
    JOIN pg_roles g ON g.oid = a.grantee WHERE g.rolname IN ('anon', 'authenticated')
  UNION ALL
  SELECT 'policy|' || polname || '|' || polcmd::text || '|' || coalesce(pg_get_expr(polqual, polrelid), '') ||
    '|' || coalesce(pg_get_expr(polwithcheck, polrelid), '') || '|' || coalesce(polroles::regrole[]::text, '')
    FROM pg_policy WHERE polrelid = to_regclass('realtime.messages')
) t`
const RIGHTS = `SELECT coalesce(string_agg(r.rolname || ':' || m.rolname || ':' || am.admin_option ||
  ':' || am.inherit_option || ':' || am.set_option, ',' ORDER BY r.rolname, m.rolname), '')
  FROM pg_auth_members am JOIN pg_roles r ON r.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
  WHERE r.rolname = 'supabase_realtime_admin' OR m.rolname = '${ROLE}'`
const GRANTS = `SELECT coalesce(string_agg(n.nspname || '=' || n.nspacl::text, ',' ORDER BY n.nspname), '') FROM pg_namespace n WHERE n.nspname = 'realtime'`

const FIXTURE = `
CREATE SCHEMA IF NOT EXISTS realtime AUTHORIZATION supabase_admin;
GRANT USAGE ON SCHEMA realtime TO anon, authenticated, service_role, supabase_realtime_admin;
GRANT USAGE, CREATE ON SCHEMA realtime TO supabase_realtime_admin;
CREATE TABLE realtime.messages (
    topic text NOT NULL, extension text NOT NULL, payload jsonb, event text,
    private boolean DEFAULT false,
    updated_at timestamp without time zone NOT NULL DEFAULT (timezone('utc', clock_timestamp())),
    inserted_at timestamp without time zone NOT NULL DEFAULT (timezone('utc', clock_timestamp())),
    id uuid NOT NULL DEFAULT gen_random_uuid(), binary_payload bytea,
    skip_broadcast boolean NOT NULL DEFAULT false, expires_at timestamp without time zone,
    CONSTRAINT messages_payload_exclusive CHECK (payload IS NULL OR binary_payload IS NULL),
    PRIMARY KEY (id, inserted_at)
) PARTITION BY RANGE (inserted_at);
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE realtime.messages OWNER TO supabase_realtime_admin;
GRANT SELECT, INSERT, UPDATE ON realtime.messages TO anon, authenticated, service_role;
GRANT ALL ON TABLE realtime.messages TO ${ROLE} WITH GRANT OPTION;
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
    read_extensions text[], write_extensions text[], OUT read_allowed boolean[], OUT write_allowed boolean[]
) RETURNS record LANGUAGE plpgsql AS $$
DECLARE at timestamp without time zone := (now() AT TIME ZONE 'utc');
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
      BEGIN INSERT INTO realtime.messages (topic, extension, inserted_at, updated_at)
        VALUES (topic_name, write_extensions[i], at, at); ok := true;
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
ALTER FUNCTION realtime.to_regrole(text) OWNER TO supabase_realtime_admin;
ALTER FUNCTION realtime.topic() OWNER TO supabase_realtime_admin;
ALTER FUNCTION realtime.send(jsonb,text,text,boolean) OWNER TO supabase_realtime_admin;
ALTER FUNCTION realtime.authorize(text,text,text,text,text,text[],text[]) OWNER TO supabase_realtime_admin;
DO $do$ BEGIN
  EXECUTE 'ALTER TABLE realtime.subscription OWNER TO supabase_realtime_admin';
EXCEPTION WHEN undefined_table THEN NULL; END $do$;
CREATE POLICY sup_read ON realtime.messages FOR SELECT TO authenticated USING (realtime.topic() = 'sup_room');
CREATE POLICY sup_write ON realtime.messages FOR INSERT TO authenticated WITH CHECK (realtime.topic() = 'sup_room');
`

let server = null
let logPath = path.join(WORK, 'server.log')
const stopServer = async () => {
  if (server && server.exitCode === null) {
    const gone = new Promise(r => server.once('exit', r))
    server.kill('SIGTERM')
    await Promise.race([gone, sleep(2000)])
    if (server.exitCode === null) server.kill('SIGKILL')
  }
  server = null
}
const startServer = async () => {
  await stopServer()
  logPath = path.join(WORK, `server-${Date.now()}.log`)
  const log = fs.openSync(logPath, 'w')
  server = spawn(BIN, [], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, BLOODBASE_STORAGE_DIR: path.join(WORK, 'storage'),
      POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '5455', POSTGRES_USER: ROLE,
      POSTGRES_PASSWORD: PASS, POSTGRES_DB: DB, JWT_SECRET: SECRET,
      BLOODBASE_PORT: String(PORT), BLOODBASE_SUPERVISE: 'false', BLOODBASE_SETUP: 'false', BLOODBASE_REQUIRE_APIKEY: 'false'
    },
    cwd: WORK, stdio: ['ignore', log, log]
  })
  for (let i = 0; i < 100; i++) {
    await sleep(100)
    try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) { fs.closeSync(log); return } } catch {}
  }
  fs.closeSync(log)
  throw new Error('server did not start')
}
const lines = () => fs.readFileSync(logPath, 'utf8').split('\n').filter(l => l.startsWith('bloodbase realtime:'))
const client = async () => {
  const c = new RawWS({ port: PORT, wsPath: '/realtime/v1/socket/websocket' }, {})
  await c.connect()
  const join = async (topic, config, extra = {}) => {
    const ref = String(Math.random())
    c.push(ref, 'realtime:' + topic, 'phx_join', { config, ...extra })
    await waitFor(() => c.messages.some(m => m.ref === ref), 5000)
    return c.messages.find(m => m.ref === ref)?.payload
  }
  return { c, join }
}
const sendSql = (payload, topic, privateMsg) => {
  psql(DB, `select realtime.send('${JSON.stringify(payload)}'::jsonb, 'sql_ev', '${topic}', ${privateMsg})`, ROLE)
}
const sendRest = async (topic) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/realtime/v1/api/broadcast`, {
    method: 'POST',
    headers: { apikey: SERVICE_KEY, 'Content-Type': 'application/json', 'X-Bloodbase': '1' },
    body: JSON.stringify({ messages: [{ topic, event: 'rest_ev', payload: { k: 'rest' }, private: false }] })
  })
  return r.status
}

// Restores everything this test touched, even on failure. Only sessions in `postgres` or
// `zz_grant`, and only sessions of our own role, are ever terminated.
async function cleanup() {
  await stopServer()
  try {
    psql('template1', `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${DB}' and pid <> pg_backend_pid()`)
    psql('template1', `drop database if exists ${DB}`)
  } catch (e) { console.log('cleanup database:', e.message.split('\n')[0]) }
  try {
    psql('template1', `select pg_terminate_backend(pid) from pg_stat_activity where usename = '${ROLE}' and pid <> pg_backend_pid()`)
    psql('template1', `drop role if exists ${ROLE}`)
  } catch (e) { console.log('cleanup role:', e.message.split('\n')[0]) }
  try { fs.rmSync(WORK, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(BIN, { force: true }) } catch {}
}

try {
  execFileSync('blood', ['build', '-o', BIN], { cwd: ROOT, stdio: 'pipe' })
  // Own role: membership is granted to this role, never to postgres or another existing role.
  psql('template1', `select pg_terminate_backend(pid) from pg_stat_activity where usename = '${ROLE}' and pid <> pg_backend_pid()`)
  psql('template1', `drop role if exists ${ROLE}`)
  psql('template1', `create role ${ROLE} login password '${PASS}' inherit bypassrls`)
  psql('template1', `grant anon, authenticated, service_role to ${ROLE}`)
  // Same template as the realtime part of tools/stack.sh; terminate only `postgres` sessions.
  psql('template1', `select pg_terminate_backend(pid) from pg_stat_activity where datname = 'postgres' and pid <> pg_backend_pid()`)
  psql('template1', `drop database if exists ${DB}`)
  psql('template1', `create database ${DB} template postgres owner postgres`)
  psql(DB, `grant create on database ${DB} to ${ROLE}; revoke create on schema realtime from ${ROLE}`)
  psql(DB, FIXTURE)

  const catalogBefore = psql(DB, CATALOG)
  const rightsBefore = psql('template1', RIGHTS)
  const grantsBefore = psql(DB, GRANTS)
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10).replace(/-/g, '_')

  await startServer()
  const startLines = lines()
  check('server start names the command and missing right',
    startLines.length === 1 && startLines[0].includes('lacks CREATE on schema realtime') && startLines[0].includes('bloodbase grant-realtime'),
    startLines.join(' | '))
  const beforeCheck = run(['check'])
  check('check reports the missing realtime rights with the command',
    beforeCheck.status === 1 && beforeCheck.stdout.includes('realtime rights:') && beforeCheck.stdout.includes('bloodbase grant-realtime'),
    beforeCheck.stdout + beforeCheck.stderr)

  // Before: SQL and REST broadcasts are lost; private channel RLS still applies.
  const c1 = await client()
  const pubJoin = await c1.join('zz_pub', { broadcast: { self: true } })
  const user = token('authenticated', 'u1')
  const privOk = await c1.join('sup_room', { private: true, broadcast: { self: true } }, { access_token: user })
  const privDenied = await c1.join('other_room', { private: true, broadcast: { self: true } }, { access_token: user })
  check('private channel join obeys RLS before the grant',
    privOk?.status === 'ok' && privDenied?.status === 'error', `${JSON.stringify(privOk)} ${JSON.stringify(privDenied)}`)
  sendSql({ k: 'before' }, 'zz_pub', false)
  const restBefore = await sendRest('zz_pub')
  await sleep(1200)
  check('before: SQL and REST broadcasts are lost',
    restBefore === 202 && !c1.c.messages.some(m => m.event === 'broadcast' && m.payload?.event === 'sql_ev') &&
    !c1.c.messages.some(m => m.event === 'broadcast' && m.payload?.event === 'rest_ev'),
    `rest=${restBefore} events=${c1.c.messages.filter(m => m.event === 'broadcast').map(m => m.payload?.event)}`)
  c1.c.socket.end()

  // --yes missing changes nothing; plain URI argument is refused without leaking the password.
  const dry = run(['grant-realtime', '--admin-url', ADMIN_URL], ADMIN_ENV)
  check('--yes missing only prints statements and changes nothing',
    dry.status === 0 && dry.stdout.includes('GRANT USAGE ON SCHEMA realtime TO "zz_grant_role";') &&
    dry.stdout.includes('GRANT supabase_realtime_admin TO "zz_grant_role" WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;') &&
    dry.stdout.includes('no changes were made') &&
    psql('template1', RIGHTS) === rightsBefore && psql(DB, CATALOG) === catalogBefore && psql(DB, GRANTS) === grantsBefore,
    dry.stdout + dry.stderr)
  const plain = run(['grant-realtime', '--yes', '--admin-url', ADMIN_URL])
  const plainOut = plain.stdout + plain.stderr
  check('plain --admin-url URI is refused without printing the password',
    plain.status === 1 && plainOut.includes('--admin-url') && !plainOut.includes('supabase_admin') &&
    psql('template1', RIGHTS) === rightsBefore, plainOut)

  const weak = run(['grant-realtime', '--yes'], { BLOODBASE_ADMIN_DB_URL: DB_URL })
  const weakOut = weak.stdout + weak.stderr
  check('login without enough rights gives a clear error and changes nothing',
    weak.status === 1 && weakOut.includes('42501') && weakOut.includes('superuser') &&
    !weakOut.includes(PASS) && psql('template1', RIGHTS) === rightsBefore, weakOut)

  // Apply with the administrator's login for this one run.
  const applied = run(['grant-realtime', '--yes'], ADMIN_ENV)
  check('grant-realtime --yes applies the statements',
    applied.status === 0 && applied.stdout.includes('realtime rights granted to zz_grant_role'),
    applied.stdout + applied.stderr)
  const afterCheck = run(['check'])
  check('check passes after the grant', afterCheck.status === 0 && afterCheck.stdout.includes('ok       realtime rights:'), afterCheck.stdout)
  check('anon and authenticated catalogue is unchanged',
    psql(DB, CATALOG) === catalogBefore, `${catalogBefore} -> ${psql(DB, CATALOG)}`)
  check('membership is inherited without SET ROLE or ADMIN OPTION',
    psql('template1', RIGHTS).includes('supabase_realtime_admin:zz_grant_role:false:true:false'),
    psql('template1', RIGHTS))
  const setRoleAttempt = spawnSync('psql', ['-h', '127.0.0.1', '-p', '5455', '-U', ROLE, '-d', DB, '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', 'set role supabase_realtime_admin'], {
    env: { ...process.env, PGPASSWORD: PASS }, encoding: 'utf8'
  })
  check('SET ROLE supabase_realtime_admin is refused', setRoleAttempt.status !== 0 && setRoleAttempt.stderr.includes('permission denied'))

  // Tomorrow's partition is made by the server itself; SQL/REST broadcasts arrive.
  psql(DB, `drop table realtime.messages_${tomorrow}`)
  await startServer()
  check('server start message is gone', lines().length === 0, lines().join(' | '))
  check('server made tomorrow\'s partition', psql(DB, `select to_regclass('realtime.messages_${tomorrow}')`) === `realtime.messages_${tomorrow}`)
  check('server made the unsent index and publication',
    psql(DB, "select to_regclass('realtime.messages_unsent') is not null and exists(select 1 from pg_publication where pubname='supabase_realtime_messages_publication')") === 't')

  const c2 = await client()
  check('public channel joins after the grant', (await c2.join('zz_pub', { broadcast: { self: true } }))?.status === 'ok')
  const privAfterOk = await c2.join('sup_room', { private: true, broadcast: { self: true } }, { access_token: user })
  const privAfterDenied = await c2.join('other_room', { private: true, broadcast: { self: true } }, { access_token: user })
  check('private channel keeps its RLS after the grant',
    privAfterOk?.status === 'ok' && privAfterDenied?.status === 'error',
    `${JSON.stringify(privAfterOk)} ${JSON.stringify(privAfterDenied)}`)
  sendSql({ k: 'after' }, 'zz_pub', false)
  const restAfter = await sendRest('zz_pub')
  await waitFor(() => c2.c.messages.some(m => m.event === 'broadcast' && m.payload?.event === 'sql_ev') &&
    c2.c.messages.some(m => m.event === 'broadcast' && m.payload?.event === 'rest_ev'), 6000)
  check('after: broadcasts from SQL and REST arrive',
    restAfter === 202 && c2.c.messages.some(m => m.event === 'broadcast' && m.payload?.event === 'sql_ev') &&
    c2.c.messages.some(m => m.event === 'broadcast' && m.payload?.event === 'rest_ev'),
    `rest=${restAfter} events=${c2.c.messages.filter(m => m.event === 'broadcast').map(m => m.payload?.event)}`)
  c2.c.socket.end()

  // Second run with --admin-url @FILE changes nothing.
  const urlFile = path.join(WORK, 'admin.url')
  fs.writeFileSync(urlFile, ADMIN_URL + '\n', { mode: 0o600 })
  const rightsAfter = psql('template1', RIGHTS)
  const grantsAfter = psql(DB, GRANTS)
  const catalogAfter = psql(DB, CATALOG)
  const again = run(['grant-realtime', '--yes', `--admin-url=@${urlFile}`], { BLOODBASE_ADMIN_DB_URL: '' })
  check('second run via --admin-url @FILE changes no rights',
    again.status === 0 && psql('template1', RIGHTS) === rightsAfter &&
    psql(DB, GRANTS) === grantsAfter && psql(DB, CATALOG) === catalogAfter,
    again.stdout + again.stderr)
  // --admin-url - (standard input) also works, again without changing anything.
  const stdinRun = spawnSync(BIN, ['grant-realtime', '--yes', '--admin-url', '-'], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '5455',
      POSTGRES_USER: ROLE, POSTGRES_PASSWORD: PASS, POSTGRES_DB: DB, JWT_SECRET: SECRET },
    input: ADMIN_URL + '\n', encoding: 'utf8'
  })
  check('administrator URI from standard input works and changes no rights',
    stdinRun.status === 0 && stdinRun.stdout.includes('realtime rights granted') &&
    psql('template1', RIGHTS) === rightsAfter && psql(DB, CATALOG) === catalogAfter,
    stdinRun.stdout + stdinRun.stderr)
  const allOut = [dry, plain, weak, applied, again, stdinRun].map(r => r.stdout + r.stderr)
  check('no secret appears in any command output',
    !allOut.some(t => t.includes('supabase_admin') || t.includes(':spec@')),
    String(allOut.map((t, i) => `${i}:${t.includes('supabase_admin') ? 'admin' : ''}${t.includes(':spec@') ? 'pass' : ''}`)))
} catch (e) {
  try { console.log('server log:', fs.readFileSync(logPath, 'utf8').slice(0, 2000)) } catch {}
  check('grant-realtime test finished', false, e.stack || e.message)
} finally {
  await cleanup()
}
console.log(fail ? `\nFAILED ${fail} check(s), ${pass} passed` : `\nALL PASS (${pass})`)
process.exit(fail ? 1 : 0)
