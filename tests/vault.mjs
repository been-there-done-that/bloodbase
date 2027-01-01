// HTTP checks of the Vault dashboard pages: extension state, install, CRUD, search, paging of
// 100, reveal with no-store, hostile values, secret leakage into logs/statements/history, session
// and CSRF, REST rights for anon/authenticated, and a plain postgres:17-alpine container.
//   node tests/vault.mjs <program>
// Uses ports 8690-8699 and database vault_w; starts and removes its own postgres container.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const root = new URL('..', import.meta.url).pathname;
const bin = process.argv[2] && path.resolve(process.argv[2]);
if (!bin || !fs.existsSync(bin)) {
  console.log('usage: node tests/vault.mjs <program>');
  process.exit(2);
}
const envFile = Object.fromEntries(fs.readFileSync(path.join(root, 'tools/dev.env'), 'utf8')
  .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l.includes('='))
  .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const DB_CONTAINER = 'bloodbase-dev-db';
const DB = 'vault_w';
const PLAIN = `vault_plain_${process.pid}`;
const PLAIN_PORT = 8698;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = 0, all = 0;
const check = (name, pass, detail = '') => {
  all++;
  if (pass) ok++;
  else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600));
};
const psql = (q, container = DB_CONTAINER, db = DB) => {
  const r = spawnSync('docker', ['exec', container, 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAtc', q],
    { encoding: 'utf8', maxBuffer: 16 << 20 });
  if (r.status !== 0) throw new Error(`psql failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const psqlTry = (q, container = DB_CONTAINER, db = DB) => {
  try { return { ok: true, out: psql(q, container, db) }; }
  catch (e) { return { ok: false, out: String(e.message || e.stderr) }; }
};
const b64 = (x) => Buffer.from(x).toString('base64url');
const jwt = (role) => {
  const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64(JSON.stringify({ role, iss: 'supabase', aud: 'authenticated', iat: 1700000000, exp: 4102444800 }));
  return `${h}.${p}.${crypto.createHmac('sha256', envFile.JWT_SECRET).update(`${h}.${p}`).digest('base64url')}`;
};
const servers = [];
let plainStarted = false;
const work = fs.mkdtempSync(path.join(os.tmpdir(), `bb-vault-${process.pid}-`));

async function startServer(port, extra = {}) {
  const log = path.join(work, `server-${port}.log`);
  const fd = fs.openSync(log, 'w');
  const env = {
    ...process.env, ...envFile,
    POSTGRES_DB: DB, BLOODBASE_PORT: String(port),
    DASHBOARD_USERNAME: 'owner', DASHBOARD_PASSWORD: 'correct-horse-battery',
    BLOODBASE_STORAGE_DIR: path.join(work, `store-${port}`),
    BLOODBASE_SETUP: 'false', BLOODBASE_SUPERVISE: 'false',
    BLOODBASE_QUEUES: 'false', BLOODBASE_CRON: 'false',
    BLOODBASE_REQUIRE_APIKEY: 'false',
    PGRST_DB_SCHEMAS: '', PGRST_DB_PRE_REQUEST: '', PGRST_DB_TX_END: '',
    ...extra
  };
  const proc = spawn(bin, [], { env, stdio: ['ignore', fd, fd] });
  const srv = { proc, base: `http://127.0.0.1:${port}`, log, port };
  servers.push(srv);
  for (let i = 0; i < 120; i++) {
    if (proc.exitCode !== null) break;
    try { if ((await fetch(srv.base + '/health')).ok) return srv; } catch {}
    await sleep(50);
  }
  throw new Error(`server ${port} did not start: ${fs.readFileSync(log, 'utf8')}`);
}
async function stopServer(srv) {
  if (!srv || srv.proc.exitCode !== null) return;
  const done = new Promise((r) => srv.proc.once('exit', r));
  srv.proc.kill('SIGTERM');
  await Promise.race([done, sleep(2000)]);
  if (srv.proc.exitCode === null) { try { srv.proc.kill('SIGKILL'); } catch {} await Promise.race([done, sleep(1000)]); }
}
async function login(base) {
  const r = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' },
    body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' })
  });
  if (r.status !== 200) throw new Error(`login ${r.status}: ${await r.text()}`);
  return (r.headers.get('set-cookie') ?? '').split(';')[0];
}
function client(base, cookie) {
  return async function call(p, body, headers = {}) {
    const init = body === undefined
      ? { headers: { cookie, ...headers } }
      : { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-bloodbase': '1', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) };
    const r = await fetch(base + p, init);
    const text = await r.text();
    let data = text;
    try { data = JSON.parse(text); } catch {}
    return { status: r.status, data, text, headers: r.headers };
  };
}
const cleanSecrets = () => psqlTry(`delete from vault.secrets where coalesce(name,'') like 'zz_v%'`);

try {
  // The test starts from a database with the extension available but not installed.
  psqlTry('drop extension if exists supabase_vault cascade');
  psqlTry('create extension if not exists pg_stat_statements');
  const main = await startServer(8690);
  const cookie = await login(main.base);
  const call = client(main.base, cookie);
  const get = (p) => call(p);
  const refused = (name, r, code = '') => check(name, r.status === 400 && (code === '' || r.data?.error === code), r.data);

  // ---- session and CSRF on every route -------------------------------------
  const routes = ['/api/vault', '/api/vault/install', '/api/vault/create', '/api/vault/update', '/api/vault/delete', '/api/vault/reveal'];
  for (const route of routes) {
    const noSession = await fetch(main.base + route, route === '/api/vault' ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: '{}'
    });
    check(`no session on ${route}`, noSession.status === 401);
    if (route !== '/api/vault') {
      const noHeader = await fetch(main.base + route, {
        method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}'
      });
      check(`no X-Bloodbase on ${route}`, noHeader.status === 403);
      const apiKeyOnly = await fetch(main.base + route, {
        method: 'POST', headers: { apikey: jwt('service_role'), 'content-type': 'application/json', 'x-bloodbase': '1' }, body: '{}'
      });
      check(`API key does not work on ${route}`, apiKeyOnly.status === 401);
    }
  }
  check('API key does not work on the list route', (await fetch(main.base + '/api/vault', { headers: { apikey: jwt('service_role') } })).status === 401);
  check('GET on a POST-only route is 404', (await get('/api/vault/reveal')).status === 404);

  // ---- available but not installed -----------------------------------------
  const avail = await get('/api/vault');
  check('extension available but not installed', avail.status === 200 && avail.data.state === 'available' && avail.data.available === true && avail.data.installed === false && avail.data.usable === false && avail.data.rows.length === 0, avail.data);
  refused('create is refused before install', await call('/api/vault/create', { name: 'zz_v_early', description: '', value: 'x' }), 'vault_unavailable');
  const installed = await call('/api/vault/install', {});
  check('install button installs supabase_vault', installed.status === 200 && installed.data.state === 'installed' && installed.data.usable === true && installed.data.version !== '', installed.data);
  refused('install refuses a second time', await call('/api/vault/install', {}), 'already_installed');
  const acl = psql("select coalesce(array_to_string(nspacl,','),'') || '|' || coalesce(array_to_string(relacl,','),'') from pg_namespace n left join pg_class c on c.relnamespace=n.oid and c.relname='secrets' where n.nspname='vault'");
  check('the extension ACLs are left alone', !/anon|authenticated/.test(acl), acl);

  // ---- hostile names, descriptions and values -------------------------------
  const marker = `ZZ_VAULT_MARKER_${crypto.randomBytes(8).toString('hex')}`;
  const value = `${marker} 'quoted' "double" \\ slash\nsecond line 😀`;
  const name = `zz_v 'q' "d" \\ %_ 😀`;
  const description = `desc ZZ_VAULT_DESC_${crypto.randomBytes(4).toString('hex')} 'q' \n 😀`;
  const created = await call('/api/vault/create', { name, description, value });
  check('create stores quotes, emoji, line breaks and a marker value', created.status === 200 && /^[0-9a-f-]{36}$/.test(created.data.id || ''), created.data);
  const id = created.data.id;
  const list = await get('/api/vault');
  const row = list.data.rows.find((r) => r.id === id);
  check('list has name, description, id, created and updated and never the value',
    list.status === 200 && !!row && row.name === name && row.description === description &&
    /^\d{4}-\d{2}-\d{2}T/.test(row.created) && /^\d{4}-\d{2}-\d{2}T/.test(row.updated) &&
    !list.text.includes(marker), row);
  check('the list answer carries no decrypted_secret field', !/"decrypted_secret"|"value"|"secret"/.test(list.text), list.text.slice(0, 300));
  const rev = await call('/api/vault/reveal', { id });
  check('one POST returns the exact value with no-store', rev.status === 200 && rev.data.value === value && rev.headers.get('cache-control') === 'no-store', rev.data);
  check('the reveal route does not return it on GET', (await get('/api/vault/reveal')).status === 404);
  check('reveal refuses an unknown id', (await call('/api/vault/reveal', { id: '00000000-0000-4000-8000-000000000000' })).status === 400);

  // ---- no value in request log, server log, SQL history or pg_stat_statements
  await sleep(200);
  const logs = await get('/api/logs/list');
  check('the request log has no secret value', !logs.text.includes(marker), logs.text.slice(0, 300));
  check('the server log has no secret value', !fs.readFileSync(main.log, 'utf8').includes(marker));
  const statements = psql("select coalesce(string_agg(query, ' '), '') from pg_stat_statements");
  check('pg_stat_statements has no secret value in query text', !statements.includes(marker));
  const history = psqlTry("select coalesce(string_agg(body, ' '), '') from bloodbase.sql_history");
  check('the SQL history has no secret value', !history.ok || !history.out.includes(marker));

  // ---- clear errors on hostile input ---------------------------------------
  const badNul = await call('/api/vault/create', { name: 'zz_v_nul', description: '', value: `${marker}\u0000` });
  refused('a NUL in the value is refused', badNul, 'bad_value');
  check('the value error does not echo the value', !badNul.text.includes(marker), badNul.text);
  refused('an empty value is refused', await call('/api/vault/create', { name: 'zz_v_empty', description: '', value: '' }), 'bad_value');
  refused('a duplicate name is refused', await call('/api/vault/create', { name, description: '', value: 'x' }), 'name_taken');
  refused('an empty name is refused', await call('/api/vault/create', { name: '   ', description: '', value: 'x' }), 'bad_name');
  refused('a name over 255 bytes is refused', await call('/api/vault/create', { name: 'n'.repeat(256), description: '', value: 'x' }), 'bad_name');
  refused('a description over 4096 bytes is refused', await call('/api/vault/create', { name: 'zz_v_longdesc', description: 'd'.repeat(4097), value: 'x' }), 'too_large');
  const maxName = await call('/api/vault/create', { name: 'n'.repeat(255), description: 'd'.repeat(4096), value: 'x' });
  check('255-byte name and 4096-byte description store', maxName.status === 200);
  if (maxName.status === 200) await call('/api/vault/delete', { id: maxName.data.id });
  const big = `${'A'.repeat(65536)}${marker}`;
  const bigCreated = await call('/api/vault/create', { name: 'zz_v_64k', description: '64 KB', value: big });
  check('a 64 KB value stores', bigCreated.status === 200, bigCreated.data);
  const bigRev = await call('/api/vault/reveal', { id: bigCreated.data.id });
  check('a 64 KB value is revealed exactly', bigRev.status === 200 && bigRev.data.value === big && bigRev.data.value.length === 65536 + marker.length, { len: bigRev.data.value?.length });
  refused('a value over 1 MB is refused', await call('/api/vault/create', { name: 'zz_v_huge', description: '', value: 'x'.repeat(1_048_577) }), 'too_large');
  check('refused creates left no extra rows', psql("select count(*) from vault.secrets where coalesce(name,'') like 'zz_v%'") === '2');

  // ---- update keeps or replaces the value ----------------------------------
  const updated = await call('/api/vault/update', { id, name: 'zz_v_renamed', description: 'new desc', value: `${marker} updated` });
  check('update changes name, description and value', updated.status === 200 && psql("select name || '|' || description from vault.secrets where name = 'zz_v_renamed'") === 'zz_v_renamed|new desc', updated.data);
  check('update reveals the new value', (await call('/api/vault/reveal', { id })).data.value === `${marker} updated`);
  const keep = await call('/api/vault/update', { id, name: 'zz_v_renamed', description: 'new desc', value: null });
  check('update without a value keeps the stored secret', keep.status === 200 && (await call('/api/vault/reveal', { id })).data.value === `${marker} updated`);
  refused('update with an empty value is refused', await call('/api/vault/update', { id, value: '' }), 'bad_value');
  refused('update to an existing name is refused', await call('/api/vault/update', { id, name: 'zz_v_64k' }), 'name_taken');
  refused('update of an unknown id is refused', await call('/api/vault/update', { id: '00000000-0000-4000-8000-000000000000', name: 'zz_v_none' }), 'not_found');
  refused('an invalid UUID is refused', await call('/api/vault/reveal', { id: "1'; select 1--" }), 'bad_request');
  check('the request log still has no marker after updates', !(await get('/api/logs/list')).text.includes(marker));

  // ---- search, escaped wildcards, pages of 100 ------------------------------
  await call('/api/vault/create', { name: 'zz_v_search100%_', description: 'needle in desc', value: 's1' });
  await call('/api/vault/create', { name: 'zz_v_plain', description: '100% literal', value: 's2' });
  await call('/api/vault/create', { name: 'zz_v_alpha', description: 'another', value: 's3' });
  const foundNeedle = await get('/api/vault?q=needle');
  check('search matches description', foundNeedle.data.rows.length === 1 && foundNeedle.data.rows[0].name === 'zz_v_search100%_', foundNeedle.data);
  const foundPct = await get(`/api/vault?q=${encodeURIComponent('100%_')}`);
  check('search escapes % and _', foundPct.data.rows.length === 1 && foundPct.data.rows[0].name === 'zz_v_search100%_', foundPct.data);
  for (let i = 0; i < 100; i++) {
    await call('/api/vault/create', { name: `zz_v_pg${String(i).padStart(3, '0')}`, description: `page ${i}`, value: `v${i}` });
  }
  const page0 = await get('/api/vault?q=zz_v_pg&page=0');
  const page1 = await get('/api/vault?q=zz_v_pg&page=1');
  check('pages hold 100 and then the remainder with a total',
    page0.data.rows.length === 100 && page0.data.total === 100 && page1.data.rows.length === 0,
    { p0: page0.data.rows.length, p1: page1.data.rows.length, total: page0.data.total });
  const mixed = await get('/api/vault?page=0');
  check('all secrets page at 100 rows with a total of 105', mixed.data.rows.length === 100 && mixed.data.total === 105, { rows: mixed.data.rows.length, total: mixed.data.total });
  const second = await get('/api/vault?page=1');
  check('the second page holds the remaining 5', second.data.rows.length === 5 && second.data.rows.every((r) => !mixed.data.rows.some((m) => m.id === r.id)), second.data.rows.length);

  // ---- delete ---------------------------------------------------------------
  const del = await call('/api/vault/delete', { id });
  check('delete removes one secret', del.status === 200 && psql("select count(*) from vault.secrets where name = 'zz_v_renamed'") === '0', del.data);
  refused('deleting the same secret again is refused', await call('/api/vault/delete', { id }), 'not_found');
  refused('deleting an invalid id is refused', await call('/api/vault/delete', { id: 'not-a-uuid' }), 'bad_request');

  // ---- REST roles with PGRST_DB_SCHEMAS=vault -------------------------------
  const restSrv = await startServer(8691, { PGRST_DB_SCHEMAS: 'vault' });
  const restCall = async (path, role, body) => {
    const headers = { apikey: jwt('anon') };
    if (role !== 'anon') headers.authorization = `Bearer ${jwt(role)}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(restSrv.base + path, {
      method: body === undefined ? 'GET' : 'POST', headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: r.status, text: await r.text() };
  };
  for (const role of ['anon', 'authenticated']) {
    const t = await restCall('/rest/v1/secrets', role);
    const v = await restCall('/rest/v1/decrypted_secrets', role);
    const c = await restCall('/rest/v1/rpc/create_secret', role, { new_secret: `${marker}_rest`, new_name: 'zz_v_rest' });
    check(`${role} gets nothing from REST vault tables`, t.status === 403 && v.status === 403 && !t.text.includes(marker) && !v.text.includes(marker), [t.status, v.status]);
    check(`${role} cannot create a secret through REST`, c.status !== 200 && !c.text.includes(marker) && psql("select count(*) from vault.secrets where name='zz_v_rest'") === '0', c);
  }
  await stopServer(restSrv);
  await stopServer(main);

  // ---- plain postgres:17-alpine with no Vault extension ---------------------
  const startPlain = spawnSync('docker', ['run', '-d', '--name', PLAIN, '-e', 'POSTGRES_PASSWORD=spec',
    '-p', `127.0.0.1:${PLAIN_PORT}:5432`, 'postgres:17-alpine'], { encoding: 'utf8' });
  if (startPlain.status === 0) {
    plainStarted = true;
    let ready = false;
    for (let i = 0; i < 80; i++) {
      if (spawnSync('docker', ['exec', PLAIN, 'pg_isready', '-U', 'postgres'], { encoding: 'utf8' }).status === 0) { ready = true; break; }
      await sleep(100);
    }
    check('plain postgres container is ready', ready);
    const plainSrv = await startServer(8692, {
      POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: String(PLAIN_PORT), POSTGRES_DB: 'postgres',
      POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'spec', BLOODBASE_SETUP: 'true'
    });
    const pcookie = await login(plainSrv.base);
    const pcall = client(plainSrv.base, pcookie);
    const state = await pcall('/api/vault');
    check('plain postgres reports Vault unavailable and nothing else',
      state.status === 200 && state.data.state === 'unavailable' && state.data.available === false &&
      state.data.usable === false && state.data.rows.length === 0 && /supabase_vault/.test(state.data.notice), state.data);
    refused('install is refused on plain postgres', await pcall('/api/vault/install', {}), 'vault_unavailable');
    refused('create is refused on plain postgres', await pcall('/api/vault/create', { name: 'zz_v_plain', description: '', value: 'x' }), 'vault_unavailable');
    refused('reveal is refused on plain postgres', await pcall('/api/vault/reveal', { id: '00000000-0000-4000-8000-000000000000' }), 'vault_unavailable');
    check('no secrets table exists on plain postgres', psqlTry("select to_regclass('vault.secrets')", PLAIN, 'postgres').out === '');
    await stopServer(plainSrv);
  } else {
    check('plain postgres container starts', false, startPlain.stderr);
  }
} catch (err) {
  check('the HTTP suite ran to its end', false, err.stack || err.message);
} finally {
  for (const srv of servers) await stopServer(srv);
  if (plainStarted) spawnSync('docker', ['rm', '-f', PLAIN], { encoding: 'utf8' });
  try { cleanSecrets(); } catch (err) { console.log('cleanup failed:', err.message); }
  try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
}
console.log(`vault HTTP: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
