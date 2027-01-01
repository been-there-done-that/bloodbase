// Runs formatted and unformatted SQL through real PostgreSQL and compares the answers:
// node tests/studio_format_db.mjs <db>
// Makes and drops only public.zz_fmt* objects.
import { execFileSync } from 'node:child_process';
import { tryFormat } from '../studio/assets/sql-format.js';

const db = process.argv[2] || 'zz_ui2';
const psql = (q) => execFileSync('psql', ['-U', 'supabase_admin', '-h', '127.0.0.1', '-p', '5455', '-d', db,
  '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: 'spec' }, stdio: ['ignore', 'pipe', 'pipe'] });
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, String(detail).slice(0, 400)); };

const clean = () => {
  try {
    psql(`drop policy if exists zz_fmt_pol on public.zz_fmt;
      drop trigger if exists zz_fmt_t on public.zz_fmt;
      drop function if exists public.zz_fmt_fn(int);
      drop function if exists public.zz_fmt_trg();
      drop function if exists public.zz_fmt_named(int, int);
      drop table if exists public.zz_fmt;`);
  } catch (_) { /* nothing made yet */ }
};
clean();
psql(`create table public.zz_fmt (id int, data jsonb, note text);
  create function public.zz_fmt_named(a int, b int default 0) returns int language sql immutable as 'select $1 + $2';`);

const statements = [
  'select 1;', 'select 1+2;', 'select 1 + 2;', 'select 1-2;', 'select -1;',
  'select 1*2/3;', 'select 5%2;', 'select 2^3;', 'select 1=1;', 'select 1<>2;',
  'select 1!=2;', 'select 1<2;', 'select 1<=2;', 'select 1>2;', 'select 1>=2;',
  "select 1||'2';", "select 'a' ~ 'a';", "select 'a' ~* 'A';", "select 'a' !~ 'b';",
  "select 'a' !~* 'B';", 'select 1::text;', "select '1'::int;", 'select 1::numeric(10,2);',
  "select B'101'::int;", "select X'1F'::text;", "select N'abc';", "select U&'d\\0061t\\+000061';",
  'with U&"d\\0061" as (select 1 as x) select * from U&"d\\0061";', "select E'a\\tb';", "select e'a\\\\b';",
  "select '{\"x\":1}'::jsonb #>> '{x}';", "select '{\"x\":[1,2]}'::jsonb #> '{x,1}';",
  "select '{\"a\":1}'::jsonb -> 'a';", "select '{\"a\":1}'::jsonb ->> 'a';",
  "select '{\"a\":1}'::jsonb @> '{\"a\":1}'::jsonb;", "select '{\"a\":1}'::jsonb <@ '{\"a\":1,\"b\":2}'::jsonb;",
  "select '{\"a\":1}'::jsonb ? 'a';", "select '{\"a\":1}'::jsonb ?| array['a','b'];",
  "select '{\"a\":1}'::jsonb ?& array['a'];", 'select array[1,2] && array[2,3];',
  'select array[1,2] @> array[1];', 'select array[1] <@ array[1,2];',
  'select point(1,2) << point(2,3);', 'select point(2,3) >> point(1,2);',
  'select int4range(1,5) -|- int4range(5,10);',
  'select ||/ 9.0;',
  'select point(1,2) <-> point(4,6);', 'select int4range(1,5) <@ int4range(0,10);',
  'select int4range(1,5) @> int4range(2,3);', 'select (array[1,2,3,4,5])[1:3];',
  'select (array[1,2,3])[2:3]::text;', 'select zz_fmt_named(a => 1);',
  'select zz_fmt_named(a => 1, b => 2);', 'select /* c */ 1;',
  'select 1 -- a comment\n+ 2;', "select 'a'\n'b';", "select 'a' -- comment\n'b';",
  'select 1e2;', 'select .25;', 'select 1.;', 'select 1.5e-3;',
  'select (select 2)+1;', 'select (1,2) = (1,2);', 'select row(1,2)::text;',
  'select coalesce(null, 1), nullif(1, 1);', "select case when 1=1 then 'a' else 'b' end;",
  'select array[1,2] || array[3];', "select 'a'::text || B'1'::text;",
  'select current_setting(\'server_version_num\')::int > 0;',
  "select jsonb_build_object('k', 1) #>> '{k}';",
  "select to_jsonb('{\"a\":1}'::jsonb) @> '{\"a\":1}'::jsonb;",
  'select (1+2)*(3-4)/5;', 'select length(\'abc\') + char_length(\'xy\');',
  'select lower(\'ABC\') = \'abc\';', 'select substr(\'abcd\', 2, 2);',
  'select 1 between 0 and 2;', 'select 1 in (1,2,3);', 'select null is not null;',
  'select 1::int = 1::bigint;', 'select \'a\' = ANY(array[\'a\',\'b\']);'
];

for (const [i, src] of statements.entries()) {
  const r = tryFormat(src);
  if (!r.ok) { check(`statement ${i + 1} formats`, false, `${src}: ${r.reason}`); continue; }
  let before, after;
  try { before = psql(src); } catch (e) { check(`statement ${i + 1} original`, false, `${src}: ${e.stderr}`); continue; }
  try { after = psql(r.text); } catch (e) { check(`statement ${i + 1} formatted runs`, false, `${r.text}: ${e.stderr}`); continue; }
  check(`statement ${i + 1} same result: ${src}`, before === after, `before=${JSON.stringify(before)} after=${JSON.stringify(after)} fmt=${JSON.stringify(r.text)}`);
}

// A function body, a policy and a trigger keep their catalog deparsing after formatting.
const catalog = () => psql(`select pg_get_functiondef('public.zz_fmt_fn(int)'::regprocedure),
  (select pg_get_expr(polqual, polrelid) from pg_policy where polrelid = 'public.zz_fmt'::regclass and polname = 'zz_fmt_pol'),
  (select pg_get_triggerdef(oid) from pg_trigger where tgrelid = 'public.zz_fmt'::regclass and tgname = 'zz_fmt_t');`);

const ddl = [
  'create function public.zz_fmt_fn(x int) returns int language sql immutable begin atomic select x + 1; end;',
  'create policy zz_fmt_pol on public.zz_fmt for select to public using (data #>> \'{x}\' = \'v\' and id >= 1);',
  'create function public.zz_fmt_trg() returns trigger language plpgsql as $$ begin return new; end $$;',
  'create trigger zz_fmt_t before update on public.zz_fmt for each row when (old.note is distinct from new.note) execute function public.zz_fmt_trg();'
];
const formatted = [];
let ddlOk = true;
for (const s of ddl) {
  const r = tryFormat(s);
  check(`DDL formats: ${s.split(' ').slice(0, 3).join(' ')}`, r.ok, r.ok ? '' : r.reason);
  if (!r.ok) ddlOk = false;
  formatted.push(r.ok ? r.text : s);
}
if (ddlOk) {
  clean();
  let want = '';
  try { psql('create table public.zz_fmt (id int, data jsonb, note text);'); for (const s of ddl) psql(s); want = catalog(); }
  catch (e) { check('original DDL runs', false, e.stderr); }
  clean();
  let got = '';
  try { psql('create table public.zz_fmt (id int, data jsonb, note text);'); for (const s of formatted) psql(s); got = catalog(); }
  catch (e) { check('formatted DDL runs', false, e.stderr); }
  check('function body, policy and trigger deparse the same', want.length > 0 && want === got, `want=${JSON.stringify(want)} got=${JSON.stringify(got)}`);
}
clean();
console.log(`SQL formatter database checks: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
