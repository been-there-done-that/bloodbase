// HTTP checks of the dashboard database page: functions and procedures, publications,
// enumerated types and CHECK constraints. node tests/studio_database2.mjs <url> <db>
// Makes only objects whose names begin with zz_d2 and removes them.
import { execFileSync } from 'node:child_process';
const base = process.argv[2] || 'http://127.0.0.1:8260';
const db = process.argv[3] || 'zz_dash14';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-qAtc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)); };
const S = 'zz_d2';
const clean = () => sql(`drop schema if exists ${S} cascade; drop schema if exists ${S}_b cascade;
  drop publication if exists "zz_d2 pub 'q; --"; drop publication if exists "zz_d2 all";`);
clean();
sql(`create schema ${S} authorization postgres; create schema ${S}_b authorization postgres; set role postgres;
  create table ${S}.people (id int primary key, name text not null, age int);
  insert into ${S}.people values (1, 'a', 10), (2, 'b', -5);`);

const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) });
const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
check('sign in', login.status === 200, String(login.status));
async function call(path, body, headers = {}) {
  const r = await fetch(base + path, body === undefined ? { headers: { cookie, ...headers } }
    : { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-bloodbase': '1', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await r.text();
  let data = text;
  try { data = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: r.status, data };
}
const get = async (path) => (await call(path)).data;
const done = (name, r) => check(name, r.status === 200, r.data);
const refused = (name, r, part = '') => check(name, r.status === 400 && String(r.data.message).includes(part), r.data);
const fnArgs = (name, schema = S) => sql(`select pg_get_function_arguments(p.oid) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.proname = '${name.replaceAll("'", "''")}' and n.nspname = '${schema}'`);

// ---- no session, no header ------------------------------------------------
check('no session, functions list', (await fetch(base + `/api/database/functions?schema=${S}`)).status === 401);
check('no session, function save', (await fetch(base + '/api/database/functions/save', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: '{}' })).status === 401);
check('no session, publications', (await fetch(base + '/api/database/publications')).status === 401);
check('no session, publications delete', (await fetch(base + '/api/database/publications/delete', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: '{}' })).status === 401);
check('no session, editor meta', (await fetch(base + `/api/editor/meta?schema=${S}&table=people`)).status === 401);
check('no session, editor ddl', (await fetch(base + '/api/editor/ddl', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: '{}' })).status === 401);
check('a change needs the header', (await fetch(base + '/api/editor/ddl', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status === 403);
check('publication change needs the header', (await fetch(base + '/api/database/publications/delete', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status === 403);

// ---- functions and procedures ---------------------------------------------
const save = (body) => call('/api/database/functions/save', { schema: S, ...body });
const fnList = async (q = '') => (await get(`/api/database/functions?schema=${S}${q}`)).rows;
const def = 'begin\n  b := a + c;\n  c := c + 1;\nend;';
const modes = {
  name: 'modes', returns: { type_name: 'record' }, language: 'plpgsql', definition: def,
  args: [
    { name: 'a', type_name: 'int4', mode: 'in', default_kind: 'literal', default_value: '7' },
    { name: 'b', type_name: 'int4', mode: 'out' },
    { name: 'c', type_name: 'int4', mode: 'inout', default_kind: 'literal', default_value: '3' }
  ]
};
done('create function with modes and defaults', await save(modes));
check('modes and defaults kept', fnArgs('modes') === 'a integer DEFAULT 7, OUT b integer, INOUT c integer DEFAULT 3', fnArgs('modes'));
done('create variadic function', await save({ name: 'vary', returns: { type_schema: 'pg_catalog', type_name: 'int4' }, language: 'sql', definition: 'select 1',
  args: [{ name: 'xs', type_name: 'text', array: true, mode: 'variadic' }] }));
check('variadic argument', fnArgs('vary') === 'VARIADIC xs text[]', fnArgs('vary'));
done('create procedure', await save({ kind: 'procedure', name: 'step', language: 'plpgsql', definition: 'begin\n  perform 1;\nend;',
  args: [{ name: 'out', type_name: 'text', mode: 'out' }, { name: 'n', type_name: 'int4', default_kind: 'literal', default_value: '9' }] }));
check('procedure in the catalogue', sql(`select p.prokind from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.proname = 'step' and n.nspname = '${S}'`) === 'p');
check('procedure defaults', fnArgs('step') === 'OUT "out" text, IN n integer DEFAULT 9', fnArgs('step'));
let allFns = await fnList();
check('both kinds listed with a column', allFns.some((f) => f.name === 'modes' && f.kind === 'function') && allFns.some((f) => f.name === 'step' && f.kind === 'procedure'), allFns);
let step = allFns.find((f) => f.name === 'step');
check('procedure has no return type', !step.returns, step);
let one = await get(`/api/database/functions/one?id=${step.id}`);
check('procedure read with argument modes', one.kind === 'procedure' && one.args.map((a) => a.mode).join() === 'out,in' && one.argument_types.includes('DEFAULT 9'), one);
refused('bad mode', await save({ ...modes, name: 'bad', args: [{ name: 'a', type_name: 'int4', mode: 'in; drop' }] }), 'mode');
refused('OUT cannot have a default', await save({ ...modes, name: 'bad', args: [{ name: 'b', type_name: 'int4', mode: 'out', default_kind: 'literal', default_value: '1' }] }), 'OUT');
refused('no arbitrary default expressions', await save({ ...modes, name: 'bad', args: [{ name: 'a', type_name: 'int4', default_kind: '1; drop' }] }), 'default');
refused('bad kind', await save({ ...modes, name: 'bad', kind: 'procedure; drop' }), 'kind');
refused('unknown argument type', await save({ ...modes, name: 'bad', args: [{ name: 'a', type_name: 'int); drop schema ' + S }] }), 'no type');
const fnHostile = `zz d2 'f; --`;
done('function with quotes, space and semicolon', await save({ ...modes, name: fnHostile }));
refused('line break in a function name is refused', await save({ ...modes, name: `zz f\n--` }), 'this name');
check('schema survived the hostile function name', sql(`select count(*) from pg_namespace where nspname = '${S}'`) === '1');
const hRow = (await fnList('&q=zz')).find((f) => f.name === fnHostile);
check('hostile function listed', !!hRow && hRow.kind === 'function', hRow);
done('delete hostile function', await call(`/api/database/functions/delete?id=${hRow.id}`, {}));
let mRow = (await fnList('&q=modes'))[0];
done('change function keeps defaults and modes', await save({ id: String(mRow.id), name: 'modes2', definition: 'begin\n  b := a * c;\n  c := c + 2;\nend;', language: 'plpgsql', behavior: 'stable' }));
check('defaults and modes after edit', fnArgs('modes2') === 'a integer DEFAULT 7, OUT b integer, INOUT c integer DEFAULT 3', fnArgs('modes2'));
done('rename and move procedure', await save({ id: String(step.id), name: 'step2', schema: `${S}_b`, definition: 'begin\n  perform 2;\nend;', language: 'plpgsql' }));
check('procedure moved and kept', sql(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.proname = 'step2' and n.nspname = '${S}_b' and p.prokind = 'p'`) === '1');
step = (await get(`/api/database/functions?schema=${S}_b`)).rows.find((f) => f.name === 'step2');
done('duplicate procedure', await save({ id: String(step.id), copy: true, name: 'step3', schema: S, definition: 'begin\n  perform 3;\nend;', language: 'plpgsql' }));
check('duplicate keeps defaults', fnArgs('step3') === 'OUT "out" text, IN n integer DEFAULT 9', fnArgs('step3'));
done('drop procedure', await call(`/api/database/functions/delete?id=${step.id}`, {}));
check('procedure gone', (await get(`/api/database/functions?schema=${S}_b`)).rows.length === 0);
for (const f of await fnList()) { done(`drop function ${f.name}`, await call(`/api/database/functions/delete?id=${f.id}`, {})); }
refused('delete an unknown id', await call('/api/database/functions/delete?id=0', {}), 'Cannot find');

// ---- publications ---------------------------------------------------------
const pubs = async () => (await get('/api/database/publications')).publications;
const pubHostile = `zz_d2 pub 'q; --`;
done('create publication for schemas', await call('/api/database/publications/create', { name: pubHostile, scope: 'schemas', schemas: [S], publish_insert: true, publish_update: true, publish_delete: false, publish_truncate: false }));
let p = (await pubs()).find((x) => x.name === pubHostile);
check('every publication listed with schemas and switches', !!p && !p.all_tables && p.schemas.join() === S && p.publish_insert && p.publish_update && !p.publish_delete && !p.publish_truncate, p);
refused('line break in a publication name is refused', await call('/api/database/publications/create', { name: `zz pub\n--`, scope: 'none' }), 'this name');
check('schema survived the hostile publication name', sql(`select count(*) from pg_namespace where nspname = '${S}'`) === '1');
done('create all tables publication', await call('/api/database/publications/create', { name: 'zz_d2 all', scope: 'all', publish_insert: true, publish_update: false, publish_delete: false, publish_truncate: false }));
let pa = (await pubs()).find((x) => x.name === 'zz_d2 all');
check('all tables marked', !!pa && pa.all_tables === true && pa.tables === null, pa);
done('switch four flags', await call(`/api/database/publications/update?id=${pa.id}`, { publish_insert: false, publish_update: true, publish_delete: true, publish_truncate: true }));
pa = (await pubs()).find((x) => x.name === 'zz_d2 all');
check('four switches read back', !pa.publish_insert && pa.publish_update && pa.publish_delete && pa.publish_truncate, pa);
const tblHostile = `tbl 'q; --`;
sql(`set role postgres; create table ${S}."${tblHostile.replaceAll('"', '""')}" (id int)`);
const member = (add, pub = pubHostile, table = tblHostile) => call('/api/database/publications/table', { publication: pub, schema: S, table, add });
done('switch a hostile table on', await member(true));
refused('add twice', await member(true), 'already');
let pt = await get(`/api/database/publications/tables?publication=${encodeURIComponent(pubHostile)}&schema=${S}`);
check('table on', pt.rows.find((x) => x.name === tblHostile)?.published === true, pt);
done('switch a hostile table off', await member(false));
pt = await get(`/api/database/publications/tables?publication=${encodeURIComponent(pubHostile)}&schema=${S}`);
check('table off', pt.rows.find((x) => x.name === tblHostile)?.published === false, pt);
refused('duplicate publication', await call('/api/database/publications/create', { name: pubHostile, scope: 'none' }), 'already exists');
refused('bad scope', await call('/api/database/publications/create', { name: 'zz_d2 bad', scope: 'all; drop' }), 'scope');
refused('delete unknown publication by id', await call('/api/database/publications/delete', { id: '0' }), 'Cannot find');
done('drop publication by name', await call('/api/database/publications/delete', { name: pubHostile }));
check('publication gone by name', !(await pubs()).some((x) => x.name === pubHostile));
sql('alter publication "zz_d2 all" rename to "zz_d2 renamed"');
refused('a renamed publication is not dropped by its old name', await call('/api/database/publications/delete', { id: String(pa.id), name: 'zz_d2 all' }), 'is now called');
check('renamed publication still there', (await pubs()).some((x) => x.name === 'zz_d2 renamed'));
done('drop publication by id', await call('/api/database/publications/delete', { id: String(pa.id) }));
check('publication gone by id', !(await pubs()).some((x) => x.name === 'zz_d2 renamed'));
check('supabase_realtime still listed', (await pubs()).some((x) => x.name === 'supabase_realtime'));

// ---- enumerated types -----------------------------------------------------
const saveType = (b) => call('/api/database/types/save', { schema: S, ...b });
const types = async () => (await get(`/api/database/types?schema=${S}`)).rows;
const tyHostile = `zz d2 mood 'q; --`;
done('create hostile type', await saveType({ name: tyHostile, values: [{ name: 'sad' }, { name: "o'k" }] }));
let ty = (await types())[0];
check('type listed with values', ty?.name === tyHostile && ty.values.join() === "sad,o'k", ty);
refused('line break in a type name is refused', await saveType({ name: `zz type\n--`, values: [{ name: 'a' }] }), 'this name');
check('schema survived the hostile type name', sql(`select count(*) from pg_namespace where nspname = '${S}'`) === '1');
done('add before and after, rename a value', await saveType({ original: tyHostile, name: 'zz_mood', values: [
  { old: '', name: 'awful' }, { old: 'sad', name: 'bad' }, { old: "o'k", name: "o'k" }, { old: '', name: 'great' }
] }));
ty = (await types())[0];
check('values in order', ty.name === 'zz_mood' && ty.values.join() === "awful,bad,o'k,great", ty);
refused('stale browser page', await saveType({ original: 'zz_mood', name: 'zz_mood', values: [{ old: 'awful', name: 'awful' }, { old: 'bad', name: 'bad' }] }), 'cannot be removed');
refused('stale old label', await saveType({ original: 'zz_mood', name: 'zz_mood', values: [{ old: 'sad', name: 'sad' }, { old: 'bad', name: 'bad' }, { old: "o'k", name: "o'k" }, { old: '', name: 'x' }] }), 'changed');
refused('PostgreSQL cannot remove a value', await saveType({ original: 'zz_mood', name: 'zz_mood', values: [
  { old: 'awful', name: 'awful' }, { old: 'bad', name: 'bad' }, { old: "o'k", name: "o'k" }, { old: '', name: 'g' }
] }), 'cannot be removed');
refused('empty value', await saveType({ name: 'zz_e', values: [{ name: '' }] }), '1 to 63');
done('drop type', await call('/api/database/types/delete', { schema: S, name: 'zz_mood' }));
check('type gone', (await types()).length === 0);

// ---- CHECK constraints ----------------------------------------------------
const meta = async (table = 'people') => get(`/api/editor/meta?schema=${S}&table=${table}`);
const ddl = (body) => call('/api/editor/ddl', body);
check('checks listed in editor meta', Array.isArray((await meta()).checks), (await meta()).checks);
const chkHostile = `zz chk 'q; --`;
refused('violated check shows PostgreSQL message', await ddl({ op: 'add_check', schema: S, table: 'people',
  check: { name: 'zz_age_pos', expression: 'age > 0' } }), 'violated by some row');
check('failed check was not added', (await meta()).checks.length === 0);
sql(`delete from ${S}.people where age < 0`);
done('add check with hostile name', await ddl({ op: 'add_check', schema: S, table: 'people',
  check: { name: chkHostile, expression: 'age > 0 -- a comment' } }));
check('hostile check listed with expression', (await meta()).checks.some((c) => c.name === chkHostile && c.expression.includes('age > 0')), (await meta()).checks);
refused('line break in a check name is refused', await ddl({ op: 'add_check', schema: S, table: 'people',
  check: { name: `zz chk\n--`, expression: 'age > 0' } }), 'this name');
check('schema survived the hostile check name', sql(`select count(*) from pg_namespace where nspname = '${S}'`) === '1');
refused('expression cannot start another statement', await ddl({ op: 'add_check', schema: S, table: 'people',
  check: { name: 'zz_bad', expression: `age > 0; drop schema ${S} cascade; --` } }), 'not one expression');
check('schema survived the hostile expression', sql(`select count(*) from pg_namespace where nspname = '${S}'`) === '1');
refused('expression cannot add a second change of the table', await ddl({ op: 'add_check', schema: S, table: 'people', check: { name: 'zz_bad', expression: 'true) , drop column age, add constraint zz_more check (true' } }), 'not one expression');
refused('empty expression', await ddl({ op: 'add_check', schema: S, table: 'people', check: { name: 'zz_bad', expression: '  ' } }), '1 to 20,000');
refused('long expression', await ddl({ op: 'add_check', schema: S, table: 'people', check: { name: 'zz_bad', expression: 'x'.repeat(20_001) } }), '1 to 20,000');
refused('unknown check to drop', await ddl({ op: 'drop_check', schema: S, table: 'people', drop_check: 'zz_nope' }), 'does not exist');
done('drop hostile check', await ddl({ op: 'drop_check', schema: S, table: 'people', drop_check: chkHostile }));
check('check gone', (await meta()).checks.length === 0);

clean();
console.log(`studio database part 2: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
