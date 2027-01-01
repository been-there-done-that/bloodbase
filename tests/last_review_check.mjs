// Security review follow-up: dashboard throttling, tokens, CSV, idle sessions.
// Usage: node tests/last_review_check.mjs <with-header-url> <no-header-url> [db] [db2]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const [withHeader, noHeader, db1, db2] = process.argv.slice(2);
const sql = (db, q) => { try { return execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-Atc', q], { encoding: 'utf8', stdio: 'pipe' }).trim(); } catch (e) { return String(e.stderr); } };
let ok = 0, all = 0;
const check = (name, pass, got = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof got === 'string' ? got.slice(0, 350) : JSON.stringify(got).slice(0, 350)); };
const login = (base, body, headers = {}) => fetch(base + '/api/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-bloodbase': '1', ...headers },
  body: JSON.stringify(body)
});
const good = { username: 'owner', password: 'correct-horse-battery' };
const guess = (base, i, headers = {}) => login(base, { username: 'owner', password: 'wrong' + i }, headers).then(async (r) => r.status === 401 || r.status === 429 ? r.status : `${r.status}:${(await r.text()).slice(0, 100)}`);
const cookieOf = (r) => (r.headers.getSetCookie?.() ?? [r.headers.get('set-cookie') ?? '']).map((c) => c.split(';')[0]);

if (withHeader) {
  sql(db1, 'delete from bloodbase.dashboard_state');
  let r = await login(withHeader, good, { 'x-forwarded-for': '198.51.100.1' });
  check('H1: sign in with RATE_LIMIT_HEADER', r.status === 200, r.status);
  const cookies = cookieOf(r);
  check('H2: signed device cookie is HttpOnly SameSite=Strict for 90 days',
    cookies.some((c) => c.startsWith('bb_attempt=') && /HttpOnly; SameSite=Strict; Path=\/; Max-Age=7776000/.test((r.headers.getSetCookie?.() ?? []).find((h) => h.startsWith('bb_attempt=')) ?? '')), cookies);
  const dev = cookies.find((c) => c.startsWith('bb_attempt=')) ?? '';
  check('H3: device cookie never signs anybody in', (await fetch(withHeader + '/api/schemas', { headers: { cookie: dev } })).status === 401);
  const many = await Promise.all(Array.from({ length: 30 }, (_, i) => guess(withHeader, i, { 'x-forwarded-for': `10.20.0.${i}` })));
  check('H4: 30 guesses from 30 addresses are each looked at', many.every((s) => s === 401), many);
  check('H5: owner still signs in after 30 distinct-address guesses',
    (await login(withHeader, good, { 'x-forwarded-for': '198.51.100.2' })).status === 200);
  const one = [];
  for (let i = 0; i < 11; i++) one.push(await guess(withHeader, i, { 'x-forwarded-for': '10.20.0.99' }));
  check('H6: one address gets 10 tries a minute', one.filter((s) => s === 401).length === 10 && one[10] === 429, one);
  check('H7: owner from another address still signs in',
    (await login(withHeader, good, { 'x-forwarded-for': '198.51.100.3' })).status === 200);
  const spoof = [];
  for (let i = 0; i < 10; i++) spoof.push(await guess(withHeader, i, { 'x-forwarded-for': `1.2.3.4, 203.0.113.77` }));
  check('H8: last proxy entry gets 10 tries', spoof.every((s) => s === 401), spoof);
  check('H9: spoofed prefix does not reset the last entry', (await guess(withHeader, 99, { 'x-forwarded-for': '203.0.113.77' })) === 429);
  sql(db1, 'delete from bloodbase.dashboard_state');
  const flood = await Promise.all(Array.from({ length: 305 }, (_, i) => guess(withHeader, i, { 'x-forwarded-for': `10.30.${Math.floor(i / 250)}.${i % 250}` })));
  check('H10: 300 total against many addresses', flood.filter((s) => s === 401).length === 300 && flood.filter((s) => s === 429).length === 5,
    `${flood.filter((s) => s === 401).length}/${flood.filter((s) => s === 429).length}`);
}

