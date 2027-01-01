// Real-source import test: official storage service (127.0.0.1:8133) and official auth
// stack (127.0.0.1:8131) on the dev PostgreSQL (127.0.0.1:5455).
// Creates only zz_cli_* buckets, zz_cli_real_* databases and zz-cli-real-* users, and
// removes everything it created, including after a failure.
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const BIN = path.join(os.tmpdir(), `bloodbase-cli-real-${process.pid}`);
const BEFORE_BIN = process.env.CLI_REAL_BEFORE_BIN ?? '';
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-cli-real-'));
const STATE_DIR = path.join(WORK, 'state');
const KEY_FILE = path.join(WORK, 'source-key');
const DST_PORT = Number(process.env.CLI_REAL_PORT ?? 8185);
const BASE_PORT = DST_PORT + 1;
const KILL_PORT = DST_PORT + 2;
const PGHOST = '127.0.0.1';
const PGPORT = 5455;
const PGUSER = 'supabase_admin';
const PGPASS = 'spec';
const SRCDB = 'zz_cli_real_src';
const DSTDB = 'zz_cli_real_dst';
const BASEDB = 'zz_cli_real_base_dst';
const BENCHDB = 'zz_cli_real_bench_dst';
const KILLDB = 'zz_cli_real_kill_dst';
const READER = 'zz_cli_real_reader';
const READER_PASS = 'p@ss:word/#%+';
const SRC_STORAGE = 'http://127.0.0.1:8133';
const SRC_AUTH = 'http://127.0.0.1:8131';
const JWT = 'reallyreallyreallyreallyverysafe';
const PASSWORD = 'OldPassword!2026';
const EMAIL = 'zz-cli-real-a@example.com';
const PHONE = '+15550109901';
const OFFICIAL_BUCKETS = ['zz_cli_names', 'zz_cli_many', 'zz_cli_types', 'zz_cli_private', 'zz_cli_bench'];
const BUCKETS = OFFICIAL_BUCKETS.concat(['zz_cli_tricky']);
const BIG_SIZE = 200 * 1024 * 1024;
const CHUNK = 1024 * 1024;

const SERVICE_KEY = execFileSync('docker', ['exec', 'bloodbase-dev-storage', 'printenv', 'SERVICE_KEY'], { encoding: 'utf8' }).trim();
const SRC_HEADERS = { Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY };
const DST_KEY = (() => {
  const b = (x) => Buffer.from(x).toString('base64url');
  const h = b(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b(JSON.stringify({ role: 'service_role', iss: 'supabase', iat: 1700000000, exp: 4102444800 }));
  return `${h}.${p}.${createHmac('sha256', JWT).update(`${h}.${p}`).digest('base64url')}`;
})();
const DST_HEADERS = { Authorization: `Bearer ${DST_KEY}`, apikey: DST_KEY };

let pass = 0;
let fail = 0;
const failures = [];
const children = [];
const servers = [];
const createdUsers = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS ${name}`); }
  else { fail++; failures.push(name + (detail ? `: ${detail}` : '')); console.log(`FAIL ${name}${detail ? `: ${detail.slice(0, 300)}` : ''}`); }
}
function pg(db, sql, stdin = null) {
  const args = ['-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAt', '-F', '\x01'];
  if (stdin !== null) args.push('-f', '-');
  else args.push('-c', sql);
  return execFileSync('psql', args, { env: { ...process.env, PGPASSWORD: PGPASS }, encoding: 'utf8', input: stdin !== null ? stdin : undefined });
}
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
function dstEnv(port, db) {
  return {
    ...process.env,
    POSTGRES_HOST: PGHOST, POSTGRES_PORT: String(PGPORT), POSTGRES_USER: PGUSER,
    POSTGRES_DB: db, POSTGRES_PASSWORD: PGPASS, JWT_SECRET: JWT,
    FILE_SIZE_LIMIT: process.env.CLI_REAL_SIZE_LIMIT ?? '524288000',
    BLOODBASE_PORT: String(port), BLOODBASE_SETUP: 'false', BLOODBASE_SUPERVISE: 'false',
    PGRST_DB_SCHEMAS: 'public', PGRST_DB_ANON_ROLE: 'anon',
    GOTRUE_SMS_PROVIDER: 'twilio',
    GOTRUE_SMS_TWILIO_ACCOUNT_SID: 'AC1234567890',
    GOTRUE_SMS_TWILIO_AUTH_TOKEN: 'twilio-token',
    GOTRUE_SMS_TWILIO_MESSAGE_SERVICE_SID: 'MG1234567890',
  };
}
function startServer(bin, port, db) {
  const child = spawn(bin, [], { env: dstEnv(port, db), stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  return { child, log: () => log };
}
async function waitHealth(port, log = () => '') {
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) return true; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server on ${port} failed to start: ${log().slice(0, 400)}`);
}
async function call(base, method, p, headers = {}, body = undefined) {
  const r = await fetch(base + p, { method, headers, body });
  return { status: r.status, headers: r.headers, text: await r.text() };
}
async function callJson(base, method, p, headers = {}, body = undefined) {
  const r = await call(base, method, p, headers, body);
  let json = null;
  try { json = JSON.parse(r.text); } catch {}
  return { ...r, json };
}
async function upload(base, bucket, name, data, contentType, cacheControl, headers = {}) {
  const h = { ...SRC_HEADERS, 'content-type': contentType, 'cache-control': cacheControl, ...headers };
  return callJson(base, 'POST', `/object/${bucket}/${enc(name)}`, h, data);
}

