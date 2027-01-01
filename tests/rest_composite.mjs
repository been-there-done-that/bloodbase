// Functions whose rows are of a composite type, or of a table in a schema that is not served:
// the official PostgREST and Bloodbase must answer alike.
//   node tests/rest_composite.mjs <official url> <bloodbase url>
// Both databases (spec_a and spec_b of tools/stack.sh) get the same objects, removed at the end.
import { execFileSync } from 'node:child_process'
const [official, ours] = process.argv.slice(2).map(u => u.replace(/\/$/, ''))
const psql = (db, sql) => execFileSync('psql', ['-h', '127.0.0.1', '-p', process.env.PGPORT ?? '5455', '-U', 'supabase_admin', '-d', db, '-X', '-qAt', '-v', 'ON_ERROR_STOP=1'], { input: sql, env: { ...process.env, PGPASSWORD: 'spec' }, stdio: ['pipe', 'pipe', 'pipe'] })
const drop = `set client_min_messages = error; drop schema if exists zz_hidden cascade; drop type if exists test.zz_pair cascade; notify pgrst, 'reload schema';`
const make = `${drop}
create type test.zz_pair as (a int, "B c" text, at date, more jsonb);
create schema zz_hidden; create type zz_hidden.pair as (a int, b text); create table zz_hidden.things (id int primary key, gone int, name text);
alter table zz_hidden.things drop column gone; insert into zz_hidden.things values (1, 'one'), (2, null);
create function test.zz_many() returns setof test.zz_pair language sql stable as $$ values (1, 'x', date '2020-01-02', '{"k":1}'::jsonb), (2, null, null, '[2]'), (3, 'z"', null, null) $$;
create function test.zz_one(n int default 1) returns test.zz_pair language sql stable as $$ select (n, 'x', null, null)::test.zz_pair $$;
create function test.zz_null() returns test.zz_pair language sql stable as $$ select null::test.zz_pair $$;
create function test.zz_none() returns setof test.zz_pair language sql stable as $$ select (1, 'x', null, null)::test.zz_pair where false $$;
create function test.zz_hidden_type() returns setof zz_hidden.pair language sql stable as $$ values (1, 'x'), (2, 'y') $$;
create function test.zz_hidden_table() returns setof zz_hidden.things language sql stable security definer as $$ select * from zz_hidden.things order by id $$;
grant execute on all functions in schema test to public; notify pgrst, 'reload schema';`
const json = { 'content-type': 'application/json' }
const cases = []
for (const f of ['zz_many', 'zz_one', 'zz_null', 'zz_none', 'zz_hidden_type', 'zz_hidden_table']) {
  cases.push(['GET', `/rpc/${f}`], ['POST', `/rpc/${f}`, json, '{}'], ['GET', `/rpc/${f}`, { accept: 'application/vnd.pgrst.object+json' }], ['GET', `/rpc/${f}`, { accept: 'text/csv' }], ['GET', `/rpc/${f}?limit=1&offset=1`, { prefer: 'count=exact' }], ['HEAD', `/rpc/${f}`])
}
cases.push(['GET', '/rpc/zz_many?select=a'], ['GET', '/rpc/zz_many?select=x:a,"B c"'], ['GET', '/rpc/zz_many?a=gt.1&order=a.desc'], ['GET', '/rpc/zz_many?"B c"=is.null'], ['GET', '/rpc/zz_many?select=more->k'], ['GET', '/rpc/zz_many?select=nothing'], ['GET', '/rpc/zz_many?nothing=eq.1'],
  ['GET', '/rpc/zz_many?select=a::text'], ['GET', '/rpc/zz_one?n=7'], ['GET', '/rpc/zz_one?n=7&select=a'], ['POST', '/rpc/zz_one?select=a', json, '{"n":9}'], ['GET', '/rpc/zz_hidden_table?select=name&id=eq.1'], ['GET', '/rpc/zz_hidden_table?name=is.null'], ['GET', '/rpc/zz_hidden_type?or=(a.eq.2,b.eq.q)'])
async function ask(base, [method, path, headers = {}, body]) {
  const r = await fetch(base + path, { method, headers, body })
  const text = await r.text()
  let value = text
  try { value = JSON.stringify(JSON.parse(text)) } catch {}
  return [r.status, r.headers.get('content-type'), r.headers.get('content-range'), value].join(' | ')
}
// Known differences, none in the data: a CSV column name with a space is quoted here, an empty CSV
// keeps its heading, an offset behind a single result is refused, two messages name another relation.
const known = new Set(['/rpc/zz_many csv', '/rpc/zz_one csv', '/rpc/zz_null csv', '/rpc/zz_none csv', '/rpc/zz_one?limit=1&offset=1', '/rpc/zz_null?limit=1&offset=1', '/rpc/zz_many?select=nothing', '/rpc/zz_many?nothing=eq.1'])
let good = 0, expected = 0
try {
  for (const db of ['spec_a', 'spec_b']) psql(db, make)
  for (const base of [official, ours]) for (let i = 0; i < 60 && (await fetch(`${base}/rpc/zz_none`)).status === 404; i++) await new Promise(r => setTimeout(r, 250))
  for (const c of cases) {
    const [a, b] = await Promise.all([ask(official, c), ask(ours, c)])
    if (a === b) good++
    else if (known.has(c[1] + (c[2]?.accept === 'text/csv' ? ' csv' : ''))) expected++
    else console.log(`DIFFERENT ${c.slice(0, 3).map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')}\n  official ${a}\n  ours     ${b}`)
  }
} finally { for (const db of ['spec_a', 'spec_b']) psql(db, drop) }
console.log(`${good}/${cases.length} answers alike, ${expected} known differences`)
process.exit(good + expected === cases.length ? 0 : 1)
