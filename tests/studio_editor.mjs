// The Table Editor's HTTP API against a running server: node tests/studio_editor.mjs <url> <db>.
// Makes and drops only tables whose names begin with zz_studio_.
import { execFileSync } from 'node:child_process';
const base = process.argv[2] || 'http://127.0.0.1:8144';
const db = process.argv[3] || 'spec_b';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-Atc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail : JSON.stringify(detail)); };
// Everything lives in the schema zz_studio_s, which postgres may create in; it is dropped at the end.
const S = 'zz_studio_s';
const clean = () => sql(`drop schema if exists ${S} cascade`);
clean();
sql(`create schema ${S} authorization postgres; grant usage on schema ${S} to anon, authenticated`);

const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) });
const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
check('sign in', login.status === 200, String(login.status));
async function call(path, body, headers) {
  const r = await fetch(base + path, body === undefined ? { headers: { cookie, ...headers } }
    : { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-bloodbase': '1', ...headers }, body: JSON.stringify(body) });
  let data = null;
  const text = await r.text();
  try { data = JSON.parse(text); } catch (_) { data = text; }
  return { status: r.status, data };
}
const ddl = (body) => call('/api/editor/ddl', { schema: S, ...body });
const rows = (table, extra = {}) => call('/api/editor/rows', { schema: S, table, ...extra });
const count = (table, extra = {}) => call('/api/editor/count', { schema: S, table, ...extra });
const col = (name, type_name, extra = {}) => ({ name, type_name, ...extra });

sql(`create type ${S}.zz_studio_mood as enum ('sad', 'fine', 'happy'); alter type ${S}.zz_studio_mood owner to postgres`);

let r = await ddl({ op: 'create_table', table: 'zz_studio_items', rls: true, comment: "it's a test", columns: [
  col('id', 'int8', { primary: true, identity: true, nullable: false }),
  col('name', 'text', { nullable: false }),
  col('qty', 'int4', { default_kind: 'literal', default_value: '5' }),
  col('made', 'timestamptz', { default_kind: 'now' })
] });
check('create table', r.status === 200, r.data);
r = await ddl({ op: 'create_table', table: 'zz_studio_kinds', columns: [
  col('id', 'uuid', { primary: true, default_kind: 'uuid' }),
  col('item', 'int8'), col('flag', 'bool'), col('doc', 'jsonb'),
  col('tags', 'text', { array: true }), col('mood', 'zz_studio_mood', { type_schema: S }),
  col('day', 'date'), col('note', 'varchar', { default_kind: 'literal', default_value: "o'); drop table zz_studio_items; --" })
], foreign_keys: [{ columns: ['item'], ref_schema: S, ref_table: 'zz_studio_items', ref_columns: ['id'], on_delete: 'c' }] });
check('create table with enum, array, json and foreign key', r.status === 200, r.data);
check('hostile default is stored as text', sql(`select count(*) from pg_class where relname = 'zz_studio_items'`) === '1');

r = await ddl({ op: 'create_table', table: 'zz_studio_bad', columns: [col('a', 'int4); drop table x; --')] });
check('a type outside the catalog is refused', r.status === 400 && r.data.error === 'unknown_type', r.data);
r = await ddl({ op: 'create_table', table: 'zz_studio_bad', columns: [col('a', 'int4', { default_kind: 'now(); --' })] });
check('an unknown kind of default is refused', r.status === 400, r.data);
r = await ddl({ op: 'create_table', table: 'zz_studio_"odd" name', columns: [col('a "b" c', 'text')] });
check('quotes and spaces in names', r.status === 200, r.data);
r = await rows('zz_studio_"odd" name', { sorts: [{ column: 'a "b" c' }] });
check('read a table with an odd name', r.status === 200 && r.data.columns[0] === 'a "b" c', r.data);

r = await call(`/api/editor/tables?schema=${S}`);
const listed = r.data.tables?.find((t) => t.name === 'zz_studio_items');
check('table list', listed && listed.rls === true && r.data.schemas.includes(S), r.data);
r = await call(`/api/editor/meta?schema=${S}&table=zz_studio_kinds`);
const m = r.data;
check('meta columns', m.columns?.map((c) => c.kind).join() === 'text,number,bool,json,array,enum,datetime,text', m.columns?.map((c) => c.kind));
check('meta enum values', m.columns?.[5].values?.join() === 'sad,fine,happy', m.columns?.[5]);
check('meta foreign key', m.foreign_keys?.[0]?.table === 'zz_studio_items' && m.foreign_keys[0].on_delete === 'c', m.foreign_keys);
r = await call(`/api/editor/meta?schema=${S}&table=zz_studio_nothing`);
check('unknown table', r.status === 400 && r.data.error === 'unknown_table', r.data);
r = await call('/api/editor/types');
check('types', r.data.types?.some((t) => t.name === 'zz_studio_mood' && t.enum) && r.data.types[0].name === 'int2', r.data);
r = await call(`/api/editor/definition?schema=${S}&table=zz_studio_kinds`);
check('definition', r.data.sql?.startsWith(`create table ${S}.zz_studio_kinds (`) && r.data.sql.includes('FOREIGN KEY'), r.data);

const insert = (table, columns, values) => call('/api/editor/insert', { schema: S, table, columns, rows: JSON.stringify(values) });
r = await insert('zz_studio_items', ['name'], [{ name: 'apple' }]);
check('insert with defaults', r.status === 200 && r.data.inserted === 1, r.data);
r = await insert('zz_studio_items', ['name', 'qty'], [{ name: "o'brien $1", qty: null }, { name: '', qty: '7' }, { name: 'pear', qty: '2' }]);
check('insert several rows', r.data.inserted === 3, r.data);
r = await insert('zz_studio_items', ['id', 'name'], [{ id: '100', name: 'given id' }]);
check('insert an identity value', r.status === 200, r.data);
r = await insert('zz_studio_items', ['name'], [{ name: null }]);
check('a constraint error reaches the person', r.status === 400 && r.data.message.includes('not-null'), r.data);
r = await insert('zz_studio_items', ['nope'], [{ nope: 1 }]);
check('unknown column refused', r.status === 400 && r.data.error === 'unknown_column', r.data);
r = await insert('zz_studio_kinds', ['item', 'flag', 'doc', 'tags', 'mood', 'day'], [{ item: '1', flag: 'true', doc: { a: [1, 2] }, tags: ['x', 'y z'], mood: 'happy', day: '2027-01-01' }]);
check('insert typed values', r.status === 200, r.data);
r = await rows('zz_studio_kinds');
const k = r.data.rows?.[0];
check('typed values read back', k && k[2] === 'true' && k[3] === '{"a": [1, 2]}' && k[4] === '["x","y z"]' && k[5] === 'happy', k);

r = await rows('zz_studio_items', { sorts: [{ column: 'name', ascending: false }], limit: 2 });
check('sort and limit', r.data.rows?.length === 2 && r.data.rows[0][1] === 'pear', r.data);
r = await rows('zz_studio_items', { filters: [{ column: 'qty', op: '>', value: '4' }, { column: 'name', op: 'like', value: '%p%' }] });
check('two filters', r.data.rows?.map((x) => x[1]).join() === 'apple', r.data);
r = await rows('zz_studio_items', { filters: [{ column: 'id', op: 'in', value: '1, 3' }] });
check('in list', r.data.rows?.length === 2, r.data);
r = await rows('zz_studio_items', { filters: [{ column: 'qty', op: 'is', value: 'null' }] });
check('is null', r.data.rows?.length === 1, r.data);
r = await rows('zz_studio_items', { filters: [{ column: 'qty', op: '= 1 or true --', value: '1' }] });
check('operator from the list only', r.status === 400, r.data);
r = await rows('zz_studio_items', { filters: [{ column: 'qty', op: 'is', value: 'null or true' }] });
check('is takes four words', r.status === 400, r.data);
r = await rows('zz_studio_items', { filters: [{ column: 'qty', op: '=', value: '1 or true' }] });
check('a filter value is only a value', r.status === 400 && r.data.message.includes('invalid input syntax'), r.data);
r = await rows('zz_studio_items', { sorts: [{ column: 'id; drop table x' }] });
check('sort column must exist', r.status === 400, r.data);
r = await count('zz_studio_items', { filters: [{ column: 'qty', op: '>', value: '4' }] });
check('filtered count', r.data.total === 3 && r.data.exact === true, r.data);

const update = (body) => call('/api/editor/update', { schema: S, table: 'zz_studio_items', ...body });
r = await update({ columns: ['name', 'qty'], values: JSON.stringify({ name: 'green apple', qty: null }), key: JSON.stringify({ id: '1' }), old: [{ column: 'name', value: 'apple' }, { column: 'qty', value: '5' }] });
check('update with old values', r.status === 200 && sql(`select name from ${S}.zz_studio_items where id = 1`) === 'green apple', r.data);
r = await update({ columns: ['name'], values: JSON.stringify({ name: 'late' }), key: JSON.stringify({ id: '1' }), old: [{ column: 'name', value: 'apple' }] });
check('a parallel change is reported, not overwritten', r.status === 400 && r.data.error === 'row_changed' && sql(`select name from ${S}.zz_studio_items where id = 1`) === 'green apple', r.data);
r = await update({ columns: ['name'], values: JSON.stringify({ name: 'x' }), key: JSON.stringify({ id: '999' }), old: [] });
check('a vanished row is reported', r.data.error === 'row_gone', r.data);
r = await update({ columns: ['qty'], values: JSON.stringify({ qty: '8' }), key: JSON.stringify({ id: '1' }), old: [{ column: 'qty', value: null }] });
check('old value null', r.status === 200, r.data);

await ddl({ op: 'create_table', table: 'zz_studio_nokey', columns: [col('a', 'int4')] });
await insert('zz_studio_nokey', ['a'], [{ a: 1 }]);
r = await call('/api/editor/update', { schema: S, table: 'zz_studio_nokey', columns: ['a'], values: '{"a":2}', key: '{}', old: [] });
check('no key, no update', r.data.error === 'no_primary_key', r.data);
r = await call('/api/editor/delete', { schema: S, table: 'zz_studio_nokey', keys: '[{}]' });
check('no key, no delete', r.data.error === 'no_primary_key', r.data);

// Views of other roles: row-level security without a policy shows nothing.
sql(`grant select, insert on ${S}.zz_studio_items to anon, authenticated`);
r = await rows('zz_studio_items', { role: 'anon' });
check('anon sees no rows under row security', r.status === 200 && r.data.rows.length === 0, r.data);
sql(`create policy zz_studio_p on ${S}.zz_studio_items for select to authenticated using (name = (current_setting('request.jwt.claims', true)::json) ->> 'role')`);
sql(`insert into ${S}.zz_studio_items (name) values ('authenticated')`);
const uid = '22222222-2222-2222-2222-222222222222';
sql(`insert into auth.users (instance_id, id, aud, role, email) values ('00000000-0000-0000-0000-000000000000', '22222222-2222-2222-2222-222222222222', 'authenticated', 'authenticated', 'zz_studio@example.com') on conflict (id) do nothing`);
r = await rows('zz_studio_items', { role: 'authenticated', user: uid });
sql(`delete from auth.users where id = '${uid}'`);
check('authenticated sees what its policy allows', r.data.rows?.length === 1, r.data);
r = await rows('zz_studio_items', { role: 'authenticated' });
check('authenticated needs a user', r.status === 400 && r.data.error === 'bad_request', r.data);
r = await rows('zz_studio_items', { role: 'service_role' });
check('only the three roles', r.status === 400 && r.data.error === 'bad_role', r.data);
r = await rows('zz_studio_items', { role: 'authenticated', user: '00000000-0000-0000-0000-000000000000' });
check('unknown user', r.status === 400, r.data);

r = await ddl({ op: 'update_table', table: 'zz_studio_items', new_name: 'zz_studio_renamed', comment: 'changed', rls: false,
  alter: [col('title', 'text', { old_name: 'name', nullable: true, default_kind: 'keep', unique: false }),
    col('qty', 'int8', { old_name: 'qty', default_kind: 'none', unique: false }),
    col('id', 'int8', { old_name: 'id', primary: true, identity: true, nullable: false })],
  columns: [col('extra', 'text', { default_kind: 'literal', default_value: 'x', nullable: false })] });
check('edit table: rename, retype, add column, rls off', r.status === 200, r.data);
r = await call(`/api/editor/meta?schema=${S}&table=zz_studio_renamed`);
check('the edit is there', r.data.rls === false && r.data.columns?.map((c) => c.name).join() === 'id,title,qty,made,extra' && r.data.columns[2].type === 'bigint' && r.data.columns[2].default === null, r.data.columns);
r = await ddl({ op: 'update_table', table: 'zz_studio_renamed', columns: [col('x', 'int4', { nullable: false })] });
check('a failing change changes nothing', r.status === 400 && sql(`select count(*) from information_schema.columns where table_name = 'zz_studio_renamed' and column_name = 'x'`) === '0', r.data);
r = await ddl({ op: 'duplicate_table', table: 'zz_studio_renamed', new_name: 'zz_studio_copy', data: true });
check('duplicate with data', r.status === 200 && sql(`select count(*) from ${S}.zz_studio_copy`) === sql(`select count(*) from ${S}.zz_studio_renamed`), r.data);
r = await insert('zz_studio_copy', ['title'], [{ title: 'next' }]);
check('the copy counts on by itself', r.status === 200, r.data);
r = await ddl({ op: 'drop_column', table: 'zz_studio_copy', column: 'extra' });
check('drop column', r.status === 200, r.data);
r = await ddl({ op: 'drop_table', table: 'zz_studio_renamed' });
check('drop with a dependent is refused without cascade', r.status === 400, r.data);
r = await call('/api/editor/delete', { schema: S, table: 'zz_studio_renamed', keys: JSON.stringify([{ id: '1' }, { id: '2' }]) });
check('delete listed rows', r.data.deleted === 2, r.data);
r = await call('/api/editor/delete', { schema: S, table: 'zz_studio_copy', all: true, filters: [{ column: 'title', op: '=', value: 'next' }] });
check('delete what a filter matches', r.data.deleted === 1, r.data);
r = await ddl({ op: 'drop_table', table: 'zz_studio_renamed', cascade: true });
check('drop with cascade', r.status === 200, r.data);

sql(`create table ${S}.zz_studio_big (id bigint primary key, grp int, body text); alter table ${S}.zz_studio_big owner to postgres; insert into ${S}.zz_studio_big select i, i % 10, 'row ' || i from generate_series(1, 1000000) i; analyze ${S}.zz_studio_big`);
let t0 = performance.now();
r = await rows('zz_studio_big', { limit: 100 });
const first = performance.now() - t0;
t0 = performance.now();
const c = await count('zz_studio_big');
const counted = performance.now() - t0;
check('a million rows: first page', r.data.rows?.length === 100 && first < 500, `${first} ms`);
check('a million rows: estimated count', c.data.exact === false && c.data.total > 900000 && counted < 500, c.data);
console.log(`1,000,000 rows: page ${first.toFixed(0)} ms, count ${counted.toFixed(0)} ms`);

r = await call('/api/editor/rows', { schema: S, table: 'zz_studio_big' }, { 'x-bloodbase': '' });
check('POST without the header is refused', r.status === 403, r.data);
const anon = await fetch(base + '/api/editor/tables?schema=' + S + '');
check('no session, no editor', anon.status === 401);
const deep = await fetch(base + '/api/editor/rows', { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-bloodbase': '1' }, body: `{"schema":"${S}","table":"zz_studio_big","x":${'['.repeat(1000000)}${']'.repeat(1000000)}}` });
check('a deeply nested body does not take the server down', deep.status < 500 && (await rows('zz_studio_big', { limit: 1 })).status === 200, String(deep.status));
r = await rows('zz_studio_big', { limit: 5000, offset: 18446744073709 });
check('huge page numbers are clamped', r.status === 200 && r.data.rows.length === 0, r.data);
r = await call('/api/search?q=zz_studio_big');
check('search finds tables', r.data.tables?.some((t) => t.name === 'zz_studio_big'), r.data);

clean();
console.log(`editor HTTP checks: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
