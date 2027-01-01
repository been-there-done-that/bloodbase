// HTTP checks of Realtime, Edge Functions, Advisors, Settings and Integrations.
// Usage: node tests/studio_screens.mjs [url] [database]
// Creates and removes only public objects and a policy whose names begin with zz_screens.
import { execFileSync } from 'node:child_process';
const base = process.argv[2] || 'http://127.0.0.1:8144';
const db = process.argv[3] || 'zz_screens_b';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-qAtc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 800)); };

const clean = () => {
  sql(`drop table if exists public.zz_screens_open, public.zz_screens_policy, public.zz_screens_multi,
    public.zz_screens_child, public.zz_screens_child_idx, public.zz_screens_parent,
    public.zz_screens_unused, public.zz_screens_dup cascade;
    drop view if exists public.zz_screens_view;
    drop function if exists public.zz_screens_fn(int);
    drop function if exists public.zz_screens_fixed(int);
    drop policy if exists zz_screens_rt on realtime.messages;`);
};
clean();
try {
  sql(`create table public.zz_screens_open (id int);
    create table public.zz_screens_policy (id int);
    alter table public.zz_screens_policy enable row level security;
    create policy zz_screens_off on public.zz_screens_policy for select using (true);
    alter table public.zz_screens_policy disable row level security;
    create table public.zz_screens_multi (id int);
    alter table public.zz_screens_multi enable row level security;
    create policy zz_screens_m1 on public.zz_screens_multi for select to public using (true);
    create policy zz_screens_m2 on public.zz_screens_multi for select to public using (id > 0);
    create view public.zz_screens_view as select id from public.zz_screens_open;
    create function public.zz_screens_fn(x int) returns int language sql as $$ select x + 1 $$;
    create function public.zz_screens_fixed(x int) returns int language sql set search_path = public as $$ select x + 1 $$;
    create table public.zz_screens_parent (id int primary key);
    create table public.zz_screens_child (id int primary key, parent_id int references public.zz_screens_parent(id));
    create table public.zz_screens_child_idx (id int primary key, parent_id int references public.zz_screens_parent(id));
    create index zz_screens_child_idx_ix on public.zz_screens_child_idx(parent_id);
    create table public.zz_screens_unused (id int, v text);
    insert into public.zz_screens_unused values (1, 'one');
    create index zz_screens_unused_v on public.zz_screens_unused(v);
    create table public.zz_screens_dup (id int, a int, b int);
    create index zz_screens_dup_a1 on public.zz_screens_dup(a);
    create index zz_screens_dup_a2 on public.zz_screens_dup(a);
    analyze public.zz_screens_unused; select count(*) from public.zz_screens_unused;`);

  let r = await fetch(base + '/api/settings/api-keys');
  check('no session, no settings', r.status === 401, String(r.status));
  r = await fetch(base + '/api/realtime/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"role":"anon"}' });
  check('token without the header is refused', r.status === 403, String(r.status));
  r = await fetch(base + '/api/realtime/token', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: '{"role":"anon"}' });
  check('no session, no token', r.status === 401, String(r.status));

  const login = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' },
    body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' })
  });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  check('sign in', login.status === 200, String(login.status));
  async function call(path, body, headers = {}) {
    const opts = body === undefined
      ? { headers: { cookie, ...headers } }
      : { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-bloodbase': '1', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) };
    const res = await fetch(base + path, opts);
    const text = await res.text();
    let data = text; try { data = JSON.parse(text); } catch (_) { /* not JSON */ }
    return { status: res.status, data, text, headers: res.headers };
  }
  const decode = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());

  // ---- realtime tokens ----------------------------------------------------
  let res = await call('/api/realtime/token', { role: 'anon' }, { 'x-bloodbase': '' });
  check('token change needs X-Bloodbase', res.status === 403, res.status);
  res = await call('/api/realtime/token', { role: 'root' });
  check('token asks only for a known role', res.status === 400 && res.data.error === 'bad_request', res.data);
  res = await call('/api/realtime/token', { role: 'authenticated', user_id: 'not-a-uuid' });
  check('authenticated token needs a user id', res.status === 400, res.data);
  res = await call('/api/realtime/token', { role: 'anon' });
  let claims = res.data.token ? decode(res.data.token) : {};
  check('anon token is short-lived and has no user', res.status === 200 && res.data.role === 'anon' && res.data.expires_in <= 300
    && claims.role === 'anon' && claims.exp - claims.iat <= 300 && !claims.sub && !res.text.includes('secret'), res.data);
  res = await call('/api/realtime/token', { role: 'postgres' });
  const pgBad = res.status === 400 && res.data.error === 'bad_request';
  res = await call('/api/realtime/token', { role: 'service_role' });
  check('postgres token refused; service_role allowed', pgBad && res.status === 200 && decode(res.data.token).role === 'service_role', res.data);
  const uid = '11111111-2222-3333-4444-555555555555';
  res = await call('/api/realtime/token', { role: 'authenticated', user_id: uid });
  claims = decode(res.data.token);
  check('authenticated token carries the chosen user', res.status === 200 && claims.role === 'authenticated' && claims.sub === uid && claims.exp - claims.iat <= 300, claims);
  res = await call('/api/functions/token', { role: 'authenticated', user_id: uid });
  check('functions token uses the same rule', res.status === 200 && decode(res.data.token).sub === uid, res.data);
  res = await call('/api/functions/token', { role: 'postgres' });
  const refusedPostgres = res.status === 400;
  res = await call('/api/functions/token', { role: 'postgres' }, { 'x-bloodbase': '' });
  check('functions token refuses postgres; change needs X-Bloodbase', refusedPostgres && res.status === 403, res.status);

  // ---- functions list and secrets ----------------------------------------
  res = await call('/api/functions/list');
  check('functions list shape', res.status === 200 && typeof res.data.dir_set === 'boolean' && Array.isArray(res.data.functions)
    && res.data.runtime && typeof res.data.runtime.configured === 'boolean' && typeof res.data.runtime.answers === 'boolean', res.data);
  if (res.data.dir_set) {
    check('functions folder lists hello', res.data.functions.some((f) => f.name === 'hello'), res.data.functions);
  }
  res = await call('/api/functions/secrets');
  check('secrets returns names only', res.status === 200 && Array.isArray(res.data.names) && res.data.names.length > 0 && Array.isArray(res.data.reserved)
    && res.data.names.every((n) => typeof n === 'string' && /^[A-Za-z0-9_-]+$/.test(n))
    && res.data.reserved.includes('SUPABASE_URL')
    && !res.text.includes('zz_secret_value_should_never_appear'), res.data);

  // ---- advisors ----------------------------------------------------------
  await new Promise((r) => setTimeout(r, 400));
  let sec = await call('/api/advisors/security');
  let secText = sec.data.lints || [];
  const has = (list, name, part) => list.some((l) => l.name === name && (!part || `${l.detail} ${l.entity}`.includes(part)));
  check('security advisor lists checks', sec.status === 200 && sec.data.type === 'security' && Array.isArray(secText), sec.data);
  check('rls disabled in exposed schema', has(secText, 'rls_disabled_in_public', 'zz_screens_open'), secText.filter((l) => l.name === 'rls_disabled_in_public'));
  check('policy with rls disabled', has(secText, 'policy_exists_rls_disabled', 'zz_screens_policy'), secText.filter((l) => l.name === 'policy_exists_rls_disabled'));
  check('security definer view', has(secText, 'security_definer_view', 'zz_screens_view'), secText.filter((l) => l.name === 'security_definer_view'));
  check('mutable search_path function', has(secText, 'function_search_path_mutable', 'zz_screens_fn'), secText.filter((l) => l.name === 'function_search_path_mutable'));
  check('fixed search_path function is skipped', !secText.some((l) => l.name === 'function_search_path_mutable' && `${l.detail} ${l.entity}`.includes('zz_screens_fixed')), secText.filter((l) => l.name === 'function_search_path_mutable'));
  check('multiple permissive policies', has(secText, 'multiple_permissive_policies', 'zz_screens_multi'), secText.filter((l) => l.name === 'multiple_permissive_policies'));
  const sample = secText.find((l) => l.name === 'rls_disabled_in_public' && l.target === 'zz_screens_open');
  check('finding has object link fields', sample && sample.level === 'ERROR' && sample.schema === 'public' && sample.kind === 'table' && sample.title && sample.remediation.includes('zz_screens_open'), sample);
  const perf = await call('/api/advisors/performance');
  const perfText = perf.data.lints || [];
  check('performance advisor lists checks', perf.status === 200 && perf.data.type === 'performance' && Array.isArray(perfText), perf.data);
  check('unindexed foreign key', has(perfText, 'unindexed_foreign_keys', 'zz_screens_child.zz_screens_child_parent_id_fkey'), perfText.filter((l) => l.name === 'unindexed_foreign_keys'));
  check('indexed foreign key is not flagged', !perfText.some((l) => l.name === 'unindexed_foreign_keys' && `${l.detail} ${l.entity}`.includes('zz_screens_child_idx')), perfText.filter((l) => l.name === 'unindexed_foreign_keys'));
  check('unused index', has(perfText, 'unused_index', 'zz_screens_unused_v'), perfText.filter((l) => l.name === 'unused_index'));
  check('duplicate indexes', has(perfText, 'duplicate_index', 'zz_screens_dup'), perfText.filter((l) => l.name === 'duplicate_index'));

  // ---- realtime messages policies ---------------------------------------
  res = await call('/api/policies/list?schema=realtime');
  check('realtime policy list includes messages', res.status === 200 && res.data.tables.some((t) => t.name === 'messages'), res.data.tables?.map((t) => t.name));
  res = await call('/api/policies/save', { schema: 'realtime', table: 'messages', name: 'zz_screens_rt', command: 'select', roles: ['public'], using_expr: 'true' });
  check('policy can be created on realtime.messages', res.status === 200 && res.data.sql?.includes('realtime'), res.data);
  res = await call('/api/policies/drop', { schema: 'realtime', table: 'messages', name: 'zz_screens_rt' });
  check('realtime policy dropped', res.status === 200, res.data);

  // ---- settings ----------------------------------------------------------
  res = await call('/api/settings/general');
  check('general settings', res.status === 200 && res.data.database === db && typeof res.data.public_url === 'string'
    && res.data.exposed_schemas.includes('public') && (res.data.max_rows === null || typeof res.data.max_rows === 'number'), res.data);
  res = await call('/api/settings/api-keys');
  check('api keys show publishable and mask secrets', res.status === 200 && typeof res.data.publishable_key === 'string'
    && res.data.secrets.length === 2 && res.data.secrets.every((s) => typeof s.configured === 'boolean' && !String(s.masked).includes('sb_secret'))
    && !res.text.includes('sb_secret_zz_screens_key') && !res.text.includes('zz_service_role_key_value'), res.data);
  const configured = res.data.secrets.find((s) => s.id === 'secret_key');
  let reveal = await call('/api/settings/api-keys/reveal', { id: 'secret_key' }, { 'x-bloodbase': '' });
  check('reveal needs X-Bloodbase', reveal.status === 403, reveal.status);
  reveal = await call('/api/settings/api-keys/reveal', { id: 'jwt_secret' });
  check('only secret key ids can be revealed', reveal.status === 400, reveal.data);
  reveal = await call('/api/settings/api-keys/reveal', { id: 'secret_key' });
  if (configured.configured) {
    check('reveal returns the secret with no-store', reveal.status === 200 && typeof reveal.data.value === 'string' && reveal.data.value.length > 0
      && /no-store/i.test(reveal.headers.get('cache-control') || ''), { status: reveal.status, headers: reveal.headers.get('cache-control'), value: reveal.data.value ? '[set]' : '[empty]' });
  } else {
    check('configured secret reveals the value', reveal.status === 400 && reveal.data.error === 'not_configured', reveal.data);
  }
  res = await call('/api/settings/jwt');
  check('jwt metadata never includes the secret', res.status === 200 && res.data.algorithm === 'HS256' && typeof res.data.expiry_seconds === 'number'
    && res.data.configured === true && !res.text.includes('reallyreallyreallyreallyverysafe'), res.data);
  res = await call('/api/settings/log-drains');
  check('log drains says it is not available', res.status === 200 && res.data.available === false && /not available/i.test(res.data.message), res.data);

  // ---- integrations ------------------------------------------------------
  res = await call('/api/integrations');
  check('integrations list', res.status === 200 && res.data.data_api.installed === true && res.data.data_api.exposed_schemas.includes('public')
    && (res.data.data_api.max_rows === null || typeof res.data.data_api.max_rows === 'number')
    && ['cron', 'queues', 'vault', 'webhooks', 'graphql'].every((k) => typeof res.data.features[k] === 'boolean')
    && Array.isArray(res.data.features.extensions), res.data);
  const general = (await call('/api/settings/general')).data;
  check('data api max rows matches configuration', res.data.data_api.max_rows === general.max_rows, { api: res.data.data_api.max_rows, general: general.max_rows });
} finally {
  clean();
}
console.log(`${ok}/${all} screen API checks passed`);
process.exit(ok === all ? 0 : 1);