function bulkData(n) {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + 7) & 255;
  return b;
}
function sha(data) { return createHash('sha256').update(data).digest('hex'); }

async function importWithRss(bin, args, env) {
  const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let peakKb = 0;
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const timer = setInterval(() => {
    try {
      const status = fs.readFileSync(`/proc/${child.pid}/status`, 'utf8');
      const m = status.match(/VmHWM:\s+(\d+)\s+kB/);
      if (m) peakKb = Math.max(peakKb, Number(m[1]));
    } catch {}
  }, 200);
  const code = await new Promise((resolve) => child.on('exit', resolve));
  clearInterval(timer);
  return { status: code ?? 1, out, peakKb };
}

/// Compares every file and every metadata column of one bucket between official source
/// and destination Bloodbase, streaming large files so no test holds 200 MiB.
async function compareBucket(bucket, dstBase) {
  const cols = `coalesce(metadata->>'mimetype',''), coalesce(metadata->>'cacheControl',''),
    coalesce(owner::text,''), coalesce(owner_id,''), coalesce(created_at::text,''),
    coalesce(last_accessed_at::text,''), coalesce(user_metadata::text,'null')`;
  const src = pg(SRCDB, `select name, (metadata->>'size')::bigint, ${cols} from storage.objects where bucket_id = ${q(bucket)} order by name collate "C"`)
    .trim().split('\n').filter(Boolean).map((l) => l.split('\x01'));
  const dst = new Map(pg(DSTDB, `select name, ${cols} from storage.objects where bucket_id = ${q(bucket)}`)
    .trim().split('\n').filter(Boolean).map((l) => { const p = l.split('\x01'); return [p[0], p.slice(1)]; }));
  let byteOk = 0;
  let byteBad = 0;
  let metaBad = 0;
  const examples = [];
  for (const r of src) {
    const name = r[0];
    const size = Number(r[1]);
    const want = r.slice(2);
    const got = dst.get(name);
    if (!got) { metaBad++; examples.push(`${name}: missing row`); continue }
    if (want.join('\x01') !== got.join('\x01')) {
      metaBad++;
      if (examples.length < 3) examples.push(`${name}: src=${JSON.stringify(want)} dst=${JSON.stringify(got)}`);
    }
    const uSrc = `${SRC_STORAGE}/object/${bucket}/${enc(name)}`;
    const uDst = `${dstBase}/storage/v1/object/${bucket}/${enc(name)}`;
    const [a, b] = await Promise.all([fetch(uSrc, { headers: SRC_HEADERS }), fetch(uDst, { headers: DST_HEADERS })]);
    const ha = createHash('sha256');
    const hb = createHash('sha256');
    let lenA = 0;
    let lenB = 0;
    for await (const c of a.body) { lenA += c.byteLength; ha.update(c) }
    for await (const c of b.body) { lenB += c.byteLength; hb.update(c) }
    if (a.status === 200 && b.status === 200 && lenA === size && lenB === size && ha.digest('hex') === hb.digest('hex')) byteOk++;
    else { byteBad++; if (examples.length < 3) examples.push(`${name}: bytes ${a.status}/${b.status} ${lenA}/${lenB}/${size}`) }
  }
  return { rows: src.length, dstRows: dst.size, byteOk, byteBad, metaBad, examples };
}

