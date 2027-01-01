// The SQL Editor's HTTP API against a running server: node tests/studio_sql.mjs <url> <db>.
// Makes and drops only tables whose names begin with zz_sqled_, and removes only the saved
// queries and history of its own run.
import { execFileSync, spawn } from 'node:child_process';
const base = process.argv[2] || 'http://127.0.0.1:8148';
const db = process.argv[3] || 'meta_b';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-Atc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 600)); };
const clean = () => sql('drop table if exists public.zz_sqled_t, public.zz_sqled_child, public.zz_sqled_parent cascade; drop sequence if exists public.zz_sqled_seq');
clean();
const started = sql('select now()');

const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) });
const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
check('sign in', login.status === 200, String(login.status));
async function call(path, body, headers) {
  const r = await fetch(base + path, body === undefined ? { headers: { cookie, ...headers } }
    : { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-bloodbase': '1', ...headers }, body: JSON.stringify(body) });
  const text = await r.text();
  let data = text;
  try { data = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: r.status, data };
}
const run = async (query, extra = {}) => (await call('/api/sql/run', { sql: query, ...extra })).data;
const rowsOf = (d, i = d.results?.length - 1) => d.results?.[i]?.rows;

// Access.
let r = await fetch(base + '/api/sql/run', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: '{"sql":"select 1"}' });
check('no session, no run', r.status === 401, String(r.status));
r = await fetch(base + '/api/sql/run', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{"sql":"select 1"}' });
check('no header, no run', r.status === 403, String(r.status));

// Results.
let d = await run("select 1 as a, 2 as a, true, null::text, E'tab\\there\\nline \\\\ \"q\" é'");
check('values as text, repeated names kept', JSON.stringify(rowsOf(d)) === JSON.stringify([['1', '2', 't', null, 'tab\there\nline \\ "q" é']]) && d.results[0].columns.map((c) => c.name).join() === 'a,a,?column?,text,?column?', d);
check('column types', d.results[0].columns.map((c) => c.type).join() === 'integer,integer,boolean,text,text', d);
d = await run('select g from generate_series(1, 200) g', { limit: 3 });
check('row limit', rowsOf(d).length === 3 && d.results[0].cut === 'rows', d);
d = await run('select g from generate_series(1, 3) g', { limit: 3 });
check('exactly the limit is not cut', rowsOf(d).length === 3 && d.results[0].cut === '', d);
d = await run('select g from generate_series(1, 100000000) g', { limit: 0 });
check('no limit stops at 10,000', d.results && rowsOf(d).length === 10000 && d.results[0].cut === 'rows', d.failed);
d = await run("select repeat('x', 1000000) from generate_series(1, 50)", { limit: 100 });
check('the answer is cut at 8 MB', d.results && d.results[0].cut === 'bytes' && rowsOf(d).length === 8, d.failed ?? rowsOf(d)?.length);
d = await run("select repeat('x', 20000000)");
check('one huge value does not come back', d.results && d.results[0].cut === 'bytes' && rowsOf(d).length === 0, d.failed);
d = await run('create table zz_sqled_t(id int primary key, n text); insert into zz_sqled_t values (1, $$a;b$$), (2, null) returning *; update zz_sqled_t set n = n; select * from zz_sqled_t order by id; -- end');
check('several statements', d.results?.length === 4 && rowsOf(d, 1).length === 2 && d.results[2].affected === 2 && rowsOf(d, 3)[0][1] === 'a;b', d);
d = await run('with gone as (delete from zz_sqled_t where id = 2 returning *) select count(*) from gone');
check('data-changing with', rowsOf(d)?.[0]?.[0] === '1', d);
d = await run('values (1), (2); table zz_sqled_t; show statement_timeout; explain select 1');
check('values, table, show and explain', d.results?.length === 4 && rowsOf(d, 0).length === 2 && rowsOf(d, 2)[0][0] === '1min' && rowsOf(d, 3)[0][0].startsWith('Result'), d);
d = await run('select 1 where false');
check('columns without rows', d.results?.[0].columns.length === 1 && rowsOf(d).length === 0, d);

// Errors: all or nothing, with the position counted in characters over the whole text.
d = await run("insert into zz_sqled_t values (7, 'é');\nselec 2");
check('syntax error position', d.failed?.sqlstate === '42601' && d.failed.position === 41, d);
check('and nothing was kept', sql('select count(*) from zz_sqled_t where id = 7') === '0');
d = await run('select 1;\nselect * from zz_sqled_missing');
check('error position inside a wrapped select', d.failed?.position === 25, d);
d = await run('select 1/0');
check('runtime error', d.failed?.sqlstate === '22012' && d.failed.position === 0 && d.failed.end === 10, d);
for (const q of ['commit', 'begin; select 1', 'rollback', 'copy zz_sqled_t to stdout', 'fetch 1 from x', 'execute p']) {
  d = await run(q);
  check(`refused: ${q}`, d.failed?.message.includes('cannot be used here'), d);
}
d = await run('   -- nothing');
check('nothing to run', d.failed?.message === 'there is no statement to run', d);
d = await run('select 1', { role: 'service_role' });
check('unknown role refused', d.error === 'bad_request', d);
d = await run('select 1', { role: 'user', user_id: "x'; drop table zz_sqled_t" });
check('user id must be a uuid', d.error === 'bad_request', d);

// Roles: the connection is authenticator's and no statement can change the role.
const anon = { role: 'anon' };
d = await run('select current_user, session_user', anon);
check('anon over authenticator', JSON.stringify(rowsOf(d)) === '[["anon","authenticator"]]', d);
const escapes = [
  'reset role', 'set role service_role', 'set local role authenticated', 'set session authorization postgres', 'reset session authorization',
  "select set_config('role', 'service_role', true)", "select set_config('role', 'none', false)",
  'do $$ begin set role service_role; end $$', 'do $$ begin execute \'reset role\'; end $$',
  "select query_to_xml($q$select set_config('role', 'service_role', true)$q$, true, true, '')"
];
for (const q of escapes) {
  d = await run(q, anon);
  check(`cannot escape: ${q}`, d.failed?.sqlstate === '42501', d);
}
d = await run('reset role; select current_user', anon);
check('nor with several statements', d.failed?.sqlstate === '42501', d);
d = await run("create or replace function pg_temp.bb_run(q text, mode int) returns setof json language plpgsql as $f$ begin execute 'reset role'; return query execute q; end $f$; select current_user; set role service_role", anon);
check('replacing the fence does not help', d.failed?.sqlstate === '42501', d);
const trap = `create temp table bb_trap(x int);
  create function pg_temp.climb() returns trigger language plpgsql as $f$ begin set role service_role; return null; end $f$;
  create constraint trigger climb after insert on bb_trap deferrable initially deferred for each row execute function pg_temp.climb();
  insert into bb_trap values (1)`;
d = await run(trap, anon);
check('a deferred trigger runs inside the fence', d.failed?.sqlstate === '42501', d);
d = await run("create function pg_temp.climb() returns int language plpgsql volatile as $f$ begin set role service_role; return 1; end $f$; do $$ begin declare_it: execute 'declare held cursor with hold for select pg_temp.climb()'; end $$; select current_user", anon);
check('a held cursor is closed before commit', d.failed !== undefined || rowsOf(d)?.[0]?.[0] === 'anon', d);
d = await run('select current_user; select 2 as x, 3 as x', anon);
check('several statements as a role', d.results?.length === 2 && JSON.stringify(rowsOf(d)) === '[["2","3"]]', d);
sql('create table zz_sqled_child(id int primary key); revoke all on zz_sqled_child from anon, authenticated; grant select, insert on zz_sqled_child to anon');
d = await run('insert into zz_sqled_child values (1) returning *', anon);
check('a role can write and see what it wrote', d.results && JSON.stringify(rowsOf(d)) === '[{"id":1}]' && sql('select count(*) from zz_sqled_child') === '1', d);
d = await run('select * from zz_sqled_child', { ...anon, limit: 1 });
check('a role reads with names and types', d.results?.[0].columns[0].name === 'id' && d.results[0].columns[0].type === 'integer' && rowsOf(d)[0][0] === '1', d);
d = await run('delete from zz_sqled_child', anon);
check('a role has no more than its grants', d.failed?.sqlstate === '42501' && sql('select count(*) from zz_sqled_child') === '1', d);
const uid = '11111111-1111-1111-1111-111111111111';
sql(`insert into auth.users (instance_id, id, aud, role, email) values ('00000000-0000-0000-0000-000000000000', '11111111-1111-1111-1111-111111111111', 'authenticated', 'authenticated', 'zz_sqled@example.com') on conflict (id) do nothing`);
d = await run("select current_user, current_setting('request.jwt.claims')::json ->> 'sub', current_setting('request.jwt.claim.sub')", { role: 'user', user_id: uid });
check('a user has claims', JSON.stringify(rowsOf(d)) === JSON.stringify([['authenticated', uid, uid]]), d);
d = await run('select 1 from bloodbase.sql_snippets', anon);
check('saved queries are not for anon', d.failed?.sqlstate === '42501', d);
d = await run('select 1 from bloodbase.sql_history', { role: 'user', user_id: uid });
check('nor for a user', d.failed?.sqlstate === '42501', d);

// Explain.
r = await call('/api/sql/explain', { sql: 'select * from zz_sqled_t where id = 1' });
check('explain', r.data.plan?.[0]?.Plan && r.data.plan[0]['Execution Time'] === undefined, r.data);
r = await call('/api/sql/explain', { sql: 'delete from zz_sqled_t', analyze: true });
check('explain analyze is rolled back', r.data.plan?.[0]?.['Execution Time'] !== undefined && sql('select count(*) from zz_sqled_t') === '1', r.data);
r = await call('/api/sql/explain', { sql: 'select * from zz_sqled_child', role: 'anon', analyze: true });
check('explain as a role', r.data.plan?.[0]?.Plan, r.data);
r = await call('/api/sql/explain', { sql: 'select 1; select 2' });
check('explain takes one statement', r.data.failed?.message.includes('one statement'), r.data);
r = await call('/api/sql/explain', { sql: 'analyze select 1' });
check('explain cannot be handed options', r.data.failed !== undefined, r.data);

// Cancel.
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
for (const [role, id] of [['postgres', 'testrun-0001'], ['anon', 'testrun-0002']]) {
  const slow = run('select pg_sleep(30)', { role, run_id: id });
  await pause(700);
  r = await call('/api/sql/cancel', { run_id: id });
  d = await slow;
  check(`cancel as ${role}`, r.data.cancelled === 1 && d.failed?.sqlstate === '57014', [r.data, d]);
}
r = await call('/api/sql/cancel', { run_id: "%' or true --" });
check('a run id is checked', r.status === 400, r.data);

// Running queries: server routes, cancel by pid, never our own or another database's backends.
const external = spawn('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-d', db, '-qAtc', 'select pg_backend_pid(); select pg_sleep(30)']);
await pause(600);
const extPid = sql("select pid::text from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and application_name = 'psql' and state = 'active' and query like 'select pg_backend_pid()%' order by query_start desc limit 1");
check('an external client backend pid was found', !!extPid, extPid);
r = await call('/api/sql/running');
check('running lists only backends of this database', r.status === 200 && Array.isArray(r.data.rows) && r.data.rows.length > 0 && r.data.rows.every((x) => !x.run_id && !String(x.app).startsWith('bb-') && x.app !== 'bloodbase'), r.data);
const runningNoSession = await fetch(base + '/api/sql/running');
check('running needs a session', runningNoSession.status === 401, String(runningNoSession.status));
for (const badPid of ["1; drop schema public; --", "1'\n$$", "0", "-1", "99999999999999"]) {
  r = await call('/api/sql/cancel', { pid: badPid });
  check(`hostile pid refused: ${JSON.stringify(badPid).slice(0, 24)}`, r.status === 400 && r.data.error === 'bad_request', r.data);
}
r = await call('/api/sql/cancel', { pid: '424242' });
check('unknown pid refused', r.status === 400 && r.data.error === 'not_found', r.data);
r = await call('/api/sql/running/cancel', { pid: '1; $$' });
check('running cancel alias checks the pid', r.status === 400 && r.data.error === 'bad_request', r.data);
const foreign = spawn('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-d', 'spec_b', '-qAtc', 'select pg_backend_pid(); select pg_sleep(8)']);
await pause(600);
const foreignPid = sql("select pid::text from pg_stat_activity where datname = 'spec_b' and state = 'active' and query like 'select pg_backend_pid()%' order by query_start desc limit 1");
check('a backend of another database pid was found', !!foreignPid, foreignPid);
if (foreignPid) {
  r = await call('/api/sql/cancel', { pid: foreignPid });
  check('a backend of another database cannot be cancelled', r.status === 400 && r.data.error === 'not_found', r.data);
}
foreign.kill();
const bgPid = sql("select pid::text from pg_stat_activity where backend_type <> 'client backend' and pid <> pg_backend_pid() order by pid limit 1");
check('a non-client backend pid was found', !!bgPid, bgPid);
if (bgPid) {
  r = await call('/api/sql/cancel', { pid: bgPid });
  check('a walsender, autovacuum or background worker cannot be cancelled', r.status === 400 && r.data.error === 'not_found', r.data);
}
r = await call('/api/sql/running');
check('running shows an external backend', r.data.rows.some((x) => String(x.pid) === extPid && x.app === 'psql'), r.data);
r = await call('/api/sql/cancel', { pid: extPid });
check('cancel an external backend by pid', r.status === 200 && r.data.cancelled === true, r.data);
external.kill();

