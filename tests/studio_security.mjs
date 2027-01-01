// Attacks the dashboard's sign-in. Usage: node tests/studio_security.mjs http://127.0.0.1:8144 <database>
// The server must run with DASHBOARD_USERNAME=owner DASHBOARD_PASSWORD=correct-horse-battery.
import { execFileSync } from 'node:child_process';
const [base, db] = process.argv.slice(2);
const sql = (q) => { try { return execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-Atc', q], { encoding: 'utf8', stdio: 'pipe' }).trim(); } catch (e) { return String(e.stderr); } };
let ok = 0, all = 0;
const check = (name, pass, got) => { all++; if (pass) ok++; else console.log('FAIL', name, got ?? ''); };
const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-bloodbase': '1', ...headers } });
const good = { username: 'owner', password: 'correct-horse-battery' };
const get = (path, cookie) => fetch(base + path, { headers: cookie ? { cookie } : {} });

sql('delete from bloodbase.dashboard_state');
let r = await post('/api/login', good);
check('right password signs in', r.status === 200, r.status);
const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
check('session opens the API', (await get('/api/schemas', cookie)).status === 200);
check('no session, no API', (await get('/api/schemas')).status === 401);
check('made-up session', (await get('/api/schemas', 'bb_session=' + 'a'.repeat(64))).status === 401);
check('one session row, and the token itself is not in it', sql(`select count(*) filter (where key like 's:%') || '/' || count(*) filter (where key like '%${cookie.slice(11)}%') from bloodbase.dashboard_state`) === '1/0');
for (const role of ['anon', 'authenticated', 'service_role', 'authenticator']) {
  const out = sql(`set role ${role}; insert into bloodbase.dashboard_state values ('s:x','owner',9999999999)`);
  check(`${role} cannot write a session`, /permission denied/.test(out), out);
}
check('foreign origin refused', (await post('/api/login', good, { origin: 'https://evil.example' })).status === 403);
check('missing header refused', (await fetch(base + '/api/login', { method: 'POST', body: JSON.stringify(good) })).status === 403);
r = await post('/api/logout', {}, { cookie });
check('session ends', r.status === 200 && (await get('/api/schemas', cookie)).status === 401);
const many = await Promise.all(Array.from({ length: 80 }, (_, i) => post('/api/login', { username: 'owner', password: 'guess' + i }, { 'x-forwarded-for': `10.0.0.${i}` }).then((x) => x.status)));
const tried = many.filter((s) => s === 401).length;
check('80 parallel guesses with made-up addresses: 30 looked at', tried === 30 && many.filter((s) => s === 429).length === 50, JSON.stringify(many));
check('limit holds for the right password too', (await post('/api/login', good)).status === 429);
sql('delete from bloodbase.dashboard_state');
check('works again after the window', (await post('/api/login', good)).status === 200);
console.log(`${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
