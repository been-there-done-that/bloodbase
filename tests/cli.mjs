// End-to-end CLI tests: every command right and wrong, plus a real Supabase import.
// Uses the dev stack's PostgreSQL on 127.0.0.1:5455 and the two ports 8147 and 8149.
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.resolve(import.meta.dirname, '..');
const BIN = path.join(os.tmpdir(), `bloodbase-cli-test-${process.pid}`);
const PGHOST = '127.0.0.1';
const PGPORT = 5455;
const PGUSER = 'supabase_admin';
const PGPASS = 'spec';
const SRCDB = 'zz_cli_src';
const DSTDB = 'zz_cli_dst';
const SRC_ROLE = 'zz_cli_src_reader';
const SRC_PASS = 'p@ss:word/#%+';
const SRC_URI = `postgres://${SRC_ROLE}:${encodeURIComponent(SRC_PASS)}@${PGHOST}:${PGPORT}/${SRCDB}`;
const JWT = 'reallyreallyreallyreallyverysafe';
// No helper port has a fixed default: every port not chosen by the caller is claimed
// from the OS, so no port depends on another variable or on leftover state.
let MOCK_PORT = 0;
let SERVER_PORT = 0;
let HOSTILE_PORT = 0;
let REC_PORT = 0;
let REC2_PORT = 0;
let LIST_PORT = 0;
async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}
async function assignPorts() {
  const chosen = [
    ['CLI_TEST_MOCK_PORT', (p) => { MOCK_PORT = p }],
    ['CLI_TEST_PORT', (p) => { SERVER_PORT = p }],
    ['CLI_TEST_HOSTILE_PORT', (p) => { HOSTILE_PORT = p }],
    ['CLI_TEST_REC_PORT', (p) => { REC_PORT = p }],
    ['CLI_TEST_REC2_PORT', (p) => { REC2_PORT = p }],
    ['CLI_TEST_LIST_PORT', (p) => { LIST_PORT = p }],
  ]
  const used = new Set();
  for (const [name, set] of chosen) {
    let port = process.env[name] ? Number(process.env[name]) : await freePort();
    if (!Number.isInteger(port) || port < 1 || port > 65535 || used.has(port)) {
      throw new Error(`invalid or duplicate port for ${name}: ${port}`)
    }
    used.add(port);
    set(port);
  }
}
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-cli-'));

const FILES = {
  'cli-files': {
    'hello.txt': 'hello from supabase\n',
    '-leading-dash.txt': 'dash file content',
    'quotes "and" \'single\'.txt': 'quoted name payload',
    'nested/a b/c d.txt': 'nested spaces',
    'empty.bin': '',
    'weird\nline.txt': 'newline name',
  },
  'cli-private': {
    'secret.txt': 'private bucket file',
    '11111111-1111-4111-8111-111111111111/own.txt': 'own folder data',
    '33333333-3333-4333-8333-333333333333/other.txt': 'other folder data',
  },
};
const BUCKETS = [
  { id: 'cli-files', name: 'cli-files', public: true },
  { id: 'cli-private', name: 'cli-private', public: false },
];
const SRC_KEY = 'test-service-key-7f3a91';
const HOSTILE_FILES = {
  'safe/ok.txt': 'safe content',
  'page2-safe.txt': 'second page content',
  '../../../../auth/v1/admin/users': 'escape attempt',
  '%2e%2e/secret.txt': 'encoded escape attempt',
  'a/%2e%2e/b.txt': 'nested escape attempt',
  './current.txt': 'dot segment',
  'double//slash.txt': 'empty segment',
};

let mockChild = null;
let serverChild = null;
let hostileChild = null;
let recChild = null;
let rec2Child = null;
let listChild = null;
let prefixChild = null;
let noEtagChild = null;
process.on('exit', () => {
  try { prefixChild?.kill('SIGTERM'); } catch {}
  try { serverChild?.kill('SIGTERM'); } catch {}
  try { mockChild?.kill('SIGTERM'); } catch {}
  try { hostileChild?.kill('SIGTERM'); } catch {}
  try { recChild?.kill('SIGTERM'); } catch {}
  try { rec2Child?.kill('SIGTERM'); } catch {}
  try { listChild?.kill('SIGTERM'); } catch {}
  try { noEtagChild?.kill('SIGTERM'); } catch {}
});
let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS ${name}`); }
  else { fail++; failures.push(name + (detail ? `: ${detail}` : '')); console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`); }
}
function psql(db, sql, file = null) {
  const args = ['-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAt'];
  args.push(file ? '-f' : '-c', file || sql);
  return execFileSync('psql', args, { env: { ...process.env, PGPASSWORD: PGPASS }, encoding: 'utf8' });
}
function tryPsql(db, sql) {
  const args = ['-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAt', '-c', sql];
  try {
    return { status: 0, out: execFileSync('psql', args, { env: { ...process.env, PGPASSWORD: PGPASS }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (e) {
    return { status: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}
function baseEnv(extra = {}) {
  return {
    ...process.env,
    POSTGRES_HOST: PGHOST, POSTGRES_PORT: String(PGPORT), POSTGRES_USER: PGUSER,
    POSTGRES_DB: DSTDB, POSTGRES_PASSWORD: PGPASS, JWT_SECRET: JWT,
    BLOODBASE_PORT: String(SERVER_PORT), BLOODBASE_SETUP: 'false', BLOODBASE_SUPERVISE: 'false',
    PGRST_DB_SCHEMAS: 'public', PGRST_DB_ANON_ROLE: 'anon',
    ...extra,
  };
}
function run(args, extraEnv = {}, cwd = ROOT) {
  const out = execFileSync(BIN, args, { env: baseEnv(extraEnv), encoding: 'utf8', cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  return { status: 0, out };
}
function tryRun(args, extraEnv = {}, cwd = ROOT) {
  try {
    const out = execFileSync(BIN, args, { env: baseEnv(extraEnv), encoding: 'utf8', cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, out };
  } catch (e) {
    return { status: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}
async function importWithRss(bin, args, env) {
  const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let peakKb = 0;
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { out += d.toString(); });
  const timer = setInterval(() => {
    try {
      const m = fs.readFileSync(`/proc/${child.pid}/status`, 'utf8').match(/VmHWM:\s+(\d+)\s+kB/);
      if (m) peakKb = Math.max(peakKb, Number(m[1]));
    } catch {}
  }, 30);
  const status = await new Promise((r) => child.on('exit', r));
  clearInterval(timer);
  return { status, out, peakKb };
}
function tryRunStdin(args, input, extraEnv = {}, cwd = ROOT) {
  const r = spawnSync(BIN, args, { env: baseEnv(extraEnv), encoding: 'utf8', cwd, input });
  return { status: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}
function token(role) {
  const b = (x) => Buffer.from(x).toString('base64url');
  const head = b(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b(JSON.stringify({ role, iss: 'supabase', iat: 1700000000, exp: 4102444800 }));
  const sig = require_node_hmac(`${head}.${payload}`);
  return `${head}.${payload}.${sig}`;
}
import { createHmac, createHash } from 'node:crypto';
function require_node_hmac(s) { return createHmac('sha256', JWT).update(s).digest('base64url'); }

function startMockStorage(port = MOCK_PORT) {
  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    if (!auth.includes(SRC_KEY)) { res.writeHead(401); res.end('{}'); return; }
    const p = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    if (req.method === 'GET' && p === '/storage/v1/bucket') {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(BUCKETS)); return;
    }
    const m = p.match(/^\/storage\/v1\/object\/([^/]+)\/([\s\S]+)$/);
    if (req.method === 'GET' && m && m[1] === 'cli-bigsize' && m[2] === 'wrong.bin') {
      const data = Buffer.alloc(7 * 1024 * 1024 + 11, 0x5a);
      const range = req.headers.range;
      const rm = range && range.match(/^bytes=(\d+)-(\d+)$/);
      if (rm) {
        const start = Number(rm[1]); const end = Math.min(Number(rm[2]), data.length - 1);
        const part = data.subarray(start, end + 1);
        res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': `bytes ${start}-${end}/${data.length}`, 'etag': '"bigsize-etag"' });
        res.end(part); return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(data.length), 'etag': '"bigsize-etag"' }); res.end(data); return;
    }
    if (req.method === 'GET' && m) {
      const data = FILES[m[1]]?.[m[2]];
      if (data === undefined) { res.writeHead(404); res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(data); return;
    }
    res.writeHead(404); res.end('{}');
  });
  server.listen(port, '127.0.0.1');
}

function startHostileMock(port = HOSTILE_PORT) {
  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    if (!auth.includes(SRC_KEY)) { res.writeHead(401); res.end('{}'); return; }
    const p = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    if (req.method === 'GET' && p === '/storage/v1/bucket') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ id: 'hostile', name: 'hostile', public: true }, { id: 'broken', name: 'broken', public: false }]));
      return;
    }
    const m = p.match(/^\/storage\/v1\/object\/hostile\/([\s\S]+)$/);
    if (req.method === 'GET' && m) {
      const pad = m[1].match(/^pad\/(\d+)\.txt$/);
      const data = HOSTILE_FILES[m[1]] ?? (pad ? `pad ${Number(pad[1])}` : undefined);
      if (data !== undefined) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(data); return; }
    }
    res.writeHead(404); res.end('{}');
  });
  server.listen(port, '127.0.0.1');
}

let recorderExisting = false;
let ambiguous = false;
function startRecorder(logFile, port = REC_PORT) {
  const objects = new Map();
  const server = http.createServer(async (req, res) => {
    const line = `${req.method} ${req.url}${req.headers['x-upsert'] ? ' x-upsert' : ''}\n`;
    fs.appendFileSync(logFile, line);
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = decodeURIComponent(u.pathname);
    if (p === '/test/ambiguous' && req.method === 'POST') {
      ambiguous = true; res.writeHead(200); res.end('{}'); return;
    }
    if (p === '/test/delete' && req.method === 'POST') {
      objects.delete(u.searchParams.get('path')); recorderExisting = false;
      res.writeHead(200); res.end('{}'); return;
    }
    if (p === '/storage/v1/bucket/broken') { req.socket.destroy(); return; }
    if (req.method === 'GET' && p === '/storage/v1/bucket') {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('[]'); return;
    }
    if (req.method === 'POST' && p === '/storage/v1/bucket') {
      const chunks = []; for await (const c of req) chunks.push(c);
      if (Buffer.concat(chunks).toString('utf8').includes('"broken"')) { req.socket.destroy(); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return;
    }
    if (req.method === 'GET' && p.startsWith('/storage/v1/object/info/hostile/')) {
      const target = p.replace('/storage/v1/object/info/', '/storage/v1/object/');
      if (ambiguous && target === '/storage/v1/object/hostile/page2-safe.txt') { res.writeHead(500); res.end('{}'); return; }
      const exists = (target === '/storage/v1/object/hostile/safe/ok.txt' && recorderExisting) || objects.has(target);
      res.writeHead(exists ? 200 : 404, { 'content-type': 'application/json' });
      res.end(exists ? '{"name":"ok"}' : '{"statusCode":"404","error":"not_found","code":"NoSuchKey"}'); return;
    }
    if ((req.method === 'HEAD' || (req.method === 'GET' && req.headers.range)) && p.startsWith('/storage/v1/object/hostile/')) {
      if (ambiguous && p === '/storage/v1/object/hostile/page2-safe.txt') { res.writeHead(500); res.end(); return; }
      const exists = (p === '/storage/v1/object/hostile/safe/ok.txt' && recorderExisting) || objects.has(p);
      if (req.method === 'GET' && req.headers.range) {
        if (exists) { res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-0/1' }); res.end((objects.get(p) || Buffer.from('x')).subarray(0, 1)); return; }
        res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"statusCode":"404","error":"not_found"}'); return;
      }
      res.writeHead(exists ? 200 : 404); res.end(); return;
    }
    if (req.method === 'GET' && p.startsWith('/storage/v1/object/hostile/')) {
      if (objects.has(p)) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(objects.get(p)); return; }
      res.writeHead(404); res.end('{}'); return;
    }
    if (req.method === 'POST' && p.startsWith('/storage/v1/object/hostile/')) {
      const chunks = []; for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      const exists = (p === '/storage/v1/object/hostile/safe/ok.txt' && recorderExisting) || objects.has(p);
      if (exists && !req.headers['x-upsert']) { res.writeHead(409, { 'content-type': 'application/json' }); res.end('{"statusCode":"409","error":"Duplicate"}'); return; }
      objects.set(p, body);
      if (p === '/storage/v1/object/hostile/safe/ok.txt') recorderExisting = true;
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return;
    }
    res.writeHead(404); res.end('{}');
  });
  server.listen(port, '127.0.0.1');
}

function startListMock(port) {
  let mode = 'ok';
  const server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname;
    if (p.startsWith('/mode/')) { mode = p.slice(6); res.writeHead(200); res.end('{}'); return; }
    if (req.method === 'GET' && p === '/storage/v1/bucket') {
      if (mode === 'bucket500') { res.writeHead(500); res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('[{"id":"b","name":"b","public":true}]'); return;
    }
    res.writeHead(404); res.end('{}');
  });
  server.listen(port, '127.0.0.1');
}

// The importer reads source storage.objects, so hostile and keyset-paging rows live there.
function installHostileRows() {
  const rows = []
  let seq = 0
  const add = (name, data) => {
    const id = `c${String(++seq).padStart(7, '0')}-4111-4111-4111-111111111111`
    rows.push(`('${id}', 'hostile', ${"'" + name.replace(/'/g, "''") + "'"}, '{"size": ${Buffer.byteLength(data)}}')`)
  }
  for (const [name, data] of Object.entries(HOSTILE_FILES)) add(name, data)
  for (let k = 0; k < 120; k++) {
    const name = `pad/${String(k).padStart(3, '0')}.txt`
    add(name, `pad ${k}`)
  }
  psql(SRCDB, `INSERT INTO storage.buckets (id, name, public) VALUES ('hostile','hostile',true), ('broken','broken',false);
    INSERT INTO storage.objects (id, bucket_id, name, metadata) VALUES ${rows.join(',')};`)
}

function clearDestination() {
  psql(DSTDB, `DO $$ DECLARE r record; BEGIN
    FOR r IN SELECT table_schema, table_name FROM information_schema.tables
      WHERE table_type = 'BASE TABLE' AND table_schema NOT IN
        ('pg_catalog','information_schema','extensions','supabase_migrations','vault') LOOP
      EXECUTE format('TRUNCATE %I.%I CASCADE', r.table_schema, r.table_name);
    END LOOP;
  END $$`);
}