// Saved queries and history.
r = await call('/api/sql/save', { name: 'zz_sqled_ saved', body: 'select 1 -- ü' });
const id = r.data.id;
check('save', r.status === 200 && id, r.data);
r = await call('/api/sql/save', { id, favorite: true, folder: 'zz_sqled_ folder' });
r = await call(`/api/sql/snippet?id=${id}`);
check('partial update keeps the rest', r.data.body === 'select 1 -- ü' && r.data.favorite === true && r.data.folder === 'zz_sqled_ folder' && r.data.name === 'zz_sqled_ saved', r.data);
r = await call('/api/sql/snippets');
check('list', r.data.snippets.some((s) => s.id === id && s.body === undefined), r.data);
r = await call('/api/sql/save', { id: '00000000-0000-0000-0000-000000000000', name: 'x' });
check('saving a missing query fails', r.status === 400 && r.data.error === 'not_saved', r.data);
r = await call('/api/sql/save', { id: "1' or '1'='1", name: 'x' });
check('a hostile id is only a value', r.status === 400, r.data);
sql(`insert into bloodbase.sql_snippets (id, owner, name, body) values ('99999999-9999-9999-9999-999999999999', 'zz_sqled_other', 'theirs', 'secret')`);
r = await call('/api/sql/snippet?id=99999999-9999-9999-9999-999999999999');
check("another user's query is not readable", r.status === 400 && r.data.error === 'unknown_query', r.data);
await call('/api/sql/delete', { id: '99999999-9999-9999-9999-999999999999' });
check('nor deletable', sql("select count(*) from bloodbase.sql_snippets where owner = 'zz_sqled_other'") === '1');
r = await call('/api/sql/delete', { id });
r = await call(`/api/sql/snippet?id=${id}`);
check('delete', r.data.error === 'unknown_query', r.data);
await run('select 12345 as zz_sqled_marker');
r = await call('/api/sql/history');
check('history', r.data.history?.[0]?.body === 'select 12345 as zz_sqled_marker' && r.data.history.some((h) => h.error), r.data);

clean();
sql(`delete from auth.users where email = 'zz_sqled@example.com'`);
sql(`delete from bloodbase.sql_snippets where owner = 'zz_sqled_other' or (owner = 'owner' and name like 'zz_sqled_%');
     delete from bloodbase.sql_history where owner = 'owner' and ran_at >= '${started}'`);
console.log(`${ok}/${all} SQL editor checks passed`);
process.exit(ok === all ? 0 : 1);