if (withHeader) {
  sql(db1, 'delete from bloodbase.dashboard_state');
  const sessions = [];
  for (let i = 0; i < 3; i++) {
    const r = await login(withHeader, good, { 'x-forwarded-for': `198.51.100.${10 + i}` });
    sessions.push(cookieOf(r).find((c) => c.startsWith('bb_session=')) ?? '');
  }
  check('S1: three independent sessions', (await Promise.all(sessions.map((c) => fetch(withHeader + '/api/session', { headers: { cookie: c } }).then((r) => r.status)))).every((s) => s === 200));
  const allOut = await fetch(withHeader + '/api/logout-everywhere', {
    method: 'POST', headers: { cookie: sessions[0], 'x-bloodbase': '1' }
  });
  const afterAll = await Promise.all(sessions.map((c) => fetch(withHeader + '/api/session', { headers: { cookie: c } }).then((r) => r.json())));
  check('S2: sign out everywhere ends all sessions of this owner',
    allOut.status === 200 && afterAll.every((j) => j.signed_in === false)
    && (await fetch(withHeader + '/api/schemas', { headers: { cookie: sessions[0] } })).status === 401);
  check('S3: sign out everywhere needs a session and CSRF header',
    (await fetch(withHeader + '/api/logout-everywhere', { method: 'POST', headers: { 'x-bloodbase': '1' } })).status === 401
    && (await fetch(withHeader + '/api/logout-everywhere', { method: 'POST' })).status === 403);
  // A request under way while every session is ended must not save its session again.
  let revived = 0;
  for (let i = 0; i < 12; i++) {
    const c = cookieOf(await login(withHeader, good, { 'x-forwarded-for': `198.51.101.${i}` })).find((x) => x.startsWith('bb_session=')) ?? '';
    sql(db1, `update bloodbase.dashboard_state set value = '{"u":"owner","at":${Math.floor(Date.now() / 1000) - 600}}' where key like 's:%'`);
    const see = () => fetch(withHeader + '/api/session', { headers: { cookie: c } }).then((x) => x.text());
    const before = Array.from({ length: 12 }, see);
    const out = fetch(withHeader + '/api/logout-everywhere', { method: 'POST', headers: { cookie: c, 'x-bloodbase': '1' } });
    await Promise.all([...before, out, ...Array.from({ length: 12 }, see)]);
    if (sql(db1, "select count(*) from bloodbase.dashboard_state where key like 's:%'") !== '0') revived++;
    sql(db1, "delete from bloodbase.dashboard_state where key like 's:%'");
  }
  check('S6: a request under way does not bring an ended session back', revived === 0, `${revived} of 12 came back`);
  const tok = cookieOf(await login(withHeader, good, { 'x-forwarded-for': '198.51.100.20' })).find((c) => c.startsWith('bb_session=')) ?? '';
  const hex = tok.slice('bb_session='.length);
  const key = 's:' + createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
  const now = Math.floor(Date.now() / 1000);
  sql(db1, `update bloodbase.dashboard_state set value = '{"u":"owner","at":${now - 7201}}' where key = '${key}'`);
  const idleAnswer = await (await fetch(withHeader + '/api/session', { headers: { cookie: tok } })).json();
  check('S4: a session idle for over DASHBOARD_IDLE_MINUTES ends and is removed',
    idleAnswer.signed_in === false && sql(db1, `select count(*) from bloodbase.dashboard_state where key = '${key}'`) === '0');
  const tok2 = cookieOf(await login(withHeader, good, { 'x-forwarded-for': '198.51.100.21' })).find((c) => c.startsWith('bb_session=')) ?? '';
  const key2 = 's:' + createHash('sha256').update(Buffer.from(tok2.slice('bb_session='.length), 'hex')).digest('hex');
  sql(db1, `update bloodbase.dashboard_state set expires_at = ${now - 1} where key = '${key2}'`);
  check('S5: the 12 hour total limit still ends a session',
    (await (await fetch(withHeader + '/api/session', { headers: { cookie: tok2 } })).json()).signed_in === false);
}

if (noHeader) {
  sql(db2, 'delete from bloodbase.dashboard_state');
  const many = await Promise.all(Array.from({ length: 31 }, (_, i) => guess(noHeader, i)));
  check('N1: without header, 30 tries a minute for everyone', many.filter((s) => s === 401).length === 30 && many.filter((s) => s === 429).length === 1,
    JSON.stringify(many.reduce((m, s) => { m[s] = (m[s] || 0) + 1; return m; }, {})));
  sql(db2, 'delete from bloodbase.dashboard_state');
  const first = await login(noHeader, good);
  const dev = cookieOf(first).find((c) => c.startsWith('bb_attempt=')) ?? '';
  check('N2: sign-in sets a device cookie', dev.length > 40, dev);
  const stranger = await Promise.all(Array.from({ length: 30 }, (_, i) => guess(noHeader, i, { 'x-forwarded-for': `10.99.0.${i}` })));
  check('N3: stranger fills the unrecognised 30', stranger.every((s) => s === 401), stranger);
  check('N4: owner with device cookie still signs in', (await login(noHeader, good, { cookie: dev })).status === 200);
  const mine = [];
  for (let i = 0; i < 11; i++) mine.push(await guess(noHeader, i, { cookie: dev }));
  check('N5: a known browser gets 10 tries a minute', mine.filter((s) => s === 401).length === 10 && mine[10] === 429, mine);
  check('N6: forged device cookie is ignored',
    (await guess(noHeader, 200, { cookie: 'bb_attempt=' + 'a'.repeat(32) + '.' + 'b'.repeat(64) })) === 429);
  sql(db2, 'delete from bloodbase.dashboard_state');
  const tok = cookieOf(await login(noHeader, good)).find((c) => c.startsWith('bb_session=')) ?? '';
  const key = 's:' + createHash('sha256').update(Buffer.from(tok.slice('bb_session='.length), 'hex')).digest('hex');
  const now = Math.floor(Date.now() / 1000);
  sql(db2, `update bloodbase.dashboard_state set value = '{"u":"owner","at":${now - 100000}}' where key = '${key}'`);
  check('N7: DASHBOARD_IDLE_MINUTES=0 turns the idle limit off',
    (await (await fetch(noHeader + '/api/session', { headers: { cookie: tok } })).json()).signed_in === true);
}
console.log(`last review: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
