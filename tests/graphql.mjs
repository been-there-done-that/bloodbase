// GraphQL /graphql/v1 checks against a fresh test database.
// Usage: node tests/graphql.mjs   (starts and stops its own server on 127.0.0.1:8156)
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TEST_PORT || 8156)
const BASE = `http://127.0.0.1:${PORT}`
const DB = 'zz_graphql_b'
const SECRET = 'reallyreallyreallyreallyverysafe'

const b64 = (x) => Buffer.from(x).toString('base64url')
function jwt(payload) {
  const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const p = b64(JSON.stringify(payload))
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`
}
const now = () => Math.floor(Date.now() / 1000)
const token = (role, sub) => jwt({ role, sub, iss: 'supabase', aud: 'authenticated', iat: now() - 10, exp: now() + 3600 })
const ANON = token('anon')
const U1 = token('authenticated', 'user1')
const U2 = token('authenticated', 'user2')

const psql = (user, sql) => execFileSync('docker', [
  'exec', 'bloodbase-dev-db', 'psql', '-U', user, '-h', '127.0.0.1', '-d', DB,
  '-v', 'ON_ERROR_STOP=1', '-Atc', sql,
], { encoding: 'utf8', stdio: 'pipe' }).trim()

const psqlAdmin = (sql) => execFileSync('docker', [
  'exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', DB,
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

async function startServer(extra = []) {
  const args = [
    'tools/dev.sh', String(PORT),
    `POSTGRES_DB=${DB}`, 'BLOODBASE_SETUP=true',
    'PGRST_DB_SCHEMAS=public', 'PGRST_DB_ANON_ROLE=anon',
    'PGRST_DB_PRE_REQUEST=', 'PGRST_DB_TX_END=commit', 'PGRST_DB_EXTRA_SEARCH_PATH=public',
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

async function gql(body, { method = 'POST', key = ANON, bearer, rawBody, headers = {} } = {}) {
  const h = { ...headers }
  if (key) h.apikey = key
  if (bearer) h.authorization = `Bearer ${bearer}`
  if (method === 'POST' && rawBody === undefined) h['content-type'] = 'application/json'
  const res = await fetch(`${BASE}/graphql/v1${typeof body === 'string' && method === 'GET' ? body : ''}`, {
    method,
    headers: h,
    body: method === 'GET' ? undefined : (rawBody !== undefined ? rawBody : JSON.stringify(body)),
    signal: AbortSignal.timeout(15000),
  })
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch {}
  return { status: res.status, text, data, headers: res.headers }
}

let serverPid = 0
try {
  ensureDatabase()
  // Clean state: no extension and no test tables.
  psql('postgres', 'drop table if exists public.zz_gql_item cascade')
  psqlAdmin('drop extension if exists pg_graphql cascade')
  psql('postgres', 'comment on schema public is null')

  serverPid = await startServer(['MCP_ENABLED=false'])

  // Missing extension: a GraphQL error naming the SQL that enables it.
  {
    const r = await gql({ query: '{ zz_gql_itemCollection { edges { node { id } } } }' }, { bearer: U1 })
    const msg = r.data?.errors?.[0]?.message ?? ''
    check('missing extension is a GraphQL error naming the SQL', r.status === 200 && r.data?.data === null && msg.includes('CREATE EXTENSION') && msg.includes('pg_graphql') && msg.includes('GRANT USAGE'), r.text)
    const g = await gql(`?query=${encodeURIComponent('{ __typename }')}`, { method: 'GET', bearer: U1 })
    check('GET without extension is a GraphQL error too', g.status === 200 && (g.data?.errors?.[0]?.message ?? '').includes('pg_graphql'), g.text)
  }

  // Enable the extension the way Supabase does and create an RLS table.
  psqlAdmin('create extension if not exists pg_graphql; grant usage on schema graphql to anon, authenticated, service_role;')
  psql('postgres', `
    create table public.zz_gql_item (
      id serial primary key,
      name text not null,
      owner text not null
    );
    alter table public.zz_gql_item enable row level security;
    create policy zz_gql_item_select on public.zz_gql_item for select
      using (owner = (current_setting('request.jwt.claims', true)::jsonb ->> 'sub'));
    create policy zz_gql_item_insert on public.zz_gql_item for insert
      with check (owner = (current_setting('request.jwt.claims', true)::jsonb ->> 'sub'));
    create policy zz_gql_item_update on public.zz_gql_item for update
      using (owner = (current_setting('request.jwt.claims', true)::jsonb ->> 'sub'))
      with check (owner = (current_setting('request.jwt.claims', true)::jsonb ->> 'sub'));
    create policy zz_gql_item_delete on public.zz_gql_item for delete
      using (owner = (current_setting('request.jwt.claims', true)::jsonb ->> 'sub'));
    insert into public.zz_gql_item(name, owner) values ('alpha', 'user1'), ('alpine', 'user1'), ('beta', 'user2');
  `)

  // Queries and row security for two users and anonymous.
  {
    const own = await gql({ query: '{ zz_gql_itemCollection { edges { node { id name owner } } } }' }, { bearer: U1 })
    const names1 = own.data?.data?.zz_gql_itemCollection?.edges?.map((e) => e.node.name) ?? []
    check('user1 sees only own rows', own.status === 200 && JSON.stringify(names1) === JSON.stringify(['alpha', 'alpine']), own.text)

    const other = await gql({ query: '{ zz_gql_itemCollection { edges { node { id name owner } } } }' }, { bearer: U2 })
    const names2 = other.data?.data?.zz_gql_itemCollection?.edges?.map((e) => e.node.name) ?? []
    check('user2 sees only own row', other.status === 200 && JSON.stringify(names2) === JSON.stringify(['beta']), other.text)

    const anon = await gql({ query: '{ zz_gql_itemCollection { edges { node { id name } } } }' })
    check('anonymous sees no rows under RLS', anon.status === 200 && (anon.data?.data?.zz_gql_itemCollection?.edges?.length ?? -1) === 0, anon.text)
  }

  // Mutations respect RLS and commit.
  {
    const ins = await gql({ query: 'mutation { insertIntozz_gql_itemCollection(objects: [{name: "delta", owner: "user1"}]) { records { id name owner } } }' }, { bearer: U1 })
    const rec = ins.data?.data?.insertIntozz_gql_itemCollection?.records?.[0]
    check('user1 inserts own row', ins.status === 200 && rec?.name === 'delta' && rec?.owner === 'user1', ins.text)

    const u2 = await gql({ query: '{ zz_gql_itemCollection { edges { node { name } } } }' }, { bearer: U2 })
    check('user2 still sees only own row after insert', (u2.data?.data?.zz_gql_itemCollection?.edges?.length ?? -1) === 1, u2.text)

    const upd = await gql({ query: 'mutation { updatezz_gql_itemCollection(set: {name: "hacked"}, filter: {id: {eq: 1}}) { records { id name } } }' }, { bearer: U2 })
    check('user2 cannot update user1 row', (upd.data?.data?.updatezz_gql_itemCollection?.records?.length ?? -1) === 0, upd.text)

    const ownUpd = await gql({ query: 'mutation { updatezz_gql_itemCollection(set: {name: "alpha2"}, filter: {name: {eq: "alpha"}}) { records { id name } } }' }, { bearer: U1 })
    check('user1 updates own row', (ownUpd.data?.data?.updatezz_gql_itemCollection?.records?.[0]?.name ?? '') === 'alpha2', ownUpd.text)

    const del = await gql({ query: 'mutation { deleteFromzz_gql_itemCollection(filter: {name: {eq: "delta"}}) { records { id name } } }' }, { bearer: U1 })
    check('user1 deletes own row', (del.data?.data?.deleteFromzz_gql_itemCollection?.records?.length ?? -1) === 1, del.text)
  }

  // Variables and operationName.
  {
    const r = await gql({
      query: 'query First($n: Int!) { zz_gql_itemCollection(first: $n) { edges { node { name } } } }',
      variables: { n: 1 },
      operationName: 'First',
    }, { bearer: U1 })
    check('variables and operationName reach pg_graphql', r.status === 200 && (r.data?.data?.zz_gql_itemCollection?.edges?.length ?? -1) === 1, r.text)
  }

  // GET as the GraphQL-over-HTTP documentation allows.
  {
    const query = '{ zz_gql_itemCollection { edges { node { name } } } }'
    const qs = `?query=${encodeURIComponent(query)}&variables=${encodeURIComponent('{}')}&operationName=`
    const r = await gql(qs, { method: 'GET', bearer: U1 })
    const names = r.data?.data?.zz_gql_itemCollection?.edges?.map((e) => e.node.name) ?? []
    check('GET query returns data', r.status === 200 && names.includes('alpha2') && names.includes('alpine'), r.text)
  }

  // Errors and hostile requests.
  {
    const bad = await gql({ query: '{ noSuchField }' }, { bearer: U1 })
    check('unknown field is a GraphQL error with status 200', bad.status === 200 && bad.data?.data === null && Array.isArray(bad.data?.errors) && bad.data.errors.length > 0, bad.text)

    const missing = await gql({ variables: {} }, { bearer: U1 })
    check('missing query is 400 with errors', missing.status === 400 && Array.isArray(missing.data?.errors), missing.text)

    const wrongVars = await gql({ query: '{ __typename }', variables: [1] }, { bearer: U1 })
    check('array variables are refused', wrongVars.status === 400 && wrongVars.data?.errors?.[0]?.message?.length > 0, wrongVars.text)

    const wrongOp = await gql({ query: '{ __typename }', operationName: 5 }, { bearer: U1 })
    check('non-string operationName is refused', wrongOp.status === 400, wrongOp.text)

    const malformed = await gql(null, { bearer: U1, rawBody: '{"query":' })
    check('malformed JSON is 400', malformed.status === 400 && malformed.data?.errors?.[0]?.message?.length > 0, malformed.text)

    const arrayBody = await gql(null, { bearer: U1, rawBody: '[]' })
    check('JSON array body is refused', arrayBody.status === 400, arrayBody.text)

    const badUtf8 = await gql(null, { bearer: U1, rawBody: Buffer.from([0x7b, 0xff, 0xfe, 0x7d]) })
    check('invalid UTF-8 body is refused', badUtf8.status === 400, badUtf8.text)

    const huge = await gql(null, { bearer: U1, rawBody: JSON.stringify({ query: `{ ${'a'.repeat(1048577)} }` }) })
    check('oversized body is 413', huge.status === 413 && huge.data?.errors?.[0]?.message?.includes('limit'), huge.text)

    const getMissing = await gql('?variables=%7B%7D', { method: 'GET', bearer: U1 })
    check('GET without query is 400', getMissing.status === 400 && Array.isArray(getMissing.data?.errors), getMissing.text)

    const getBadVars = await gql(`?query=${encodeURIComponent('{ __typename }')}&variables=not-json`, { method: 'GET', bearer: U1 })
    check('GET with bad variables is 400', getBadVars.status === 400, getBadVars.text)

    const put = await gql({ query: '{ __typename }' }, { method: 'PUT', bearer: U1 })
    check('PUT is 405 with GraphQL errors', put.status === 405 && Array.isArray(put.data?.errors), put.text)
  }
} catch (e) {
  bad++
  console.log('FAIL unexpected', e?.stack || String(e))
} finally {
  await stopServer(serverPid)
  try {
    psql('postgres', 'drop table if exists public.zz_gql_item cascade')
    psqlAdmin('drop extension if exists pg_graphql cascade')
    psql('postgres', 'comment on schema public is null')
  } catch (e) { console.log('cleanup warning', String(e).slice(0, 200)) }
}
console.log(`${ok}/${ok + bad} ok`)
process.exit(bad ? 1 : 0)