function dropDstDatabases() {
  for (const db of [DSTDB, BENCHDB, BASEDB, KILLDB]) {
    try {
      pg('template1', `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${db}' and pid <> pg_backend_pid()`);
      execFileSync('psql', ['-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, '-d', 'template1', '-v', 'ON_ERROR_STOP=1', '-q', '-c', `drop database if exists ${db}`],
        { env: { ...process.env, PGPASSWORD: PGPASS }, stdio: 'pipe' });
    } catch {}
  }
}
function dropDatabases() {
  dropDstDatabases();
  try {
    pg('template1', `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${SRCDB}' and pid <> pg_backend_pid()`);
    execFileSync('psql', ['-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, '-d', 'template1', '-v', 'ON_ERROR_STOP=1', '-q', '-c', `drop database if exists ${SRCDB}`],
      { env: { ...process.env, PGPASSWORD: PGPASS }, stdio: 'pipe' });
  } catch {}
  try { pg('template1', `drop role if exists ${READER}`); } catch {}
}

async function cleanup() {
  for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
  for (const s of servers) { try { s.closeAllConnections?.(); s.close(); } catch {} }
  // Remove only our official buckets and their objects through the official API.
  try {
    for (const b of OFFICIAL_BUCKETS) {
      try {
        const names = pg('storage_a', `select name from storage.objects where bucket_id = ${q(b)}`).trim().split('\n').filter(Boolean);
        for (let i = 0; i < names.length; i += 200) {
          await callJson(SRC_STORAGE, 'DELETE', `/object/${b}`, { ...SRC_HEADERS, 'content-type': 'application/json' },
            JSON.stringify({ prefixes: names.slice(i, i + 200) }));
        }
        await callJson(SRC_STORAGE, 'DELETE', `/bucket/${b}`, SRC_HEADERS);
      } catch {}
    }
  } catch {}
  try {
    execFileSync('docker', ['exec', 'bloodbase-dev-storage', 'sh', '-c',
      `for b in ${BUCKETS.join(' ')}; do rm -rf "/var/lib/storage/stub/stub/$b"; done`], { stdio: 'pipe' });
  } catch {}
  for (const id of createdUsers) {
    try { await callJson(SRC_AUTH, 'DELETE', `/admin/users/${id}`, SRC_HEADERS); } catch {}
  }
  dropDatabases();
  try { fs.rmSync(WORK, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(BIN, { force: true }); } catch {}
}

// The official container rejects `"`, `%` and non-ASCII in object keys (400 InvalidKey).
// Serve those three source rows from a minimal byte-identical HTTP source to exercise
// the importer's encoding on them as well.
function startTrickySource(port, objects) {
  const server = http.createServer(async (req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    if (req.method === 'GET' && p === '/bucket') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('[]'); return; }
    const m = p.match(/^\/object\/zz_cli_tricky\/([\s\S]+)$/);
    if (req.method === 'GET' && m) {
      const obj = objects[m[1]];
      if (!obj) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"code":"NoSuchKey"}'); return; }
      const h = { 'content-type': obj.ct, 'cache-control': obj.cc, etag: obj.etag, 'accept-ranges': 'bytes' };
      const range = req.headers.range;
      if (range && req.headers['if-match'] && req.headers['if-match'] !== obj.etag) {
        res.writeHead(412, { 'content-type': 'application/json' }); res.end('{"code":"PreconditionFailed"}'); return;
      }
      if (range) {
        const m2 = range.match(/^bytes=(\d+)-(\d+)$/);
        if (!m2) { res.writeHead(400); res.end(); return; }
        const start = Number(m2[1]); const end = Math.min(Number(m2[2]), obj.data.length - 1);
        const part = obj.data.subarray(start, end + 1);
        res.writeHead(206, { ...h, 'content-range': `bytes ${start}-${end}/${obj.data.length}`, 'content-length': String(part.length) });
        res.end(part); return;
      }
      res.writeHead(200, { ...h, 'content-length': String(obj.data.length) }); res.end(obj.data); return;
    }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}');
  });
  server.listen(port, '127.0.0.1');
  servers.push(server);
}

