// Checks for studio round items against a running server (spec_b).
import { execFileSync } from 'node:child_process';
const base = process.argv[2] || 'http://127.0.0.1:8144';
const db = process.argv[3] || 'spec_b';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-Atc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, detail); };

sql(`create schema if not exists studio_check`);
sql(`drop view if exists studio_check.v_ties`);
sql(`drop table if exists studio_check.big_cell; create table studio_check.big_cell (id integer primary key, body text); insert into studio_check.big_cell values (1, repeat('x', 50000)), (2, 'short'), (3, null)`);
sql(`drop table if exists studio_check.ties; create table studio_check.ties (grp integer, k text, val integer); insert into studio_check.ties select (i % 7), 'k' || i, i from generate_series(1, 5000) i`);
sql(`drop table if exists studio_check.comp; create table studio_check.comp (a text, b integer, grp integer, primary key (a, b)); insert into studio_check.comp select case when i % 13 = 0 then '' else 'k' || (i % 40) end, i, case when i % 11 = 0 then null else i % 5 end from generate_series(1, 5000) i`);
sql(`drop view if exists studio_check.v_ties; create view studio_check.v_ties as select grp, k, val from studio_check.ties`);

const good = { username: 'owner', password: 'correct-horse-battery' };
sql('delete from bloodbase.dashboard_state');
let r = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify(good) });
const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
const get = (path, extra = {}) => fetch(base + path, { headers: { cookie, ...extra } });

// Item 2: cell truncation + full-cell endpoint
let page = await (await get('/api/table?schema=studio_check&table=big_cell&limit=10')).json();
const big = page.rows?.find((row) => String(row[0]) === '1');
check('item2: large cell truncated in page', big?.[1]?.truncated === true && big[1].t?.length === 10000, JSON.stringify({ pageHead: JSON.stringify(page).slice(0, 300), type: typeof big?.[1], len: big?.[1]?.length, truncated: big?.[1]?.truncated }));
const curPage = await (await get('/api/table?schema=studio_check&table=big_cell&limit=1')).json();
r = await get('/api/cell?schema=studio_check&table=big_cell&col=body&sort=id&dir=asc&after=' + encodeURIComponent(curPage.cursor));
check('item2: full cell endpoint returns 50000 chars', r.status === 200 && (await r.json()).value?.length === 50000, `status ${r.status}`);

// Item 3: paging through ties, composite keys, no PK, views, bad cursor
async function walk(table, opts = {}) {
  const seen = new Set();
  let after = '', offset = 0, pages = 0;
  while (pages < 1200) {
    const q = new URLSearchParams({ schema: 'studio_check', table, limit: '7', dir: opts.dir || 'asc', sort: opts.sort || '' });
    if (after) q.set('after', after);
    if (offset) q.set('offset', String(offset));
    const resp = await get('/api/table?' + q);
    if (resp.status !== 200) return { error: resp.status, pages, seen: seen.size };
    const d = await resp.json();
    for (const row of d.rows || []) seen.add(JSON.stringify(row));
    pages++;
    if (!d.has_more || (d.rows || []).length === 0) break;
    if (d.mode === 'keyset') after = d.cursor;
    else offset = d.next_offset ?? offset + d.rows.length;
  }
  return { seen: seen.size, pages };
}
for (const dir of ['asc', 'desc']) {
  const w = await walk('ties', { sort: 'grp', dir });
  check(`item3: ties ${dir} 5000 distinct`, w.seen === 5000, JSON.stringify(w));
  const c = await walk('comp', { sort: 'grp', dir });
  check(`item3: composite PK ${dir} 5000 distinct`, c.seen === 5000, JSON.stringify(c));
}
const vpage = await (await get('/api/table?schema=studio_check&table=v_ties&limit=7')).json();
check('item3: view reports unstable order', vpage.stable_order === false, JSON.stringify({ stable_order: vpage.stable_order, mode: vpage.mode }));
r = await get('/api/table?schema=studio_check&table=ties&after=not-a-cursor');
check('item3: malformed cursor is 400', r.status === 400, String(r.status));

// Item 9: Host header own origin only localhost/127.0.0.1
const hostOut = execFileSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '-X', 'POST', base + '/api/login', '-H', 'Host: evil.example', '-H', 'Origin: http://evil.example', '-H', 'Content-Type: application/json', '-H', 'X-Bloodbase: 1', '-d', JSON.stringify(good)], { encoding: 'utf8' });
check('item9: Host evil.example with matching Origin refused', hostOut === '403', hostOut);

// Item 12: retry_s in JSON body
sql('delete from bloodbase.dashboard_state');
for (let i = 0; i < 31; i++) await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'bad' + i }) });
r = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify(good) });
const throttled = await r.json();
check('item12: 429 body has retry_s', r.status === 429 && Number.isFinite(throttled.retry_s) && throttled.retry_s > 0, JSON.stringify(throttled));
sql('delete from bloodbase.dashboard_state');

console.log(`HTTP checks: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
