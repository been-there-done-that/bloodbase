// Checks of the SQL formatter alone: node tests/studio-format-checks.mjs
// Every statement formats to the same text twice, keeps its exact token stream and preserves
// every string, dollar quote, comment, operator, cast, parameter and quoted identifier.
import { formatSql, tryFormat, tokenize, significant } from '../studio/assets/sql-format.js';

let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)); };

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
  'ALTER TABLE t ENABLE ROW LEVEL SECURITY; CREATE POLICY p ON t FOR SELECT TO authenticated USING (true);'
];

for (const [i, src] of statements.entries()) {
  const label = `statement ${i + 1}`;
  const once = tryFormat(src);
  check(`${label}: formats`, once.ok, once.reason);
  if (!once.ok) continue;
  const twice = tryFormat(once.text);
  check(`${label}: idempotent`, twice.ok && twice.text === once.text, twice.ok ? once.text : twice.reason);
  const a = significant(tokenize(src), src);
  const b = significant(tokenize(once.text), once.text);
  check(`${label}: tokens equal`, a.join('\u0000') === b.join('\u0000'), `${a.join(' ')} != ${b.join(' ')}`);
  const before = tokenize(src).filter((t) => ['string', 'dollar', 'quoted', 'line_comment', 'block_comment', 'op', 'param'].includes(t.type));
  const kept = before.every((t) => once.text.includes(src.slice(t.start, t.end)));
  check(`${label}: literals kept byte for byte`, kept, once.text);
  const upper = tokenize(once.text).filter((t) => t.type === 'keyword' && once.text.slice(t.start, t.end) !== once.text.slice(t.start, t.end).toLowerCase());
  check(`${label}: keywords lower case`, upper.length === 0, upper.map((t) => once.text.slice(t.start, t.end)).join(','));
}

// Two statements that were separated by a blank line stay apart.
const spaced = formatSql('select 1;\n\nselect 2;');
check('blank-separated statements stay apart', spaced.includes('\n\n') && spaced.split('\n\n').length >= 2, spaced);

// Unfinished constructs are refused without changing the text.
for (const [name, bad, reason] of [
  ['unfinished string', 'SELECT \'abc', 'unfinished string'],
  ['unfinished E string', 'SELECT E\'a\\\'', 'unfinished string'],
  ['unfinished quoted identifier', 'SELECT "abc', 'unfinished quoted identifier'],
  ['unfinished dollar quote', 'SELECT $tag$ abc', 'unfinished dollar-quoted string'],
  ['unfinished block comment', 'SELECT /* a /* b */ 1', 'unfinished block comment'],
  ['unclosed nested block comment', 'SELECT /* a /* b */ 1', 'unfinished block comment']
]) {
  const r = tryFormat(bad);
  check(name, !r.ok && String(r.reason).toLowerCase().includes(reason), r);
}

// The token guard refuses a mismatch even if a formatter produced altered literals.
check('token comparison detects changed words', significant(tokenize('select a from t'), 'select a from t').join('\u0000') !== significant(tokenize('select b from t'), 'select b from t').join('\u0000'));
check('token comparison detects changed comments', significant(tokenize('select 1 -- a'), 'select 1 -- a').join('\u0000') !== significant(tokenize('select 1 -- b'), 'select 1 -- b').join('\u0000'));

console.log(`SQL formatter checks: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
