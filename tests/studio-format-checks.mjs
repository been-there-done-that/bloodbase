// Checks of the SQL formatter alone: node tests/studio-format-checks.mjs
// Every statement formats to the same text twice, passes the independent reading of both
// texts, and preserves every string, dollar quote, comment, operator, cast, parameter and
// quoted identifier. Exact outputs below compare the whole formatted text.
import { formatSql, tryFormat, tokenize, significant, sameSql } from '../studio/assets/sql-format.js';

let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)); };

// ---- exact outputs (operator runs, prefixed literals, spacing, line breaks) ----------
const exact = [
  ['insert into t(a,b) values (1,2),(3,4)', 'insert into t(a, b)\nvalues\n  (1, 2),\n  (3, 4)\n'],
  ["create table things (id bigint generated always as identity primary key, price numeric(10,2), tags text[] default array['a','b'])", "create table things (\n  id bigint generated always as identity primary key,\n  price numeric(10, 2),\n  tags text[] default array['a', 'b']\n)\n"],
  ['SELECT 1;', 'select\n  1;\n'],
  ['select a #>> \'{x}\' from t;', 'select\n  a #>> \'{x}\'\nfrom t;\n'],
  ['select f(a=>1);', 'select\n  f(a=>1);\n'],
  ['select a => 1;', 'select\n  a => 1;\n'],
  ['select a ~* \'x\' from t;', 'select\n  a ~* \'x\'\nfrom t;\n'],
  ['select a=1 and b<>2;', 'select\n  a=1 and b<>2;\n'],
  ['select a = 1 and b <> 2;', 'select\n  a = 1 and b <> 2;\n'],
  ['select a && b, c @@ d, e ?| f, g ?& h;', 'select\n  a && b,\n  c @@ d,\n  e ?| f,\n  g ?& h;\n'],
  ['select i !~ \'x\', j !~* \'y\', k <=> l from t;', 'select\n  i !~ \'x\',\n  j !~* \'y\',\n  k <=> l\nfrom t;\n'],
  ['select m << n, o >> p, q <@ r, s @> t;', 'select\n  m << n,\n  o >> p,\n  q <@ r,\n  s @> t;\n'],
  ['select u -|- v, w ||/ z from t;', 'select\n  u -|- v,\n  w ||/ z\nfrom t;\n'],
  ["select B'1', X'1F', N'a', U&'d', U&\"d\";", 'select\n  B\'1\',\n  X\'1F\',\n  N\'a\',\n  U&\'d\',\n  U&"d";\n'],
  ['select E\'a\\\'b\', e\'line1\\nline2\';', 'select\n  E\'a\\\'b\',\n  e\'line1\\nline2\';\n'],
  ['select :name, 1..10;', 'select\n  :name,\n  1..10;\n'],
  ['select a::int, b:=1, x[1..10];', 'select\n  a::int,\n  b:=1,\n  x[1..10];\n'],
  ['select a,b,c from t;', 'select\n  a,\n  b,\n  c\nfrom t;\n'],
  ['select a , b from t;', 'select\n  a ,\n  b\nfrom t;\n'],
  ['select f (a) from t;', 'select\n  f (a)\nfrom t;\n'],
  ['select * from t where a=1;', 'select\n  *\nfrom t\nwhere a=1;\n'],
  ['select \'a\'\n\'b\';', 'select\n  \'a\'\n  \'b\';\n'],
  ['select \'a\' -- c\n\'b\';', 'select\n  \'a\'\n  -- c\n  \'b\';\n'],
  ['select 1 -- c\nfrom t;', 'select\n  1\n  -- c\n  from t;\n'],
  ['select a->>\'name\', meta @> \'{"k":1}\'::jsonb from t;', 'select\n  a->>\'name\',\n  meta @> \'{"k":1}\'::jsonb\nfrom t;\n'],
  ['select 1.5e-3, .25, -7, $1 from t;', 'select\n  1.5e-3,\n  .25,\n  -7,\n  $1\nfrom t;\n'],
  ['select $tag$ a #>> \'{x}\' $tag$, /* c */ 1;', 'select\n  $tag$ a #>> \'{x}\' $tag$,\n  /* c */ 1;\n'],
  ['select 1;\n\nselect 2;', 'select\n  1;\n\nselect\n  2;\n'],
  ['   ', '   '],
  ['', '']
];
for (const [src, want] of exact) {
  const r = tryFormat(src);
  check(`exact ${JSON.stringify(src)}`, r.ok && r.text === want, r.ok ? `got ${JSON.stringify(r.text)}, want ${JSON.stringify(want)}` : r.reason);
}

