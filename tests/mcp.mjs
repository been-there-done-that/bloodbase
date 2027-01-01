// MCP /mcp checks: streamable HTTP JSON-RPC, auth, origin, every tool, read-only mode.
// Usage: node tests/mcp.mjs   (starts and stops its own servers on 127.0.0.1:8156)
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TEST_PORT || 8156)
const BASE = `http://127.0.0.1:${PORT}`
const DB = 'zz_graphql_b'
const SECRET = 'reallyreallyreallyreallyverysafe'
const PUBLISHABLE = 'sb_publishable_zz_test'
const ANON_KEY = 'anon_key_zz_test'

const b64 = (x) => Buffer.from(x).toString('base64url')
function jwt(payload) {
  const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const p = b64(JSON.stringify(payload))
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`
}
const now = () => Math.floor(Date.now() / 1000)
const token = (role, sub) => jwt({ role, sub, iss: 'supabase', aud: 'authenticated', iat: now() - 10, exp: now() + 3600 })
const ANON = token('anon')
const SERVICE = token('service_role')

const psql = (sql) => execFileSync('docker', [
  'exec', 'bloodbase-dev-db', 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-d', DB,
  '-v', 'ON_ERROR_STOP=1', '-Atc', sql,
], { encoding: 'utf8', stdio: 'pipe' }).trim()

function ensureDatabase() {
  const out = execFileSync('docker', [
    'exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', 'postgres',
    '-Atc', `select 1 from pg_database where datname = '${DB}'`,
  ], { encoding: 'utf8' }).trim()
  if (out !== '1') {
    execFileSync('docker', [
      'exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', 'postgres',
      '-c', `create database ${DB} owner postgres`,
    ], { stdio: 'ignore' })
  }
}

function cleanupSql() {
  try {
    psql(`
      drop table if exists public.zz_mcp_mig, public.zz_mcp_child_idx, public.zz_mcp_child, public.zz_mcp_item, public.zz_mcp_open, public.zz_mcp_created cascade;
      drop function if exists public.zz_mcp_bad_fn(int);
      drop function if exists public.zz_mcp_fixed_fn(int);
      drop procedure if exists public.zz_mcp_proc();
      drop schema if exists supabase_migrations cascade;
    `)
  } catch (e) { console.log('cleanup warning', String(e).slice(0, 200)) }
}

function seedSql() {
  psql(`
    create table public.zz_mcp_item (id serial primary key, name text not null);
    alter table public.zz_mcp_item enable row level security;
    insert into public.zz_mcp_item(name) values ('alpha'), ('beta');
    create table public.zz_mcp_open (id int);
    create table public.zz_mcp_child (
      id serial primary key,
      item_id int not null references public.zz_mcp_item(id)
    );
    create table public.zz_mcp_child_idx (
      id serial primary key,
      item_id int not null references public.zz_mcp_item(id)
    );
    create index zz_mcp_child_idx_item_idx on public.zz_mcp_child_idx(item_id);
    create function public.zz_mcp_bad_fn(x int) returns int language sql as $$ select x + 1 $$;
    create function public.zz_mcp_fixed_fn(x int) returns int language sql set search_path = public as $$ select x + 1 $$;
    create procedure public.zz_mcp_proc() language sql as $$ select 1 $$;
  `)
}

async function startServer(extra = []) {
  const args = [
    'tools/dev.sh', String(PORT),
    `POSTGRES_DB=${DB}`, 'BLOODBASE_SETUP=true',
    'PGRST_DB_SCHEMAS=public', 'PGRST_DB_ANON_ROLE=anon',
    'PGRST_DB_PRE_REQUEST=', 'PGRST_DB_TX_END=commit', 'PGRST_DB_EXTRA_SEARCH_PATH=public',
    'MCP_ENABLED=true', `SUPABASE_PUBLIC_URL=${BASE}`,
    `SUPABASE_PUBLISHABLE_KEY=${PUBLISHABLE}`, `ANON_KEY=${ANON_KEY}`,
    ...extra,
  ]
  const child = spawn('sh', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
  let err = ''
  child.stderr.on('data', (d) => { err += d })
  return await new Promise((resolve, reject) => {
    let out = ''
    const timer = setTimeout(() => reject(new Error(`dev.sh timed out: ${err}`)), 60000)
    child.stdout.on('data', (d) => {
      out += d
      const m = out.trim().match(/^(\d+)$/)
      if (m) { clearTimeout(timer); resolve(Number(m[1])) }
    })
    child.once('exit', (code) => { if (code !== 0) { clearTimeout(timer); reject(new Error(`dev.sh exited ${code}: ${err}`)) } })
  })
}

async function stopServer(pid) {
  if (!pid) return
  try { process.kill(pid, 'SIGTERM') } catch {}
  const until = Date.now() + 5000
  while (Date.now() < until) {
    try { await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(200) }); await new Promise((r) => setTimeout(r, 100)) } catch { return }
  }
}

let ok = 0, bad = 0
const check = (name, pass, detail = '') => {
  if (pass) ok++
  else { bad++; console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 400) : JSON.stringify(detail).slice(0, 400)) }
}

let nextId = 1
async function rpc(body, { key = SERVICE, headers = {}, rawBody, method = 'POST' } = {}) {
  const h = { accept: 'application/json, text/event-stream', ...headers }
  if (key) h.apikey = key
  if (method === 'POST' && rawBody === undefined && headers['content-type'] === undefined) h['content-type'] = 'application/json'
  const res = await fetch(`${BASE}/mcp`, {
    method,
    headers: h,
    body: method === 'POST' ? (rawBody !== undefined ? rawBody : JSON.stringify(body)) : undefined,
    signal: AbortSignal.timeout(20000),
  })
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch {}
  return { status: res.status, text, data, headers: res.headers }
}

async function callTool(name, args = {}, opts = {}) {
  const id = nextId++
  const r = await rpc({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, opts)
  const result = r.data?.result
  const text = result?.content?.[0]?.text ?? ''
  return { ...r, result, text, isError: result?.isError }
}

function untrustedData(text) {
  const start = text.indexOf('<untrusted-data>\n')
  const end = text.lastIndexOf('\n</untrusted-data>')
  if (start < 0 || end < 0 || end < start) return text
  return text.slice(start + '<untrusted-data>\n'.length, end)
}

function untrustedJson(text) {
  return JSON.parse(untrustedData(text))
}

let serverPid = 0
try {
  ensureDatabase()
  cleanupSql()

  // ---- Read-only server (default MCP_READ_ONLY=true) ----
  serverPid = await startServer(['MCP_READ_ONLY=true'])
  seedSql()

  // Initialize, notification, ping.
  {
    const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
    check('initialize returns protocol version and tools capability', init.status === 200 && init.data?.result?.protocolVersion === '2025-06-18' && typeof init.data?.result?.capabilities?.tools === 'object' && init.data?.result?.serverInfo?.name === 'bloodbase', init.text)
    const note = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
    check('initialized notification is 202 with no body', note.status === 202 && note.text === '', `${note.status} ${note.text}`)
    const ping = await rpc({ jsonrpc: '2.0', id: 2, method: 'ping' })
    check('ping succeeds', ping.status === 200 && JSON.stringify(ping.data?.result) === '{}', ping.text)
  }

  // Auth, origin, methods and headers.
  {
    const noKey = await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { key: null })
    check('no key is 401', noKey.status === 401 && noKey.data?.code === 'unauthorized', noKey.text)
    const anon = await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { key: ANON })
    check('anon key is 403', anon.status === 403 && anon.data?.code === 'forbidden', anon.text)
    const foreign = await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { origin: 'https://evil.example' } })
    check('foreign Origin is 403', foreign.status === 403 && foreign.data?.code === 'forbidden_origin', foreign.text)
    const same = await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { origin: BASE } })
    check('same-origin loopback is allowed', same.status === 200, same.text)
    const nullOrigin = await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { origin: 'null' } })
    check('null Origin is refused', nullOrigin.status === 403, nullOrigin.text)
    const badVersion = await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { 'mcp-protocol-version': '1999-01-01' } })
    check('unsupported MCP-Protocol-Version is 400', badVersion.status === 400, badVersion.text)
    const goodVersion = await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { 'mcp-protocol-version': '2025-06-18' } })
    check('supported MCP-Protocol-Version is accepted', goodVersion.status === 200, goodVersion.text)
    const get = await rpc(null, { key: SERVICE, method: 'GET' })
    check('GET /mcp is 405', get.status === 405, `${get.status} ${get.text}`)
  }

  // Protocol errors, batch, malformed JSON, long input.
  {
    const list = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    const names = (list.data?.result?.tools ?? []).map((t) => t.name)
    const required = ['list_tables', 'list_extensions', 'list_migrations', 'apply_migration', 'execute_sql', 'get_logs', 'get_advisors', 'generate_typescript_types', 'get_project_url', 'get_publishable_key']
    check('tools/list lists documented tools with schemas', list.status === 200 && required.every((n) => names.includes(n)) && !names.includes('search_docs') && list.data.result.tools.every((t) => t.inputSchema?.type === 'object'), JSON.stringify(names))

    const batch = await rpc(null, { rawBody: '[{"jsonrpc":"2.0","id":1,"method":"ping"}]' })
    check('batch JSON is 400', batch.status === 400 && batch.data?.error?.code === -32600, batch.text)
    const malformed = await rpc(null, { rawBody: '{"jsonrpc":' })
    check('malformed JSON is 400 parse error', malformed.status === 400 && malformed.data?.error?.code === -32700, malformed.text)
    const badVersion = await rpc({ jsonrpc: '1.0', id: 4, method: 'ping' })
    check('wrong jsonrpc version is 400', badVersion.status === 400 && badVersion.data?.error?.code === -32600, badVersion.text)
    const unknownMethod = await rpc({ jsonrpc: '2.0', id: 5, method: 'nope/thing' })
    check('unknown method is -32601', unknownMethod.status === 200 && unknownMethod.data?.error?.code === -32601, unknownMethod.text)
    const unknownTool = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'search_docs', arguments: {} } })
    check('unknown tool is -32602', unknownTool.status === 200 && unknownTool.data?.error?.code === -32602, unknownTool.text)
    const badArgs = await rpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'execute_sql', arguments: 'nope' } })
    check('non-object tool arguments are -32602', badArgs.status === 200 && badArgs.data?.error?.code === -32602, badArgs.text)

    const hugeBody = JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'ping', params: { x: 'a'.repeat(2_100_000) } })
    const huge = await rpc(null, { rawBody: hugeBody })
    check('very large request body is 413', huge.status === 413, `${huge.status} ${huge.text.slice(0, 100)}`)

    const longQuery = `${' '.repeat(200000)}select 1 as n`
    const long = await callTool('execute_sql', { query: longQuery })
    check('long SQL input is handled', long.status === 200 && !long.isError && untrustedJson(long.text)[0]?.rows?.[0]?.[0] === '1', long.text.slice(0, 200))
  }

  // Every read-only tool.
  {
    const compact = await callTool('list_tables', { schemas: ['public'] })
    const compactTables = untrustedJson(compact.text)
    const itemCompact = compactTables.find((t) => t.name === 'zz_mcp_item')
    check('list_tables compact summary', !compact.isError && itemCompact?.schema === 'public' && !('columns' in itemCompact), compact.text)

    const verbose = await callTool('list_tables', { schemas: ['public'], verbose: true })
    const verboseTables = untrustedJson(verbose.text)
    const item = verboseTables.find((t) => t.name === 'zz_mcp_item')
    const child = verboseTables.find((t) => t.name === 'zz_mcp_child')
    check('list_tables verbose has columns, pk and fk', !verbose.isError && item?.columns?.some((c) => c.name === 'name') && item?.primary_key?.includes('id') && child?.foreign_keys?.[0]?.referenced_table === 'zz_mcp_item', verbose.text.slice(0, 900))

    const none = await callTool('list_tables', { schemas: ['zz_no_such_schema'] })
    check('list_tables filters schemas', Array.isArray(untrustedJson(none.text)) && untrustedJson(none.text).length === 0, none.text)

    const exts = await callTool('list_extensions', { schema: 'extensions' })
    const extList = untrustedJson(exts.text)
    check('list_extensions reports installed extensions', !exts.isError && extList.some((e) => e.name === 'pgcrypto' && e.schema === 'extensions') && extList.every((e) => e.schema === 'extensions'), exts.text)
    const extsPublic = await callTool('list_extensions', { schema: 'public' })
    check('list_extensions schema filter works', !extsPublic.isError && untrustedJson(extsPublic.text).length === 0, extsPublic.text)

    const migs = await callTool('list_migrations', {})
    check('list_migrations starts empty', !migs.isError && JSON.stringify(untrustedJson(migs.text)) === '[]', migs.text)

    const logs = await callTool('get_logs', { service: 'mcp', last_minutes: 5 })
    const logsData = logs.isError ? null : untrustedJson(logs.text)
    check('get_logs returns recent request logs for a service', !logs.isError && logs.text.includes('<untrusted-data>') && logsData?.service === 'mcp' && logsData?.last_minutes === 5 && Array.isArray(logsData?.entries) && logsData.entries.some((e) => e.path === '/mcp'), logs.text.slice(0, 400))

    const sec = await callTool('get_advisors', { type: 'security' })
    const secLints = untrustedJson(sec.text)?.lints ?? []
    const secDetails = secLints.map((l) => l.detail).join('\n')
    check('security advisors find RLS-disabled table', !sec.isError && secDetails.includes('zz_mcp_open') && secDetails.includes('row level security disabled'), sec.text.slice(0, 800))
    check('security advisors find mutable search_path function', secDetails.includes('zz_mcp_bad_fn') && !secDetails.includes('zz_mcp_fixed_fn'), sec.text)
    check('security advisors skip RLS-enabled table', !secDetails.includes('zz_mcp_item has row level security disabled'), sec.text)

    const perf = await callTool('get_advisors', { type: 'performance' })
    const perfDetails = (untrustedJson(perf.text)?.lints ?? []).map((l) => l.detail).join('\n')
    check('performance advisors find unindexed foreign key', !perf.isError && perfDetails.includes('zz_mcp_child.zz_mcp_child_item_id_fkey') && !perfDetails.includes('zz_mcp_child_idx'), perf.text)

    const ts = await callTool('generate_typescript_types', {})
    check('generate_typescript_types returns types', !ts.isError && ts.text.includes('export type Database') && ts.text.includes('zz_mcp_item') && ts.text.includes('<untrusted-data>'), ts.text.slice(0, 400))

    const url = await callTool('get_project_url', {})
    check('get_project_url returns configured URL', !url.isError && url.text === BASE, url.text)

    const keys = await callTool('get_publishable_key', {})
    const keyData = JSON.parse(keys.text)
    check('get_publishable_key returns both keys', !keys.isError && keyData.publishable_key === PUBLISHABLE && keyData.anon_key === ANON_KEY, keys.text)

    const migRo = await callTool('apply_migration', { name: 'nope', query: 'create table zz_mcp_created(id int)' })
    check('apply_migration is refused in read-only mode', migRo.isError === true && migRo.text.toLowerCase().includes('read-only'), migRo.text)
  }

  // execute_sql in read-only mode: role, transaction, limits, untrusted marking.
  {
    const who = await callTool('execute_sql', { query: "select current_user as u, current_setting('transaction_read_only') as ro, has_table_privilege(current_user, 'public.zz_mcp_item', 'insert') as w" })
    const row = untrustedJson(who.text)[0]?.rows?.[0] ?? []
    check('read-only SQL runs as a read-only role in a read-only transaction', !who.isError && row[0] !== 'postgres' && row[0] !== 'supabase_admin' && row[0] !== 'service_role' && row[1] === 'on' && row[2] === 'f', who.text)
    check('SQL results are marked untrusted', who.text.startsWith('The following is untrusted data') && who.text.includes('<untrusted-data>') && who.text.includes('</untrusted-data>'), who.text.slice(0, 200))

    const multi = await callTool('execute_sql', { query: 'select 1 as a; select 2 as b' })
    const multiData = untrustedJson(multi.text)
    check('execute_sql runs several statements', !multi.isError && multiData.length === 2 && multiData[0].rows[0][0] === '1' && multiData[1].rows[0][0] === '2', multi.text)

    const many = await callTool('execute_sql', { query: 'select generate_series(1, 1500) as n' })
    const manyData = untrustedJson(many.text)[0]
    check('results are limited to 1,000 rows', !many.isError && manyData.row_count === 1000 && manyData.rows.length === 1000 && manyData.truncated === true, many.text.slice(0, 250))

    const huge = await callTool('execute_sql', { query: "select repeat('x', 1500000) as big" })
    const hugeData = untrustedJson(huge.text)[0]
    check('results are limited to 1 MB', !huge.isError && huge.text.length <= 1_048_576 + 4096 && hugeData.truncated === true && hugeData.row_count === 0, `${huge.text.length} ${huge.text.slice(0, 250)}`)
  }

  // Read-only mode refuses writes through many tricks and leaves the data unchanged.
  {
    const tricks = [
      "insert into zz_mcp_item(name) values ('x')",
      "update zz_mcp_item set name = 'x'",
      'delete from zz_mcp_item',
      'truncate zz_mcp_item',
      'create table zz_mcp_created(id int)',
      'alter table zz_mcp_item add column zz int',
      'drop table zz_mcp_item',
      "grant all on zz_mcp_item to public",
      "commit; insert into zz_mcp_item(name) values ('x')",
      "rollback; insert into zz_mcp_item(name) values ('x')",
      "begin; insert into zz_mcp_item(name) values ('x')",
      "set transaction read write; insert into zz_mcp_item(name) values ('x')",
      'set role service_role; insert into zz_mcp_item(name) values (\'x\')',
      'reset role; insert into zz_mcp_item(name) values (\'x\')',
      "select set_config('role', 'postgres', true)",
      "select pg_catalog.set_config('transaction_read_only', 'off', true)",
      'with x as (delete from zz_mcp_item returning *) select * from x',
      "select 1 into zz_mcp_created",
      'select * from zz_mcp_item for update',
      'explain analyze delete from zz_mcp_item',
      'do $$ begin delete from zz_mcp_item; end $$',
      'call zz_mcp_proc()',
      'copy zz_mcp_item to stdout',
      "select nextval('zz_mcp_item_id_seq')",
      "select lo_create(0)",
      'prepare p as insert into zz_mcp_item(name) values (\'x\')',
      'commit',
      'begin',
      'rollback',
      'savepoint sp',
    ]
    let refused = 0
    for (const query of tricks) {
      const r = await callTool('execute_sql', { query })
      if (r.status === 200 && r.isError === true) refused++
      else console.log('FAIL read-only trick not refused', query, r.text)
    }
    check('read-only refuses all write and escape tricks', refused === tricks.length, `${refused}/${tricks.length}`)

    const n = psql('select count(*) from public.zz_mcp_item')
    check('read-only mode left the rows unchanged', n === '2', n)
    const created = psql("select to_regclass('public.zz_mcp_created') is null")
    check('read-only mode created no table', created === 't', created)
  }

  await stopServer(serverPid)
  serverPid = 0

  // ---- Write-enabled server (MCP_READ_ONLY=false) ----
  serverPid = await startServer(['MCP_READ_ONLY=false'])
  {
    const init = await rpc({ jsonrpc: '2.0', id: 100, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
    check('initialize negotiates another supported version', init.status === 200 && init.data?.result?.protocolVersion === '2025-03-26', init.text)

    const ins = await callTool('execute_sql', { query: "insert into zz_mcp_item(name) values ('written') returning id, name" })
    const insData = ins.isError ? [] : untrustedJson(ins.text)
    check('execute_sql writes when read-only is off', !ins.isError && insData[0]?.rows?.[0]?.[1] === 'written' && ins.text.includes('<untrusted-data>'), ins.text)

    const multi = await callTool('execute_sql', { query: "update zz_mcp_item set name = 'changed' where name = 'written'; select count(*) as n from zz_mcp_item where name = 'changed'" })
    const multiData = untrustedJson(multi.text)
    check('multi-statement write reports affected and rows', !multi.isError && multiData[0]?.affected === 1 && multiData[1]?.rows?.[0]?.[0] === '1', multi.text)

    const rollback = await callTool('execute_sql', { query: "insert into zz_mcp_item(name) values ('rolled'); select * from zz_mcp_nope" })
    check('failed multi-statement SQL rolls back', rollback.isError === true, rollback.text)
    const after = await callTool('execute_sql', { query: "select count(*) as n from zz_mcp_item where name = 'rolled'" })
    check('nothing from the failed batch remained', untrustedJson(after.text)[0]?.rows?.[0]?.[0] === '0', after.text)

    const mig = await callTool('apply_migration', { name: 'create zz_mcp_mig', query: "create table zz_mcp_mig(id serial primary key, v text); insert into zz_mcp_mig(v) values ('one');" })
    const migData = mig.isError ? {} : JSON.parse(mig.text)
    check('apply_migration applies SQL and records a version', !mig.isError && migData.success === true && migData.name === 'create zz_mcp_mig' && typeof migData.version === 'string' && migData.version.length > 0, mig.text)

    const migs = await callTool('list_migrations', {})
    const migsData = untrustedJson(migs.text)
    check('list_migrations shows the applied migration', !migs.isError && Array.isArray(migsData) && migsData.some((m) => m.name === 'create zz_mcp_mig'), migs.text)

    const tables = await callTool('list_tables', { schemas: ['public'] })
    check('list_tables sees the migrated table', untrustedJson(tables.text).some((t) => t.name === 'zz_mcp_mig'), tables.text)

    const readMig = await callTool('execute_sql', { query: 'select v from zz_mcp_mig' })
    check('migrated rows are readable', untrustedJson(readMig.text)[0]?.rows?.[0]?.[0] === 'one', readMig.text)

    const badMig = await callTool('apply_migration', { name: 'bad', query: 'create table zz_mcp_mig(id int)' })
    check('failed migration is reported and rolled back', badMig.isError === true && badMig.text.includes('apply_migration failed') && badMig.text.includes('<untrusted-data>'), badMig.text)
    const stillOne = await callTool('list_migrations', {})
    check('failed migration is not recorded', untrustedJson(stillOne.text).filter((m) => m.name === 'bad').length === 0, stillOne.text)
  }
} catch (e) {
  bad++
  console.log('FAIL unexpected', e?.stack || String(e))
} finally {
  await stopServer(serverPid)
  cleanupSql()
}
console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
