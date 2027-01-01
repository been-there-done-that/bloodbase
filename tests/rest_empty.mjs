// A new project has no table yet: REST must answer as the official server does, and see the first table.
// Server: sh tools/dev.sh 8140 POSTGRES_DB=<own db> BLOODBASE_SETUP=true PGRST_DB_PRE_REQUEST= PGRST_DB_ANON_ROLE=anon PGRST_DB_SCHEMAS=public
// Run: node tests/rest_empty.mjs http://127.0.0.1:8140 <own db>
import { execFileSync } from 'node:child_process';
const [base, db] = process.argv.slice(2);
const sql = (q) => execFileSync('psql', ['-h', '127.0.0.1', '-p', '5455', '-U', 'postgres', '-d', db, '-tAc', q], { env: { ...process.env, PGPASSWORD: 'spec' }, encoding: 'utf8' });
let bad = 0; const check = (n, ok, d) => { console.log(`${ok ? 'ok' : 'FAIL'} ${n}${ok ? '' : ' ' + d}`); if (!ok) bad++; };
const get = async (p) => { const r = await fetch(base + p); return { s: r.status, b: await r.json().catch(() => null) }; };
let r = await get('/rest/v1/nothing'); check('unknown table in an empty schema: 404 PGRST205', r.s === 404 && r.b?.code === 'PGRST205', JSON.stringify(r));
r = await get('/rest/v1/'); check('API document of an empty schema', r.s === 200 || r.s === 401 || r.s === 403, JSON.stringify(r).slice(0, 200));
sql('create table public.zz_first(id int primary key); insert into public.zz_first values (1); grant select on public.zz_first to anon');
try {
  let seen = false; for (let i = 0; i < 40 && !seen; i++) { r = await get('/rest/v1/zz_first'); seen = r.s === 200 && r.b.length === 1; if (!seen) await new Promise((f) => setTimeout(f, 100)); }
  check('the first table is served without a restart', seen, JSON.stringify(r));
} finally { sql('drop table public.zz_first'); }
process.exit(bad ? 1 : 0);