const statements = [
  'SELECT 1;',
  'select * from public.users;',
  'SELECT a, b, c FROM t;',
  'SELECT a,b,c   FROM   "Weird Table"   WHERE   a=1;',
  'SELECT * FROM a JOIN b ON a.id = b.a_id;',
  'SELECT * FROM a LEFT JOIN b ON a.id = b.a_id INNER JOIN c ON c.id = b.c_id;',
  'SELECT * FROM a CROSS JOIN b NATURAL JOIN c;',
  'SELECT dept, count(*) FROM emp GROUP BY dept HAVING count(*) > 2 ORDER BY dept DESC LIMIT 10 OFFSET 5;',
  'SELECT DISTINCT ON (a) a, b FROM t ORDER BY a, b DESC FETCH FIRST 3 ROWS ONLY;',
  'SELECT (SELECT max(x) FROM t2 WHERE t2.id = t.id) AS mx FROM t;',
  'SELECT a, (SELECT (SELECT min(y) FROM t3) FROM t2) AS nested FROM t;',
  'SELECT * FROM (SELECT id FROM t WHERE x > 0) AS sub WHERE sub.id IN (1,2,3);',
  'SELECT * FROM t WHERE EXISTS (SELECT 1 FROM u WHERE u.t_id = t.id AND u.ok = true);',
  'SELECT * FROM t WHERE id IN (SELECT id FROM v WHERE name LIKE \'%x%\');',
  'INSERT INTO t (a, b, c) VALUES (1, \'x\', NULL), (2, \'y\', 3) RETURNING *;',
  'INSERT INTO t DEFAULT VALUES;',
  'UPDATE t SET a = a + 1, b = \'now\' WHERE id = $1 RETURNING id;',
  'DELETE FROM t WHERE id = ANY($1::int[]);',
  'CREATE TABLE "My Table" ("id Col" int PRIMARY KEY, note text DEFAULT \'a,b\');',
  'CREATE TABLE t (id int GENERATED ALWAYS AS IDENTITY, x numeric(10,2) NOT NULL);',
  'ALTER TABLE t ADD COLUMN z jsonb DEFAULT \'{}\'::jsonb;',
  'ALTER TABLE "a b" RENAME TO "c d";',
  'DROP TABLE IF EXISTS "x; --" CASCADE;',
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS ix ON t USING gin (tags);',
  'WITH c AS (SELECT id FROM t), d AS (SELECT id FROM c) SELECT * FROM d UNION SELECT * FROM e;',
  'SELECT a FROM t UNION ALL SELECT b FROM u INTERSECT SELECT c FROM v EXCEPT SELECT d FROM w;',
  'SELECT CASE WHEN a > 0 THEN \'pos\' WHEN a = 0 THEN \'zero\' ELSE \'neg\' END AS sign FROM t;',
  'SELECT row_number() OVER (PARTITION BY dept ORDER BY salary DESC), name FROM emp;',
  'SELECT data->>\'name\', tags || ARRAY[\'a\',\'b\'], meta @> \'{"k":1}\'::jsonb FROM t WHERE x != 0 AND y <> 0 AND z >= 1 AND w <= 9;',
  'SELECT $1, $2, $12, 1.5e-3, .25, -7, x::int, y::text[] FROM t;',
  'SELECT \'it\'\'s a, "quoted" -- not a comment\', E\'a\\\'b\\\\c\', e\'line1\\nline2\' FROM t;',
  'SELECT $$dollar, -- not a comment; SELECT 1$$, $tag$ SELECT \'x\'; $tag$ FROM t;',
  'SELECT /* outer /* nested /* deeper */ end */ ok */ 1;',
  'SELECT 1 -- a line comment with ; and SELECT\nFROM t; -- another',
  'SELECT 1; -- trailing comment\n\nSELECT 2;',
  'SELECT 1;\n\n\nSELECT 2;',
  'SELECT "a""b" AS "c; --", "d e" FROM "f""g";',
  'BEGIN; INSERT INTO t VALUES (1); UPDATE t SET a = 2; COMMIT;',
  'ROLLBACK;',
  'TRUNCATE TABLE a, b RESTART IDENTITY CASCADE;',
  'GRANT SELECT, INSERT ON "T" TO anon, authenticated; REVOKE ALL ON t FROM PUBLIC;',
  'EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM t WHERE id = 1;',
  'CREATE FUNCTION f(x int) RETURNS int LANGUAGE plpgsql AS $body$ BEGIN RETURN x + 1; END; $body$;',
  'DO $$ BEGIN PERFORM 1; END $$;',
  'SELECT a FROM t WHERE b = \'line1\nline2\' AND c = \'tab\there\';',
  'VACUUM (VERBOSE, ANALYZE) t;',
  'SELECT * FROM t WHERE x IS NOT NULL AND y BETWEEN 1 AND 10 ORDER BY z NULLS LAST;',
  'SELECT COALESCE(a, 0), NULLIF(b, \'\'), CAST(c AS text) FROM t;',
  'SELECT * FROM t FOR UPDATE SKIP LOCKED;',
  'ALTER TABLE t ENABLE ROW LEVEL SECURITY; CREATE POLICY p ON t FOR SELECT TO authenticated USING (true);',
  'SELECT a #>> \'{x}\', b -> \'k\', c ->> 0, d #> \'{1,2}\' FROM t;',
  'SELECT f(a => 1, b => \'x\'), g(c:=2), (ARRAY[1,2])[1..2] FROM t;',
  'SELECT a !~* \'x\', b ~ \'y\', c <=> d, e <@ f, g @> h FROM t;',
  "SELECT B'101', X'1F', N'text', U&'d\\0061t\\+000061', U&\"d\\0061\" FROM t;",
  'SELECT :name, 1..10, a::int[], b:=3 FROM t;'
];