async function main() {
  const started = Date.now();
  fs.mkdirSync(STATE_DIR, { mode: 0o700 });
  fs.writeFileSync(KEY_FILE, SERVICE_KEY, { mode: 0o600 });
  execFileSync('blood', ['build', '-o', BIN], { stdio: 'pipe' });
  dropDatabases();

  // 1. Two users on the official auth stack: one with email, one with a phone number
  //    stored without '+', plus their identities.
  const uA = await callJson(SRC_AUTH, 'POST', '/admin/users', { ...SRC_HEADERS, 'content-type': 'application/json' },
    JSON.stringify({ email: EMAIL, password: PASSWORD, email_confirm: true }));
  if (!uA.json?.id) throw new Error('official auth user A failed: ' + uA.text.slice(0, 200));
  createdUsers.push(uA.json.id);
  const uB = await callJson(SRC_AUTH, 'POST', '/admin/users', { ...SRC_HEADERS, 'content-type': 'application/json' },
    JSON.stringify({ phone: PHONE, password: PASSWORD, phone_confirm: true }));
  if (!uB.json?.id) throw new Error('official auth user B failed: ' + uB.text.slice(0, 200));
  createdUsers.push(uB.json.id);
  const userA = uA.json.id;
  const userB = uB.json.id;
  const officialPhone = pg('auth_a', `select phone from auth.users where id = ${q(userB)}`).trim();
  check('official phone is stored without +', officialPhone === PHONE.slice(1), officialPhone);

  // 2. Create our own buckets on the official service.
  for (const name of OFFICIAL_BUCKETS) {
    const body = { name, public: name !== 'zz_cli_private' };
    if (name === 'zz_cli_types') { body.allowed_mime_types = ['text/plain', 'application/json']; body.file_size_limit = 1024; }
    const r = await callJson(SRC_STORAGE, 'POST', '/bucket', { ...SRC_HEADERS, 'content-type': 'application/json' }, JSON.stringify(body));
    if (![200, 201].includes(r.status)) throw new Error(`bucket ${name}: ${r.status} ${r.text}`);
  }

  // 3. Fixture files on the official service.
  const namesFiles = [
    ['top.txt', 'top level content\n', 'text/plain', 'max-age=123'],
    ['a b c.txt', 'spaces in the name\n', 'text/plain', 'max-age=123'],
    ['quote \'single\'.txt', 'single quote in the name\n', 'text/plain', 'max-age=123'],
    ['plus+sign.txt', 'plus in the name\n', 'text/plain', 'max-age=123'],
    ['punct!@$&()=;_.txt', 'punctuation in the name\n', 'text/plain', 'max-age=123'],
    ['empty.bin', '', 'application/octet-stream', 'no-cache'],
    ['d1/d2/d3/deep.txt', 'three folders deep\n', 'text/plain', 'max-age=123'],
  ];
  for (const [name, data, ct, cc] of namesFiles) {
    const r = await upload(SRC_STORAGE, 'zz_cli_names', name, data, ct, cc);
    if (![200, 201].includes(r.status)) throw new Error(`names ${name}: ${r.status} ${r.text}`);
  }
  // The official container caps uploads at 50 MiB; put the 200 MiB blob directly into
  // its file backend and describe it in storage_a, so ranged GET works as on a real project.
  const bigName = 'big/200mb.bin';
  const bigVersion = randomUUID();
  const bigPattern = Buffer.alloc(CHUNK);
  for (let i = 0; i < CHUNK; i++) bigPattern[i] = (i * 31 + 7) & 255;
  const bigHash = createHash('md5');
  for (let i = 0; i < BIG_SIZE / CHUNK; i++) bigHash.update(bigPattern);
  const bigEtag = `"${bigHash.digest('hex')}"`;
  execFileSync('docker', ['exec', 'bloodbase-dev-storage', 'sh', '-c',
    `mkdir -p '/var/lib/storage/stub/stub/zz_cli_names/big/200mb.bin'`], { stdio: 'pipe' });
  // Repeat the 1 MiB pattern 200 times (docker exec stdin streaming).
  const bigStream = spawn('docker', ['exec', '-i', 'bloodbase-dev-storage', 'sh', '-c',
    `cat > '/var/lib/storage/stub/stub/zz_cli_names/big/200mb.bin/${bigVersion}'`], { stdio: ['pipe', 'ignore', 'pipe'] });
  for (let i = 0; i < BIG_SIZE / CHUNK; i++) {
    if (!bigStream.stdin.write(bigPattern)) await new Promise((r) => bigStream.stdin.once('drain', r));
  }
  bigStream.stdin.end();
  await new Promise((resolve, reject) => bigStream.on('exit', (c) => c === 0 ? resolve() : reject(new Error('docker big write failed'))));
  const bigMeta = JSON.stringify({ size: BIG_SIZE, mimetype: 'application/octet-stream', cacheControl: 'no-cache', eTag: bigEtag });
  pg('storage_a', `insert into storage.objects (id,bucket_id,name,version,metadata,created_at,updated_at,last_accessed_at)
    values (${q(randomUUID())},'zz_cli_names',${q(bigName)},${q(bigVersion)},${q(bigMeta)},now(),now(),now())`);

  // 4. More than 100 folders and more than 1,000 small files in one folder.
  const manyStart = Date.now();
  const uploadSmall = async (bucket, name, data) => {
    const r = await upload(SRC_STORAGE, bucket, name, data, 'text/plain', 'max-age=60');
    if (![200, 201].includes(r.status)) throw new Error(`upload ${bucket}/${name}: ${r.status} ${r.text}`);
  };
  const queue = [];
  const runPool = async (limit) => {
    let i = 0;
    const workers = Array.from({ length: limit }, async () => {
      while (i < queue.length) { const job = queue[i++]; await job(); }
    });
    await Promise.all(workers);
  };
  for (let k = 0; k < 105; k++) queue.push(() => uploadSmall('zz_cli_many', `folder-${String(k).padStart(3, '0')}/marker.txt`, `folder ${k}\n`));
  for (let k = 0; k < 1005; k++) queue.push(() => uploadSmall('zz_cli_many', `many/f${String(k).padStart(4, '0')}.txt`, `small ${k}\n`));
  await runPool(12);
  const smallCreateMs = Date.now() - manyStart;
  console.log(`created 1110 small files on official storage in ${smallCreateMs} ms`);

  // 5. Allowed-types and size-limited bucket, private bucket.
  for (const [bucket, name, data, ct, cc] of [
    ['zz_cli_types', 'allow.txt', 'plain allowed\n', 'text/plain', 'max-age=777'],
    ['zz_cli_types', 'allow.json', '{"ok":true}\n', 'application/json', 'public, max-age=30'],
    ['zz_cli_private', `${userA}/own.txt`, 'private A\n', 'text/plain', 'max-age=42'],
    ['zz_cli_private', `${userB}/other.txt`, 'private B\n', 'text/plain', 'max-age=42'],
  ]) {
    const r = await upload(SRC_STORAGE, bucket, name, data, ct, cc);
    if (![200, 201].includes(r.status)) throw new Error(`${bucket}/${name}: ${r.status} ${r.text}`);
  }
  // Benchmark bucket: 1,005 top-level small files (also readable by the old list API).
  const benchQueue = [];
  for (let k = 0; k < 1005; k++) benchQueue.push(() => uploadSmall('zz_cli_bench', `bench-${String(k).padStart(4, '0')}.txt`, `bench ${k}\n`));
  let bi = 0;
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (bi < benchQueue.length) { const job = benchQueue[bi++]; await job(); }
  }));

  // 6. Build the source database from an official-stack dump: auth and storage schemas
  //    plus COPY of our users, identities, one TOTP factor, buckets and objects.
  execFileSync('createdb', ['-T', 'template0', '-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, SRCDB],
    { env: { ...process.env, PGPASSWORD: PGPASS }, stdio: 'pipe' });
  const authSchema = execFileSync('pg_dump', ['-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, '--schema-only', '--no-owner', '--no-acl', '-n', 'auth', 'auth_a'],
    { env: { ...process.env, PGPASSWORD: PGPASS }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const storageSchema = execFileSync('pg_dump', ['-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, '--schema-only', '--no-owner', '--no-acl', '-n', 'storage', 'storage_a'],
    { env: { ...process.env, PGPASSWORD: PGPASS }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n').filter((l) => !l.startsWith('CREATE SCHEMA')).join('\n');
  pg(SRCDB, '', authSchema + '\nCREATE SCHEMA IF NOT EXISTS storage;\n' + storageSchema);
  const copy = (fromDb, toDb, table, where, pre = '') => {
    const cols = pg(toDb, `select string_agg(column_name, ',' order by ordinal_position) from information_schema.columns
      where table_schema = '${table.split('.')[0]}' and table_name = '${table.split('.')[1]}' and is_generated = 'NEVER'`).trim();
    const data = execFileSync('psql', ['-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, '-d', fromDb, '-v', 'ON_ERROR_STOP=1', '-qAt', '-c', `COPY (select ${cols} from ${table} where ${where}) TO STDOUT`],
      { env: { ...process.env, PGPASSWORD: PGPASS }, maxBuffer: 64 * 1024 * 1024 });
    const args = ['-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, '-d', toDb, '-v', 'ON_ERROR_STOP=1', '-qAt'];
    if (pre) args.push('-f', '-');
    else args.push('-c', `COPY ${table} (${cols}) FROM STDIN`);
    execFileSync('psql', args,
      { env: { ...process.env, PGPASSWORD: PGPASS }, input: pre ? `${pre}\nCOPY ${table} (${cols}) FROM STDIN;\n${data}` : data, stdio: ['pipe', 'pipe', 'pipe'] });
  };
  const ids = `(${q(userA)},${q(userB)})`;
  copy('auth_a', SRCDB, 'auth.users', `id in ${ids}`);
  copy('auth_a', SRCDB, 'auth.identities', `user_id in ${ids}`);
  const factor = pg('auth_a', 'select id from auth.mfa_factors where factor_type = \'totp\' and status = \'verified\' limit 1').trim();
  copy('auth_a', SRCDB, 'auth.mfa_factors', `id = ${q(factor)}`, 'SET session_replication_role = replica;');
  pg(SRCDB, `update auth.mfa_factors set user_id = ${q(userA)} where id = ${q(factor)}`);
  copy('storage_a', SRCDB, 'storage.buckets', `id like 'zz_cli_%'`);
  copy('storage_a', SRCDB, 'storage.objects', `bucket_id like 'zz_cli_%'`);
  const srcCount = Number(pg(SRCDB, "select count(*) from storage.objects where bucket_id like 'zz_cli_%'").trim());
  const expectedRows = Number(pg('storage_a', "select count(*) from storage.objects where bucket_id like 'zz_cli_%'").trim());
  check('source database dump has all official fixture rows', srcCount === expectedRows, `src=${srcCount} official=${expectedRows}`);

  // Source-specific storage.objects metadata, owners and timestamps.
  const fixedCreated = '2024-05-06T07:08:09.123456+00';
  const fixedAccessed = '2024-06-07T08:09:10.123456+00';
  pg(SRCDB, `update storage.objects set owner = ${q(userA)}::uuid, owner_id = ${q(userA)},
      user_metadata = '{"tag":"owner-a","n":7}', created_at = ${q(fixedCreated)}, last_accessed_at = ${q(fixedAccessed)}
    where bucket_id = 'zz_cli_types' and name = 'owner.txt'`);
  pg(SRCDB, `update storage.objects set owner = ${q(userA)}::uuid, owner_id = ${q(userA)},
      user_metadata = '{"who":"A"}', created_at = ${q(fixedCreated)}, last_accessed_at = ${q(fixedAccessed)}
    where bucket_id = 'zz_cli_private' and name = ${q(`${userA}/own.txt`)}`);
  pg(SRCDB, `update storage.objects set owner = ${q(userB)}::uuid, owner_id = ${q(userB)},
      user_metadata = '{"who":"B"}', created_at = ${q(fixedAccessed)}, last_accessed_at = ${q(fixedCreated)}
    where bucket_id = 'zz_cli_private' and name = ${q(`${userB}/other.txt`)}`);
  pg(SRCDB, `create policy zz_cli_real_owner_read on storage.objects for select to authenticated using (owner_id = auth.uid()::text);
    grant select on storage.objects to authenticated;
    create table public.zz_cli_notes (id int primary key, owner uuid, body text);
    alter table public.zz_cli_notes enable row level security;
    create policy zz_cli_notes_owner on public.zz_cli_notes for select to authenticated using (owner = auth.uid());
    grant select on public.zz_cli_notes to authenticated;
    insert into public.zz_cli_notes values (1, ${q(userA)}, 'note of A'), (2, ${q(userB)}, 'note of B');`);
  pg('template1', `create role ${READER} login password ${q(READER_PASS)} bypassrls`);
  pg(SRCDB, `grant pg_read_all_data to ${READER}`);
  const SRC_URI = `postgres://${READER}:${encodeURIComponent(READER_PASS)}@${PGHOST}:${PGPORT}/${SRCDB}`;

  // 7. Destination Bloodbase on its own port and database.
  execFileSync('createdb', ['-T', 'template0', '-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, DSTDB],
    { env: { ...process.env, PGPASSWORD: PGPASS }, stdio: 'pipe' });
  const server = startServer(BIN, DST_PORT, DSTDB);
  await waitHealth(DST_PORT, server.log);
  const dstBase = `http://127.0.0.1:${DST_PORT}`;
  const stateFile = path.join(STATE_DIR, 'import.state');
  const importArgs = ['import', '--from', SRC_URI, '--storage-from', SRC_STORAGE,
    '--service-key-file', KEY_FILE, '--to-storage', dstBase, '--jobs', '8', '--state', stateFile];

  // 8. Full import with memory measurement.
  const imp = await importWithRss(BIN, importArgs, dstEnv(DST_PORT, DSTDB));
  const peakMb = (imp.peakKb / 1024).toFixed(1);
  console.log(`import peak RSS ${peakMb} MiB, status ${imp.status}, duration ${((Date.now() - manyStart) / 1000).toFixed(1)} s since fixture`);
  check('real import completed with no problems', imp.status === 0 && imp.out.includes('import complete:'),
    imp.out.split('\n').filter((l) => l.startsWith('problem') || l.startsWith('ok')).join(' | ').slice(0, 600));
  check('200 MiB import stays under 100 MiB RSS', imp.peakKb < 100 * 1024, `peak=${peakMb} MiB`);
  check('handled count equals source storage.objects rows', imp.out.includes(`files: ${srcCount} copied`),
    imp.out.split('\n').filter((l) => l.startsWith('problem') || l.startsWith('ok')).join(' | ').slice(0, 500));

  // 9. Compare every file byte by byte through the API.
  const rows = pg(SRCDB, `select bucket_id, name, (metadata->>'size')::bigint,
      coalesce(metadata->>'mimetype',''), coalesce(metadata->>'cacheControl',''),
      coalesce(owner::text,''), coalesce(owner_id,''), coalesce(created_at::text,''),
      coalesce(last_accessed_at::text,''), coalesce(user_metadata::text,'null')
    from storage.objects where bucket_id like 'zz_cli_%' order by bucket_id, name collate "C"`)
    .trim().split('\n').filter(Boolean).map((l) => {
      const parts = l.split('\x01');
      return { bucket: parts[0], name: parts[1], size: Number(parts[2]), ct: parts[3], cc: parts[4],
        owner: parts[5], owner_id: parts[6], created: parts[7], accessed: parts[8], user_meta: parts[9] };
    });
  const dstRows = {};
  for (const l of pg(DSTDB, `select bucket_id || '/' || name, coalesce(metadata->>'mimetype',''),
      coalesce(metadata->>'cacheControl',''), coalesce(owner::text,''), coalesce(owner_id,''),
      coalesce(created_at::text,''), coalesce(last_accessed_at::text,''), coalesce(user_metadata::text,'null')
    from storage.objects where bucket_id like 'zz_cli_%'`).trim().split('\n').filter(Boolean)) {
    const p = l.split('\x01');
    dstRows[p[0]] = { ct: p[1], cc: p[2], owner: p[3], owner_id: p[4], created: p[5], accessed: p[6], user_meta: p[7] };
  }
  let byteOk = 0;
  let byteBad = 0;
  let metaBad = 0;
  const metaExamples = [];
  for (const r of rows) {
    const key = `${r.bucket}/${r.name}`;
    const d = dstRows[key];
    if (!d) { metaBad++; if (metaExamples.length < 3) metaExamples.push(`${key}: missing row`); continue; }
    const sameMeta = d.ct === r.ct && d.cc === r.cc && d.owner === r.owner && d.owner_id === r.owner_id &&
      d.created === r.created && d.accessed === r.accessed && d.user_meta === r.user_meta;
    if (!sameMeta) {
      metaBad++;
      if (metaExamples.length < 3) metaExamples.push(`${key}: ${JSON.stringify({ src: r, dst: d })}`);
    }
    const uSrc = `${SRC_STORAGE}/object/${r.bucket}/${enc(r.name)}`;
    const uDst = `${dstBase}/storage/v1/object/${r.bucket}/${enc(r.name)}`;
    if (r.size <= 16 * 1024 * 1024) {
      const [a, b] = await Promise.all([fetch(uSrc, { headers: SRC_HEADERS }), fetch(uDst, { headers: DST_HEADERS })]);
      const [ab, bb] = await Promise.all([a.arrayBuffer(), b.arrayBuffer()]);
      if (a.status === 200 && b.status === 200 && ab.byteLength === bb.byteLength && sha(Buffer.from(ab)) === sha(Buffer.from(bb))) byteOk++;
      else { byteBad++; if (byteBad <= 3) console.log('byte mismatch', key, a.status, b.status, ab.byteLength, bb.byteLength); }
    } else {
      // Stream both sides and compare chunks; never buffer 200 MiB in the test.
      const [a, b] = await Promise.all([fetch(uSrc, { headers: SRC_HEADERS }), fetch(uDst, { headers: DST_HEADERS })]);
      const ha = createHash('sha256'); const hb = createHash('sha256');
      let lenA = 0; let lenB = 0; let same = a.status === 200 && b.status === 200;
      for await (const c of a.body) { lenA += c.byteLength; ha.update(c); }
      for await (const c of b.body) { lenB += c.byteLength; hb.update(c); }
      if (same && lenA === r.size && lenB === r.size && ha.digest('hex') === hb.digest('hex')) byteOk++;
      else { byteBad++; console.log('big mismatch', key, a.status, b.status, lenA, lenB); }
    }
  }
  check('every file is byte-equal through the API', byteBad === 0 && byteOk === rows.length, `ok=${byteOk} bad=${byteBad} of ${rows.length}`);
  check('type, cache-control, owner, owner_id, created_at, last_accessed_at and user_metadata all match',
    metaBad === 0, `bad=${metaBad} ${metaExamples.join(' | ')}`);

  // 10. Auth sign-in with old passwords and RLS through REST and storage.
  const emailLogin = await callJson(dstBase, 'POST', '/auth/v1/token?grant_type=password',
    { apikey: DST_KEY, 'content-type': 'application/json' }, JSON.stringify({ email: EMAIL, password: PASSWORD }));
  const phoneLogin = await callJson(dstBase, 'POST', '/auth/v1/token?grant_type=password',
    { apikey: DST_KEY, 'content-type': 'application/json' }, JSON.stringify({ phone: PHONE.slice(1), password: PASSWORD }));
  check('imported user signs in by email with the old password', emailLogin.status === 200 && typeof emailLogin.json?.access_token === 'string', emailLogin.text.slice(0, 200));
  check('imported user signs in by phone without + with the old password', phoneLogin.status === 200 && typeof phoneLogin.json?.access_token === 'string', phoneLogin.text.slice(0, 200));
  check('imported TOTP factor is present', pg(DSTDB, `select count(*) from auth.mfa_factors where factor_type='totp' and user_id=${q(userA)}`).trim() === '1');
  const tokenA = emailLogin.json?.access_token ?? '';
  const tokenB = phoneLogin.json?.access_token ?? '';
  const restA = await callJson(dstBase, 'GET', '/rest/v1/zz_cli_notes', { apikey: DST_KEY, Authorization: `Bearer ${tokenA}` });
  const restB = await callJson(dstBase, 'GET', '/rest/v1/zz_cli_notes', { apikey: DST_KEY, Authorization: `Bearer ${tokenB}` });
  check('REST row security shows each user only their own rows',
    Array.isArray(restA.json) && restA.json.length === 1 && restA.json[0].body === 'note of A' &&
    Array.isArray(restB.json) && restB.json.length === 1 && restB.json[0].body === 'note of B',
    `A=${JSON.stringify(restA.json)} B=${JSON.stringify(restB.json)}`);
  const ownFile = await call(dstBase, 'GET', `/storage/v1/object/zz_cli_private/${enc(`${userA}/own.txt`)}`, { apikey: DST_KEY, Authorization: `Bearer ${tokenA}` });
  const otherFile = await call(dstBase, 'GET', `/storage/v1/object/zz_cli_private/${enc(`${userB}/other.txt`)}`, { apikey: DST_KEY, Authorization: `Bearer ${tokenA}` });
  check('imported owner reads their own private file and not another user\'s',
    ownFile.status === 200 && ownFile.text === 'private A\n' && otherFile.status !== 200,
    `own=${ownFile.status} other=${otherFile.status}`);

  // 11. Names rejected by the official container's key validation, served from a
  //     byte-identical local source and imported with the same code path.
  const tricky = {
    'quote "and" \'single\'.txt': { data: Buffer.from('quotes\n'), ct: 'text/plain', cc: 'max-age=321' },
    'plus+sign.txt': { data: Buffer.from('plus\n'), ct: 'text/plain', cc: 'max-age=321' },
    'percent%20plus+.txt': { data: Buffer.from('percent and plus\n'), ct: 'text/plain', cc: 'max-age=321' },
    'unicode café 日本語.txt': { data: Buffer.from('unicode name\n'), ct: 'text/plain', cc: 'max-age=321' },
  };
  for (const [name, obj] of Object.entries(tricky)) obj.etag = `"${createHash('md5').update(obj.data).digest('hex')}"`;
  const trickyPort = DST_PORT + 3;
  startTrickySource(trickyPort, tricky);
  pg(SRCDB, `insert into storage.buckets (id,name,public) values ('zz_cli_tricky','zz_cli_tricky',true)`);
  for (const [name, obj] of Object.entries(tricky)) {
    const meta = JSON.stringify({ size: obj.data.length, mimetype: obj.ct, cacheControl: obj.cc, eTag: obj.etag });
    pg(SRCDB, `insert into storage.objects (id,bucket_id,name,metadata,created_at,last_accessed_at)
      values (${q(randomUUID())},'zz_cli_tricky',${q(name)},${q(meta)},'2025-01-02T03:04:05+00','2025-02-03T04:05:06+00')`);
  }
  const trickyRun = await importWithRss(BIN, ['import', '--from', SRC_URI, '--storage-from', `http://127.0.0.1:${trickyPort}`,
    '--service-key-file', KEY_FILE, '--to-storage', dstBase, '--storage-buckets', 'zz_cli_tricky',
    '--into-existing', '--state', path.join(STATE_DIR, 'tricky.state')], dstEnv(DST_PORT, DSTDB));
  let trickyOk = 0;
  for (const [name, obj] of Object.entries(tricky)) {
    const r = await call(dstBase, 'GET', `/storage/v1/object/zz_cli_tricky/${enc(name)}`, DST_HEADERS);
    if (r.status === 200 && sha(Buffer.from(r.text)) === sha(obj.data)) trickyOk++;
  }
  const trickyMeta = pg(DSTDB, `select count(*) from storage.objects where bucket_id='zz_cli_tricky'
    and created_at::text like '2025-01-02 03:04:05%' and metadata->>'cacheControl' = 'max-age=321'`).trim();
  check('quote and plus names copy byte for byte with metadata; % and unicode are reported as problems',
    trickyOk === 2 && trickyMeta === '2' && trickyRun.out.includes('percent%20plus+.txt') && trickyRun.out.includes('unicode café 日本語.txt'),
    `status=${trickyRun.status} bytes=${trickyOk} meta=${trickyMeta} ${trickyRun.out.split('\n').filter((l) => l.startsWith('problem')).join(' | ')}`);

  // 11b. Ten SIGKILLs at random moments, each followed by --into-existing, then compare
  //      every file byte for byte and every metadata column of the interrupted bucket.
  execFileSync('createdb', ['-T', 'template0', '-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, KILLDB],
    { env: { ...process.env, PGPASSWORD: PGPASS }, stdio: 'pipe' });
  const killSrv = startServer(BIN, KILL_PORT, KILLDB);
  await waitHealth(KILL_PORT, killSrv.log);
  pg(KILLDB, 'create table public.zz_marker(id int)');
  const killState = path.join(STATE_DIR, 'kill.state');
  const killArgs = () => ['import', '--from', SRC_URI, '--storage-from', SRC_STORAGE,
    '--service-key-file', KEY_FILE, '--to-storage', `http://127.0.0.1:${KILL_PORT}`,
    '--storage-buckets', 'zz_cli_names', '--into-existing', '--jobs', '2', '--state', killState];
  const killMoments = [];
  let resumeProblems = 0;
  for (let k = 0; k < 10; k++) {
    const delay = 80 + Math.floor(Math.random() * 1400);
    killMoments.push(delay);
    const child = spawn(BIN, killArgs(), { env: dstEnv(KILL_PORT, KILLDB), stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = new Promise((resolve) => child.on('exit', resolve));
    const timer = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL') }, delay);
    await exited;
    clearTimeout(timer);
    const cont = await importWithRss(BIN, killArgs(), dstEnv(KILL_PORT, KILLDB));
    if (cont.out.includes('problem  files:')) resumeProblems++;
  }
  const killFinal = await importWithRss(BIN, killArgs(), dstEnv(KILL_PORT, KILLDB));
  const cmp = await compareBucket('zz_cli_names', `http://127.0.0.1:${KILL_PORT}`);
  check('ten random SIGKILLs and continuations copy every file and every column',
    cmp.byteBad === 0 && cmp.metaBad === 0 && cmp.byteOk === cmp.rows && cmp.dstRows === cmp.rows &&
    resumeProblems === 0 && !killFinal.out.includes('problem  files:'),
    JSON.stringify({ killMoments, resumeProblems, cmp, final: killFinal.out.split('\n').filter((l) => l.startsWith('problem') || l.startsWith('ok')).slice(0, 4) }));
  killSrv.child.kill('SIGTERM');

  // 12. 1,000 small files: time the old importer (when provided) and the new one,
  //     each into its own fresh destination database.
  execFileSync('createdb', ['-T', 'template0', '-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, BENCHDB],
    { env: { ...process.env, PGPASSWORD: PGPASS }, stdio: 'pipe' });
  const benchSrv = startServer(BIN, BASE_PORT, BENCHDB);
  await waitHealth(BASE_PORT, benchSrv.log);
  const benchArgs = (bin, port, state, extra = []) => ['import', '--from', SRC_URI, '--storage-from', SRC_STORAGE,
    '--service-key-file', KEY_FILE, '--to-storage', `http://127.0.0.1:${port}`, '--storage-buckets', 'zz_cli_bench',
    '--state', state].concat(extra);
  const t8 = Date.now();
  const jobs8 = await importWithRss(BIN, benchArgs(BIN, BASE_PORT, path.join(STATE_DIR, 'bench.state'), ['--jobs', '8']),
    dstEnv(BASE_PORT, BENCHDB));
  const afterMs = Date.now() - t8;

  check('--jobs 8 copies 1,005 small files cleanly', jobs8.status === 0 && jobs8.out.includes('files: 1005 copied'),
    jobs8.out.split('\n').filter((l) => l.startsWith('problem') || l.startsWith('ok')).join(' | ').slice(0, 400));
  benchSrv.child.kill('SIGTERM');
  let beforeMs = 0;
  if (BEFORE_BIN && fs.existsSync(BEFORE_BIN)) {
    dropDstDatabases();
    execFileSync('createdb', ['-T', 'template0', '-h', PGHOST, '-p', String(PGPORT), '-U', PGUSER, BASEDB],
      { env: { ...process.env, PGPASSWORD: PGPASS }, stdio: 'pipe' });
    const baseSrv = startServer(BEFORE_BIN, BASE_PORT, BASEDB);
    await waitHealth(BASE_PORT, baseSrv.log);
    const t0 = Date.now();
    const before = await importWithRss(BEFORE_BIN, benchArgs(BEFORE_BIN, BASE_PORT, path.join(STATE_DIR, 'before.state')),
      dstEnv(BASE_PORT, BASEDB));
    beforeMs = Date.now() - t0;

    console.log(`1,005 small files: before=${beforeMs} ms (status ${before.status}), after --jobs 8=${afterMs} ms`);
    check('new importer is faster on 1,005 small files', beforeMs > 0 && afterMs < beforeMs, `before=${beforeMs}ms after=${afterMs}ms`);
  } else {
    console.log(`1,005 small files: after --jobs 8=${afterMs} ms, peak RSS ${(jobs8.peakKb / 1024).toFixed(1)} MiB (set CLI_REAL_BEFORE_BIN for before/after)`);
  }

  console.log(`\n${pass} passed, ${fail} failed in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  if (fail > 0) { console.log('FAILURES:', failures.join(' | ')); process.exitCode = 1; }
}

main().catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(async () => { await cleanup(); process.exit(process.exitCode ?? 0); });