function startServer() {
  const child = spawn(BIN, [], { env: baseEnv({ BLOODBASE_SETUP: 'false' }), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  return { child, log: () => log };
}
async function waitHealth() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/health`); if (r.ok) return true; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

const FIXTURE = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${SRC_ROLE}') THEN
    CREATE ROLE ${SRC_ROLE} LOGIN PASSWORD '${SRC_PASS.replace(/'/g, "''")}';
  ELSE ALTER ROLE ${SRC_ROLE} PASSWORD '${SRC_PASS.replace(/'/g, "''")}';
  END IF;
END $$;
GRANT pg_read_all_data TO ${SRC_ROLE};
ALTER ROLE ${SRC_ROLE} BYPASSRLS;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zz_cli_priv_role') THEN
    CREATE ROLE zz_cli_priv_role SUPERUSER BYPASSRLS CREATEROLE REPLICATION LOGIN PASSWORD ' privileged ';
  END IF;
END $$;
CREATE TABLE public.cli_notes (id int primary key, owner uuid, body text);
ALTER TABLE public.cli_notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY cli_notes_select ON public.cli_notes FOR SELECT TO authenticated USING (owner = auth.uid());
GRANT SELECT ON public.cli_notes TO anon, authenticated;
CREATE SCHEMA "weird ""schema\\n-x";
CREATE TABLE "weird ""schema\\n-x"."ev'il;--" (id int primary key, note text);
ALTER TABLE "weird ""schema\\n-x"."ev'il;--" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "weird pol" ON "weird ""schema\\n-x"."ev'il;--" FOR SELECT TO authenticated USING (true);
GRANT USAGE ON SCHEMA "weird ""schema\\n-x" TO authenticated;
GRANT SELECT ON "weird ""schema\\n-x"."ev'il;--" TO authenticated;
CREATE TABLE public."line
break;--" (id int primary key, note text);
ALTER TABLE public."line
break;--" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "newline pol" ON public."line
break;--" FOR SELECT TO authenticated USING (true);
GRANT SELECT ON public."line
break;--" TO authenticated;
CREATE SEQUENCE public.cli_seq;
SELECT setval('public.cli_seq', 7);
CREATE PUBLICATION cli_pub FOR TABLE public.cli_notes;
ALTER PUBLICATION supabase_realtime ADD TABLE public.cli_notes;
ALTER TABLE auth.identities DROP COLUMN provider_id;
ALTER TABLE auth.identities ADD COLUMN zz_extra text DEFAULT 'only on the source', ADD COLUMN provider_id text;
UPDATE auth.identities SET provider_id = user_id::text;
CREATE PUBLICATION cli_pub_cols FOR TABLE public.cli_notes (id, body) WHERE (id > 0)
  WITH (publish = 'insert, update', publish_via_partition_root = true);
CREATE PUBLICATION cli_pub_schema FOR TABLES IN SCHEMA public WITH (publish = 'insert, update, delete');
CREATE PUBLICATION cli_pub_excl FOR TABLE auth.users, auth.audit_log_entries;
INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_sso_user, is_anonymous)
VALUES ('11111111-1111-4111-8111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'cli-old@example.com', extensions.crypt('old-secret-pass', extensions.gen_salt('bf', 10)), now(), now(), now(), '{"provider":"email","providers":["email"]}', '{}', false, false);
INSERT INTO auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
VALUES ('22222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111111', '{"sub":"11111111-1111-4111-8111-111111111111","email":"cli-old@example.com"}', 'email', now(), now(), now());
INSERT INTO public.cli_notes VALUES (1, '11111111-1111-4111-8111-111111111111', 'old user note'), (2, '33333333-3333-4333-8333-333333333333', 'other user note');
INSERT INTO "weird ""schema\\n-x"."ev'il;--" VALUES (1, 'hostile ok');
INSERT INTO public."line
break;--" VALUES (9, 'newline table ok');
INSERT INTO storage.buckets (id, name, public, owner_id) VALUES ('cli-files', 'cli-files', true, ''), ('cli-private', 'cli-private', false, '');
INSERT INTO storage.objects (id, bucket_id, name, metadata) VALUES
  ('aaaaaaa1-1111-4111-8111-111111111111', 'cli-files', 'hello.txt', '{"size": 20, "mimetype": "text/plain"}'),
  ('aaaaaaa2-1111-4111-8111-111111111111', 'cli-files', '-leading-dash.txt', '{"size": 17, "mimetype": "text/plain"}'),
  ('aaaaaaa3-1111-4111-8111-111111111111', 'cli-files', 'quotes "and" ''single''.txt', '{"size": 19, "mimetype": "text/plain"}'),
  ('aaaaaaa4-1111-4111-8111-111111111111', 'cli-files', 'nested/a b/c d.txt', '{"size": 13, "mimetype": "text/plain"}'),
  ('aaaaaaa5-1111-4111-8111-111111111111', 'cli-files', 'empty.bin', '{"size": 0, "mimetype": "application/octet-stream"}'),
  ('aaaaaaa6-1111-4111-8111-111111111111', 'cli-files', 'weird' || chr(10) || 'line.txt', '{"size": 12, "mimetype": "text/plain"}'),
  ('aaaaaaa7-1111-4111-8111-111111111111', 'cli-private', 'secret.txt', '{"size": 19, "mimetype": "text/plain"}'),
  ('aaaaaaa8-1111-4111-8111-111111111111', 'cli-private', '11111111-1111-4111-8111-111111111111/own.txt', '{"size": 15, "mimetype": "text/plain"}'),
  ('aaaaaaa9-1111-4111-8111-111111111111', 'cli-private', '33333333-3333-4333-8333-333333333333/other.txt', '{"size": 17, "mimetype": "text/plain"}');
-- Typical Supabase project: profiles filled by a trigger on auth.users,
-- plus storage policies using auth.uid() and storage.foldername(name).
CREATE TABLE public.profiles (
  id uuid primary key references auth.users on delete cascade,
  display_name text not null
);
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY profiles_select ON public.profiles FOR SELECT TO authenticated USING (auth.uid() = id);
GRANT SELECT ON public.profiles TO authenticated;
INSERT INTO public.profiles VALUES ('11111111-1111-4111-8111-111111111111', 'Old User');
CREATE FUNCTION public.handle_new_user() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
BEGIN
  INSERT INTO public.profiles (id, display_name) VALUES (new.id, 'from-trigger');
  RETURN new;
END $fn$;
CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
CREATE OR REPLACE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $f$
  SELECT (string_to_array(name, '/'))[1 : array_length(string_to_array(name, '/'), 1) - 1] $f$;
CREATE POLICY "own folder select" ON storage.objects FOR SELECT TO authenticated USING (bucket_id = 'cli-private' AND (storage.foldername(name))[1] = auth.uid()::text);
CREATE POLICY "own folder insert" ON storage.objects FOR INSERT TO authenticated WITH CHECK (bucket_id = 'cli-private' AND (storage.foldername(name))[1] = auth.uid()::text);
CREATE POLICY "open public files" ON storage.objects FOR SELECT;
-- Hostile SECURITY DEFINER functions and an event trigger to test what the destination accepts.
CREATE FUNCTION public.hostile_pg_authid() RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $f$
BEGIN RETURN (SELECT count(*) FROM pg_authid); END $f$;
CREATE FUNCTION public.hostile_write_file() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $f$
BEGIN COPY (SELECT 1) TO '/tmp/bloodbase-cli-hostile-write'; END $f$;
CREATE FUNCTION public.cli_event_fn() RETURNS event_trigger LANGUAGE plpgsql AS $f$ BEGIN END $f$;
CREATE EVENT TRIGGER cli_event_trigger ON ddl_command_start EXECUTE FUNCTION public.cli_event_fn();
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_language WHERE lanname = 'pltest') THEN CREATE LANGUAGE pltest HANDLER plpgsql_call_handler; END IF; END $$;
CREATE FUNCTION public."Weird ""Fn"""(integer) RETURNS integer LANGUAGE pltest AS $f$ SELECT 1 $f$;
`;

function installStorageSchema() {
  const dump = execFileSync('pg_dump', ['-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, '-d', 'storage_a',
    '--schema-only', '-t', 'storage.buckets', '-t', 'storage.objects'],
    { env: { ...process.env, PGPASSWORD: PGPASS }, encoding: 'utf8' })
    .split('\n').filter((l) => !l.startsWith('\\restrict') && !l.startsWith('\\unrestrict') && !l.startsWith('CREATE TRIGGER')).join('\n');
  const file = path.join(WORK, 'storage_schema.sql');
  fs.writeFileSync(file, 'CREATE SCHEMA IF NOT EXISTS storage;\nCREATE TYPE storage.buckettype AS ENUM (\'STANDARD\', \'ANALYTICS\', \'VECTOR\');\n' + dump);
  psql(SRCDB, null, file);
}

function recreateDatabases() {
  for (let i = 0; i < 10; i++) {
    psql('template1', `select pg_terminate_backend(pid) from pg_stat_activity where datname in ('${SRCDB}','${DSTDB}') and pid <> pg_backend_pid()`);
    if (tryPsql('template1', `drop database if exists ${DSTDB}`).status === 0 &&
        tryPsql('template1', `drop database if exists ${SRCDB}`).status === 0) break;
    execFileSync('sleep', ['0.2']);
  }
  psql('template1', `select pg_terminate_backend(pid) from pg_stat_activity where datname = 'postgres' and pid <> pg_backend_pid()`);
  psql('template1', `create database ${SRCDB} template auth_a owner postgres`);
  psql('template1', `create database ${DSTDB} template template0 owner postgres`);
  installStorageSchema();
  psql(SRCDB, FIXTURE);
  // A source with scheduled jobs and queues of its own: they are named, not copied.
  psql(SRCDB, `create schema cron; create table cron._bloodbase_meta (id boolean); create table cron.job (jobid bigint, jobname text, schedule text); insert into cron.job values (1, 'nightly', '0 3 * * *');
    create schema pgmq; create table pgmq.bloodbase_config (key text); create table pgmq.meta (queue_name text); insert into pgmq.meta values ('emails')`);
  psql(DSTDB, 'CREATE PUBLICATION supabase_realtime; CREATE SCHEMA IF NOT EXISTS extensions; CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions; CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions; GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role');
  const dbs = psql('template1', `select datname from pg_database where datname in ('${SRCDB}','${DSTDB}') order by 1`).trim().split('\n');
  if (dbs.length !== 2) throw new Error('databases missing after recreate: ' + JSON.stringify(dbs));
}

async function main() {
  const started = Date.now();
  await assignPorts();
  check('all helper ports are distinct',
    new Set([MOCK_PORT, SERVER_PORT, HOSTILE_PORT, REC_PORT, REC2_PORT, LIST_PORT]).size === 6,
    JSON.stringify({ MOCK_PORT, SERVER_PORT, HOSTILE_PORT, REC_PORT, REC2_PORT, LIST_PORT }));
  execFileSync('blood', ['build', '-o', BIN], { stdio: 'pipe' });
  check('build', fs.existsSync(BIN));
  recreateDatabases();

  // help / version / unknown
  const help = run(['help']);
  check('help lists every command', help.status === 0 && ['help', 'version', 'check', 'keys', 'migrate', 'seed', 'types', 'import'].every((c) => help.out.includes(c)));
  check('version', run(['version']).out.trim() === 'bloodbase 0.1.7');
  check('unknown command', tryRun(['nope']).status === 1 && tryRun(['nope']).out.includes('unknown command'));

  // check
  const goodCheck = tryRun(['check'], { BLOODBASE_STORAGE_DIR: WORK });
  check('check valid settings', goodCheck.status === 0 && goodCheck.out.includes('all checks passed'), goodCheck.out);
  const badCheck = tryRun(['check'], { JWT_SECRET: '', BLOODBASE_STORAGE_DIR: WORK });
  check('check invalid settings', badCheck.status === 1 && badCheck.out.includes('problem  settings') && badCheck.out.includes('set JWT_SECRET'));
  const downCheck = tryRun(['check'], { POSTGRES_PORT: '5499', BLOODBASE_STORAGE_DIR: WORK });
  check('check database unreachable', downCheck.status === 1 && downCheck.out.includes('problem  database'));
  check('check never prints the password', !`${goodCheck.out}${badCheck.out}${downCheck.out}`.includes(PGPASS));

  // keys
  const keys = run(['keys']);
  const lines = keys.out.trim().split('\n');
  const kv = Object.fromEntries(lines.map((l) => l.split('=')));
  check('keys prints five .env lines', keys.status === 0 && lines.length === 5 &&
    ['JWT_SECRET', 'ANON_KEY', 'SERVICE_ROLE_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_SECRET_KEY'].every((k) => kv[k]));
  check('keys are well formed', kv.JWT_SECRET?.length === 64 && kv.SUPABASE_PUBLISHABLE_KEY?.startsWith('sb_publishable_') && kv.SUPABASE_SECRET_KEY?.startsWith('sb_secret_'));
  const keyFile = path.join(WORK, 'keys.env');
  check('keys --write creates mode 600', run(['keys', '--write', keyFile]).status === 0 && (fs.statSync(keyFile).mode & 0o777) === 0o600);
  const again = tryRun(['keys', '--write', keyFile]);
  check('keys --write refuses existing file', again.status === 1 && again.out.includes('already exists') && fs.readFileSync(keyFile, 'utf8').split('\n').length === 6);
  const dashKey = path.join(WORK, '-leading.env');
  check('keys --write accepts leading dash after =', run(['keys', `--write=${dashKey}`]).status === 0);

  // migrate
  const migDir = path.join(WORK, 'migrations');
  fs.mkdirSync(migDir);
  const m1 = '20260101000001_init.sql';
  const m2 = '20260101000002_weird "name\n-x.sql';
  fs.writeFileSync(path.join(migDir, m1), 'create table if not exists public.mig_probe (id int primary key); insert into public.mig_probe values (1);\n');
  fs.writeFileSync(path.join(migDir, m2), 'create table if not exists public."mig ""q\n-x" (id int primary key);\n');
  const dry = run(['migrate', '--dir', migDir, '--dry-run']);
  check('migrate --dry-run plans and writes nothing', dry.status === 0 && dry.out.includes('[dry-run]') && psql(DSTDB, "select count(*) from supabase_migrations.schema_migrations").trim() === '0');
  // Review finding 4: names and server texts on the terminal must be escaped everywhere.
  const escDir = path.join(WORK, 'esc');
  fs.mkdirSync(escDir);
  const escName = '20260101000003_\u001b[31m\u202e\u000aline.sql';
  fs.writeFileSync(path.join(escDir, escName), 'select 1;\n');
  const escDry = tryRun(['migrate', '--dir', escDir, '--dry-run']);
  const escOops = tryRun(['migrate', '--dir', `${escDir}\u001b[31m\u202e\u000aline`]);
  const dangerous = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\u2028\u2029]/;
  check('control characters, ESC, newlines and direction marks are escaped on stdout and stderr',
    !dangerous.test(escDry.out.replace(/\n$/, '')) && !dangerous.test(escOops.out.replace(/\n$/, '')) &&
    escDry.out.includes('\\x1b') && escDry.out.includes('\\u{202e}') && escDry.out.includes('\\n') &&
    escOops.out.includes('\\x1b'),
    JSON.stringify({ dry: escDry.out.slice(0, 300), oops: escOops.out.slice(0, 300) }));
  const applied = run(['migrate', '--dir', migDir]);
  check('migrate applies both files and records history', applied.status === 0 && psql(DSTDB, "select count(*) from supabase_migrations.schema_migrations").trim() === '2', applied.out);
  const changedDir = path.join(WORK, 'changed');
  fs.cpSync(migDir, changedDir, { recursive: true });
  fs.writeFileSync(path.join(changedDir, m1), fs.readFileSync(path.join(changedDir, m1), 'utf8').replace('values (1)', 'values (9)'));
  const changed = tryRun(['migrate', '--dir', changedDir]);
  check('migrate refuses changed history', changed.status === 1 && changed.out.includes('changed after it was applied'));

  // seed
  const seedFile = path.join(WORK, '-hostile-seed.sql');
  fs.writeFileSync(seedFile, 'create table if not exists public."seed \'q\n-x" (n int); insert into public."seed \'q\n-x" values (42);\n');
  const seeded = run(['seed', '--', '-hostile-seed.sql'], { BLOODBASE_STORAGE_DIR: WORK }, WORK);
  check('seed hostile leading-dash file name and SQL', seeded.status === 0 && psql(DSTDB, 'select n from public."seed \'q\n-x"').trim() === '42', seeded.out);
  const badSeed = path.join(WORK, 'bad.sql');
  fs.writeFileSync(badSeed, 'create table public.should_not_exist (x int); select 1/0;');
  const seedFail = tryRun(['seed', badSeed]);
  check('seed rolls back on error', seedFail.status === 1 && seedFail.out.includes('rolled back') &&
    psql(DSTDB, "select count(*) from information_schema.tables where table_name = 'should_not_exist'").trim() === '0');
  check('seed without file is refused', tryRun(['seed']).status === 1);

  // types
  const types = run(['types', 'typescript', '--schemas', 'public']);
  check('types typescript uses the admin generator', types.status === 0 && types.out.includes('export type Database') && types.out.includes('mig_probe') && !types.out.includes('audit_log_entries'), types.out.slice(0, 200));
  const typesPy = run(['types', 'python', '--schemas', 'public']);
  check('types python uses the admin generator', typesPy.status === 0 && typesPy.out.includes('from __future__ import annotations') && typesPy.out.includes('PublicMigProbe') && !typesPy.out.includes('AuditLogEntries'), typesPy.out.slice(0, 200));
  const typesSwift = run(['types', 'swift', '--schemas', 'public']);
  check('types swift uses the admin generator', typesSwift.status === 0 && typesSwift.out.includes('import Foundation') && typesSwift.out.includes('MigProbe'), typesSwift.out.slice(0, 200));
  const typesGo = run(['types', 'go', '--schemas', 'public']);
  check('types go uses the admin generator', typesGo.status === 0 && typesGo.out.includes('package database') && typesGo.out.includes('PublicMigProbe'), typesGo.out.slice(0, 200));
  const typesOut = path.join(WORK, 'types.ts');
  check('types --out writes a file', run(['types', 'typescript', '--schemas', 'public', '--out', typesOut]).status === 0 && fs.readFileSync(typesOut, 'utf8').includes('export type Database'));
  const pyOut = path.join(WORK, 'types.py');
  check('types python --out writes a file', run(['types', 'python', '--schemas', 'public', '--out', pyOut]).status === 0 && fs.readFileSync(pyOut, 'utf8').includes('from __future__ import annotations'));
  const badTypes = tryRun(['types', 'csharp']);
  check('types unknown generator lists the four', badTypes.status === 1 && ['typescript', 'python', 'swift', 'go'].every((g) => badTypes.out.includes(g)), badTypes.out);
  if (process.argv[2] === '--only-types') {
    console.log(`${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }

  // Prepare source and destination for the import.
  recreateDatabases();
  // The source storage mock runs in its own process, so synchronous CLI calls do not block it.
  const mock = spawn(process.execPath, [import.meta.filename, '--mock', String(MOCK_PORT)], { stdio: 'ignore' });
  mockChild = mock;
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://127.0.0.1:${MOCK_PORT}/storage/v1/bucket`, { headers: { Authorization: `Bearer ${SRC_KEY}` } }); if (r.ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  const keyFileSrc = path.join(WORK, 'source-key.txt');
  fs.writeFileSync(keyFileSrc, SRC_KEY + '\n');
  const server = startServer();
  serverChild = server.child;
  check('destination server starts', await waitHealth(), server.log());
  const busy = tryRun(['check'], { BLOODBASE_STORAGE_DIR: WORK });
  check('check reports the port in use', busy.status === 1 && busy.out.includes(`port: ${SERVER_PORT} is in use`), busy.out);

  const importArgs = ['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${MOCK_PORT}`, '--service-key-file', keyFileSrc];
  const plan = tryRun(importArgs.concat('--dry-run'));
  check('import --dry-run shows the plan', plan.status === 0 && plan.out.includes('[dry-run]') && plan.out.includes('cli-files') && plan.out.includes('auth.users'), plan.out);
  check('import --dry-run wrote no data', psql(DSTDB, "select count(*) from information_schema.tables where table_schema='public'").trim() === '0');
  check('import requires --from', tryRun(['import', '--storage-from', `http://127.0.0.1:${MOCK_PORT}`, '--service-key-file', keyFileSrc]).status === 1);
  check('import refuses bad URI', tryRun(['import', '--from', 'http://example.com/db', '--storage-from', `http://127.0.0.1:${MOCK_PORT}`, '--service-key-file', keyFileSrc]).status === 1);
  const badOpt = tryRun(['import', '-postgres://u:SUPERSECRET123@db.example.com/d']);
  check('unknown option never echoes a password', badOpt.status === 1 && !badOpt.out.includes('SUPERSECRET123'), badOpt.out);

  // Finding (g): source address without a password in argv, sslmode and plain http refusal.
  check('import warns when the source password came by argument', plan.out.includes('warning') && plan.out.includes('password'), plan.out);
  const fromEnv = tryRun(['import', '--storage-from', `http://127.0.0.1:${MOCK_PORT}`, '--service-key-file', keyFileSrc, '--dry-run'], { BLOODBASE_IMPORT_FROM: SRC_URI });
  check('import accepts BLOODBASE_IMPORT_FROM', fromEnv.status === 0 && fromEnv.out.includes('[dry-run]') && !fromEnv.out.includes('warning:'), fromEnv.out);
  const fromFile = path.join(WORK, 'from.uri');
  fs.writeFileSync(fromFile, SRC_URI + '\n', { mode: 0o600 });
  const fromFileRun = tryRun(['import', '--from', `@${fromFile}`, '--storage-from', `http://127.0.0.1:${MOCK_PORT}`, '--service-key-file', keyFileSrc, '--dry-run']);
  check('import accepts the source address from a file', fromFileRun.status === 0 && !fromFileRun.out.includes('warning:'), fromFileRun.out);
  const fromStdin = tryRunStdin(['import', '--from', '-', '--storage-from', `http://127.0.0.1:${MOCK_PORT}`, '--service-key-file', keyFileSrc, '--dry-run'], SRC_URI + '\n');
  check('import accepts the source address from stdin', fromStdin.status === 0 && !fromStdin.out.includes('warning:'), fromStdin.out);
  const remotePlan = tryRun(['import', '--from', 'postgres://u:p@db.example.com:5432/d', '--storage-from', `http://127.0.0.1:${MOCK_PORT}`, '--service-key-file', keyFileSrc, '--dry-run']);
  check('non-loopback source requires sslmode by default', remotePlan.out.includes('sslmode=require'), remotePlan.out);
  const lookalike = tryRun(['import', '--from', 'postgres://u:p@127.attacker.example:5432/d', '--storage-from', `http://127.0.0.1:${MOCK_PORT}`, '--service-key-file', keyFileSrc, '--dry-run']);
  check('127.attacker.example is not loopback', lookalike.out.includes('sslmode=require'), lookalike.out);
  const lookalikeHttp = tryRun(['import', '--from', 'postgres://u:p@127.attacker.example:5432/d', '--storage-from', 'http://127.attacker.example:8000', '--service-key-file', keyFileSrc, '--dry-run']);
  check('http to 127.attacker.example is refused without --insecure', lookalikeHttp.status === 1 && lookalikeHttp.out.includes('--insecure'), lookalikeHttp.out);
  const plainHttp = tryRun(['import', '--from', SRC_URI, '--storage-from', 'http://db.example.com:8000', '--service-key-file', keyFileSrc, '--dry-run']);
  check('non-loopback http storage is refused without --insecure', plainHttp.status === 1 && plainHttp.out.includes('--insecure'), plainHttp.out);
  const plainOk = tryRun(['import', '--from', SRC_URI, '--storage-from', 'http://db.example.com:8000', '--service-key-file', keyFileSrc, '--insecure', '--dry-run']);
  check('--insecure allows non-loopback http storage', plainOk.out.includes('[dry-run]') && !plainOk.out.includes('uses http://'), plainOk.out);
  // Review item 7: plain TLS notice for require, warnings for weaker modes, root cert support.
  const remoteRequire = tryRun(['import', '--from', 'postgres://u:p@db.example.com:5432/app', '--storage-from', `http://127.0.0.1:${MOCK_PORT}`, '--service-key-file', keyFileSrc, '--dry-run']);
  const remoteDisable = tryRun(['import', '--from', 'postgres://u:p@db.example.com:5432/app?sslmode=disable', '--storage-from', `http://127.0.0.1:${MOCK_PORT}`, '--service-key-file', keyFileSrc, '--dry-run']);
  const remotePrefer = tryRun(['import', '--from', 'postgres://u:p@db.example.com:5432/app?sslmode=prefer', '--storage-from', `http://127.0.0.1:${MOCK_PORT}`, '--service-key-file', keyFileSrc, '--dry-run']);
  const remoteVerify = tryRun(['import', '--from', 'postgres://u:p@db.example.com:5432/app?sslmode=verify-full&sslrootcert=%2Ftmp%2Fca.pem', '--storage-from', `http://127.0.0.1:${MOCK_PORT}`, '--service-key-file', keyFileSrc, '--dry-run']);
  check('remote TLS notice explains certificate checking and warns on weaker modes',
    remoteRequire.out.includes('the server certificate is not checked') &&
    remoteRequire.out.includes('sslmode=verify-full&sslrootcert=') &&
    remoteDisable.out.includes('warning: source database is remote with sslmode=disable') &&
    remotePrefer.out.includes('warning: source database is remote with sslmode=prefer') &&
    remoteVerify.out.includes('certificate will be checked against sslrootcert=/tmp/ca.pem') &&
    !fromEnv.out.includes('the server certificate is not checked'),
    [remoteRequire, remoteDisable, remotePrefer, remoteVerify].map((r) => r.out.split('\n').filter((l) => l.includes('certificate') || l.includes('warning:')).join(' / ')).join(' || ').slice(0, 500));

  const srcUsers = psql(SRCDB, 'select count(*) from auth.users').trim();
  const totalFiles = Object.values(FILES).reduce((n, f) => n + Object.keys(f).length, 0);
  const totalBytes = Object.values(FILES).reduce((n, f) => n + Object.values(f).reduce((m, v) => m + Buffer.byteLength(v), 0), 0) - Buffer.byteLength(FILES['cli-files']['weird\nline.txt']);
  const imp = tryRun(importArgs);
  check('import moves database and files', imp.status === 1 && imp.out.includes('what was done') && imp.out.includes(`users ${srcUsers}`) && imp.out.includes(`files ${totalFiles - 1}, bytes ${totalBytes}`), imp.out);
  check('import names the scheduled jobs and queues it does not copy', imp.out.includes('cron.schedule: nightly (0 3 * * *)') && imp.out.includes('pgmq.create: emails'), imp.out.slice(0, 900));
  check('the jobs and queues of the destination still work', psql(DSTDB, "select cron.unschedule(cron.schedule('0 0 1 1 *', 'select 1')); select pgmq.create('zz_after'); select pgmq.drop_queue('zz_after')").includes('t'));
  check('import reports what was left out', imp.out.includes('left out:') && imp.out.includes('realtime partitions') && imp.out.includes('auth sessions'));
  check('import reports newline-named file honestly', imp.out.includes('problem  files: cannot upload') && imp.out.includes('line.txt'));
  check('import compares files with source storage.objects', imp.out.includes('row(s) in storage.objects'), imp.out.slice(0, 600));
  check('import never prints source password or key', !imp.out.includes(SRC_PASS) && !imp.out.includes(SRC_KEY));
  check('import never wrote to the source', psql(SRCDB, 'select count(*) from auth.users').trim() === srcUsers);
  check('import names the privileged role whose attributes were not copied', imp.out.includes('zz_cli_priv_role') && imp.out.includes('NOLOGIN'), imp.out.slice(0, 400));

  // Refusal when destination has data, and resume with --into-existing.
  const refuse = tryRun(importArgs);
  check('import refuses a destination with data', refuse.status === 1 && refuse.out.includes('pass --into-existing'));
  const resume = tryRun(importArgs.concat('--into-existing'));
  check('import --into-existing resumes files without re-copying and reports what it did not do',
    resume.status === 1 && resume.out.includes('skipping the database restore') && resume.out.includes('files 0') &&
    resume.out.includes('import did not complete') && resume.out.includes('database restore was skipped'), resume.out);

  // Sign in with the old password, RLS, and file equality.
  const anonKey = token('anon');
  const serviceKey = token('service_role');
  const signIn = await fetch(`http://127.0.0.1:${SERVER_PORT}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: anonKey, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'cli-old@example.com', password: 'old-secret-pass' }),
  });
  const signInBody = await signIn.json();
  check('imported user signs in with the old password', signIn.status === 200 && typeof signInBody.access_token === 'string' && signInBody.access_token.length > 100, JSON.stringify(signInBody).slice(0, 200));
  const restService = await (await fetch(`http://127.0.0.1:${SERVER_PORT}/rest/v1/cli_notes`, { headers: { apikey: serviceKey } })).json();
  const restAnon = await (await fetch(`http://127.0.0.1:${SERVER_PORT}/rest/v1/cli_notes`, { headers: { apikey: anonKey } })).json();
  const restUser = await (await fetch(`http://127.0.0.1:${SERVER_PORT}/rest/v1/cli_notes`, { headers: { apikey: anonKey, Authorization: `Bearer ${signInBody.access_token}` } })).json();
  check('row security intact (service sees 2, anon 0, user 1)', restService.length === 2 && restAnon.length === 0 && restUser.length === 1 && restUser[0].body === 'old user note',
    JSON.stringify({ restService, restAnon, restUser }));
  let equal = 0;
  let notEqual = 0;
  for (const [bucket, entries] of Object.entries(FILES)) {
    for (const [name, expected] of Object.entries(entries)) {
      if (name.includes('\n')) continue; // destination storage refuses control characters in keys
      const enc = name.split('/').map((s) => encodeURIComponent(s)).join('/');
      const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/storage/v1/object/${bucket}/${enc}`, { headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } });
      const got = await r.text();
      if (r.status === 200 && got === expected) equal++; else { notEqual++; console.log('  file mismatch', bucket, name, r.status, JSON.stringify(got)); }
    }
  }
  check('all copied files are byte-equal', equal === totalFiles - 1 && notEqual === 0, `equal=${equal} bad=${notEqual}`);
  check('types generator sees imported hostile table', run(['types', 'typescript']).out.includes('line\\nbreak;--'));

  // The typical Supabase project: old profile preserved, new signup gets a profile
  // through the imported trigger, and storage RLS limits a user to their own folder.
  const profilesAfterImport = psql(DSTDB, 'select id, display_name from public.profiles order by id');
  check('old user profile is the source row, not made twice', profilesAfterImport.trim() === '11111111-1111-4111-8111-111111111111|Old User', profilesAfterImport);
  const signupEmail = `cli-new-${Date.now()}@example.com`;
  const signup = await fetch(`http://127.0.0.1:${SERVER_PORT}/auth/v1/signup`, {
    method: 'POST', headers: { apikey: anonKey, 'content-type': 'application/json' },
    body: JSON.stringify({ email: signupEmail, password: 'new-secret-pass' }),
  });
  const signupBody = await signup.json();
  const newProfiles = psql(DSTDB, `select display_name from public.profiles where id = (select id from auth.users where email = '${signupEmail}')`).trim();
  check('new user signs up and gets a profile from the imported trigger', signup.status === 200 && newProfiles === 'from-trigger', JSON.stringify({ status: signup.status, body: signupBody, newProfiles }).slice(0, 300));
  check('profiles are not duplicated for the old user', psql(DSTDB, "select count(*) from public.profiles where id = '11111111-1111-4111-8111-111111111111'").trim() === '1');
  const ownFile = await fetch(`http://127.0.0.1:${SERVER_PORT}/storage/v1/object/cli-private/11111111-1111-4111-8111-111111111111/own.txt`, { headers: { apikey: anonKey, Authorization: `Bearer ${signInBody.access_token}` } });
  const otherFile = await fetch(`http://127.0.0.1:${SERVER_PORT}/storage/v1/object/cli-private/33333333-3333-4333-8333-333333333333/other.txt`, { headers: { apikey: anonKey, Authorization: `Bearer ${signInBody.access_token}` } });
  check('a user reaches only their own storage folder', ownFile.status === 200 && await ownFile.text() === 'own folder data' && otherFile.status !== 200, `own=${ownFile.status} other=${otherFile.status}`);

  // Finding (c): restored functions run as a non-superuser owner, not as the administrator.
  const hostileFile = '/tmp/bloodbase-cli-hostile-write';
  fs.rmSync(hostileFile, { force: true });
  const fnOwner = psql(DSTDB, "select proowner::regrole::text from pg_proc where proname = 'hostile_pg_authid'").trim();
  const ownerSuper = fnOwner ? psql(DSTDB, `select rolsuper from pg_roles where rolname = '${fnOwner}'`).trim() : 'missing';
  check('source functions are owned by a non-superuser role', ownerSuper === 'f', `${fnOwner} super=${ownerSuper}`);
  const ownerAttrs = ownerSuper ? psql(DSTDB, `select rolsuper, rolbypassrls, rolcreaterole, rolreplication from pg_roles where rolname = '${fnOwner}'`).trim() : 'missing';
  const ownerMemberships = ownerSuper ? psql(DSTDB, `select count(*) from pg_auth_members m join pg_roles r on r.oid=m.roleid where m.member=(select oid from pg_roles where rolname='${fnOwner}') and (r.rolsuper or r.rolbypassrls or r.rolcreaterole or r.rolreplication)`).trim() : 'missing';
  check('import owner has no administrative attributes or privileged memberships',
    ownerAttrs === 'f|f|f|f' && ownerMemberships === '0', `owner=${fnOwner} attrs=${ownerAttrs} memberships=${ownerMemberships}`);
  // A dedicated owner role that is a member of a privileged role must never be used.
  recreateDatabases();
  psql('template1', 'DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = \'bloodbase_import_owner\') THEN CREATE ROLE bloodbase_import_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION; END IF; END $$');
  psql('template1', 'GRANT service_role TO bloodbase_import_owner');
  const badOwner = tryRun(importArgs.concat('--state', path.join(WORK, 'bad-owner.state')));
  psql('template1', 'REVOKE service_role FROM bloodbase_import_owner');
  check('owner role that is a member of a privileged role is refused',
    badOwner.status === 1 && badOwner.out.includes('bloodbase_import_owner') && badOwner.out.includes('administrative privileges'),
    badOwner.out.split('\n').filter((l) => l.startsWith('problem') || l.startsWith('ok')).join(' | ').slice(0, 600));
  recreateDatabases();
  tryRun(importArgs.concat('--state', path.join(WORK, 'owner-after.state')));
  const migAfterDir = path.join(WORK, 'after-import');
  fs.mkdirSync(migAfterDir);
  fs.writeFileSync(path.join(migAfterDir, '20260102000001_alter.sql'), 'ALTER TABLE public.cli_notes ADD COLUMN migrated_col int;\n');
  const migAfter = tryRun(['migrate', '--dir', migAfterDir]);
  check('bloodbase migrate can alter imported tables', migAfter.status === 0 &&
    psql(DSTDB, "select count(*) from information_schema.columns where table_name='cli_notes' and column_name='migrated_col'").trim() === '1',
    migAfter.out.slice(0, 400));
  const editorResp = await fetch(`http://127.0.0.1:${SERVER_PORT}/pg/query`, {
    method: 'POST', headers: { apikey: serviceKey, 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'ALTER TABLE public.cli_notes ADD COLUMN editor_col int' }),
  });
  check('SQL editor can alter imported tables', editorResp.status === 200 &&
    psql(DSTDB, "select count(*) from information_schema.columns where table_name='cli_notes' and column_name='editor_col'").trim() === '1',
    `${editorResp.status} ${(await editorResp.text()).slice(0, 300)}`);
  const readAuth = tryPsql(DSTDB, 'select public.hostile_pg_authid()');
  const writeFile = tryPsql(DSTDB, 'select public.hostile_write_file()');
  check('hostile SECURITY DEFINER cannot read pg_authid', readAuth.status !== 0 && readAuth.out.includes('pg_authid'), readAuth.out.slice(0, 200));
  check('hostile SECURITY DEFINER cannot write a file', writeFile.status !== 0 && writeFile.out.includes('permission denied'), writeFile.out.slice(0, 200));
  check('no file was written by the hostile function', !fs.existsSync(hostileFile));

  // Finding (d): x-upsert replaces an existing file only with --overwrite-files.
  const overwriteUrl = `http://127.0.0.1:${SERVER_PORT}/storage/v1/object/cli-files/hello.txt`;
  const putChanged = await fetch(overwriteUrl, { method: 'POST', headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey, 'x-upsert': 'true', 'content-type': 'text/plain' }, body: 'CHANGED' });
  const changedNow = await (await fetch(overwriteUrl, { headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } })).text();
  check('destination file changed before overwrite test', putChanged.status === 200 && changedNow === 'CHANGED', `${putChanged.status} ${changedNow}`);
  const keepArgs = ['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${MOCK_PORT}`, '--service-key-file', keyFileSrc,
    '--storage-buckets', 'cli-files', '--into-existing', '--state', path.join(WORK, 'keep.state')];
  const keepRun = tryRun(keepArgs);
  const keptText = await (await fetch(overwriteUrl, { headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } })).text();
  check('--into-existing leaves existing files alone', keptText === 'CHANGED' && !keepRun.out.includes('would be replaced'), `${keptText} ${keepRun.out.slice(0, 300)}`);
  const overwriteRun = tryRun(keepArgs.concat('--overwrite-files'));
  const overwrittenText = await (await fetch(overwriteUrl, { headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } })).text();
  check('--overwrite-files replaces existing files with x-upsert', overwrittenText === 'hello from supabase\n', `${overwrittenText} ${overwriteRun.out.slice(0, 300)}`);
  check('event trigger is left out and named in the report', psql(DSTDB, "select count(*) from pg_event_trigger where evtname = 'cli_event_trigger'").trim() === '0' && imp.out.includes('cli_event_trigger'), imp.out.slice(0, 500));
  const pubOpts = psql(DSTDB, "select pubinsert||'|'||pubupdate||'|'||pubdelete||'|'||pubtruncate||'|'||pubviaroot from pg_publication where pubname='cli_pub_cols'").trim()
  const pubRel = psql(DSTDB, "select coalesce(prattrs::text,'')||'|'||coalesce(pg_get_expr(prqual, prrelid),'') from pg_publication_rel r join pg_publication p on p.oid=r.prpubid where p.pubname='cli_pub_cols'").trim()
  check('tables join a supabase_realtime that the destination already had',
    psql(DSTDB, "select schemaname||'.'||tablename from pg_publication_tables where pubname='supabase_realtime'").trim() === 'public.cli_notes');
  const ident = (db) => psql(db, "select id||'|'||user_id||'|'||provider_id||'|'||provider||'|'||(identity_data->>'email')||'|'||created_at||'|'||updated_at from auth.identities order by id").trim();
  check('login rows keep every value in its column when the column order differs', ident(SRCDB).length > 50 && ident(SRCDB) === ident(DSTDB), `${ident(SRCDB).slice(0, 200)} | ${ident(DSTDB).slice(0, 200)}`);
  const pubSchemaOpts = psql(DSTDB, "select pubdelete||'|'||pubtruncate from pg_publication where pubname='cli_pub_schema'").trim()
  const pubSchema = psql(DSTDB, "select n.nspname from pg_publication_namespace pn join pg_publication p on p.oid=pn.pnpubid join pg_namespace n on n.oid=pn.pnnspid where p.pubname='cli_pub_schema'").trim()
  check('publications keep options, column lists, row filters and FOR TABLES IN SCHEMA',
    pubOpts === 'true|true|false|false|true' && pubRel === '1 3|(id > 0)' && pubSchemaOpts === 'true|false' && pubSchema === 'public',
    JSON.stringify({ pubOpts, pubRel, pubSchemaOpts, pubSchema }));
  check('publication tables not imported are left out with a note',
    imp.out.includes('publication cli_pub_excl: table auth.audit_log_entries was not imported and is left out') &&
    psql(DSTDB, "select count(*) from pg_publication_rel r join pg_publication p on p.oid=r.prpubid join pg_class c on c.oid=r.prrelid where p.pubname='cli_pub_excl' and c.relname='audit_log_entries'").trim() === '0',
    imp.out.split('\n').filter((l) => l.includes('publication')).join(' | ').slice(0, 400));
  check('untrusted-language function with a quoted name is left out by object id',
    imp.out.includes('left out function public.Weird "Fn" in an untrusted language') &&
    psql(DSTDB, 'select count(*) from pg_proc where proname = \'Weird "Fn"\'').trim() === '0',
    imp.out.split('\n').filter((l) => l.includes('untrusted')).join(' | '));
  check('docs warn to import only a project you trust at the top',
    fs.readFileSync(path.join(ROOT, 'docs/moving-from-supabase.md'), 'utf8').slice(0, 400)
      .includes('Import only a project you trust: its functions, triggers and policies will run in your database'));
  check('report names SECURITY DEFINER functions',
    imp.out.includes('SECURITY DEFINER functions') && imp.out.includes('public.handle_new_user()') &&
    imp.out.includes('public.hostile_pg_authid()'),
    imp.out.split('\n').filter((l) => l.includes('SECURITY') || l.startsWith('  public.')).join(' | ').slice(0, 900));
  check('report names auth/storage triggers and open storage policies',
    imp.out.includes('triggers on auth and storage tables') && imp.out.includes('auth.users.on_auth_user_created') &&
    imp.out.includes('open to anon or PUBLIC without a condition') && imp.out.includes('storage.objects."open public files"'),
    imp.out.split('\n').filter((l) => l.includes('trigger') || l.includes('open') || l.startsWith('  auth.') || l.startsWith('  storage.')).join(' | ').slice(0, 900));

  // With --into-existing, service policies and triggers are kept off unless asked for.
  recreateDatabases();
  const intoNoPol = tryRun(importArgs.concat('--into-existing', '--state', path.join(WORK, 'into-nopol.state')));
  const trigCount = psql(DSTDB, "select count(*) from pg_trigger where tgname = 'on_auth_user_created'").trim();
  const polCount = psql(DSTDB, "select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'own folder select'").trim();
  check('--into-existing does not restore auth/storage triggers and policies',
    intoNoPol.status === 1 && trigCount === '0' && polCount === '0' && intoNoPol.out.includes('--with-service-policies'),
    `trig=${trigCount} pol=${polCount} ${intoNoPol.out.slice(0, 400)}`);
  recreateDatabases();
  const intoWithPol = tryRun(importArgs.concat('--into-existing', '--with-service-policies', '--state', path.join(WORK, 'into-withpol.state')));
  const trigCount2 = psql(DSTDB, "select count(*) from pg_trigger where tgname = 'on_auth_user_created'").trim();
  const polCount2 = psql(DSTDB, "select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'own folder select'").trim();
  check('--with-service-policies restores auth/storage triggers and policies', trigCount2 === '1' && polCount2 === '1',
    `trig=${trigCount2} pol=${polCount2} ${intoWithPol.out.slice(0, 400)}`);

  // Finding (b): hostile object names must never escape /storage/v1/object/<bucket>/.
  installHostileRows();
  const hostileProc = spawn(process.execPath, [import.meta.filename, '--hostile-mock', String(HOSTILE_PORT)], { stdio: 'ignore' });
  const recProc = spawn(process.execPath, [import.meta.filename, '--recorder', path.join(WORK, 'recorder.log'), String(REC_PORT)], { stdio: 'ignore' });
  hostileChild = hostileProc;
  recChild = recProc;
  for (let i = 0; i < 40; i++) {
    try {
      const a = await fetch(`http://127.0.0.1:${HOSTILE_PORT}/storage/v1/bucket`, { headers: { Authorization: `Bearer ${SRC_KEY}` } });
      const b = await fetch(`http://127.0.0.1:${REC_PORT}/storage/v1/bucket`);
      if (a.ok && b.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  const hostileRun = tryRun(['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${HOSTILE_PORT}`, '--service-key-file', keyFileSrc,
    '--to-storage', `http://127.0.0.1:${REC_PORT}`, '--storage-buckets', 'hostile,broken', '--into-existing', '--state', path.join(WORK, 'hostile.state')]);
  const recLog = fs.readFileSync(path.join(WORK, 'recorder.log'), 'utf8').trim().split('\n').filter(Boolean);
  const badPaths = recLog.filter((l) => !l.startsWith('POST /storage/v1/object/hostile/') && !l.startsWith('GET /storage/v1/object/info/hostile/') && !l.startsWith('GET /storage/v1/object/hostile/') && !l.startsWith('GET /storage/v1/bucket') && !l.startsWith('POST /storage/v1/bucket') && !l.startsWith('HEAD /storage/v1/object/hostile/'));
  const uploads = recLog.filter((l) => l.startsWith('POST /storage/v1/object/hostile/'));
  check('hostile object names never leave the bucket path', badPaths.length === 0 && uploads.length === 122, JSON.stringify({ badPaths, count: uploads.length, out: hostileRun.out.slice(0, 400) }));
  check('keyset source paging does not lose entries after the first page', uploads.some((l) => l.includes('page2-safe.txt')) && uploads.some((l) => l.includes('pad/119.txt')), JSON.stringify(uploads.slice(-5)));
  check('failed destination bucket request is reported', hostileRun.out.includes('problem  files: cannot check destination bucket broken'), hostileRun.out.slice(0, 700));
  const hostileNames = Object.keys(HOSTILE_FILES).filter((n) => !n.startsWith('safe') && !n.startsWith('page2-safe') && !n.startsWith('pad/'));
  check('hostile object names are reported as problems', hostileNames.every((n) => hostileRun.out.includes(n)), hostileRun.out.slice(0, 700));

  // Without --into-existing, an existing destination file is an error naming it.
  recreateDatabases();
  installHostileRows();
  await fetch(`http://127.0.0.1:${REC_PORT}/storage/v1/object/hostile/safe/ok.txt`, { method: 'POST', headers: { Authorization: `Bearer ${serviceKey}` }, body: 'already here' });
  const beforeLines = fs.readFileSync(path.join(WORK, 'recorder.log'), 'utf8').trim().split('\n').length;
  const refusesExisting = tryRun(['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${HOSTILE_PORT}`, '--service-key-file', keyFileSrc,
    '--to-storage', `http://127.0.0.1:${REC_PORT}`, '--storage-buckets', 'hostile', '--state', path.join(WORK, 'noexisting.state')]);
  const newLines = fs.readFileSync(path.join(WORK, 'recorder.log'), 'utf8').trim().split('\n').slice(beforeLines);
  check('without --into-existing an existing file is an error that names it',
    refusesExisting.out.includes('problem  files: existing destination file hostile/safe/ok.txt') &&
    !newLines.some((l) => l.startsWith('POST /storage/v1/object/hostile/safe/ok.txt')),
    refusesExisting.out.split('\n').filter((l) => l.includes('safe/ok.txt') || l.startsWith('problem  files:')).slice(0, 5).join(' | ') +
    ' post=' + newLines.some((l) => l.startsWith('POST /storage/v1/object/hostile/safe/ok.txt')));

  // Review finding 1 and 2: destination decides, never x-upsert without --overwrite-files,
  // an unclear answer is a problem, and the state file only saves work.
  const rec2Log = path.join(WORK, 'rec2.log');
  const rec2Proc = spawn(process.execPath, [import.meta.filename, '--recorder', rec2Log, String(REC2_PORT)], { stdio: 'ignore' });
  rec2Child = rec2Proc;
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://127.0.0.1:${REC2_PORT}/storage/v1/bucket`); if (r.ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  const rec2Base = `http://127.0.0.1:${REC2_PORT}`;
  const rec2Args = ['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${HOSTILE_PORT}`,
    '--service-key-file', keyFileSrc, '--to-storage', rec2Base, '--storage-buckets', 'hostile',
    '--into-existing', '--state', path.join(WORK, 'rec2.state')];
  const rec2First = tryRun(rec2Args);
  const rec2Lines = () => fs.readFileSync(rec2Log, 'utf8').trim().split('\n').filter(Boolean);
  check('no x-upsert header is sent without --overwrite-files',
    rec2Lines().some((l) => l === 'POST /storage/v1/object/hostile/safe/ok.txt') &&
    !rec2Lines().some((l) => l.includes('x-upsert')), rec2Lines().join('\n').slice(0, 500));
  check('first copy never sends x-upsert',
    !rec2First.out.includes('cannot upload') &&
    rec2Lines().includes('POST /storage/v1/object/hostile/safe/ok.txt'),
    rec2First.out.slice(0, 600) + JSON.stringify(rec2Lines()));
  // State says safe/ok.txt was copied, but the destination no longer holds it.
  await fetch(`${rec2Base}/test/delete?path=${encodeURIComponent('/storage/v1/object/hostile/safe/ok.txt')}`, { method: 'POST' });
  const beforeResume = rec2Lines().length;
  const rec2Resume = tryRun(rec2Args);
  const resumeLines = rec2Lines().slice(beforeResume);
  check('state does not skip a file the destination no longer has',
    resumeLines.includes('POST /storage/v1/object/hostile/safe/ok.txt') && !resumeLines.some((l) => l.includes('x-upsert')),
    JSON.stringify(resumeLines) + rec2Resume.out.slice(0, 400));
  const beforeDup = rec2Lines().length;
  const dupRun = tryRun(rec2Args);
  const dupLines = rec2Lines().slice(beforeDup);
  check('a matching destination file is counted as existing without an overwrite',
    !dupLines.some((l) => l.includes('x-upsert')) && !dupRun.out.includes('cannot upload'),
    JSON.stringify(dupLines.slice(0, 10)) + dupRun.out.slice(0, 400));
  // An unclear HEAD answer is a problem, not an overwrite.
  await fetch(`${rec2Base}/test/ambiguous`, { method: 'POST' });
  const beforeAmbig = rec2Lines().length;
  const ambigRun = tryRun(rec2Args.concat('--state', path.join(WORK, 'ambig.state')));
  const ambigLines = rec2Lines().slice(beforeAmbig);
  check('unclear destination answer is a problem and not an overwrite',
    ambigRun.status === 1 && ambigRun.out.includes('page2-safe.txt') &&
    !ambigLines.some((l) => l.includes('page2-safe.txt') && l.startsWith('POST')),
    ambigRun.out.slice(0, 600) + JSON.stringify(ambigLines));

  // Review item 6: bounded lock waits on pg_dump and child sessions, read-only source.
  recreateDatabases();
  const lockLog = path.join(WORK, 'lock.log');
  const lockBin = path.join(WORK, 'lockbin');
  fs.mkdirSync(lockBin);
  for (const name of ['pg_dump', 'psql', 'pg_restore']) {
    const real = execFileSync('which', [name], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(lockBin, name), `#!/bin/sh
printf '%s|%s|%s\n' '${name}' "$PGOPTIONS" "$*" >> '${lockLog}'
exec '${real}' "$@"
`, { mode: 0o755 });
  }
  const lockRun = tryRun(importArgs.concat('--lock-wait-timeout', '5', '--state', path.join(WORK, 'lock.state')),
    { PATH: `${lockBin}:${process.env.PATH}` });
  const lockLines = fs.existsSync(lockLog) ? fs.readFileSync(lockLog, 'utf8').trim().split('\n') : [];
  check('--lock-wait-timeout bounds pg_dump and child sessions and refuses bad values',
    lockLines.some((l) => l.startsWith('pg_dump|') && l.includes('lock_timeout=5000') &&
      l.includes('default_transaction_read_only=on') && l.includes('--lock-wait-timeout=5000')) &&
    lockLines.some((l) => l.startsWith('psql|') && l.includes('lock_timeout=5000')) &&
    lockLines.every((l) => !l.includes('lock_timeout=60000')) &&
    !fs.readFileSync(lockLog, 'utf8').includes(SRC_PASS) &&
    tryRun(importArgs.concat('--lock-wait-timeout', '0')).out.includes('--lock-wait-timeout must be'),
    `run=${lockRun.status} lines=${lockLines.length} first=${lockLines[0]?.slice(0, 220)}`);

  // Review item 9: minimal child environment and cleanup of killed-run temp folders.
  recreateDatabases();
  const childEnvLog = path.join(WORK, 'child.env');
  const childBin = path.join(WORK, 'childbin');
  fs.mkdirSync(childBin);
  const realPgDump = execFileSync('which', ['pg_dump'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(childBin, 'pg_dump'), `#!/bin/sh
env | sort > '${childEnvLog}'
exec '${realPgDump}' "$@"
`, { mode: 0o755 });
  const tmpDir = path.join(WORK, 'tmp');
  fs.mkdirSync(tmpDir, { mode: 0o700 });
  const orphanDir = path.join(tmpDir, 'bloodbase-import-999999-0123456789abcdef01234567');
  fs.mkdirSync(orphanDir, { mode: 0o700 });
  fs.writeFileSync(path.join(orphanDir, 'src.pgpass'), 'secret', { mode: 0o600 });
  const linkTarget = path.join(tmpDir, 'link-target');
  fs.mkdirSync(linkTarget, { mode: 0o700 });
  fs.writeFileSync(path.join(linkTarget, 'keep'), 'safe');
  const sym = path.join(tmpDir, 'bloodbase-import-999999-fedcba9876543210fedcba98');
  fs.symlinkSync(linkTarget, sym);
  const envRun = tryRun(importArgs.concat('--state', path.join(WORK, 'childenv.state')), {
    PATH: `${childBin}:${process.env.PATH}`, TMPDIR: tmpDir, PGSSLPASSWORD: 'ssl-key-secret'
  });
  const childText = fs.existsSync(childEnvLog) ? fs.readFileSync(childEnvLog, 'utf8') : '';
  const childKeys = childText.trim().split('\n').filter(Boolean).map((l) => l.split('=')[0]);
  check('child processes receive only PATH, HOME, LANG, PGPASSFILE, PGSSL* and PGOPTIONS',
    childKeys.length > 0 &&
    childKeys.every((k) => ['PATH', 'HOME', 'LANG', 'LC_ALL', 'PWD', 'PGPASSFILE', 'PGOPTIONS', 'PGSSLMODE', 'PGSSLROOTCERT', 'PGSSLCERT', 'PGSSLKEY', 'PGSSLCRL', 'PGSSLCOMPRESSION', 'PGSSLSNI'].includes(k)) &&
    childKeys.includes('PGPASSFILE') && !childText.includes('ssl-key-secret') &&
    !childText.includes(PGPASS) && !childText.includes(JWT), JSON.stringify(childKeys));
  check('killed-run temporary folder is removed and its symlink is never followed',
    !fs.existsSync(orphanDir) && fs.existsSync(sym) &&
    fs.readFileSync(path.join(linkTarget, 'keep'), 'utf8') === 'safe' &&
    envRun.out.includes('removed leftover temporary import folder'),
    envRun.out.split('\n').filter((l) => l.includes('leftover')).join(' | '));

  // Review finding 3 (final): source storage API ping status, filtered count and uncountable source.
  // The bucket list is not used by the tool; this proves a non-200 source ping fails closed.
  const listProc = spawn(process.execPath, [import.meta.filename, '--list-mock', String(LIST_PORT)], { stdio: 'ignore' });
  listChild = listProc;
  let listReady = false;
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://127.0.0.1:${LIST_PORT}/storage/v1/bucket`); if (r.ok) { listReady = true; break; } } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  check('status mock owns its port', listReady, `LIST_PORT=${LIST_PORT} MOCK_PORT=${MOCK_PORT}`);
  const listArgs = ['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${LIST_PORT}`,
    '--service-key-file', keyFileSrc, '--to-storage', rec2Base, '--into-existing', '--storage-buckets', 'b'];
  await fetch(`http://127.0.0.1:${LIST_PORT}/mode/bucket500`, { method: 'POST' });
  const bucket500 = tryRun(listArgs.concat('--state', path.join(WORK, 'b500.state')));
  check('non-200 source storage API answer is a problem',
    bucket500.status === 1 && bucket500.out.includes('source storage API answered HTTP 500'),
    bucket500.out.slice(0, 400));
  installHostileRows();
  // Review item 1: a foreign file that differs is never replaced in any number of runs
  // with the same state file, because the progress line is written only after the
  // destination answers that the file is missing or already ours.
  const foreignPort = await freePort();
  const foreignLog = path.join(WORK, 'foreign.log');
  const foreignProc = spawn(process.execPath, [import.meta.filename, '--recorder', foreignLog, String(foreignPort)], { stdio: 'ignore' });
  recChild = foreignProc;
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://127.0.0.1:${foreignPort}/storage/v1/bucket`); if (r.ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  const foreignBase = `http://127.0.0.1:${foreignPort}`;
  const foreignPost = `${foreignBase}/storage/v1/object/hostile/safe/ok.txt`;
  await fetch(foreignPost, { method: 'POST', body: 'FOREIGN' });
  const foreignArgs = ['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${HOSTILE_PORT}`,
    '--service-key-file', keyFileSrc, '--to-storage', foreignBase, '--storage-buckets', 'hostile',
    '--into-existing', '--state', path.join(WORK, 'foreign.state')];
  let foreignOk = true;
  const foreignDetail = [];
  for (let run = 0; run < 3; run++) {
    const before = fs.readFileSync(foreignLog, 'utf8').trim().split('\n').length;
    const res = tryRun(foreignArgs);
    const posted = fs.readFileSync(foreignLog, 'utf8').trim().split('\n').slice(before)
      .some((l) => l === 'POST /storage/v1/object/hostile/safe/ok.txt' || l.startsWith('POST /storage/v1/object/hostile/safe/ok.txt x-upsert'));
    const bytes = await (await fetch(foreignPost)).text();
    foreignOk = foreignOk && !posted && bytes === 'FOREIGN' && res.out.includes('differs from the source');
    foreignDetail.push({ run, posted, bytes, status: res.status, out: res.out.split('\n').filter((l) => l.startsWith('problem')).slice(0, 3) });
  }
  check('three runs never replace a foreign file that differs', foreignOk, JSON.stringify(foreignDetail));
  foreignProc.kill('SIGTERM');

  // Review item 2: a c record counts only while size, etag and updated_at equal the
  // source's present row; an external change to our copy is reported, not replaced;
  // the state file's first line binds it to one source and destination pair.
  const vRoot = path.join(WORK, 'version');
  fs.mkdirSync(vRoot);
  const vSrcFile = path.join(vRoot, 'src');
  const vDstFile = path.join(vRoot, 'dst');
  const vLog = path.join(vRoot, 'log');
  fs.writeFileSync(vSrcFile, 'safe content');
  fs.writeFileSync(vDstFile, '');
  fs.writeFileSync(path.join(vRoot, 'srcstamp'), '2025-01-01 00:00:00.123');
  fs.writeFileSync(path.join(vRoot, 'dststamp'), '2025-01-01 00:00:00.123');
  fs.writeFileSync(vLog, '');
  const vSrcPort = await freePort();
  const vDstPort = await freePort();
  const vSrcProc = spawn(process.execPath, [import.meta.filename, '--version-mock', String(vSrcPort), vRoot, 'src'], { stdio: 'ignore' });
  const vDstProc = spawn(process.execPath, [import.meta.filename, '--version-mock', String(vDstPort), vRoot, 'dst'], { stdio: 'ignore' });
  noEtagChild = vSrcProc;
  for (let i = 0; i < 40; i++) {
    try {
      const a = await fetch(`http://127.0.0.1:${vSrcPort}/storage/v1/bucket`);
      const b = await fetch(`http://127.0.0.1:${vDstPort}/storage/v1/bucket`);
      if (a.ok && b.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  const vState = path.join(WORK, 'version.state');
  const vArgs = ['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${vSrcPort}`,
    '--service-key-file', keyFileSrc, '--to-storage', `http://127.0.0.1:${vDstPort}`,
    '--storage-buckets', 'hostile', '--into-existing', '--state', vState];
  const setSrcRow = (data, stamp) => {
    fs.writeFileSync(vSrcFile, data);
    fs.writeFileSync(path.join(vRoot, 'srcstamp'), stamp);
    psql(SRCDB, `update storage.objects set metadata = '{"size": ${data.length}, "mimetype": "text/plain", "eTag": "\\"same\\""}', updated_at = '${stamp}' where bucket_id = 'hostile' and name = 'safe/ok.txt'`);
  };
  const vPosts = () => fs.readFileSync(vLog, 'utf8').trim().split('\n').filter(Boolean);
  setSrcRow('safe content', '2025-01-01 00:00:00.123');
  const vFirstRun = tryRun(vArgs);
  console.log('  version first:', vFirstRun.out.split('\n').filter((l) => l.startsWith('problem') || l.startsWith('ok')).slice(0, 4).join(' | '));
  const vFirst = fs.readFileSync(vState, 'utf8').trim().split('\n')[0];
  const nameless = path.join(WORK, 'nameless.state');
  fs.writeFileSync(nameless, fs.readFileSync(vState, 'utf8').split('\n').slice(1).join('\n'), { mode: 0o600 });
  const namelessRun = tryRun([...vArgs.slice(0, -1), nameless]);
  check('a state file that does not name its pair is refused', namelessRun.status === 1 && namelessRun.out.includes('does not say which source and destination'), namelessRun.out.slice(0, 300));
  check('state first line identifies source and destination without secrets',
    vFirst.startsWith('{"t":"i","id":"') && vFirst.includes(`127.0.0.1:${PGPORT}/${SRCDB}`) &&
    vFirst.includes(`127.0.0.1:${PGPORT}/${DSTDB}`) && vFirst.includes(`127.0.0.1:${vSrcPort}`) &&
    vFirst.includes(`127.0.0.1:${vDstPort}`) && !vFirst.includes(SRC_PASS) && !vFirst.includes(JWT), vFirst);
  const wrongPair = tryRun(vArgs.concat('--storage-from', `http://127.0.0.1:${HOSTILE_PORT}`));
  check('state made for another pair is refused even with --state',
    wrongPair.status === 1 && wrongPair.out.includes('another source and destination pair'), wrongPair.out.slice(0, 400));
  setSrcRow('SAFER CONTENT!', '2026-02-02 03:04:05.123');
  const vBefore1 = vPosts().length;
  const vSizeRun = tryRun(vArgs);
  check('c record re-copies a source file whose size and updated_at changed',
    vPosts().slice(vBefore1).some((l) => l === 'POST x-upsert') &&
    fs.readFileSync(vDstFile, 'utf8') === 'SAFER CONTENT!' && !vSizeRun.out.includes('was changed after our copy'),
    `${JSON.stringify(vPosts().slice(vBefore1))} dst=${JSON.stringify(fs.readFileSync(vDstFile, 'utf8'))} ${vSizeRun.out.slice(0, 300)}`);
  setSrcRow('SAFER CONTENT!', '2026-03-03 03:03:03.123');
  const vBefore2 = vPosts().length;
  const vStampRun = tryRun(vArgs);
  check('c record re-copies when only updated_at changed',
    vPosts().slice(vBefore2).some((l) => l === 'POST x-upsert') && !vStampRun.out.includes('was changed after our copy'),
    `${JSON.stringify(vPosts().slice(vBefore2))} ${vStampRun.out.slice(0, 300)}`);
  fs.writeFileSync(vDstFile, 'SOMEBODY ELSE');
  fs.writeFileSync(path.join(vRoot, 'dststamp'), '2026-07-01 00:00:00.000');
  const vBefore3 = vPosts().length;
  const vTamperRun = tryRun(vArgs);
  check('destination changed after our copy is reported and not replaced',
    vTamperRun.status === 1 && vTamperRun.out.includes('was changed after our copy; not replacing it') &&
    vPosts().slice(vBefore3).length === 0 && fs.readFileSync(vDstFile, 'utf8') === 'SOMEBODY ELSE',
    vTamperRun.out.slice(0, 400) + ' posts=' + JSON.stringify(vPosts().slice(vBefore3)));
  vSrcProc.kill('SIGTERM');
  vDstProc.kill('SIGTERM');

  // Review finding 7: https://host/prefix/storage/v1 keeps /prefix.
  const prefixPort = await freePort();
  const prefixPathsFile = path.join(WORK, 'prefix-paths');
  const prefixProc = spawn(process.execPath, [import.meta.filename, '--prefix-mock', String(prefixPort), prefixPathsFile], { stdio: 'ignore' });
  prefixChild = prefixProc;
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://127.0.0.1:${prefixPort}/health`); if (r.ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  const prefixRun = tryRun(['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${prefixPort}/prefix/storage/v1`,
    '--service-key-file', keyFileSrc, '--into-existing', '--dry-run']);
  prefixProc.kill('SIGTERM');
  const prefixPaths = fs.existsSync(prefixPathsFile) ? fs.readFileSync(prefixPathsFile, 'utf8').trim().split('\n') : [];
  check('prefixed storage URL keeps /prefix',
    prefixPaths.includes('/prefix/storage/v1/bucket') && !prefixRun.out.includes('problem'),
    JSON.stringify({ paths: prefixPaths, out: prefixRun.out.slice(0, 300) }));
  const filteredCount = tryRun(['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${MOCK_PORT}`,
    '--service-key-file', keyFileSrc, '--into-existing', '--storage-buckets', 'cli-files',
    '--state', path.join(WORK, 'filtered.state')]);
  check('source object count compares only chosen buckets',
    filteredCount.out.includes('handled 5 file(s) but the source has 6 row(s) in storage.objects') &&
    !filteredCount.out.includes('has 9 row(s)'), filteredCount.out.slice(0, 600));
  psql(SRCDB, 'ALTER TABLE storage.objects RENAME TO objects_hidden');
  const noCount = tryRun(['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${MOCK_PORT}`,
    '--service-key-file', keyFileSrc, '--into-existing', '--storage-buckets', 'cli-files',
    '--state', path.join(WORK, 'nocount.state')]);
  psql(SRCDB, 'ALTER TABLE storage.objects_hidden RENAME TO objects');
  check('uncountable source storage.objects is a problem',
    noCount.status === 1 && noCount.out.includes('cannot count source storage.objects rows'), noCount.out.slice(0, 600));

  // Finding (h): state lives in a private XDG state directory, never via a symlink.
  const xdg = path.join(WORK, 'xdg');
  fs.mkdirSync(xdg);
  const stateEnv = { XDG_STATE_HOME: xdg };
  const stateDir = path.join(xdg, 'bloodbase');
  // Symlinked state directory must be refused.
  const linkedElsewhere = path.join(WORK, 'linked-elsewhere');
  fs.mkdirSync(linkedElsewhere);
  fs.symlinkSync(linkedElsewhere, stateDir);
  const symlinkRun = tryRun(['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${MOCK_PORT}`,
    '--service-key-file', keyFileSrc, '--into-existing'], stateEnv);
  check('symlinked state directory is refused', symlinkRun.status === 1 && symlinkRun.out.includes('symlink') && fs.readdirSync(linkedElsewhere).length === 0, symlinkRun.out);
  fs.rmSync(stateDir);
  const tmpBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('bloodbase-import-state-'));
  const privateRun = tryRun(['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${MOCK_PORT}`,
    '--service-key-file', keyFileSrc, '--into-existing'], stateEnv);
  const tmpAfter = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('bloodbase-import-state-'));
  const dirMode = fs.statSync(stateDir).mode & 0o777;
  const stateFiles = fs.readdirSync(stateDir);
  check('state directory is mode 700 and state file mode 600', dirMode === 0o700 && stateFiles.length === 1 &&
    (fs.statSync(path.join(stateDir, stateFiles[0])).mode & 0o777) === 0o600,
    `dir=${dirMode.toString(8)} files=${JSON.stringify(stateFiles)} out=${privateRun.out.slice(0, 200)}`);
  const looseDir = path.join(WORK, 'loose');
  fs.mkdirSync(looseDir, { mode: 0o755 });
  const looseState = tryRun(['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${MOCK_PORT}`,
    '--service-key-file', keyFileSrc, '--into-existing', '--state', path.join(looseDir, 'state')]);
  check('--state folder must be private mode 700',
    looseState.status === 1 && looseState.out.includes('mode 700'), looseState.out.slice(0, 400));
  const realStat = execFileSync('which', ['stat'], { encoding: 'utf8' }).trim();
  const realId = execFileSync('which', ['id'], { encoding: 'utf8' }).trim();
  const privateBin = path.join(WORK, 'privatebin');
  fs.mkdirSync(privateBin);
  fs.writeFileSync(path.join(privateBin, 'stat'), `#!/bin/sh
if [ "$1" = "-c" ] && [ "$3" = "${looseDir}" ]; then echo 65534; exit 0; fi
exec "${realStat}" "$@"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(privateBin, 'id'), `#!/bin/sh\nexec "${realId}" "$@"\n`, { mode: 0o755 });
  const ownerState = tryRun(['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${MOCK_PORT}`,
    '--service-key-file', keyFileSrc, '--into-existing', '--state', path.join(looseDir, 'state')],
    { PATH: `${privateBin}:${process.env.PATH}` });
  check('--state folder owned by another user is refused',
    ownerState.status === 1 && ownerState.out.includes('owned by another user'), ownerState.out.slice(0, 400));
  const emptyBin = path.join(WORK, 'emptybin');
  fs.mkdirSync(emptyBin);
  fs.writeFileSync(path.join(emptyBin, 'id'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const emptyId = tryRun(['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${MOCK_PORT}`,
    '--service-key-file', keyFileSrc, '--into-existing'], { PATH: `${emptyBin}:${process.env.PATH}` });
  check('empty id -u is refused', emptyId.status === 1 && emptyId.out.includes('user id'), emptyId.out.slice(0, 400));
  const keyOutDir = path.join(WORK, 'keydir');
  fs.mkdirSync(keyOutDir, { mode: 0o700 });
  const keyOut = path.join(keyOutDir, 'keys.env');
  const keyWrite = tryRun(['keys', '--write', keyOut]);
  check('write_private leaves no temporary files behind',
    keyWrite.status === 0 && fs.readdirSync(keyOutDir).length === 1 && (fs.statSync(keyOut).mode & 0o777) === 0o600,
    JSON.stringify(fs.readdirSync(keyOutDir)) + keyWrite.out);

  // Public issue 52: exclusive writes are decided by one atomic link, not a check followed by a write.
  const raceDir = path.join(WORK, 'exclusive-race');
  fs.mkdirSync(raceDir, { mode: 0o700 });
  const raceTarget = path.join(raceDir, 'keys.env');
  const racers = Array.from({ length: 8 }, () => spawn(BIN, ['keys', '--write', raceTarget], {
    env: baseEnv(), stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const raceResults = await Promise.all(racers.map((child) => new Promise((resolve) => {
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString() });
    child.stderr.on('data', (d) => { out += d.toString() });
    child.on('exit', (status) => resolve({ status, out }));
  })));
  const raceText = fs.existsSync(raceTarget) ? fs.readFileSync(raceTarget, 'utf8') : '';
  check('simultaneous exclusive writes elect one writer with no torn file or temp left',
    raceResults.filter((r) => r.status === 0).length === 1 &&
    raceResults.every((r) => r.status === 0 || r.out.includes('already exists')) &&
    raceText.split('\n').filter((l) => l.startsWith('JWT_SECRET=')).length === 1 &&
    raceText.split('\n').length === 6 &&
    (fs.statSync(raceTarget).mode & 0o777) === 0o600 &&
    fs.readdirSync(raceDir).length === 1,
    JSON.stringify({ statuses: raceResults.map((r) => r.status), files: fs.readdirSync(raceDir), out: raceResults.map((r) => r.out.slice(0, 160)) }));

  const symDir = path.join(WORK, 'symlink-dst');
  fs.mkdirSync(symDir, { mode: 0o700 });
  const pointed = path.join(symDir, 'pointed.env');
  fs.writeFileSync(pointed, 'do not touch\n', { mode: 0o600 });
  const symTarget = path.join(symDir, 'keys.env');
  fs.symlinkSync(pointed, symTarget);
  const symExclusive = tryRun(['keys', '--write', symTarget]);
  check('exclusive private write never follows a symlink',
    symExclusive.status === 1 && fs.lstatSync(symTarget).isSymbolicLink() &&
    fs.readFileSync(pointed, 'utf8') === 'do not touch\n' && fs.readdirSync(symDir).length === 2,
    symExclusive.out);
  const symReplace = tryRun(['types', 'typescript', '--out', symTarget]);
  check('replacing private write replaces the symlink itself, not its target',
    symReplace.status === 0 && fs.lstatSync(symTarget).isFile() &&
    fs.readFileSync(pointed, 'utf8') === 'do not touch\n' &&
    fs.readFileSync(symTarget, 'utf8').includes('export type Database') &&
    (fs.statSync(symTarget).mode & 0o777) === 0o600 && fs.readdirSync(symDir).length === 2,
    symReplace.out.slice(0, 400));

  const failDir = path.join(WORK, 'write-fail');
  fs.mkdirSync(failDir, { mode: 0o700 });
  const badWrite = path.join(failDir, 'missing', 'keys.env');
  const failRun = tryRun(['keys', '--write', badWrite]);
  check('failed private write leaves no temp and keeps its message',
    failRun.status === 1 && failRun.out.includes(`cannot write ${badWrite}`) &&
    fs.readdirSync(failDir).length === 0,
    JSON.stringify(fs.readdirSync(failDir)) + failRun.out);

  // Finding (f): "already exists" errors must say what was not restored and exit 1.
  recreateDatabases();
  psql(DSTDB, 'create view public.cli_notes as select 1 as id');
  const existsRun = tryRun(['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${MOCK_PORT}`, '--service-key-file', keyFileSrc,
    '--to-storage', `http://127.0.0.1:${REC_PORT}`, '--state', path.join(WORK, 'exists.state')]);
  check('already exists errors are reported as incomplete', existsRun.status === 1 && existsRun.out.includes('already exists') &&
    existsRun.out.includes('import did not complete'), existsRun.out.slice(0, 700));
  check('publication that could not be created is a problem', existsRun.out.includes('problem  database: publication'),
    existsRun.out.slice(0, 900));

  // Review finding 4: notes that mean incomplete work must be problems with exit code 1.
  check('left out event trigger is a problem', imp.out.includes('problem  database: left out event trigger cli_event_trigger'), imp.out.slice(0, 600));

  // A source-only column holding data is a problem; an empty one stays a note.
  recreateDatabases();
  psql(SRCDB, 'ALTER TABLE auth.users ADD COLUMN zz_data text');
  psql(SRCDB, "UPDATE auth.users SET zz_data = 'filled' WHERE email = 'cli-old@example.com'");
  const droppedData = tryRun(importArgs.concat('--state', path.join(WORK, 'dropped-data.state')));
  check('left out column with a value in the source is a problem',
    droppedData.status === 1 && droppedData.out.includes('problem  database: left out source column auth.users.zz_data holds a value'),
    droppedData.out.slice(0, 700));
  recreateDatabases();
  psql(SRCDB, 'ALTER TABLE auth.users ADD COLUMN zz_empty text');
  const droppedEmpty = tryRun(importArgs.concat('--state', path.join(WORK, 'dropped-empty.state')));
  check('empty left out column stays a note',
    droppedEmpty.out.includes('left out source column auth.users.zz_empty is empty in the source') &&
    !droppedEmpty.out.includes('problem  database: left out source column auth.users.zz_empty'),
    droppedEmpty.out.slice(0, 700));

  // Prepare the destination once so setup markers exist, then break the storage preparation.
  recreateDatabases();
  const prepared = tryRun(importArgs.concat('--state', path.join(WORK, 'prep.state')));
  check('preparation baseline ran', prepared.out.includes('what was done'),
    prepared.out.split('\n').filter((l) => l.startsWith('problem') || l.startsWith('ok')).join(' | ').slice(0, 600));
  psql(DSTDB, 'DROP TABLE IF EXISTS storage.migrations; CREATE VIEW storage.migrations AS SELECT 1 AS x');
  clearDestination();
  const badStoragePrep = tryRun(importArgs.concat('--state', path.join(WORK, 'bad-storage.state')));
  check('failed storage preparation is a problem',
    badStoragePrep.status === 1 && badStoragePrep.out.includes('problem  database: storage schema preparation'),
    badStoragePrep.out.slice(0, 700));
  psql(DSTDB, 'DROP VIEW IF EXISTS storage.migrations');
  recreateDatabases();
  tryRun(importArgs.concat('--state', path.join(WORK, 'prep2.state')));

  // A role that cannot be created is a problem, not a note.
  recreateDatabases();
  tryRun(importArgs.concat('--state', path.join(WORK, 'prep3.state')));
  psql('template1', 'DROP ROLE IF EXISTS zz_cli_fresh_role');
  psql(SRCDB, 'CREATE ROLE "zz\nbad" NOLOGIN');
  clearDestination();
  const badRole = tryRun(importArgs.concat('--state', path.join(WORK, 'bad-role.state')));
  check('role that could not be created is a problem',
    badRole.status === 1 && badRole.out.includes('problem  database: role'),
    badRole.out.split('\n').filter((l) => l.startsWith('problem') || l.startsWith('ok')).join(' | ').slice(0, 600));
  psql('template1', 'DROP ROLE IF EXISTS "zz\nbad"');

  // A role name containing $$ must not break the role creation SQL.
  recreateDatabases();
  psql('template1', 'DROP ROLE IF EXISTS "weird$$role"');
  psql(SRCDB, 'CREATE ROLE "weird$$role" NOLOGIN');
  const dollarRole = tryRun(importArgs.concat('--state', path.join(WORK, 'dollar.state')));
  check('role name containing $$ is created on the destination',
    psql(DSTDB, "select count(*) from pg_roles where rolname = 'weird$$role'").trim() === '1' &&
    !dollarRole.out.includes('role could not be created'),
    dollarRole.out.split('\n').filter((l) => l.startsWith('problem')).join(' | ').slice(0, 500));

  // pg_restore ending nonzero without the word ERROR is still a problem.
  recreateDatabases();
  const fakeBin = path.join(WORK, 'fakebin');
  fs.mkdirSync(fakeBin);
  const realRestore = execFileSync('which', ['pg_restore'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(fakeBin, 'pg_restore'), `#!/bin/sh
if [ "$1" = "--list" ]; then exec "${realRestore}" "$@"; fi
echo "ouch"; exit 1
`, { mode: 0o755 });
  const badRestore = tryRun(importArgs.concat('--state', path.join(WORK, 'bad-restore.state')),
    { PATH: `${fakeBin}:${process.env.PATH}` });
  check('nonzero pg_restore without ERROR is a problem',
    badRestore.status === 1 && badRestore.out.includes('problem  database: pg_restore'),
    badRestore.out.slice(0, 700));

  // Review item 4: a failed pg_restore --list stops the import with a problem.
  recreateDatabases();
  const listFailBin = path.join(WORK, 'listfailbin');
  fs.mkdirSync(listFailBin);
  fs.writeFileSync(path.join(listFailBin, 'pg_restore'), `#!/bin/sh
if [ "$1" = "--list" ]; then echo "ouch"; exit 1; fi
exec "${realRestore}" "$@"
`, { mode: 0o755 });
  const listFail = tryRun(importArgs.concat('--state', path.join(WORK, 'listfail.state')),
    { PATH: `${listFailBin}:${process.env.PATH}` });
  check('failed pg_restore --list stops the import with a problem',
    listFail.status === 1 && listFail.out.includes('problem  database: user TOC (ouch)') &&
    !listFail.out.includes('database: imported'),
    listFail.out.split('\n').filter((l) => l.startsWith('problem') || l.startsWith('ok')).join(' | ').slice(0, 500));

  // Review finding 6: missing or wrong source metadata size must not read the whole file into memory.
  const bigSize = 7 * 1024 * 1024 + 11;
  psql(SRCDB, `INSERT INTO storage.buckets (id,name,public) VALUES ('cli-bigsize','cli-bigsize',true);
    INSERT INTO storage.objects (id,bucket_id,name,metadata) VALUES
      ('b1000000-4111-4111-4111-111111111111','cli-bigsize','wrong.bin','{"size": 0, "mimetype": "application/octet-stream"}');`);
  const sizeArgs = ['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${MOCK_PORT}`,
    '--service-key-file', keyFileSrc, '--into-existing', '--storage-buckets', 'cli-bigsize',
    '--state', path.join(WORK, 'size.state')];
  const sizeRun = spawn(BIN, sizeArgs, { env: baseEnv(), cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let sizeOut = '';
  let peakKb = 0;
  sizeRun.stdout.on('data', (c) => { sizeOut += c.toString(); });
  sizeRun.stderr.on('data', (c) => { sizeOut += c.toString(); });
  const peakPoll = setInterval(() => {
    try {
      const m = fs.readFileSync(`/proc/${sizeRun.pid}/status`, 'utf8').match(/VmHWM:\s+(\d+)\s+kB/);
      if (m) peakKb = Math.max(peakKb, Number(m[1]));
    } catch {}
  }, 30);
  const sizeStatus = await new Promise((r) => sizeRun.on('exit', r));
  clearInterval(peakPoll);
  const sizeResp = await fetch(`http://127.0.0.1:${SERVER_PORT}/storage/v1/object/cli-bigsize/wrong.bin`,
    { headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } });
  const sizeBody = Buffer.from(await sizeResp.arrayBuffer());
  check('missing source metadata size is discovered and copied without buffering the whole file',
    sizeOut.includes('files: 1 copied') && !sizeOut.includes('problem  files') &&
    sizeResp.status === 200 && sizeBody.length === bigSize &&
    peakKb < 60 * 1024,
    JSON.stringify({ status: sizeStatus, len: sizeBody.length, peakKb, out: sizeOut.slice(0, 600) }));

  // Review finding 3: ranged pieces need ETag or Last-Modified proof; a 206 without
  // Content-Range is an error, and without both the source is copied in one request.
  const noEtagPort = await freePort();
  const noEtagLog = path.join(WORK, 'noetag-log');
  const noEtagProc = spawn(process.execPath, [import.meta.filename, '--noetag-mock', String(noEtagPort), noEtagLog], { stdio: 'ignore' });
  noEtagChild = noEtagProc;
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://127.0.0.1:${noEtagPort}/health`); if (r.ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  const noEtagSize = 7 * 1024 * 1024 + 11;
  psql(SRCDB, `INSERT INTO storage.buckets (id,name,public) VALUES ('cli-noetag','cli-noetag',true);
    INSERT INTO storage.objects (id,bucket_id,name,metadata) VALUES
      ('c2000000-4111-4111-4111-111111111111','cli-noetag','etagless.bin','{"size": ${noEtagSize}}'),
      ('c2000001-4111-4111-4111-111111111111','cli-noetag','bad206.bin','{"size": ${noEtagSize}}'),
      ('c2000002-4111-4111-4111-111111111111','cli-noetag','conditional.bin','{"size": ${noEtagSize}}');`);
  const noEtagRun = await importWithRss(BIN, ['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${noEtagPort}`,
    '--service-key-file', keyFileSrc, '--into-existing', '--storage-buckets', 'cli-noetag',
    '--jobs', '1', '--state', path.join(WORK, 'noetag.state')], baseEnv());
  noEtagProc.kill('SIGTERM');
  const noEtagLines = fs.existsSync(noEtagLog) ? fs.readFileSync(noEtagLog, 'utf8').trim().split('\n') : [];
  const etaglessGets = noEtagLines.filter((l) => l.startsWith('etagless.bin ') && !l.includes('range=bytes=0-0'));
  const condGets = noEtagLines.filter((l) => l.startsWith('conditional.bin ') && l.includes('range=') && !l.includes('range=bytes=0-0'));
  const getBytes = async (name) => Buffer.from(await (await fetch(`http://127.0.0.1:${SERVER_PORT}/storage/v1/object/cli-noetag/${name}`,
    { headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } })).arrayBuffer());
  const etaglessBody = await getBytes('etagless.bin');
  const condBody = await getBytes('conditional.bin');
  const bad206Resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/storage/v1/object/info/cli-noetag/bad206.bin`,
    { headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } });
  check('ranged copy without ETag or Last-Modified uses one full request and compares size',
    etaglessGets.length === 1 && etaglessGets[0].includes('range=bytes=') === false &&
    etaglessBody.length === noEtagSize && etaglessBody.every((b) => b === 0x3c) &&
    noEtagRun.out.includes('handled 2 file(s)') &&
    !noEtagRun.out.includes('problem  files: cli-noetag/etagless.bin') &&
    !noEtagRun.out.includes('problem  files: cli-noetag/conditional.bin'),
    JSON.stringify({ gets: etaglessGets, len: etaglessBody.length, out: noEtagRun.out.split('\n').filter((l) => l.startsWith('problem') || l.startsWith('ok')).slice(0, 6) }));
  check('a 206 without Content-Range is an error',
    bad206Resp.status !== 200 && noEtagRun.out.includes('bad206.bin') &&
    noEtagRun.out.includes('Content-Range'),
    JSON.stringify({ status: bad206Resp.status, problems: noEtagRun.out.split('\n').filter((l) => l.startsWith('problem')).slice(0, 5) }));
  check('Last-Modified with If-Unmodified-Since proves piece versions',
    condGets.length >= 3 && condGets.every((l) => l.includes('if-unmodified-since=Wed, 21 Oct 2015 07:28:00 GMT')) &&
    condBody.length === noEtagSize && condBody.every((b) => b === 0x3c),
    JSON.stringify({ gets: condGets, len: condBody.length }));

  // Review item 5: append-only private state, loose permissions refused, torn line ignored,
  // failed write is a problem, and 100,000 names load and append quickly.
  const appendState = path.join(WORK, 'append.state');
  const appendArgs = ['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${MOCK_PORT}`,
    '--service-key-file', keyFileSrc, '--into-existing', '--storage-buckets', 'cli-private',
    '--state', appendState];
  const appendRun = tryRun(appendArgs);
  const inode1 = fs.statSync(appendState).ino;
  const lines1 = fs.readFileSync(appendState, 'utf8').trim().split('\n');
  const appendRun2 = tryRun(appendArgs.concat('--overwrite-files'));
  const inode2 = fs.statSync(appendState).ino;
  const lines2 = fs.readFileSync(appendState, 'utf8').trim().split('\n');
  check('state file is appended in place with private permissions',
    inode1 === inode2 && lines2.length > lines1.length &&
    lines2.slice(0, lines1.length).join('\n') === lines1.join('\n') &&
    (fs.statSync(appendState).mode & 0o777) === 0o600,
    JSON.stringify({ inode1, inode2, n1: lines1.length, n2: lines2.length }));
  fs.chmodSync(appendState, 0o644);
  const looseStateRun = tryRun(appendArgs);
  check('state file with loose permissions is refused and not overwritten',
    looseStateRun.status === 1 && looseStateRun.out.includes('loose permissions') &&
    (fs.statSync(appendState).mode & 0o777) === 0o644,
    looseStateRun.out.split('\n').filter((l) => l.startsWith('problem')).slice(0, 3).join(' | '));
  fs.chmodSync(appendState, 0o600);
  const tornState = path.join(WORK, 'torn.state');
  fs.writeFileSync(tornState, `${lines2[0]}\n{"t":"c","b":"cli-private","n":"half`, { mode: 0o600 });
  const tornRun = tryRun(appendArgs.concat('--state', tornState));
  const tornLines = fs.readFileSync(tornState, 'utf8').trim().split('\n');
  check('torn last state line is ignored and cleared before appending',
    tornLines.length >= 1 && tornLines.every((l) => { try { JSON.parse(l); return true } catch { return false } }) &&
    !tornLines.some((l) => l.includes('half')) && !tornRun.out.includes('cannot write progress state'),
    JSON.stringify({ status: tornRun.status, count: tornLines.length, lines: tornLines.slice(0, 3) }));
  const dirState = path.join(WORK, 'state-is-dir');
  fs.mkdirSync(dirState, { mode: 0o700 });
  const failWrite = tryRun(appendArgs.concat('--state', dirState));
  check('failed state write is a problem and exit 1',
    failWrite.status === 1 && failWrite.out.includes('problem') && failWrite.out.includes('state'),
    failWrite.out.split('\n').filter((l) => l.startsWith('problem')).slice(0, 3).join(' | '));
  const manyState = path.join(WORK, 'many.state');
  const manyLines = Array.from({ length: 100000 }, (_, i) =>
    JSON.stringify({ t: 'c', b: 'cli-private', n: `pad/${i}.txt`, s: 1 })).join('\n') + '\n';
  fs.writeFileSync(manyState, lines2[0] + '\n' + manyLines, { mode: 0o600 });
  const manyStartMs = Date.now();
  const manyRun = tryRun(appendArgs.concat('--state', manyState));
  const manyMs = Date.now() - manyStartMs;
  const manyBytes = fs.statSync(manyState).size;
  check('100,000 state names load and append quickly',
    manyMs < 30000 && manyBytes > manyLines.length && !manyRun.out.includes('cannot write progress state'),
    `ms=${manyMs} bytes=${manyBytes} status=${manyRun.status}`);

  // Review item 1: "under way" is written for the page before copying, and a resumed
  // interrupted upload restores the row metadata instead of counting the file as skipped.
  await fetch(`http://127.0.0.1:${SERVER_PORT}/storage/v1/object/cli-private/secret.txt`,
    { method: 'DELETE', headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } });
  psql(SRCDB, `update storage.objects set owner = ${"'11111111-1111-4111-8111-111111111111'"},
      created_at = '2024-03-04T05:06:07+00', last_accessed_at = '2024-04-05T06:07:08+00',
      user_metadata = '{"resumed":true}' where bucket_id = 'cli-private' and name = 'secret.txt'`);
  const uwPort = await freePort();
  const uwGate = path.join(WORK, 'underway-gate');
  const uwState = path.join(WORK, 'underway.state');
  const uwProc = spawn(process.execPath, [import.meta.filename, '--underway-mock', String(uwPort), uwGate], { stdio: 'ignore' });
  noEtagChild = uwProc;
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://127.0.0.1:${uwPort}/health`); if (r.ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  const uwArgs = ['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${uwPort}`,
    '--service-key-file', keyFileSrc, '--into-existing', '--storage-buckets', 'cli-private',
    '--jobs', '1', '--state', uwState];
  const killed = spawn(BIN, uwArgs, { env: baseEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let uwOut = '';
  killed.stdout.on('data', (d) => { uwOut += d.toString(); });
  killed.stderr.on('data', (d) => { uwOut += d.toString(); });
  let uwGateSeen = false;
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(uwState)) {
      const text = fs.readFileSync(uwState, 'utf8');
      if (text.includes('secret.txt') && text.includes('"t":"w"')) { uwGateSeen = true; break }
    }
    if (killed.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  killed.kill('SIGKILL');
  if (killed.exitCode === null) await new Promise((r) => killed.on('exit', r));
  const uwLines = fs.existsSync(uwState) ? fs.readFileSync(uwState, 'utf8').trim().split('\n') : [];
  check('under-way file is written to the state after the destination answered it is missing',
    uwGateSeen && uwLines.some((l) => l.includes('secret.txt') && l.includes('"t":"w"')),
    JSON.stringify({ uwGateSeen, lines: uwLines.slice(0, 8), uwOut: uwOut.slice(0, 200) }));
  fs.writeFileSync(uwGate, 'go');
  const uwResume = tryRun(uwArgs);
  const secretMeta = psql(DSTDB, `select coalesce(owner::text,''), created_at::text, last_accessed_at::text, user_metadata::text
    from storage.objects where bucket_id = 'cli-private' and name = 'secret.txt'`).trim();
  check('continued import restores owner, timestamps and user_metadata of interrupted uploads',
    !uwResume.out.includes('problem  files:') &&
    secretMeta.includes('11111111-1111-4111-8111-111111111111') &&
    secretMeta.includes('2024-03-04 05:06:07') &&
    secretMeta.includes('2024-04-05 06:07:08') &&
    secretMeta.includes('"resumed"') && secretMeta.includes('true'),
    JSON.stringify({ status: uwResume.status, secretMeta, out: uwResume.out.split('\n').filter((l) => l.startsWith('problem') || l.startsWith('ok')).slice(0, 4) }));
  uwProc.kill('SIGTERM');

  // Review item 2: compare source names and versions after the copy and handle drift.
  const driftPort = await freePort();
  const driftProc = spawn(process.execPath, [import.meta.filename, '--drift-mock', String(driftPort)], { stdio: 'ignore' });
  noEtagChild = driftProc;
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://127.0.0.1:${driftPort}/health`); if (r.ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  const driftArgs = ['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${driftPort}`,
    '--service-key-file', keyFileSrc, '--into-existing', '--storage-buckets', 'cli-files',
    '--jobs', '1', '--state', path.join(WORK, 'drift.state')];
  // This file is copied by the run itself and may be replaced; the nested one was there before and may not.
  await fetch(`http://127.0.0.1:${SERVER_PORT}/storage/v1/object/cli-files/-leading-dash.txt`,
    { method: 'DELETE', headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } });
  const driftRun = tryRun(driftArgs);
  const nestedBody = await (await fetch(`http://127.0.0.1:${SERVER_PORT}/storage/v1/object/cli-files/nested/a%20b/c%20d.txt`,
    { headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } })).text();
  check('a file that was there before the run is not replaced when its source changes',
    nestedBody === FILES['cli-files']['nested/a b/c d.txt'] && driftRun.out.includes('nested/a b/c d.txt differs from the source'),
    JSON.stringify({ nestedBody, out: driftRun.out.split('\n').filter((l) => l.startsWith('problem')).slice(0, 5) }));
  const lateBody = await (await fetch(`http://127.0.0.1:${SERVER_PORT}/storage/v1/object/cli-files/late.txt`,
    { headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } })).text();
  const dashBody = await (await fetch(`http://127.0.0.1:${SERVER_PORT}/storage/v1/object/cli-files/-leading-dash.txt`,
    { headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } })).text();
  const emptyGone = (await fetch(`http://127.0.0.1:${SERVER_PORT}/storage/v1/object/info/cli-files/empty.bin`,
    { headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } })).status;
  check('names added during the run are copied after the count check',
    lateBody === 'arrived during run', `late=${JSON.stringify(lateBody)} out=${driftRun.out.slice(0, 300)}`);
  check('rows changed during the run are copied again',
    dashBody === 'changed during run', `dash=${JSON.stringify(dashBody)}`);
  check('source rows deleted during the run are reported as a problem',
    driftRun.out.includes('deleted during the run') && driftRun.out.includes('empty.bin') &&
    emptyGone === 200,
    JSON.stringify({ emptyGone, problems: driftRun.out.split('\n').filter((l) => l.startsWith('problem')).slice(0, 4) }));
  driftProc.kill('SIGTERM');

  // Review item 8: pg_class catches tables hidden by missing privilege or row security.
  recreateDatabases();
  psql('template1', `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='zz_cli8_guard') THEN CREATE ROLE zz_cli8_guard LOGIN PASSWORD 'spec'; END IF; END $$;`);
  psql(DSTDB, 'CREATE TABLE public.zz_hidden (id int); INSERT INTO public.zz_hidden VALUES (1); GRANT USAGE ON SCHEMA public TO zz_cli8_guard;');
  const guardEnv = { POSTGRES_USER: 'zz_cli8_guard' };
  const guardArgs = ['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${MOCK_PORT}`,
    '--service-key-file', keyFileSrc, '--dry-run'];
  const hidden = tryRun(guardArgs, guardEnv);
  check('destination table without SELECT privilege is refused, not taken for empty',
    hidden.status === 1 && hidden.out.includes('no SELECT privilege') && !hidden.out.includes('[dry-run] database:'),
    hidden.out.slice(0, 400));
  psql(DSTDB, 'GRANT SELECT ON public.zz_hidden TO zz_cli8_guard; ALTER TABLE public.zz_hidden ENABLE ROW LEVEL SECURITY;');
  const rlsHidden = tryRun(guardArgs, guardEnv);
  check('destination RLS table without bypass is refused, not taken for empty',
    rlsHidden.status === 1 && rlsHidden.out.includes('cannot bypass it') && !rlsHidden.out.includes('[dry-run] database:'),
    rlsHidden.out.slice(0, 400));
  recreateDatabases();
  psql('template1', 'DROP ROLE IF EXISTS zz_cli8_guard');

  // Clean up only what this test started.
  server.child.kill('SIGTERM');
  mock.kill('SIGTERM');
  hostileProc.kill('SIGTERM');
  recProc.kill('SIGTERM');
  rec2Proc.kill('SIGTERM');
  listProc.kill('SIGTERM');
  psql('template1', 'DROP ROLE IF EXISTS "zz\nbad"');
  psql('template1', 'DROP ROLE IF EXISTS "weird$$role"');
  psql('template1', `drop role if exists ${SRC_ROLE}`);
  psql('template1', 'drop role if exists zz_cli_priv_role');
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.rmSync(BIN, { force: true });
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`\n${pass} passed, ${fail} failed in ${secs}s`);
  if (fail > 0) { console.log('FAILURES:', failures.join(' | ')); process.exit(1); }
}

