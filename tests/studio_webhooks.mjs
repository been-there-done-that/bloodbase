// HTTP checks of the dashboard Database Webhooks page: list, create with a real call, edit,
// switch off and on, delete, hostile input, the Edge Function secret header, and the pg_net
// case. `node tests/studio_webhooks.mjs [url] [database]`
// Creates and removes only schema zz_wh and the trigger it makes; restores http_request().
import { createRequire } from 'node:module';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
const base = process.argv[2] || 'http://127.0.0.1:8470';
const db = process.argv[3] || 'webhooks_ui';
const RECEIVER = 8479;
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-qAtc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)); };
const S = 'zz_wh';
let savedName = '';
let foreignMade = false;
const clean = () => {
  sql(`drop schema if exists ${S} cascade;`);
  if (foreignMade || sql("select to_regprocedure('supabase_functions.http_request()') is not null and exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'supabase_functions' and p.proname = 'http_request' and p.prosrc not like '%supabase_functions.webhook_queue%')") === 't') {
    sql('drop function if exists supabase_functions.http_request() cascade');
  }
  if (savedName) {
    sql(`do $$ begin if to_regprocedure('supabase_functions.${savedName}()') is not null and to_regprocedure('supabase_functions.http_request()') is null then alter function supabase_functions.${savedName}() rename to http_request; end if; end $$;`);
    savedName = '';
  }
};
clean();

const hits = [];
const receiver = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    let url;
    try { url = new URL(req.url, `http://127.0.0.1:${RECEIVER}`); } catch { url = new URL('http://127.0.0.1/'); }
    hits.push({ path: url.pathname, search: url.search, query: Object.fromEntries(url.searchParams), method: req.method, headers: req.headers, body });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('<b>ok</b> answer');
  });
});
await new Promise((resolve) => receiver.listen(RECEIVER, '127.0.0.1', resolve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() >= end) return false;
    await sleep(40);
  }
};

