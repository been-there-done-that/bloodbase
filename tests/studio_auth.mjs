// The Authentication screens' HTTP API: node tests/studio_auth.mjs <url> <db>.
// Makes and removes only users whose email begins with zz_auth_.
import { execFileSync } from 'node:child_process';
const base = process.argv[2] || 'http://127.0.0.1:8148';
const db = process.argv[3] || 'zz_studio_d';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-Atc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 500)); };

const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) });
const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
check('sign in', login.status === 200, String(login.status));
async function call(method, path, body, extra = {}) {
  const headers = { cookie, 'x-bloodbase': '1', authorization: 'Dashboard', ...extra };
  for (const k of Object.keys(headers)) if (!headers[k]) delete headers[k];
  const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data = text;
  try { data = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: r.status, data, headers: r.headers };
}
const list = async (query = '') => (await call('GET', `/api/users/list?q=zz_auth_&${query}`)).data;
const clean = () => { try { sql("delete from auth.users where email like 'zz\\_auth\\_%'"); } catch (_) { /* no schema yet */ } };
clean();

// Without a session every address says 401.
for (const [method, path] of [['GET', '/api/users/list'], ['GET', '/api/users/factors?id=x'], ['POST', '/api/users/remove-factors'], ['GET', '/api/auth-config'],
  ['GET', '/api/auth/admin/users/aaaaaaaa-0000-4000-8000-000000000001'], ['POST', '/api/auth/admin/users'], ['DELETE', '/api/auth/admin/users/aaaaaaaa-0000-4000-8000-000000000001'], ['POST', '/api/auth/invite'], ['POST', '/api/auth/recover']]) {
  const r = await call(method, path, method === 'GET' ? undefined : {}, { cookie: '' });
  check(`401 ${method} ${path}`, r.status === 401, String(r.status));
}
let r = await call('POST', '/api/auth/admin/users', { email: 'zz_auth_x@example.com', password: 'secret123' }, { 'x-bloodbase': '' });
check('a change needs the header', r.status === 403, String(r.status));
r = await call('POST', '/api/auth/token?grant_type=password', {});
check('only the listed auth paths', r.status === 404, r.data);

await list(); // the first request makes the auth schema
r = await call('POST', '/api/auth/admin/users', { email: 'zz_auth_a@example.com', password: 'secret123', email_confirm: true, user_metadata: { display_name: '<img src=x onerror=alert(1)>' } });
const a = r.data.id;
check('create', r.status === 200 && a, r.data);
r = await call('POST', '/api/auth/admin/users', { email: 'zz_auth_weak@example.com', password: '123' });
check('the password rule of the auth service', r.status === 422 && r.data.error_code === 'weak_password', r.data);
r = await call('POST', '/api/auth/admin/users', { email: 'zz_auth_a@example.com', password: 'secret123' });
check('a second user with the same email', r.status === 422, r.data);
r = await call('POST', '/api/auth/invite', { email: 'zz_auth_b@example.com' });
check('invite', r.status === 200, r.data);

let found = await list('sort=email&dir=asc');
check('list and sort', found.total === 2 && found.users.map((u) => u.email).join() === 'zz_auth_a@example.com,zz_auth_b@example.com', found);
check('list has the display name and providers, no password', found.users[0].display_name.startsWith('<img') && found.users[0].providers.join() === 'email' && !JSON.stringify(found).includes('password'), found.users[0]);
check('filter confirmed', (await list('status=confirmed')).total === 1);
check('filter provider', (await list('provider=github')).total === 0 && (await list('provider=email')).total === 2);
check('paging', (await list('per=1&page=2&sort=email&dir=asc')).users[0]?.email === 'zz_auth_b@example.com');
check('search by id', (await call('GET', `/api/users/list?field=id&q=${a.slice(0, 13)}`)).data.users.some((u) => u.id === a));
check('search text is only text', (await call('GET', `/api/users/list?q=${encodeURIComponent("%' or 1=1 --_")}`)).data.total === 0);
r = await call('GET', `/api/users/list?sort=${encodeURIComponent('email; drop table auth.users')}&provider=${encodeURIComponent("x' or '1")}&page=999999999999999999999`);
check('odd sort, provider and page', r.status === 200 && r.data.total === 0, r.data);

r = await call('GET', `/api/auth/admin/users/${a}`);
check('one user, without secrets', r.status === 200 && r.data.identities.length === 1 && !JSON.stringify(r.data).match(/password|_token/), r.data);
sql(`insert into auth.mfa_factors(id, user_id, friendly_name, factor_type, status, created_at, updated_at) values (gen_random_uuid(), '${a}', 'zz phone', 'totp', 'verified', now(), now())`);
r = await call('GET', `/api/users/factors?id=${a}`);
check('factors', r.data.factors?.length === 1 && r.data.factors[0].name === 'zz phone' && r.data.sessions === 0, r.data);
r = await call('POST', '/api/users/remove-factors', { id: a });
check('remove factors', r.data.removed === 1 && sql(`select count(*) from auth.mfa_factors where user_id='${a}'`) === '0', r.data);
r = await call('POST', '/api/users/remove-factors', { id: "x' or '1'='1" });
check('factor id is checked', r.status === 400, r.data);
r = await call('PUT', `/api/auth/admin/users/${a}`, { ban_duration: '2h' });
check('ban', r.status === 200 && new Date(r.data.banned_until) > new Date() && (await list('status=banned')).total === 1, r.data);
r = await call('PUT', `/api/auth/admin/users/${a}`, { ban_duration: 'none' });
check('unban', r.status === 200 && !r.data.banned_until, r.data);
r = await call('POST', '/api/auth/recover', { email: 'zz_auth_a@example.com' });
check('recovery through the auth service', r.status === 200, r.data);
r = await call('GET', '/api/auth-config');
const secrets = [process.env.JWT_SECRET, 'correct-horse-battery'].filter(Boolean);
check('settings name variables and hide secrets', r.status === 200 && r.data.limits.some((x) => x.env === 'JWT_SECRET' && x.value === 'Set') && r.data.templates.length === 6 && !secrets.some((s) => JSON.stringify(r.data).includes(s)), r.data);
r = await call('DELETE', `/api/auth/admin/users/${a}`);
check('delete', r.status === 200 && (await list()).total === 1, r.data);

clean();
console.log(`${ok}/${all} auth checks passed`);
process.exit(ok === all ? 0 : 1);