for (const [i, src] of statements.entries()) {
  const label = `statement ${i + 1}`;
  const once = tryFormat(src);
  check(`${label}: formats`, once.ok, once.reason);
  if (!once.ok) continue;
  const twice = tryFormat(once.text);
  check(`${label}: idempotent`, twice.ok && twice.text === once.text, twice.ok ? once.text : twice.reason);
  check(`${label}: independent reading agrees`, sameSql(src, once.text), once.text);
  const a = significant(tokenize(src), src);
  const b = significant(tokenize(once.text), once.text);
  check(`${label}: tokens equal`, a.join('\u0000') === b.join('\u0000'), `${a.join(' ')} != ${b.join(' ')}`);
  const before = tokenize(src).filter((t) => ['string', 'dollar', 'quoted', 'line_comment', 'block_comment', 'op', 'param'].includes(t.type));
  const kept = before.every((t) => once.text.includes(src.slice(t.start, t.end)));
  check(`${label}: literals kept byte for byte`, kept, once.text);
  const upper = tokenize(once.text).filter((t) => t.type === 'keyword' && once.text.slice(t.start, t.end) !== once.text.slice(t.start, t.end).toLowerCase());
  check(`${label}: keywords lower case`, upper.length === 0, upper.map((t) => once.text.slice(t.start, t.end)).join(','));
}

// ---- COPY FROM stdin and psql commands are left alone, with a reason -----------------
for (const [name, bad, reason] of [
  ['COPY FROM stdin', 'COPY t FROM STDIN;\n1\tfoo\n\\.\nSELECT 1;', 'stdin'],
  ['psql backslash command', '\\d t\nSELECT 1;', 'backslash'],
  ['backslash command after a query', 'SELECT 1;\n\\dt', 'backslash'],
  ['unfinished string', 'SELECT \'abc', 'unfinished string'],
  ['unfinished E string', 'SELECT E\'a\\\'', 'unfinished string'],
  ['unfinished quoted identifier', 'SELECT "abc', 'unfinished quoted identifier'],
  ['unfinished dollar quote', 'SELECT $tag$ abc', 'unfinished dollar-quoted string'],
  ['unfinished block comment', 'SELECT /* a /* b */ 1', 'unfinished block comment']
]) {
  const r = tryFormat(bad);
  check(name, !r.ok && String(r.reason).toLowerCase().includes(reason), r);
}
// A backslash inside a literal is not a psql command.
check('backslash inside a string is not a command', tryFormat("SELECT '\\d t';").ok, tryFormat("SELECT '\\d t';"));

// ---- the independent reading refuses any change beyond what is allowed ---------------
for (const [name, a, b, want] of [
  ['same text', 'select 1', 'select 1', true],
  ['keyword case', 'SELECT 1', 'select 1', true],
  ['clause break after space', 'select a from t', 'select\n  a\nfrom t', true],
  ['after comma', 'select a,b', 'select\n  a,\n  b', true],
  ['after semicolon', 'select 1;select 2', 'select 1;\nselect 2', true],
  ['around parentheses', 'select(1 )', 'select (1)', true],
  ['two strings with a break', "select 'a'\n'b'", "select\n  'a'\n  'b'", true],
  ['case in unquoted word', 'select AbC', 'select abc', true],
  ['touching became separated', 'select a=1', 'select a = 1', false],
  ['space became touching', 'select a = 1', 'select a=1', false],
  ['case inside string', "select 'Abc'", "select 'abc'", false],
  ['case inside quoted identifier', 'select "Abc"', 'select "abc"', false],
  ['case inside dollar quote', 'select $$Abc$$', 'select $$abc$$', false],
  ['case inside line comment', 'select 1 -- Abc', 'select 1 -- abc', false],
  ['case inside block comment', 'select /* Abc */ 1', 'select /* abc */ 1', false],
  ['case inside literal prefix', "select B'1'", "select b'1'", false],
  ['operator split', "select a #>> '{x}'", "select a # > > '{x}'", false],
  ['arrow split', 'select f(a => 1)', 'select f(a = > 1)', false],
  ['space before comma removed', 'select a , b', 'select a,\n  b', false],
  ['cast spacing changed', 'select a::int', 'select a :: int', false],
  ['newline between two strings removed', "select 'a'\n'b'", "select 'a' 'b'", false],
  ['newline after line comment removed', "select 1 -- c\nfrom t", "select 1 -- c from t", false],
  ['word changed', 'select a from t', 'select b from t', false],
  ['operator changed', 'select a && b', 'select a || b', false]
]) {
  check(`sameSql: ${name}`, sameSql(a, b) === want, `got ${sameSql(a, b)}, want ${want}`);
}

console.log(`SQL formatter checks: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
