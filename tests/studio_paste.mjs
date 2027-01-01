// HTTP and parser checks of pasting rows: node tests/studio_paste.mjs <url> <db>
// Creates and drops only the schema zz_paste.
import { execFileSync } from 'node:child_process';
import { parsePaste, looksLikeHeader, pasteValue, isValidJsonCell, MAX_ROWS, MAX_BYTES } from '../studio/assets/screens/editor/paste-parse.js';

const base = process.argv[2] || 'http://127.0.0.1:8260';
const db = process.argv[3] || 'zz_ui2';
const psql = (q) => execFileSync('psql', ['-U', 'supabase_admin', '-h', '127.0.0.1', '-p', '5455', '-d', db, '-qAtc', q], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: 'spec' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)); };

const S = 'zz_paste';
const T = 'zz_paste "weird"; --';
const qt = (s) => `"${s.replaceAll('"', '""')}"`;
const clean = () => psql(`drop schema if exists ${qt(S)} cascade`);
clean();
psql(`create schema ${qt(S)} authorization postgres; set role postgres;
  create table ${qt(S)}.${qt(T)} (id int primary key, note text, age int, payload jsonb,
    constraint zz_age check (age is null or age >= 0));`);

const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) });
const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
check('sign in', login.status === 200, String(login.status));