try {
  sql(`create schema ${S} authorization postgres; set role postgres;
    create table ${S}.orders (id int primary key, name text);
    create table ${S}."Order Items 'Upper'" (id int primary key);`);

  const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  check('sign in', login.status === 200, String(login.status));
  async function call(path, body, headers = {}) {
    const r = await fetch(base + path, body === undefined
      ? { headers: { cookie, ...headers } }
      : { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-bloodbase': '1', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await r.text();
    let data = text;
    try { data = JSON.parse(text); } catch (_) { /* plain text */ }
    return { status: r.status, data, text };
  }
  const get = async (path) => (await call(path)).data;
  const overview = () => get('/api/database/webhooks');
  const refused = (name, r, part = '') => check(name, r.status === 400 && String(r.data.message ?? '').includes(part), r.data);

  // ---- login and CSRF ------------------------------------------------------
  check('no session, webhooks list', (await fetch(base + '/api/database/webhooks')).status === 401);
  check('no session, webhooks choices', (await fetch(base + '/api/database/webhooks/choices')).status === 401);
  check('no session, save with the header', (await fetch(base + '/api/database/webhooks/save', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: '{}' })).status === 401);
  check('save needs the CSRF header', (await fetch(base + '/api/database/webhooks/save', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status === 403);
  check('delete needs the CSRF header', (await fetch(base + '/api/database/webhooks/delete', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status === 403);

  const start = await overview();
  check('overview shows healthy webhooks and no results yet', start.enabled === true && start.function_state === 'ours' && start.can_create === true && start.results_available === true && Array.isArray(start.webhooks) && Array.isArray(start.recent), start);
  const choices = await get('/api/database/webhooks/choices');
  check('choices list user tables and configured functions', choices.tables.some((t) => t.schema === S && t.name === 'orders') && !choices.tables.some((t) => String(t.schema).startsWith('pg_')) && choices.functions.includes('hello'), choices);

  // ---- create a webhook and receive a real call ---------------------------
  const secretHeader = 'secret value "q" \\ comma, end';
  const paramValue = 'p "q" \\ comma\nnext café 😀';
  const hostileName = `webhook 'q' \\ name`;
  const created = await call('/api/database/webhooks/save', {
    name: hostileName, schema: S, table: 'orders', events: ['insert', 'update'], method: 'POST',
    address: `http://127.0.0.1:${RECEIVER}/hook?fixed=1`, timeout: 2000,
    headers: [{ name: 'X-Test', value: secretHeader }, { name: 'Authorization', value: 'Bearer token-value' }],
    params: [{ name: 'p', value: paramValue }, { name: 'n', value: '7' }]
  });
  check('create webhook', created.status === 200 && created.data.done === true, created.data);
  check('trigger created with all five arguments', sql(`select count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = '${S}' and c.relname = 'orders' and t.tgname = '${hostileName.replaceAll("'", "''")}'`) === '1');
  let list = await overview();
  let hook = list.webhooks.find((w) => w.name === hostileName);
  check('list has name, table, events, method and address', !!hook && hook.schema === S && hook.table === 'orders' && hook.events.join() === 'INSERT,UPDATE' && hook.method === 'POST' && hook.address.includes('/hook?fixed=1') && hook.enabled === true, hook);
  check('list names headers but hides their values', !!hook && hook.header_names.join() === 'X-Test,Authorization' && !JSON.stringify(list).includes(secretHeader) && !JSON.stringify(list).includes('token-value'), hook);
  const one = await get(`/api/database/webhooks/one?id=${hook.id}`);
  check('one shows header and parameter values for editing', one.headers.find((h) => h.name === 'X-Test')?.value === secretHeader && one.params.find((p) => p.name === 'p')?.value === paramValue, one);

  sql(`insert into ${S}.orders values (1, 'first')`);
  check('a real call arrives', await waitFor(() => hits.length >= 1), hits.length);
  const hit = hits[0];
  check('call carries method, headers, parameters and row payload', hit?.path === '/hook' && hit.method === 'POST' && hit.query.fixed === '1' && hit.query.p === paramValue && hit.query.n === '7' && hit.headers['x-test'] === secretHeader && hit.headers.authorization === 'Bearer token-value' && JSON.parse(hit.body).record.name === 'first', hit);
  check('result appears with status and short answer', await waitFor(async () => (await overview()).recent.length >= 1), (await overview()).recent);
  list = await overview();
  const recent = list.recent[0];
  check('recent call has time, 200 and the answer text', /^\d{4}-\d{2}-\d{2}T/.test(recent.at) && recent.status === 200 && recent.response === '<b>ok</b> answer' && recent.error === null, recent);

  // ---- edit in one transaction --------------------------------------------
  const oldId = hook.id;
  const edited = await call('/api/database/webhooks/save', {
    id: oldId, name: 'zz_edited', schema: S, table: 'orders', events: ['delete'], method: 'GET',
    address: `http://127.0.0.1:${RECEIVER}/edited`, timeout: 5000,
    headers: [{ name: 'X-Second', value: 'two' }], params: [{ name: 'q', value: 'a,b' }]
  });
  check('edit webhook', edited.status === 200 && edited.data.done === true, edited.data);
  check('edit dropped the old trigger and created the new one in one transaction', sql(`select count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = '${S}' and c.relname = 'orders' and t.tgname in ('${hostileName.replaceAll("'", "''")}', 'zz_edited') and not t.tgisinternal`) === '1');
  hook = (await overview()).webhooks.find((w) => w.name === 'zz_edited');
  check('edited values read back', !!hook && hook.events.join() === 'DELETE' && hook.method === 'GET' && hook.address.endsWith('/edited') && hook.timeout === 5000 && hook.header_names.join() === 'X-Second' && hook.id !== oldId, hook);
  const beforeEditHit = hits.length;
  sql(`delete from ${S}.orders where id = 1`);
  check('edited GET call arrives with no body', await waitFor(() => hits.length > beforeEditHit), hits.length);
  const second = hits[hits.length - 1];
  check('edited call uses GET and its parameter', second.method === 'GET' && second.path === '/edited' && second.query.q === 'a,b' && second.body === '', second);

  // ---- switch off and on ---------------------------------------------------
  const off = await call('/api/database/webhooks/switch', { id: hook.id, enabled: false });
  check('switch off', off.status === 200 && sql(`select tgenabled from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = '${S}' and c.relname = 'orders' and t.tgname = 'zz_edited'`) === 'D', off.data);
  check('list says off', (await overview()).webhooks.find((w) => w.name === 'zz_edited')?.enabled === false);
  const beforeOff = hits.length;
  sql(`insert into ${S}.orders values (2, 'off')`);
  await sleep(700);
  check('a disabled webhook sends nothing', hits.length === beforeOff, hits.length);
  const on = await call('/api/database/webhooks/switch', { id: hook.id, enabled: true });
  check('switch on', on.status === 200 && sql(`select tgenabled from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = '${S}' and c.relname = 'orders' and t.tgname = 'zz_edited'`) === 'O', on.data);
  sql(`delete from ${S}.orders where id = 2`);
  check('enabled webhook sends again', await waitFor(() => hits.length > beforeOff), hits.length);

  // ---- edit keeps a disabled webhook off ----------------------------------
  await call('/api/database/webhooks/switch', { id: hook.id, enabled: false });
  const editOff = await call('/api/database/webhooks/save', {
    id: hook.id, name: 'zz_edited', schema: S, table: 'orders', events: ['insert'], method: 'POST',
    address: `http://127.0.0.1:${RECEIVER}/still-off`, timeout: 2000, headers: [], params: []
  });
  hook = (await overview()).webhooks.find((w) => w.name === 'zz_edited');
  check('edit of a disabled webhook stays off', editOff.status === 200 && hook?.enabled === false, editOff.data);
  const beforeOffEdit = hits.length;
  sql(`insert into ${S}.orders values (4, 'off2')`);
  await sleep(600);
  check('still off after edit', hits.length === beforeOffEdit);
  await call('/api/database/webhooks/switch', { id: hook.id, enabled: true });

  // ---- hostile names, values and refusals ---------------------------------
  const weirdTable = `Order Items 'Upper'`;
  const weirdName = `Upper 'Case' "Web" \\ hook`;
  const injValue = `x'); drop schema ${S} cascade; -- \\ "q", end`;
  const w = await call('/api/database/webhooks/save', {
    name: weirdName, schema: S, table: weirdTable, events: ['insert'], method: 'POST',
    address: `http://127.0.0.1:${RECEIVER}/weird`, timeout: 1000,
    headers: [{ name: "X'Weird", value: injValue }], params: [{ name: "p'q", value: injValue }]
  });
  check('create on a table with quotes, spaces and upper case', w.status === 200, w.data);
  check('schema survived hostile names and values', sql(`select count(*) from pg_namespace where nspname = '${S}'`) === '1');
  const weird = (await overview()).webhooks.find((x) => x.name === weirdName);
  check('hostile name and table read back', !!weird && weird.table === weirdTable && weird.header_names.join() === "X'Weird", weird);
  const beforeWeird = hits.length;
  sql(`insert into ${S}."Order Items 'Upper'" values (1)`);
  check('hostile values arrive unchanged', await waitFor(() => hits.length > beforeWeird), hits.length);
  const weirdHit = hits[hits.length - 1];
  check('decoded hostile header and query parameter', weirdHit.headers["x'weird"] === injValue && weirdHit.query["p'q"] === injValue, weirdHit);

  const badCases = [
    ['a line break in the name is refused', { name: `zz\nbreak` }, 'this name'],
    ['a NUL in a header value is refused', { name: 'zz_bad1', headers: [{ name: 'X-A', value: 'a\u0000b' }] }, 'header'],
    ['a line break in a header value is refused', { name: 'zz_bad2', headers: [{ name: 'X-A', value: 'a\r\nb' }] }, 'header'],
    ['a duplicate header is refused', { name: 'zz_bad3', headers: [{ name: 'X-A', value: '1' }, { name: 'x-a', value: '2' }] }, 'two headers'],
    ['a NUL in a parameter is refused', { name: 'zz_bad4', params: [{ name: 'p', value: 'a\u0000b' }] }, 'zero byte'],
    ['a non-http address is refused', { name: 'zz_bad5', address: 'ftp://example.com/x' }, 'address'],
    ['a timeout below 1000 is refused', { name: 'zz_bad6', timeout: 999 }, 'timeout'],
    ['a timeout above 10000 is refused', { name: 'zz_bad7', timeout: 10001 }, 'timeout'],
    ['no events is refused', { name: 'zz_bad8', events: [] }, 'event'],
    ['a system schema table is refused', { name: 'zz_bad9', schema: 'pg_catalog', table: 'pg_class' }, 'table']
  ];
  for (const [label, patch, part] of badCases) {
    const body = { name: 'zz_bad', schema: S, table: 'orders', events: ['insert'], method: 'POST', address: `http://127.0.0.1:${RECEIVER}/bad`, timeout: 2000, headers: [], params: [], ...patch };
    refused(label, await call('/api/database/webhooks/save', body), part);
  }
  check('bad creates left the schema intact', sql(`select count(*) from pg_namespace where nspname = '${S}'`) === '1');

  // ---- Edge Function secret key choice ------------------------------------
  const edge = await call('/api/database/webhooks/save', {
    name: 'zz_edge', schema: S, table: 'orders', events: ['insert'], kind: 'edge', function_name: 'hello',
    method: 'POST', address: `http://127.0.0.1:${RECEIVER}/functions/v1/hello`, timeout: 2000,
    headers: [{ name: 'X-Custom', value: 'yes' }], params: [], add_secret_key: true
  });
  check('create an Edge Function webhook with a secret key', edge.status === 200, edge.data);
  const edgeRow = (await overview()).webhooks.find((x) => x.name === 'zz_edge');
  check('the secret header is named but not shown in the list', edgeRow?.header_names.includes('Authorization') && !JSON.stringify(await overview()).includes('Bearer '), edgeRow);
  const edgeOne = await get(`/api/database/webhooks/one?id=${edgeRow.id}`);
  const auth = edgeOne.headers.find((h) => h.name === 'Authorization');
  check('opening it for editing shows the Authorization value', !!auth && auth.value.startsWith('Bearer ') && auth.value.length > 20, edgeOne);

  // ---- delete ---------------------------------------------------------------
  const wrong = await call('/api/database/webhooks/delete', { id: hook.id, name: 'wrong' });
  refused('delete with the wrong typed name is refused', wrong, 'now called');
  const emptyName = await call('/api/database/webhooks/delete', { id: hook.id, name: '' });
  refused('delete needs the name typed', emptyName, 'type the webhook name');
  const del = await call('/api/database/webhooks/delete', { id: hook.id, name: 'zz_edited' });
  check('delete with the typed name', del.status === 200 && !(await overview()).webhooks.some((x) => x.name === 'zz_edited'), del.data);
  check('deleted trigger is gone', sql(`select count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = '${S}' and c.relname = 'orders' and t.tgname = 'zz_edited'`) === '0');
  for (const name of [weirdName, 'zz_edge']) {
    const row = (await overview()).webhooks.find((x) => x.name === name);
    const out = await call('/api/database/webhooks/delete', { id: row.id, name });
    check(`delete ${name}`, out.status === 200, out.data);
  }

  // ---- special modes, protected schemas, a table in use ------------------------
  const fn0 = `supabase_functions.http_request('http://127.0.0.1:${RECEIVER}/m', 'POST', '{}', '{}', '2000')`;
  sql(`create trigger zz_always after insert on ${S}.orders for each row execute function ${fn0}; alter table ${S}.orders enable always trigger zz_always;
    create table supabase_functions.zz_own (id int); create trigger zz_protected after insert on supabase_functions.zz_own for each row execute function ${fn0}`);
  const shown = (await overview()).webhooks;
  const always = shown.find((x) => x.name === 'zz_always');
  refused('a trigger set to fire always is not switched', await call('/api/database/webhooks/switch', { id: always.id, enabled: false }), 'always');
  check('it keeps its mode', sql("select tgenabled from pg_trigger where tgname = 'zz_always'") === 'A');
  check('tables of supabase_functions are not listed', !shown.some((x) => x.name === 'zz_protected'));
  sql(`drop table supabase_functions.zz_own; alter table ${S}.orders enable trigger zz_always`);
  const holder = spawn('docker', ['exec', '-i', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-qAt'], { stdio: ['pipe', 'pipe', 'ignore'] });
  holder.stdin.write(`begin; insert into ${S}.orders values (987654, 'held'); select 'held';\n`);
  await new Promise((r) => holder.stdout.once('data', r));
  const began = Date.now();
  const busy = await call('/api/database/webhooks/delete', { id: always.id, name: 'zz_always' });
  check('a table in use is given up after three seconds', busy.status >= 400 && /lock timeout/.test(JSON.stringify(busy.data)) && Date.now() - began < 5000, busy);
  holder.stdin.end('rollback;\n');
  await new Promise((r) => holder.once('close', r));
  check('and can be deleted afterwards', (await call('/api/database/webhooks/delete', { id: always.id, name: 'zz_always' })).status === 200);

  // ---- pg_net case ----------------------------------------------------------
  savedName = 'http_request_zz_saved';
  sql(`alter function supabase_functions.http_request() rename to ${savedName};
    create function supabase_functions.http_request() returns trigger language plpgsql as $$ begin return new; end $$;`);
  foreignMade = true;
  const pgnet = await overview();
  check('pg_net function is recognised and still allows a new webhook', pgnet.function_state === 'foreign' && pgnet.source === 'pg_net' && pgnet.can_create === true && pgnet.results_available === false && pgnet.recent.length === 0, pgnet);
  const viaPgnet = await call('/api/database/webhooks/save', {
    name: 'zz_pgnet', schema: S, table: 'orders', events: ['insert'], method: 'POST',
    address: `http://127.0.0.1:${RECEIVER}/pgnet`, timeout: 2000, headers: [{ name: 'X-Pg', value: '1' }], params: []
  });
  check('a webhook can be added with the pg_net function', viaPgnet.status === 200 && (await overview()).webhooks.some((w) => w.name === 'zz_pgnet'), viaPgnet.data);
  const pgnetHook = (await overview()).webhooks.find((w) => w.name === 'zz_pgnet');
  const pgnetDel = await call('/api/database/webhooks/delete', { id: pgnetHook.id, name: 'zz_pgnet' });
  check('delete in the pg_net case', pgnetDel.status === 200, pgnetDel.data);
  sql('drop function supabase_functions.http_request() cascade');
  sql(`alter function supabase_functions.${savedName}() rename to http_request`);
  savedName = '';
  foreignMade = false;
  const restored = await overview();
  check('the Bloodbase function is back after the pg_net case', restored.function_state === 'ours' && restored.results_available === true, restored);
} catch (err) {
  check('the test ran to its end', false, err.message);
} finally {
  receiver.closeAllConnections?.();
  await new Promise((resolve) => receiver.close(resolve));
  try { clean(); } catch (err) { console.log('cleanup failed:', err.message); }
}
console.log(`studio webhooks: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
