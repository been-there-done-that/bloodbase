// The Policies screen's HTTP API: node tests/studio_policies.mjs <url> <db>.
// Makes and drops only tables whose names begin with zz_sqled_.
import { execFileSync } from 'node:child_process';
const base = process.argv[2] || 'http://127.0.0.1:8148';
const db = process.argv[3] || 'meta_b';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-Atc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 600)); };
const T = 'zz_sqled_pol';
const clean = () => sql(`drop table if exists public.${T}, public."zz_sqled_Odd ""name""" cascade`);
clean();
sql(`create table public.${T} (id int primary key, owner text, body text); alter table public.${T} owner to postgres;
  insert into public.${T} values (1, '11111111-1111-1111-1111-111111111111', 'one'), (2, '22222222-2222-2222-2222-222222222222', 'two');
  grant select on public.${T} to anon, authenticated;
  create table public."zz_sqled_Odd ""name""" (id int); alter table public."zz_sqled_Odd ""name""" owner to postgres`);

const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) });
const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
check('sign in', login.status === 200, String(login.status));
async function call(path, body) {
  const r = await fetch(base + path, body === undefined ? { headers: { cookie } }
    : { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify(body) });
  const text = await r.text();
  let data = text;
  try { data = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: r.status, data };
}
const list = async () => (await call('/api/policies/list?schema=public')).data;
const table = async (name = T) => (await list()).tables.find((t) => t.name === name);
const save = (body) => call('/api/policies/save', { schema: 'public', table: T, ...body });
const test = async (role, user_id = '') => (await call('/api/policies/test', { schema: 'public', table: T, role, user_id })).data;
const u1 = '11111111-1111-1111-1111-111111111111';

let r = await fetch(base + '/api/policies/list');
check('no session, no list', r.status === 401, String(r.status));
let t = await table();
check('list', t && t.rls === false && t.columns.join() === 'id,owner,body' && t.policies.length === 0, t);
let d = await test('anon');
check('without row security anon sees all', d.result?.rows.length === 2, d);
r = await call('/api/policies/rls', { schema: 'public', table: T, enable: true });
check('enable', r.status === 200 && (await table()).rls === true, r.data);
d = await test('anon');
check('with row security and no policy anon sees nothing', d.result?.rows.length === 0, d);

const own = { name: 'own rows', command: 'select', roles: ['authenticated'], using_expr: "owner = current_setting('request.jwt.claim.sub', true) -- mine" };
r = await save({ ...own, preview: true });
check('preview shows the SQL and changes nothing', r.data.sql?.startsWith('create policy "own rows" on "public"."zz_sqled_pol"') && (await table()).policies.length === 0, r.data);
r = await save(own);
check('create', r.status === 200, r.data);
t = await table();
check('listed', t.policies[0]?.name === 'own rows' && t.policies[0].command === 'SELECT' && t.policies[0].roles.join() === 'authenticated' && t.policies[0].permissive && t.policies[0].using.includes('request.jwt.claim.sub'), t);
d = await test('user', u1);
check('a user sees their row', JSON.stringify(d.result?.rows) === JSON.stringify([['1', u1, 'one']]) && d.result.columns.join() === 'id,owner,body', d);
d = await test('anon');
check('anon still sees nothing', d.result?.rows.length === 0, d);

r = await save({ name: 'bad', command: 'select', using_expr: 'true); drop table zz_sqled_pol; --' });
check('an expression cannot add a statement', r.status === 400 && sql(`select count(*) from public.${T}`) === '2', r.data);
r = await save({ name: 'bad', command: 'select; drop', using_expr: 'true' });
check('unknown command', r.status === 400, r.data);
r = await save({ name: 'bad', command: 'select', roles: ['anon"; drop table x; --'], using_expr: 'true' });
check('a role name is quoted', r.status === 400, r.data);
r = await save({ ...own, original: 'own rows', using_expr: 'no_such_column' });
check('a failed change keeps the old policy', r.status === 400 && (await table()).policies.length === 1, r.data);
r = await save({ name: 'ins "x"', original: 'own rows', command: 'insert', permissive: false, roles: [], using_expr: 'ignored(', check_expr: 'id > 0' });
t = await table();
check('change name, command and behaviour', r.status === 200 && t.policies.length === 1 && t.policies[0].name === 'ins "x"' && t.policies[0].command === 'INSERT' && !t.policies[0].permissive && t.policies[0].roles.join() === 'public' && t.policies[0].check === '(id > 0)', [r.data, t]);
r = await call('/api/policies/drop', { schema: 'public', table: T, name: 'ins "x"' });
check('drop', r.status === 200 && (await table()).policies.length === 0, r.data);
r = await call('/api/policies/rls', { schema: 'public', table: 'zz_sqled_Odd "name"', enable: true });
check('a table with an odd name', r.status === 200 && (await table('zz_sqled_Odd "name"')).rls, r.data);
r = await call('/api/policies/rls', { schema: 'public', table: T, enable: false });
check('disable', r.status === 200 && (await table()).rls === false, r.data);

d = await test('postgres');
check('test as takes anon or a user only', d.error === 'bad_request', d);
d = await test('user', 'nope');
check('user id is checked', d.error === 'bad_request', d);
r = await call('/api/policies/test', { schema: 'public', table: `${T}; delete from ${T}`, role: 'anon' });
check('a table name is only a name', r.data.failed?.sqlstate === '42P01' || r.data.error !== undefined, r.data);
sql(`revoke select on public.${T} from anon`);
d = await test('anon');
check('no grant, no rows', d.failed?.sqlstate === '42501', d);
sql(`create or replace function public.zz_sqled_write() returns boolean language plpgsql volatile as $f$ begin insert into public.${T} values (9, 'x', 'x'); return true; end $f$;
  grant select, insert on public.${T} to anon; alter table public.${T} enable row level security;
  create policy writes on public.${T} for select using (public.zz_sqled_write())`);
d = await test('anon');
check('test as is read-only', d.failed?.sqlstate === '25006' && sql(`select count(*) from public.${T}`) === '2', d);

clean();
sql('drop function if exists public.zz_sqled_write()');
console.log(`${ok}/${all} policy checks passed`);
process.exit(ok === all ? 0 : 1);
