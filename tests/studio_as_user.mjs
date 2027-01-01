// HTTP API checks for running SQL and reading table rows as a chosen user.
// Usage: node tests/studio_as_user.mjs [url] [database]
// Creates and removes only zz_asuser_* tables and its own auth users in the given database.
import { execFileSync } from 'node:child_process';

const base = (process.argv[2] || 'http://127.0.0.1:8620').replace(/\/$/, '');
const db = process.argv[3] || 'asuser_w';
const psql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-qAtc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
const T = 'zz_asuser_notes';
const tag = Date.now().toString(36);
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)); };
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const claims = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

let cookie = '';
async function call(path, body, headers = {}) {
  const r = await fetch(base + path, body === undefined
    ? { headers: { cookie, ...headers } }
    : { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-bloodbase': '1', ...headers }, body: JSON.stringify(body) });
  const text = await r.text();
  let data = text;
  try { data = JSON.parse(text); } catch (_) { /* keep text */ }
  return { status: r.status, data };
}
const run = (sql, extra = {}) => call('/api/sql/run', { sql, ...extra });
const rows = (extra = {}) => call('/api/editor/rows', { schema: 'public', table: T, ...extra });
const rowsOf = (d) => d.data?.results?.[d.data.results.length - 1]?.rows;

const created = [];
const clean = () => {
  psql(`drop table if exists public.${T} cascade`);
  for (const id of created) psql(`delete from auth.users where id = '${id}'`);
  created.length = 0;
};
clean();

try {
  const res = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) });
  cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  check('dashboard sign in', res.status === 200);

  const signup = async (name) => {
    const r = await fetch(base + '/auth/v1/signup', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `${name}-${tag}@example.test`, password: 'password123456' })
    });
    const j = await r.json();
    if (!j.access_token) throw new Error(`signup failed: ${JSON.stringify(j)}`);
    const id = claims(j.access_token).sub;
    created.push(id);
    return { id, email: `${name}-${tag}@example.test`, token: j.access_token, claims: claims(j.access_token) };
  };
  const a = await signup('alice');
  const b = await signup('bob');
  const c = await signup('carol');
  psql(`update auth.users set deleted_at = now() where id = '${c.id}'`);
  check('two users and one deleted user', a.id !== b.id && !!c.id);

  psql(`create table public.${T} (id int primary key, owner uuid not null, body text);
    alter table public.${T} enable row level security;
    create policy read_own on public.${T} for select to authenticated using (owner = auth.uid());
    create policy write_own on public.${T} for insert to authenticated with check (owner = auth.uid());
    grant select, insert on public.${T} to authenticated, anon;
    insert into public.${T} values (1, '${a.id}', 'alice note'), (2, '${b.id}', 'bob note')`);

  const rest = async (token) => {
    const r = await fetch(`${base}/rest/v1/${T}?select=id,body&order=id`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
    });
    return r.json();
  };
  const restA = await rest(a.token);
  const restB = await rest(b.token);
  check('REST with real token gives one row each', restA.length === 1 && restA[0].body === 'alice note' && restB.length === 1 && restB[0].body === 'bob note', [restA, restB]);

  const identity = (u) => ({ role: 'authenticated', user_id: u.id });
  let d = await run(`select id, body from public.${T} order by id`, identity(a));
  check('SQL editor: Alice sees only her row', JSON.stringify(rowsOf(d)) === JSON.stringify([['1', 'alice note']]), d);
  d = await run(`select id, body from public.${T} order by id`, identity(b));
  check('SQL editor: Bob sees only his row', JSON.stringify(rowsOf(d)) === JSON.stringify([['2', 'bob note']]), d);
  d = await run(`select id, body from public.${T} order by id`);
  check('SQL editor: postgres sees both rows', rowsOf(d)?.length === 2, d);

  d = await rows({ role: 'authenticated', user: a.id });
  check('Table editor: Alice sees only her row', d.status === 200 && JSON.stringify(d.data.rows) === JSON.stringify([['1', a.id, 'alice note']]), d);
  d = await rows({ role: 'authenticated', user: b.id });
  check('Table editor: Bob sees only his row', d.status === 200 && d.data.rows.length === 1 && d.data.rows[0][2] === 'bob note', d);
  d = await call('/api/editor/count', { schema: 'public', table: T, role: 'authenticated', user: a.id });
  check('Table editor: count uses the chosen user', d.data.total === 1, d);

  d = await run('select auth.jwt()::text', identity(a));
  if (rowsOf(d)) {
    const built = JSON.parse(rowsOf(d)[0][0]);
    const expected = { ...a.claims };
    for (const k of ['session_id', 'iat', 'exp', 'amr']) delete expected[k];
    for (const k of ['session_id', 'iat', 'exp', 'amr']) delete built[k];
    check('auth.jwt() equals the real token claims except session_id, iat, exp, amr',
      JSON.stringify(Object.keys(built).sort()) === JSON.stringify(Object.keys(expected).sort()) &&
      Object.keys(expected).every((k) => JSON.stringify(built[k]) === JSON.stringify(expected[k])), { built, expected });
  } else check('auth.jwt() query succeeded', false, d);

  d = await run('select auth.uid()::text, auth.role(), auth.email(), current_user', identity(a));
  check('auth.uid(), auth.role(), auth.email() and current_user answer as the user',
    JSON.stringify(rowsOf(d)) === JSON.stringify([[a.id, 'authenticated', a.email, 'authenticated']]), d);

  d = await run("select auth.jwt() ->> 'aal', auth.jwt() ->> 'team'", { ...identity(a), aal: 'aal2', extra_claims: '{"team":"alpha"}' });
  check('aal2 and extra claims are in auth.jwt()', JSON.stringify(rowsOf(d)) === JSON.stringify([['aal2', 'alpha']]), d);
  for (const extra of ['{"sub":"' + b.id + '"}', '{"role":"service_role"}', '{"aud":"other"}', '{"aal":"aal1"}', '[1]', '{bad}']) {
    d = await run('select 1', { ...identity(a), extra_claims: extra });
    check(`extra claims refused: ${extra}`, d.status === 400 && d.data.error === 'bad_request', d);
    d = await rows({ role: 'authenticated', user: a.id, extra_claims: extra });
    check(`table editor refuses extra claims: ${extra}`, d.status === 400 && d.data.error === 'bad_request', d);
  }
  d = await run('select 1', { ...identity(a), aal: 'aal3' });
  check('unknown assurance level refused', d.status === 400 && d.data.error === 'bad_request', d);

  const after = async (label) => {
    const out = await run('select current_user, coalesce(auth.uid()::text, \'\')', identity(a));
    check(`clean identity after ${label}`, JSON.stringify(rowsOf(out)) === JSON.stringify([['authenticated', a.id]]), out);
  };
  d = await run('select 1/0', identity(a));
  check('error fails', !!d.data.failed, d);
  await after('an error');

  const slow = run('select pg_sleep(30)', { ...identity(a), run_id: 'asuser-test-cancel' });
  await pause(600);
  d = await call('/api/sql/cancel', { run_id: 'asuser-test-cancel' });
  const cancelled = await slow;
  check('cancelled query stops', d.data.cancelled === 1 && !!cancelled.data.failed, [d, cancelled]);
  await after('a cancelled query');

  d = await run("set statement_timeout = '50ms'; select pg_sleep(3)", identity(a));
  check('timeout fails', !!d.data.failed, d);
  await after('a timeout');

  const escapes = [
    'commit; select current_user',
    'rollback; select current_user',
    'reset role; select current_user',
    'set role service_role; select current_user',
    "select set_config('role', 'service_role', false); select current_user",
  ];
  for (const q of escapes) {
    d = await run(q, identity(a));
    check(`escape refused or kept: ${q.slice(0, 60)}`, !!d.data.failed ||
      (Array.isArray(rowsOf(d)) && rowsOf(d).every((r) => r.every((v) => v !== 'service_role' && v !== 'postgres'))), d);
    await after(`escape ${q.slice(0, 24)}`);
  }
  d = await run(`select set_config('request.jwt.claims', '{"sub":"${b.id}","role":"authenticated"}', true); select auth.uid()::text`, identity(a));
  check('set_config on claims does not carry to the next statement', rowsOf(d)?.[0]?.[0] === a.id, d);
  d = await run(`select set_config('request.jwt.claim.sub', '${b.id}', true), set_config('request.jwt.claim.role', 'service_role', true); select auth.uid()::text, auth.role()`, identity(a));
  check('nor do the older one-claim settings', JSON.stringify(rowsOf(d)) === JSON.stringify([[a.id, 'authenticated']]), d);
  d = await run('select current_user from pg_stat_activity where pid = pg_backend_pid()', identity(a));
  check('no session role remains', JSON.stringify(rowsOf(d)) === JSON.stringify([['authenticated']]), d);

  const ghost = '00000000-0000-4000-8000-000000000001';
  d = await run('select 1', { role: 'authenticated', user_id: ghost });
  check('unknown user refused', d.status === 400 && d.data.error === 'unknown_user', d);
  d = await rows({ role: 'authenticated', user: ghost });
  check('table editor refuses unknown user', d.status === 400 && d.data.error === 'unknown_user', d);
  d = await run('select 1', { role: 'authenticated', user_id: c.id });
  check('deleted user refused', d.status === 400 && d.data.error === 'unknown_user', d);
  d = await rows({ role: 'authenticated', user: c.id });
  check('table editor refuses deleted user', d.status === 400 && d.data.error === 'unknown_user', d);

  const tasks = [];
  for (let i = 0; i < 200; i++) {
    const which = i % 4;
    const expect = which === 0 ? ['authenticated', a.id, '1'] : which === 1 ? ['authenticated', b.id, '1']
      : which === 2 ? ['authenticated', a.id, '1'] : ['postgres', '', '2'];
    const ask = which === 3
      ? { sql: `select current_user, coalesce(auth.uid()::text, ''), (select count(*) from public.${T})` }
      : { sql: `select current_user, coalesce(auth.uid()::text, ''), (select count(*) from public.${T})`, ...identity(which === 1 ? b : a) };
    tasks.push(run(ask.sql, { role: ask.role, user_id: ask.user_id }).then((out) => {
      const got = rowsOf(out);
      return JSON.stringify(got) === JSON.stringify([expect]) && !out.data.failed;
    }));
  }
  const results = await Promise.all(tasks);
  check('200 mixed concurrent runs have no mix-up', results.every(Boolean), `${results.filter(Boolean).length}/200`);
  await after('200 mixed runs');

  console.log(`${ok}/${all} (${db}, ${base})`);
  process.exit(ok === all ? 0 : 1);
} finally {
  clean();
}