async function call(path, body, headers = {}) {
  const r = await fetch(base + path, body === undefined ? { headers: { cookie, ...headers } }
    : { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-bloodbase': '1', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await r.text();
  let data = text;
  try { data = JSON.parse(text); } catch (_) { /* plain text */ }
  return { status: r.status, data, text, headers: r.headers };
}
const insert = (rows, columns = ['id', 'note', 'age', 'payload'], extra = {}) =>
  call('/api/editor/insert', { schema: S, table: T, columns, rows: JSON.stringify(rows), report_row: true, ...extra });
const count = () => Number(psql(`select count(*) from ${qt(S)}.${qt(T)}`));

// ---- the parser itself ----------------------------------------------------
const tsv = 'id\tnote\tage\n1\t"a\tb\n""quoted"""\t10\n2\tplain\t20\n';
const p = parsePaste(tsv);
check('TSV with quoted tab, line break and doubled quote', p.rows.length === 3 && p.rows[1][1] === 'a\tb\n"quoted"', p.rows);
check('header detected', looksLikeHeader(p.rows[0], [{ name: 'id' }, { name: 'note' }, { name: 'age' }]));
check('header not detected for data row', !looksLikeHeader(p.rows[1], [{ name: 'id' }, { name: 'note' }, { name: 'age' }]));
const csv = parsePaste('id,note\n1,\n2,""\n');
check('empty unquoted cell is null, "" is empty text', csv.rows[1][1] === null && csv.rows[2][1] === '', csv.rows);
check('empty text cell default keeps ""', pasteValue('', { kind: 'text' }, false) === '');
check('empty text cell switch makes NULL', pasteValue('', { kind: 'text' }, true) === null);
check('empty non-text cell is NULL', pasteValue('', { kind: 'number' }, false) === null && pasteValue(null, { kind: 'datetime' }, false) === null);
check('5001 rows refused', parsePaste(Array.from({ length: MAX_ROWS + 1 }, (_, i) => `${i}\tx`).join('\n')).error?.includes('5,000'));
check('5000 rows accepted', parsePaste(Array.from({ length: MAX_ROWS }, (_, i) => `${i}\tx`).join('\n')).rows.length === MAX_ROWS);
check('over 5 MB refused', parsePaste('x'.repeat(MAX_BYTES + 1)).error?.includes('5 MB'));
check('unfinished quote refused', !!parsePaste('a,"b\nc').error);
check('unfinished quote names its line', String(parsePaste('a,b\n1,"x').error).includes('line 2'));
// Entirely empty lines are dropped, with the original line numbers kept for messages.
const blank = parsePaste('id\tnote\n1\ta\n\n2\tb\n\t\n3\tc\n');
check('empty lines dropped', blank.rows.length === 4, blank.rows);
check('row line numbers kept', JSON.stringify(blank.lines) === JSON.stringify([1, 2, 4, 6]), blank.lines);
check('quoted empty string is not an empty line', parsePaste('id\tnote\n1\t""\n\n2\tb').rows.length === 3);
// Text after a closing quote stays in the cell.
const afterQuote = parsePaste('a,b\n"x"y,z\n"p"q\n');
check('text after closing quote stays in the cell', afterQuote.rows[1][0] === 'xy' && afterQuote.rows[1][1] === 'z' && afterQuote.rows[2][0] === 'pq', afterQuote.rows);
// JSON cells are validated; array columns take PostgreSQL's {a,b} as it is.
check('valid JSON accepted', isValidJsonCell('{"a":1}', { kind: 'json' }));
check('invalid JSON refused', !isValidJsonCell('{oops', { kind: 'json' }));
check('invalid JSON number is not accepted', !isValidJsonCell('01', { kind: 'json' }));
check('array text accepted as it is', isValidJsonCell('{a,b}', { kind: 'array' }) && isValidJsonCell('not json', { kind: 'array' }));

// ---- session and header checks ------------------------------------------
const payload = JSON.stringify([{ id: 1, note: 'a' }]);
check('no session', (await fetch(base + '/api/editor/insert', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: payload })).status === 401);
check('forged cookie', (await call('/api/editor/insert', payload.replaceAll('"', '\\"'), { cookie: 'bb_session=forged' })).status === 401);
check('no x-bloodbase header', (await call('/api/editor/insert', payload, { 'x-bloodbase': '' })).status === 403);

// ---- right rows, hostile names and values --------------------------------
const hostile = "'; drop table x; --\nline 2 \"q\" \\ ü";
const good = [
  { id: 1, note: hostile, age: 10, payload: { k: [1, 2] } },
  { id: 2, note: '', age: null, payload: null },
  { id: 3, note: 'plain', age: 0, payload: {} }
];
const added = await insert(good);
check('insert 3 rows into a hostile table name', added.status === 200 && added.data?.inserted === 3, added.data);
check('3 rows stored', count() === 3, count());
check('hostile value stored byte for byte', psql(`select note from ${qt(S)}.${qt(T)} where id = 1`) === hostile, JSON.stringify(psql(`select note from ${qt(S)}.${qt(T)} where id = 1`)));
check('empty text value stored', psql(`select note is null, note from ${qt(S)}.${qt(T)} where id = 2`) === 'f|');
const jsonCell = psql(`select payload->'k'->1 from ${qt(S)}.${qt(T)} where id = 1`);
check('json value stored', jsonCell === '2', jsonCell);

// ---- one bad row: PostgreSQL message, row number, all or none -------------
const bad = await insert([{ id: 4, note: 'a', age: 5 }, { id: 5, note: 'b', age: -1 }, { id: 6, note: 'c', age: 0 }]);
check('one bad row answered 400', bad.status === 400, bad.data);
check('message names row 2', String(bad.data.message).startsWith('Row 2:'), bad.data.message);
check('message is PostgreSQL\'s', String(bad.data.message).includes('zz_age') && String(bad.data.message).includes('check constraint'), bad.data.message);
check('no rows added on failure', count() === 3, count());

const badType = await insert([{ id: 4, note: 'a', age: 1 }, { id: 5, note: 'b', age: 'oops' }]);
check('type error names row 2', badType.status === 400 && String(badType.data.message).includes('Row 2:') && String(badType.data.message).includes('invalid input syntax'), badType.data);
check('no rows added on type failure', count() === 3, count());

const badPk = await insert([{ id: 4, note: 'a' }, { id: 1, note: 'dup' }]);
check('unique violation names row 2', badPk.status === 400 && String(badPk.data.message).includes('Row 2:') && String(badPk.data.message).includes('duplicate key'), badPk.data);
check('no rows added on unique failure', count() === 3, count());

// ---- size limit on the wire ---------------------------------------------
const huge = `[${Array.from({ length: 20000 }, (_, i) => `{"id":${1000 + i},"note":"${'x'.repeat(600)}"}`).join(',')}]`;
const over = await insert(huge);
check('a body over 10 MB is refused', over.status === 413, `${over.status} ${over.text.slice(0, 200)}`);
check('no rows added for the oversized body', count() === 3, count());

// With report_row, the paste limit is checked before the database is asked.
const many = `[${Array.from({ length: MAX_ROWS + 1 }, (_, i) => `{"id":${1000 + i}}`).join(',')}`;
const tooMany = await call('/api/editor/insert', { schema: S, table: T, columns: ['id'], rows: many, report_row: true });
check('more than 5,000 rows refused with 413', tooMany.status === 413, `${tooMany.status} ${tooMany.text.slice(0, 200)}`);
check('row limit gives a plain message', !String(tooMany.text).startsWith('{') && String(tooMany.text).includes('5,000'), tooMany.text);
const big = JSON.stringify([{ id: 20000, note: 'x'.repeat(5 * 1024 * 1024 + 1) }]);
const tooBig = await call('/api/editor/insert', { schema: S, table: T, columns: ['id', 'note'], rows: big, report_row: true });
check('more than 5 MB refused with 413 before the database', tooBig.status === 413 && String(tooBig.text).includes('5 MB'), `${tooBig.status} ${tooBig.text.slice(0, 200)}`);
check('no rows added for either paste limit', count() === 3, count());

clean();
console.log(`Paste HTTP and parser checks: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