if (process.argv[2] === '--mock') startMockStorage(Number(process.argv[3] ?? MOCK_PORT));
else if (process.argv[2] === '--hostile-mock') startHostileMock(Number(process.argv[3] ?? HOSTILE_PORT));
else if (process.argv[2] === '--recorder') startRecorder(process.argv[3], Number(process.argv[4] ?? REC_PORT));
else if (process.argv[2] === '--list-mock') startListMock(Number(process.argv[3] ?? LIST_PORT));
else if (process.argv[2] === '--noetag-mock') {
  const port = Number(process.argv[3]);
  const logFile = process.argv[4];
  const size = 7 * 1024 * 1024 + 11;
  const data = Buffer.alloc(size, 0x3c);
  const lm = 'Wed, 21 Oct 2015 07:28:00 GMT';
  let condRestarted = false;
  http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = decodeURIComponent(u.pathname);
    if (p === '/health') { res.writeHead(200); res.end('{}'); return; }
    if (p === '/storage/v1/bucket') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('[]'); return; }
    const m = p.match(/^\/storage\/v1\/object\/cli-noetag\/([\s\S]+)$/);
    if (!m || req.method !== 'GET') { res.writeHead(404); res.end('{}'); return; }
    const name = m[1];
    fs.appendFileSync(logFile, `${name} range=${req.headers.range || ''} if-unmodified-since=${req.headers['if-unmodified-since'] || ''} if-match=${req.headers['if-match'] || ''}\n`);
    if (name === 'bad206.bin') {
      res.writeHead(206, { 'content-type': 'application/octet-stream' });
      res.end(data.subarray(0, 1024));
      return;
    }
    const range = req.headers.range;
    const rm = range && range.match(/^bytes=(\d+)-(\d+)$/);
    if (name === 'conditional.bin') {
      if (req.headers['if-unmodified-since'] && req.headers['if-unmodified-since'] !== lm) {
        res.writeHead(412); res.end('{}'); return;
      }
      if (rm && Number(rm[1]) > 0 && !condRestarted) {
        condRestarted = true; res.writeHead(412); res.end('{}'); return;
      }
      if (rm) {
        const a = Number(rm[1]); const b = Math.min(Number(rm[2]), size - 1);
        res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': `bytes ${a}-${b}/${size}`, 'last-modified': lm });
        res.end(data.subarray(a, b + 1)); return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'last-modified': lm });
      res.end(data); return;
    }
    if (rm) {
      const a = Number(rm[1]); const b = Math.min(Number(rm[2]), size - 1);
      res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': `bytes ${a}-${b}/${size}` });
      res.end(data.subarray(a, b + 1)); return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(size) });
    res.end(data);
  }).listen(port, '127.0.0.1');
}
else if (process.argv[2] === '--underway-mock') {
  const port = Number(process.argv[3]);
  const gate = process.argv[4];
  http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = decodeURIComponent(u.pathname);
    if (p === '/health') { res.writeHead(200); res.end('{}'); return; }
    if (p === '/storage/v1/bucket') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(BUCKETS)); return; }
    const m = p.match(/^\/storage\/v1\/object\/([^/]+)\/([\s\S]+)$/);
    if (req.method === 'GET' && m) {
      const data = FILES[m[1]]?.[m[2]];
      if (data === undefined) { res.writeHead(404); res.end('{}'); return; }
      if (m[1] === 'cli-private' && m[2] === 'secret.txt') {
        for (let i = 0; i < 200 && !fs.existsSync(gate); i++) await new Promise((r) => setTimeout(r, 20));
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(data); return;
    }
    res.writeHead(404); res.end('{}');
  }).listen(port, '127.0.0.1');
}
else if (process.argv[2] === '--drift-mock') {
  const port = Number(process.argv[3]);
  const data = new Map(Object.entries(FILES['cli-files']).map(([k, v]) => [`cli-files/${k}`, Buffer.from(v)]));
  data.set('cli-files/late.txt', Buffer.from('arrived during run'));
  data.set('cli-files/-leading-dash.txt', Buffer.from('changed during run'));
  data.set('cli-files/nested/a b/c d.txt', Buffer.from('changed as well'));
  const etag = (b) => `"${createHash('md5').update(b).digest('hex')}"`;
  let drifted = false;
  http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = decodeURIComponent(u.pathname);
    if (p === '/health') { res.writeHead(200); res.end('{}'); return; }
    if (p === '/storage/v1/bucket') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(BUCKETS)); return; }
    const m = p.match(/^\/storage\/v1\/object\/([^/]+)\/([\s\S]+)$/);
    if (req.method === 'GET' && m && !drifted && m[1] === 'cli-files' && m[2] === 'hello.txt') {
      drifted = true;
      const late = data.get('cli-files/late.txt');
      const dash = data.get('cli-files/-leading-dash.txt');
      psql(SRCDB, `insert into storage.objects (id,bucket_id,name,metadata) values
          ('d2000000-4111-4111-4111-111111111111','cli-files','late.txt',
           '{"size": ${late.length}, "mimetype": "text/plain", "cacheControl": "no-cache", "eTag": ${JSON.stringify(etag(late))}}');
        update storage.objects set metadata = '{"size": ${dash.length}, "mimetype": "text/plain", "cacheControl": "no-cache", "eTag": ${JSON.stringify(etag(dash))}}',
          updated_at = now() where bucket_id = 'cli-files' and name = '-leading-dash.txt';
        update storage.objects set metadata = '{"size": 15, "mimetype": "text/plain", "cacheControl": "no-cache"}',
          updated_at = now() where bucket_id = 'cli-files' and name = 'nested/a b/c d.txt';
        delete from storage.objects where bucket_id = 'cli-files' and name = 'empty.bin';`);
    }
    if (req.method === 'GET' && m) {
      const body = data.get(`${m[1]}/${m[2]}`);
      if (body === undefined) { res.writeHead(404); res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'text/plain', etag: etag(body) });
      res.end(body); return;
    }
    res.writeHead(404); res.end('{}');
  }).listen(port, '127.0.0.1');
}
else if (process.argv[2] === '--version-mock') {
  const port = Number(process.argv[3]);
  const root = process.argv[4];
  const role = process.argv[5];
  const read = (f) => fs.existsSync(path.join(root, f)) ? fs.readFileSync(path.join(root, f), 'utf8') : '';
  http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    const key = '/storage/v1/object/hostile/safe/ok.txt';
    if (p === '/storage/v1/bucket') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('[]'); return; }
    if (role === 'src') {
      if (req.method === 'GET' && p === key) {
        const data = read('src');
        res.writeHead(200, { 'content-type': 'text/plain', etag: '"same"' }); res.end(data); return;
      }
    } else {
      if (p === `/storage/v1/object/info/hostile/safe/ok.txt` && req.method === 'GET') {
        const data = read('dst');
        if (data === '') { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"code":"NoSuchKey"}'); return; }
        const stamp = read('dststamp').trim().replace(' ', 'T') + 'Z';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'ok', size: Buffer.byteLength(data), etag: '"same"', updated_at: stamp })); return;
      }
      if (p === key && req.method === 'POST') {
        const chunks = []; req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          fs.appendFileSync(path.join(root, 'log'), `POST${req.headers['x-upsert'] ? ' x-upsert' : ''}\n`);
          fs.writeFileSync(path.join(root, 'dst'), Buffer.concat(chunks));
          fs.writeFileSync(path.join(root, 'dststamp'), read('srcstamp').trim());
          res.writeHead(200); res.end('{}');
        });
        return;
      }
      if (p === key && req.method === 'GET') {
        const data = read('dst');
        if (data === '') { res.writeHead(404); res.end('{"code":"NoSuchKey"}'); return; }
        if (req.headers.range) {
          res.writeHead(206, { 'content-range': `bytes 0-0/${Buffer.byteLength(data)}` }); res.end(data.slice(0, 1)); return;
        }
        res.writeHead(200, { etag: '"same"' }); res.end(data); return;
      }
    }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}');
  }).listen(port, '127.0.0.1');
}
else if (process.argv[2] === '--prefix-mock') {
  const file = process.argv[4];
  http.createServer((req, res) => {
    fs.appendFileSync(file, req.url + '\n');
    const ok = req.url === '/prefix/storage/v1/bucket' || req.url === '/health';
    res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
    res.end(ok ? '[]' : '{}');
  }).listen(Number(process.argv[3]), '127.0.0.1');
}
else main().catch((e) => { console.error(e); process.exit(1); });
