// HTTP checks of Authentication > OAuth Apps and OAuth Server: session and CSRF, disabled
// server on a fresh database, list/search/filter/paging, create/edit/delete, secret shown only
// once in create/regenerate answers, no leaks into list/logs/errors/SQL history/statements,
// validation shared with the OAuth server, and the read-only server page warnings.
//   node tests/oauth_apps.mjs <program>
// Uses ports 8710-8719 and database oauthui_w, created fresh (dropped first) on every run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const root = new URL('..', import.meta.url).pathname;
const bin = process.argv[2] && path.resolve(process.argv[2]);
if (!bin || !fs.existsSync(bin)) {
  console.log('usage: node tests/oauth_apps.mjs <program>');
  process.exit(2);
}
const envFile = Object.fromEntries(fs.readFileSync(path.join(root, 'tools/dev.env'), 'utf8')
  .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l.includes('='))
  .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const DB_CONTAINER = 'bloodbase-dev-db';
const DB = 'oauthui_w';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = 0, all = 0;
const check = (name, pass, detail = '') => {
  all++;
  if (pass) ok++;
  else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600));
};
const psql = (q, db = DB) => {
  const r = spawnSync('docker', ['exec', DB_CONTAINER, 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAtc', q],
    { encoding: 'utf8', maxBuffer: 16 << 20 });
  if (r.status !== 0) throw new Error(`psql failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const psqlTry = (q, db = DB) => {
  try { return { ok: true, out: psql(q, db) }; }
  catch (e) { return { ok: false, out: String(e.message || e.stderr) }; }
};
// The auth tables belong to supabase_auth_admin; seeding one uses that role.
const psqlAuth = (q) => {
  const r = spawnSync('docker', ['exec', DB_CONTAINER, 'psql', '-U', 'supabase_auth_admin', '-h', '127.0.0.1', '-d', DB, '-v', 'ON_ERROR_STOP=1', '-qAtc', q],
    { encoding: 'utf8', maxBuffer: 16 << 20 });
  if (r.status !== 0) throw new Error(`psql auth failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const b64 = (x) => Buffer.from(x).toString('base64url');
const jwt = (role) => {
  const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64(JSON.stringify({ role, iss: 'supabase', aud: 'authenticated', iat: 1700000000, exp: 4102444800 }));
  return `${h}.${p}.${crypto.createHmac('sha256', envFile.JWT_SECRET).update(`${h}.${p}`).digest('base64url')}`;
};
const sha = (s) => b64(crypto.createHash('sha256').update(s).digest());
function genEC(kid) {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, kid, alg: 'ES256', use: 'sig', key_ops: ['sign', 'verify'] };
}

const servers = [];
const work = fs.mkdtempSync(path.join(os.tmpdir(), `bb-oauthapps-${process.pid}-`));
async function startServer(port, extra = {}) {
  const log = path.join(work, `server-${port}.log`);
  const fd = fs.openSync(log, 'w');
  const env = {
    ...process.env, ...envFile,
    POSTGRES_DB: DB, BLOODBASE_PORT: String(port),
    DASHBOARD_USERNAME: 'owner', DASHBOARD_PASSWORD: 'correct-horse-battery',
    BLOODBASE_STORAGE_DIR: path.join(work, `store-${port}`),
    BLOODBASE_SETUP: 'true', BLOODBASE_SUPERVISE: 'false',
    BLOODBASE_QUEUES: 'false', BLOODBASE_CRON: 'false',
    BLOODBASE_REQUIRE_APIKEY: 'false',
    PGRST_DB_SCHEMAS: '', PGRST_DB_PRE_REQUEST: '', PGRST_DB_TX_END: '',
    ...extra
  };
  const proc = spawn(bin, [], { env, stdio: ['ignore', fd, fd] });
  const srv = { proc, base: `http://127.0.0.1:${port}`, log, port };
  servers.push(srv);
  for (let i = 0; i < 150; i++) {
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

let main = null;
try {
  // ---- fresh database on every run: nothing left from an earlier run may hide a fault ----
  psql(`drop database if exists ${DB} with (force)`, 'postgres');
  psql(`create database ${DB}`, 'postgres');
  psqlTry('create extension if not exists pg_stat_statements');

  // ---- switched off on a database where the server was never on ----
  const off = await startServer(8710, { GOTRUE_OAUTH_SERVER_ENABLED: 'false' });
  const offCookie = await login(off.base);
  const offCall = client(off.base, offCookie);
  const colBefore = psql("select count(*) from information_schema.columns where table_schema='auth' and table_name='oauth_authorizations' and column_name='session_id'");
  check('fresh database starts without oauth_authorizations.session_id', colBefore === '0', colBefore);
  const offInfo = await offCall('/api/oauth-server');
  check('server page works while off and names the settings',
    offInfo.status === 200 && offInfo.data.enabled === false && offInfo.data.authorization_path === '/oauth/consent' &&
    offInfo.data.public_url_warning === true && offInfo.data.id_token_warning === true &&
    /GOTRUE_OAUTH_SERVER_ENABLED/.test(offInfo.text) && /GOTRUE_JWT_KEYS/.test(offInfo.text), offInfo.data);
  const offList = await offCall('/api/oauth-apps');
  check('apps list while off explains how to switch on without a 500',
    offList.status === 200 && offList.data.enabled === false && /GOTRUE_OAUTH_SERVER_ENABLED=true/.test(offList.data.notice) &&
    Array.isArray(offList.data.rows) && offList.data.rows.length === 0 && offList.data.total === 0, offList.data);
  const offBodies = {
    '/api/oauth-apps/create': { client_name: 'off', redirect_uris: ['https://app.example/cb'], client_type: 'confidential' },
    '/api/oauth-apps/update': { client_id: '00000000-0000-4000-8000-000000000001', client_name: 'off' },
    '/api/oauth-apps/regenerate': { client_id: '00000000-0000-4000-8000-000000000001' },
    '/api/oauth-apps/delete': { client_id: '00000000-0000-4000-8000-000000000001' }
  };
  for (const [route, body] of Object.entries(offBodies)) {
    const r = await offCall(route, body);
    check(`while off ${route} changes nothing and is not a 500`, r.status === 400 && r.data.error === 'oauth_server_disabled', r.data);
  }
  const offRows = psqlTry("select count(*) from auth.oauth_clients");
  check('while off no client was created', !offRows.ok || offRows.out === '0', offRows.out);
  const colAfterOff = psql("select count(*) from information_schema.columns where table_schema='auth' and table_name='oauth_authorizations' and column_name='session_id'");
  check('while off the server still never added session_id', colAfterOff === '0', colAfterOff);
  await stopServer(off);

  // ---- session, CSRF header and API key on every route ----
  main = await startServer(8711, {
    GOTRUE_OAUTH_SERVER_ENABLED: 'true',
    GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION: 'true',
    GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH: '/oauth/consent',
    GOTRUE_JWT_KEYS: JSON.stringify([genEC('ui-es')]),
    SITE_URL: 'http://localhost:3000'
  });
  const cookie = await login(main.base);
  const call = client(main.base, cookie);
  const get = (p) => call(p);
  const routes = ['/api/oauth-apps', '/api/oauth-server', '/api/oauth-apps/create', '/api/oauth-apps/update', '/api/oauth-apps/regenerate', '/api/oauth-apps/delete'];
  for (const route of routes) {
    const isGet = route === '/api/oauth-apps' || route === '/api/oauth-server';
    const noSession = await fetch(main.base + route, isGet ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: '{}'
    });
    check(`no session on ${route}`, noSession.status === 401, noSession.status);
    if (!isGet) {
      const noHeader = await fetch(main.base + route, {
        method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}'
      });
      check(`no X-Bloodbase on ${route}`, noHeader.status === 403, noHeader.status);
      const apiKeyOnly = await fetch(main.base + route, {
        method: 'POST', headers: { apikey: jwt('service_role'), 'content-type': 'application/json', 'x-bloodbase': '1' }, body: '{}'
      });
      check(`API key does not work on ${route}`, apiKeyOnly.status === 401, apiKeyOnly.status);
    }
  }
  check('API key does not work on the apps list', (await fetch(main.base + '/api/oauth-apps', { headers: { apikey: jwt('service_role') } })).status === 401);
  check('API key does not work on the server page', (await fetch(main.base + '/api/oauth-server', { headers: { apikey: jwt('service_role') } })).status === 401);
  check('GET on a POST-only route is 404', (await get('/api/oauth-apps/create')).status === 404);

  // ---- server page: addresses, warnings and settings ----
  const info = await get('/api/oauth-server');
  const urls = (info.data.discovery || []).map((x) => x.url);
  check('oauth server page reports enabled state and path',
    info.status === 200 && info.data.enabled === true && info.data.dynamic_registration === true &&
    info.data.allow_dynamic_registration === true && info.data.authorization_path === '/oauth/consent', info.data);
  check('oauth server issuer and discovery addresses use public url',
    info.data.issuer === 'http://localhost:8000/auth/v1' &&
    urls.includes('http://localhost:8000/auth/v1/.well-known/oauth-authorization-server') &&
    urls.includes('http://localhost:8000/auth/v1/.well-known/openid-configuration') &&
    urls.includes('http://localhost:8000/.well-known/oauth-authorization-server/auth/v1') &&
    urls.includes('http://localhost:8000/auth/v1/.well-known/jwks.json'), { issuer: info.data.issuer, urls });
  check('default public url opened elsewhere warns; ES256 key clears ID token warning',
    info.data.public_url_default === true && info.data.opened_under === 'http://127.0.0.1:8711' &&
    info.data.public_url_warning === true && info.data.es256_signing_key === true && info.data.id_token_warning === false, info.data);
  check('server page names each setting variable',
    ['GOTRUE_OAUTH_SERVER_ENABLED', 'GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION', 'GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH',
      'SUPABASE_PUBLIC_URL', 'GOTRUE_JWT_KEYS', 'SITE_URL'].every((n) => info.text.includes(n)), info.text.slice(0, 400));

  // ---- empty list, then create confidential and public clients ----
  const emptyList = await get('/api/oauth-apps');
  check('apps list starts empty on the fresh database', emptyList.status === 200 && emptyList.data.enabled === true && emptyList.data.rows.length === 0 && emptyList.data.total === 0, emptyList.data);

  const createdConf = await call('/api/oauth-apps/create', {
    client_name: 'zz_conf', redirect_uris: ['https://app.example/cb', 'http://localhost:3000/cb'], client_type: 'confidential'
  });
  check('create confidential returns client id and one-time secret with no-store',
    createdConf.status === 200 && /^[0-9a-f-]{36}$/.test(createdConf.data.client_id || '') &&
    typeof createdConf.data.client_secret === 'string' && /^[A-Za-z0-9_-]{43}$/.test(createdConf.data.client_secret) &&
    createdConf.data.client_type === 'confidential' && createdConf.data.registration_type === 'manual' &&
    createdConf.headers.get('cache-control') === 'no-store', createdConf.data);
  const confId = createdConf.data.client_id;
  const confSecret1 = createdConf.data.client_secret;
  check('confidential secret stored only as a digest',
    psql(`select client_secret_hash from auth.oauth_clients where id='${confId}'`) === sha(confSecret1) &&
    psql(`select count(*) from auth.oauth_clients where client_secret_hash='${confSecret1}'`) === '0');

  const createdPub = await call('/api/oauth-apps/create', {
    client_name: "zz_pub <b> 'q' \"d\" 😀", redirect_uris: ['https://public.example/cb'], client_type: 'public'
  });
  check('create public has no client secret and no store leak',
    createdPub.status === 200 && !('client_secret' in createdPub.data) && createdPub.data.client_type === 'public' &&
    createdPub.data.token_endpoint_auth_method === 'none' && createdPub.headers.get('cache-control') === 'no-store', createdPub.data);
  const pubId = createdPub.data.client_id;
  check('public client has empty secret hash', psql(`select coalesce(client_secret_hash,'') from auth.oauth_clients where id='${pubId}'`) === '');

  // ---- validation comes from the OAuth server clients module ----
  const bads = [
    ['missing redirects', { client_name: 'no redir', client_type: 'public' }, 'bad_request'],
    ['empty redirects', { client_name: 'empty redir', redirect_uris: [], client_type: 'public' }, 'bad_request'],
    ['javascript redirect', { client_name: 'js', redirect_uris: ['javascript:alert(1)'], client_type: 'public' }, 'bad_request'],
    ['data redirect', { client_name: 'data', redirect_uris: ['data:text/html,x'], client_type: 'public' }, 'bad_request'],
    ['fragment redirect', { client_name: 'frag', redirect_uris: ['https://a.example/cb#x'], client_type: 'public' }, 'bad_request'],
    ['http on non-loopback', { client_name: 'evil', redirect_uris: ['http://evil.example/cb'], client_type: 'public' }, 'bad_request'],
    ['too many redirects', { client_name: 'many', redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a${i}.example/cb`), client_type: 'public' }, 'bad_request'],
    ['long name', { client_name: 'A'.repeat(1025), redirect_uris: ['https://a.example/cb'], client_type: 'public' }, 'bad_request'],
    ['bad type', { client_name: 'x', redirect_uris: ['https://a.example/cb'], client_type: 'weird' }, 'bad_request'],
    ['inconsistent method', { client_name: 'x', redirect_uris: ['https://a.example/cb'], client_type: 'confidential', token_endpoint_auth_method: 'none' }, 'bad_request']
  ];
  for (const [name, body, code] of bads) {
    const r = await call('/api/oauth-apps/create', body);
    check(`create refuses ${name}`, r.status === 400 && r.data.error === code, r.data);
  }
  const invalidJson = await call('/api/oauth-apps/create', '{not json');
  check('create refuses invalid JSON', invalidJson.status === 400, invalidJson.data);
  const nulName = await call('/api/oauth-apps/create', { client_name: 'zz_nul\u0000name', redirect_uris: ['https://a.example/cb'], client_type: 'public' });
  check('a NUL name is refused without a 500', nulName.status >= 400 && nulName.status < 500, nulName.data);

  // ---- list shape, search and filters ----
  const list1 = await get('/api/oauth-apps');
  const confRow = list1.data.rows.find((r) => r.client_id === confId);
  const pubRow = list1.data.rows.find((r) => r.client_id === pubId);
  check('list shows name, id, type, registration and created',
    list1.status === 200 && confRow && confRow.name === 'zz_conf' && confRow.client_type === 'confidential' &&
    confRow.registration_type === 'manual' && /^\d{4}-\d{2}-\d{2}T/.test(confRow.created_at) &&
    confRow.has_secret === true && Array.isArray(confRow.redirect_uris) && confRow.redirect_uris.length === 2 &&
    pubRow && pubRow.name.includes('<b>') && pubRow.client_type === 'public' && pubRow.has_secret === false, list1.data);
  check('list answer has no secret or hash field',
    !list1.text.includes(confSecret1) && !/"client_secret"/.test(list1.text) && !/"client_secret_hash"/.test(list1.text) && !list1.text.includes(sha(confSecret1)));

  await call('/api/oauth-apps/create', { client_name: 'zz_pct%_app', redirect_uris: ['https://pct.example/cb'], client_type: 'public' });
  check('search matches name', (await get('/api/oauth-apps?q=zz_conf')).data.rows.length === 1);
  check('search matches client id part', (await get(`/api/oauth-apps?q=${confId.slice(0, 8)}`)).data.rows.some((r) => r.client_id === confId));
  const pct = await get('/api/oauth-apps?q=' + encodeURIComponent('%_'));
  check('search escapes percent and underscore', pct.data.rows.length === 1 && pct.data.rows[0].name === 'zz_pct%_app', pct.data.rows);

  const dynReg = await fetch(main.base + '/auth/v1/oauth/clients/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'zz_dyn <img src=x onerror=alert(1)>', redirect_uris: ['https://dyn.example/cb'], client_type: 'public', client_uri: 'https://dyn.example', logo_uri: 'https://dyn.example/logo.png' })
  });
  const dynData = await dynReg.json().catch(() => ({}));
  check('dynamic registration adds a dynamic client', dynReg.status === 201 && /^[0-9a-f-]{36}$/.test(dynData.client_id || ''), dynData);
  const dynId = dynData.client_id;
  check('filter by dynamic registration', (await get('/api/oauth-apps?registration=dynamic')).data.rows.every((r) => r.registration_type === 'dynamic') &&
    (await get('/api/oauth-apps?registration=dynamic')).data.rows.some((r) => r.client_id === dynId));
  check('filter by manual registration excludes dynamic', (await get('/api/oauth-apps?registration=manual')).data.rows.every((r) => r.registration_type === 'manual'));
  check('filter by type public / confidential', (await get('/api/oauth-apps?type=public')).data.rows.every((r) => r.client_type === 'public') &&
    (await get('/api/oauth-apps?type=confidential')).data.rows.every((r) => r.client_type === 'confidential'));
  check('invalid filters are refused', (await get('/api/oauth-apps?type=weird')).status === 400 && (await get('/api/oauth-apps?registration=api')).status === 400);

  // ---- update shares OAuth server rules and transitions ----
  const confHashBefore = psql(`select client_secret_hash from auth.oauth_clients where id='${confId}'`);
  const upd = await call('/api/oauth-apps/update', {
    client_id: confId, client_name: 'zz_conf_renamed', redirect_uris: ['https://app.example/new'], client_type: 'confidential'
  });
  check('update changes name and redirect uris without returning a secret',
    upd.status === 200 && upd.data.client_name === 'zz_conf_renamed' && upd.data.redirect_uris.length === 1 &&
    upd.data.redirect_uris[0] === 'https://app.example/new' && !('client_secret' in upd.data) &&
    psql(`select client_secret_hash from auth.oauth_clients where id='${confId}'`) === confHashBefore, upd.data);
  const badUpd = await call('/api/oauth-apps/update', { client_id: confId, redirect_uris: ['http://evil.example/cb'] });
  check('update refuses an invalid redirect uri', badUpd.status === 400, badUpd.data);
  check('update unknown client is refused', (await call('/api/oauth-apps/update', { client_id: '00000000-0000-4000-8000-000000000001', client_name: 'x' })).data.error === 'not_found');
  check('update invalid id is refused', (await call('/api/oauth-apps/update', { client_id: 'not-a-uuid', client_name: 'x' })).status === 400);

  // ---- regenerate secret ----
  const regen = await call('/api/oauth-apps/regenerate', { client_id: confId });
  const confSecret2 = regen.data.client_secret;
  check('regenerate returns a new secret with no-store and updates the digest',
    regen.status === 200 && typeof confSecret2 === 'string' && confSecret2 !== confSecret1 && regen.headers.get('cache-control') === 'no-store' &&
    psql(`select client_secret_hash from auth.oauth_clients where id='${confId}'`) === sha(confSecret2), regen.data);
  check('regenerate refuses a public client', (await call('/api/oauth-apps/regenerate', { client_id: pubId })).status === 400);
  check('regenerate unknown client is refused', (await call('/api/oauth-apps/regenerate', { client_id: '00000000-0000-4000-8000-000000000001' })).status === 400);
  check('list still has no secret after regenerate', !(await get('/api/oauth-apps')).text.includes(confSecret2));

  // confidential -> public drops the hash; public -> confidential needs regenerate.
  const toPub = await call('/api/oauth-apps/update', { client_id: confId, client_type: 'public' });
  check('changing to public drops the secret hash', toPub.status === 200 && toPub.data.client_type === 'public' &&
    toPub.data.token_endpoint_auth_method === 'none' && psql(`select coalesce(client_secret_hash,'') from auth.oauth_clients where id='${confId}'`) === '', toPub.data);
  const toConf = await call('/api/oauth-apps/update', { client_id: confId, client_type: 'confidential' });
  check('changing to confidential has no secret until regenerate', toConf.status === 200 && toConf.data.client_type === 'confidential' &&
    psql(`select coalesce(client_secret_hash,'') from auth.oauth_clients where id='${confId}'`) === '', toConf.data);
  const regen2 = await call('/api/oauth-apps/regenerate', { client_id: confId });
  const confSecret3 = regen2.data.client_secret;
  check('regenerate after returning to confidential issues a secret', regen2.status === 200 && typeof confSecret3 === 'string' && confSecret3.length === 43 &&
    psql(`select client_secret_hash from auth.oauth_clients where id='${confId}'`) === sha(confSecret3), regen2.data);

  // ---- delete ----
  const del = await call('/api/oauth-apps/delete', { client_id: pubId });
  check('delete soft-deletes and clears secret hash', del.status === 200 && del.data.done === true &&
    psql(`select deleted_at is not null and client_secret_hash is null from auth.oauth_clients where id='${pubId}'`) === 't', del.data);
  check('deleted client leaves the list', !(await get('/api/oauth-apps?q=' + pubId.slice(0, 8))).data.rows.some((r) => r.client_id === pubId));
  check('deleting the same client again is refused', (await call('/api/oauth-apps/delete', { client_id: pubId })).data.error === 'not_found');
  check('deleting invalid id is refused', (await call('/api/oauth-apps/delete', { client_id: "x'; drop" })).status === 400);

  // ---- pages of 100 ----
  psqlAuth(`insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name, client_type, token_endpoint_auth_method)
    select gen_random_uuid(), 'manual', '["https://app.example/cb"]', '["authorization_code","refresh_token"]',
      'zz_page_' || lpad(i::text, 3, '0'), 'confidential', 'client_secret_basic'
    from generate_series(1, 101) i`);
  const page0 = await get('/api/oauth-apps?q=zz_page&page=0');
  const page1 = await get('/api/oauth-apps?q=zz_page&page=1');
  const page2 = await get('/api/oauth-apps?q=zz_page&page=2');
  const ids0 = new Set(page0.data.rows.map((r) => r.client_id));
  const ids1 = new Set(page1.data.rows.map((r) => r.client_id));
  check('pages hold 100 then the remainder with a total',
    page0.data.rows.length === 100 && page0.data.total === 101 && page1.data.rows.length === 1 && page1.data.total === 101 &&
    page2.data.rows.length === 0 && page2.data.total === 101 &&
    [...ids1].every((id) => !ids0.has(id)), { p0: page0.data.rows.length, p1: page1.data.rows.length, total: page0.data.total });

  // ---- secret never in logs, server output, SQL history or pg_stat_statements ----
  await sleep(150);
  const secrets = [confSecret1, confSecret2, confSecret3];
  const leaked = (text) => secrets.some((s) => text.includes(s));
  const logs = await get('/api/logs/list');
  check('request log has no client secret', !leaked(logs.text), logs.text.slice(0, 300));
  check('server log has no client secret', !leaked(fs.readFileSync(main.log, 'utf8')));
  const history = psqlTry("select coalesce(string_agg(body || ' ' || coalesce(error,''), ' '), '') from bloodbase.sql_history");
  check('SQL history has no client secret', !history.ok || !leaked(history.out), history.out);
  const statements = psqlTry("select coalesce(string_agg(query, ' '), '') from pg_stat_statements");
  check('pg_stat_statements has no client secret', !statements.ok || !leaked(statements.out), statements.out);
  check('error answers echo no client secret',
    !leaked((await call('/api/oauth-apps/update', { client_id: confId, redirect_uris: ['javascript:alert(1)'] })).text) &&
    !leaked((await call('/api/oauth-apps/regenerate', { client_id: '00000000-0000-4000-8000-000000000001' })).text));
  await stopServer(main);

  // ---- configured public url clears that warning; missing ES256 key warns about ID tokens ----
  const noKey = await startServer(8712, {
    GOTRUE_OAUTH_SERVER_ENABLED: 'true',
    SUPABASE_PUBLIC_URL: 'http://127.0.0.1:8712',
    SITE_URL: 'http://localhost:3000'
  });
  const nkCookie = await login(noKey.base);
  const nkCall = client(noKey.base, nkCookie);
  const nkInfo = await nkCall('/api/oauth-server');
  check('configured public url clears the default warning', nkInfo.status === 200 && nkInfo.data.public_url_warning === false &&
    nkInfo.data.public_url_default === false && nkInfo.data.issuer === 'http://127.0.0.1:8712/auth/v1', nkInfo.data);
  check('missing ES256 signing key warns that ID tokens are off', nkInfo.data.es256_signing_key === false && nkInfo.data.id_token_warning === true, nkInfo.data);
  await stopServer(noKey);
} catch (err) {
  check('the HTTP suite ran to its end', false, err.stack || err.message);
} finally {
  for (const srv of servers) await stopServer(srv);
  try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
}
console.log(`oauth apps HTTP: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
