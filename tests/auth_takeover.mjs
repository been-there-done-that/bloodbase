// Account takeover and hardening checks for the login service. Starts its own servers, one at a
// time, on port 8143 (binary: AUTH_BIN, default /tmp/bloodbase-8143), with fake providers and
// fake mail servers. Build first: blood build -o /tmp/bloodbase-8143
// Run one group with: node tests/auth_takeover.mjs oauth|accounts|mfa|smtp|config
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BIN = process.env.AUTH_BIN || '/tmp/bloodbase-8143';
const PORT = Number(process.env.AUTH_PORT || 8143);
const BASE = `http://127.0.0.1:${PORT}/auth/v1`;
const DB = process.env.POSTGRES_DB || 'auth_b';
const SECRET = 'reallyreallyreallyreallyverysafe';
const GROUPS = process.argv.slice(2).length ? process.argv.slice(2) : ['oauth', 'accounts', 'mfa', 'smtp', 'config', 'signup'];
const run = Date.now();

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) passed++;
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).slice(0, 300) : ''}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function sql(q, user = 'postgres') {
  return execFileSync('psql', ['-h', '127.0.0.1', '-p', '5455', '-U', user, '-d', DB, '-tA', '-c', q], {
    env: { ...process.env, PGPASSWORD: 'spec' }, encoding: 'utf8'
  }).trim();
}
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);
function hs(payload) {
  const i = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`;
  return `${i}.${crypto.createHmac('sha256', SECRET).update(i).digest('base64url')}`;
}
const svc = hs({ role: 'service_role', aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 });
const claimsOf = (t) => { try { return JSON.parse(Buffer.from(String(t).split('.')[1], 'base64url')); } catch { return {}; } };

async function call(method, p, body, token, ms = 30000) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(ms) });
    const text = await r.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: r.status, body: parsed, location: r.headers.get('location') || '' };
  } catch (e) { return { status: 0, body: String(e), location: '' }; }
}

// --- server under test ---------------------------------------------------
let server = null, serverErr = '';
const baseEnv = () => ({
  PATH: process.env.PATH, HOME: process.env.HOME,
  POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '5455', POSTGRES_DB: DB, POSTGRES_PASSWORD: 'spec',
  JWT_SECRET: SECRET, BLOODBASE_PORT: String(PORT), BLOODBASE_WORKERS: '8', BLOODBASE_SUPERVISE: 'false',
  BLOODBASE_REQUIRE_APIKEY: 'false', SITE_URL: 'http://localhost:3000', SUPABASE_PUBLIC_URL: `http://127.0.0.1:${PORT}`
});
async function portBusy() {
  try { await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(500) }); return true; } catch { return false; }
}
async function start(env) {
  if (await portBusy()) throw new Error(`port ${PORT} is in use`);
  serverErr = '';
  server = spawn(BIN, [], { env: { ...baseEnv(), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', d => { serverErr += d; });
  for (let i = 0; i < 80; i++) {
    if (server.exitCode !== null) break;
    if (await portBusy()) return true;
    await sleep(100);
  }
  return false;
}
async function stop() {
  if (!server) return;
  const s = server; server = null;
  if (s.exitCode === null) {
    s.kill('SIGTERM');
    await new Promise(r => { const t = setTimeout(() => { s.kill('SIGKILL'); r(); }, 4000); s.once('exit', () => { clearTimeout(t); r(); }); });
  }
}
process.on('exit', () => { if (server && server.exitCode === null) server.kill('SIGKILL'); });

// --- fake mail server ----------------------------------------------------
async function mailSink(host = '127.0.0.1', mode = 'plain') {
  const box = { messages: [], connections: 0, socks: new Set() };
  const s = net.createServer(sock => {
    box.connections++; box.socks.add(sock);
    sock.on('error', () => {}); sock.on('close', () => box.socks.delete(sock));
    if (mode === 'silent') return;
    if (mode === 'endless') {
      const t = setInterval(() => sock.write('220-more\r\n'), 20);
      sock.on('close', () => clearInterval(t));
      return;
    }
    let data = false, lines = [], buf = '';
    sock.write('220 sink\r\n');
    sock.on('data', d => {
      buf += d;
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data) {
          if (line === '.') { data = false; box.messages.push(lines.join('\n')); lines = []; sock.write('250 ok\r\n'); }
          else lines.push(line);
        } else if (/^EHLO/i.test(line)) sock.write('250-sink\r\n250 OK\r\n');
        else if (/^DATA/i.test(line)) { data = true; sock.write('354 go\r\n'); }
        else if (/^QUIT/i.test(line)) sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
    });
  });
  await new Promise(r => s.listen(0, host, r));
  box.port = s.address().port;
  box.close = () => { for (const c of box.socks) c.destroy(); s.close(); };
  box.link = async (to, type) => {
    for (let i = 0; i < 50; i++) {
      for (const m of [...box.messages].reverse()) {
        const hit = m.includes(to) && m.match(new RegExp(`verify\\?token=([A-Za-z0-9]+)&(?:amp;)?type=${type}`));
        if (hit) return hit[1];
      }
      await sleep(100);
    }
    return '';
  };
  return box;
}

// --- fake OpenID providers ------------------------------------------------
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' };
const TID = '11111111-2222-3333-4444-555555555555';
function idToken(claims) {
  const i = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64(claims)}`;
  return `${i}.${crypto.sign('sha256', Buffer.from(i), rsa.privateKey).toString('base64url')}`;
}
async function fakeProvider() {
  const f = { codes: new Map(), hits: {}, tokenDelay: 0, jwksDelay: 0, discoveryDown: false };
  const json = (res, v, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
  const s = http.createServer(async (req, res) => {
    const u = new URL(req.url, f.base);
    f.hits[u.pathname] = (f.hits[u.pathname] || 0) + 1;
    let body = ''; for await (const c of req) body += c;
    const disco = u.pathname.match(/^\/(fake|slow|az|azt)(\/v2\.0)?\/\.well-known\/openid-configuration$/);
    if (disco) {
      if (f.discoveryDown) return json(res, {}, 500);
      const p = disco[1];
      const issuer = p === 'az' ? `${f.base}/{tenantid}/v2.0` : p === 'azt' ? `${f.base}/${TID}/v2.0` : `${f.base}/${p}`;
      return json(res, { issuer, authorization_endpoint: `${f.base}/${p}/authorize`, token_endpoint: `${f.base}/${p}/token`, userinfo_endpoint: `${f.base}/${p}/userinfo`, jwks_uri: `${f.base}/${p}/jwks` });
    }
    if (u.pathname.endsWith('/jwks')) { await sleep(f.jwksDelay); return json(res, { keys: [jwk] }); }
    if (u.pathname.endsWith('/token')) {
      const code = new URLSearchParams(body).get('code');
      await sleep(f.tokenDelay);
      const sc = f.codes.get(code);
      if (!sc) return json(res, { error: 'invalid_grant' }, 400);
      return json(res, { access_token: code, id_token: sc.claims ? idToken({ nonce: sc.nonce, ...sc.claims }) : undefined });
    }
    if (u.pathname.endsWith('/userinfo')) {
      const sc = f.codes.get(String(req.headers.authorization || '').replace(/^Bearer /i, ''));
      return sc?.userinfo ? json(res, sc.userinfo) : json(res, {}, 401);
    }
    json(res, {}, 404);
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  f.base = `http://127.0.0.1:${s.address().port}`;
  f.close = () => { s.closeAllConnections(); s.close(); };
  f.env = (name, p, client) => ({
    [`GOTRUE_EXTERNAL_${name}_ENABLED`]: 'true', [`GOTRUE_EXTERNAL_${name}_CLIENT_ID`]: client,
    [`GOTRUE_EXTERNAL_${name}_SECRET`]: 'sekret', [`GOTRUE_EXTERNAL_${name}_URL`]: `${f.base}/${p}`,
    [`GOTRUE_EXTERNAL_${name}_REDIRECT_URI`]: `${BASE}/callback`
  });
  return f;
}
let codeN = 0;
/** Starts a flow, returns { code, state, nonce } without calling back. */
async function begin(f, provider, scenario, linkToken) {
  const a = linkToken
    ? await call('GET', `/user/identities/authorize?provider=${provider}&skip_http_redirect=true`, undefined, linkToken)
    : await call('GET', `/authorize?provider=${provider}`);
  const url = linkToken ? a.body?.url : a.location;
  if (!url) return { error: a };
  const u = new URL(url);
  const code = `c${run}-${++codeN}`;
  const nonce = u.searchParams.get('nonce');
  const claims = scenario.claims && { iss: `${f.base}/${provider === 'azure' ? `${TID}/v2.0` : provider}`, aud: u.searchParams.get('client_id'), exp: nowS() + 600, iat: nowS(), ...scenario.claims };
  f.codes.set(code, { ...scenario, claims, nonce });
  return { code, state: u.searchParams.get('state'), nonce, url: u };
}
async function oauth(f, provider, scenario, linkToken) {
  const s = await begin(f, provider, scenario, linkToken);
  if (s.error) return { token: '', location: JSON.stringify(s.error.body) };
  const cb = await call('GET', `/callback?code=${s.code}&state=${encodeURIComponent(s.state)}`);
  const frag = new URLSearchParams(cb.location.split('#')[1] || '');
  return { token: frag.get('access_token') || '', location: cb.location || JSON.stringify(cb.body) };
}
const idGrant = (claims, provider = 'fake') => call('POST', '/token?grant_type=id_token', { provider, id_token: idToken(claims) });

const PW = 'secret123';
async function confirmedUser(email) {
  const made = await call('POST', '/admin/users', { email, password: PW, email_confirm: true }, svc);
  const login = await call('POST', '/token?grant_type=password', { email, password: PW });
  return { id: made.body?.id, token: login.body?.access_token, refresh: login.body?.refresh_token };
}
const login = (email, password = PW) => call('POST', '/token?grant_type=password', { email, password });
const userRow = (email) => sql(`select id::text || '|' || (encrypted_password is null)::text || '|' || (email_confirmed_at is not null)::text || '|' || coalesce(raw_user_meta_data->>'planted','') from auth.users where lower(email) = lower('${email}')`).split('|');
const providersOf = (email) => sql(`select coalesce(string_agg(i.provider, ',' order by i.provider),'') from auth.identities i join auth.users u on u.id = i.user_id where u.email = '${email}'`);

// --- A, C, H, I, J, M -----------------------------------------------------
async function oauthGroup() {
  const f = await fakeProvider();
  const env = { ...f.env('FAKE', 'fake', 'fake-client'), ...f.env('SLOW', 'slow', 'slow-client'), ...f.env('AZURE', 'azt', 'az-client') };
  if (!await start(env)) { check('server starts (oauth)', false, serverErr); f.close(); return; }

  // A: unknown is not verified.
  for (const [label, extra] of [['neither field', {}], ['is_verified only', { is_verified: true }]]) {
    const email = `victim-a-${label.replace(/\W/g, '')}${run}@example.com`;
    await confirmedUser(email);
    const got = await oauth(f, 'fake', { userinfo: { sub: `att-${label}-${run}`, email, ...extra } });
    check(`A userinfo ${label} does not sign in to the account with that address`, !got.token && providersOf(email) === 'email', got.location);
    const fresh = `new-a-${label.replace(/\W/g, '')}${run}@example.com`;
    const got2 = await oauth(f, 'fake', { userinfo: { sub: `att2-${label}-${run}`, email: fresh, ...extra } });
    check(`A userinfo ${label} creates no confirmed account`, !got2.token && sql(`select count(*) from auth.users where email='${fresh}' and email_confirmed_at is not null`) === '0', got2.location);
  }
  {
    const sub = `known-${run}`, email = `known${run}@example.com`;
    const first = await oauth(f, 'fake', { userinfo: { sub, email, email_verified: true } });
    const again = await oauth(f, 'fake', { userinfo: { sub, email } });
    check('A a linked identity still signs in when the flag is absent', !!first.token && claimsOf(again.token).sub === claimsOf(first.token).sub, again.location);
    const owner = await confirmedUser(`owner-link${run}@example.com`);
    const linked = await oauth(f, 'fake', { userinfo: { sub: `ml-${run}`, email: `elsewhere${run}@example.com` } }, owner.token);
    check('A a signed-in user can link an identity whose address is unproven', claimsOf(linked.token).sub === owner.id, linked.location);
  }

  // H: azp with several audiences, iat in the future.
  const idc = (n, more) => ({ iss: `${f.base}/fake`, aud: 'fake-client', sub: `h${n}-${run}`, email: `h${n}${run}@example.com`, email_verified: true, exp: nowS() + 600, iat: nowS(), ...more });
  const h0 = await idGrant(idc(0, {}));
  check('H plain id_token signs in', h0.status === 200, JSON.stringify(h0.body));
  const h1 = await idGrant(idc(1, { aud: ['fake-client', 'other'] }));
  check('H several audiences without azp refused', h1.status === 400, h1.status);
  const h2 = await idGrant(idc(2, { aud: ['fake-client', 'other'], azp: 'other' }));
  check('H several audiences with foreign azp refused', h2.status === 400, h2.status);
  const h3 = await idGrant(idc(3, { aud: ['fake-client', 'other'], azp: 'fake-client' }));
  check('H several audiences with our azp accepted', h3.status === 200, JSON.stringify(h3.body));
  const h4 = await idGrant(idc(4, { iat: nowS() + 3600 }));
  check('H iat in the future refused', h4.status === 400, h4.status);
  const h5 = await idGrant(idc(5, { iat: nowS() + 20 }));
  check('H iat within the skew accepted', h5.status === 200, JSON.stringify(h5.body));

  // I: azure with a tenant: the issuer is compared exactly.
  const az = (n, more) => ({ iss: `${f.base}/${TID}/v2.0`, aud: 'az-client', sub: `az${n}-${run}`, tid: TID, email: `az${n}${run}@example.com`, xms_edov: true, exp: nowS() + 600, iat: nowS(), ...more });
  const i0 = await idGrant(az(0, {}), 'azure');
  check('I azure tenant id_token with xms_edov signs in', i0.status === 200, JSON.stringify(i0.body));
  const i1 = await idGrant(az(1, { iss: `${f.base}/${TID}/v2.0.evil` }), 'azure');
  check('I azure issuer with a suffix refused', i1.status === 400 && /issuer/i.test(i1.body?.msg || ''), JSON.stringify(i1.body));
  const i2 = await idGrant(az(2, { xms_edov: undefined }), 'azure');
  check('I azure email without verification claim creates no account', i2.status === 400, i2.status);
  const i3 = await oauth(f, 'azure', { claims: { sub: `az3-${run}`, tid: TID, email: `az3${run}@example.com`, xms_edov: true } });
  check('I azure code flow asks for openid and signs in', !!i3.token, i3.location);
  const i4 = await begin(f, 'azure', {});
  check('I azure scopes contain openid', /\bopenid\b/.test(i4.url?.searchParams.get('scope') || ''), i4.url?.searchParams.get('scope'));

  // J: two parallel unlinks must leave one identity.
  let emptied = 0;
  for (let n = 0; n < 8; n++) {
    const email = `j${n}-${run}@example.com`;
    const u = await confirmedUser(email);
    const second = sql(`insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at) values ('j${n}-${run}', '${u.id}', '{}'::jsonb, 'google', now(), now()) returning id::text`).split('\n')[0];
    const first = sql(`select id::text from auth.identities where user_id='${u.id}' and provider='email'`);
    await Promise.all([first, second].map(id => call('DELETE', `/user/identities/${id}`, undefined, u.token)));
    if (sql(`select count(*) from auth.identities where user_id='${u.id}'`) === '0') emptied++;
  }
  check('J parallel unlinks never remove every identity', emptied === 0, `${emptied}/8 users left without identity`);

  // C: a slow provider must not hold database connections.
  const who = await confirmedUser(`c-user${run}@example.com`);
  const flows = [];
  for (let n = 0; n < 6; n++) flows.push(await begin(f, 'slow', { userinfo: { sub: `c${n}-${run}`, email: `c${n}-${run}@example.com`, email_verified: true } }));
  f.tokenDelay = 2300;
  const hanging = flows.map(s => call('GET', `/callback?code=${s.code}&state=${encodeURIComponent(s.state)}`));
  await sleep(400);
  let t0 = Date.now();
  const during = await call('GET', '/user', undefined, who.token, 10000);
  check('C other requests are served while callbacks wait for the provider', during.status === 200 && Date.now() - t0 < 1500, `${during.status} after ${Date.now() - t0}ms`);
  const done = await Promise.all(hanging);
  check('C the slow callbacks still succeed', done.every(r => r.location.includes('access_token=')), done.map(r => r.location.slice(0, 80)).join(' '));
  f.tokenDelay = 1000;
  const once = await begin(f, 'slow', { userinfo: { sub: `once-${run}`, email: `once${run}@example.com`, email_verified: true } });
  const before = f.hits['/slow/token'] || 0;
  const pair = await Promise.all([1, 2, 3].map(() => call('GET', `/callback?code=${once.code}&state=${encodeURIComponent(once.state)}`)));
  check('C a flow is claimed once', pair.filter(r => r.location.includes('access_token=')).length === 1 && f.hits['/slow/token'] - before === 1, `${f.hits['/slow/token'] - before} exchanges; ${pair.map(r => r.location.slice(0, 90)).join(' ')}`);
  f.tokenDelay = 0;
  check('C discovery documents are cached', f.hits['/fake/.well-known/openid-configuration'] === 1, f.hits['/fake/.well-known/openid-configuration']);
  check('C keys are cached', f.hits['/fake/jwks'] === 1, f.hits['/fake/jwks']);
  await stop();

  // C for the id_token grant, with a cold key cache; M: no guessing without discovery.
  if (await start(env)) {
    const user = await confirmedUser(`c2-user${run}@example.com`);
    f.jwksDelay = 2300;
    const grants = [0, 1, 2, 3, 4, 5].map(n => idGrant(idc(`c${n}`, {})));
    await sleep(400);
    t0 = Date.now();
    const d2 = await call('GET', '/user', undefined, user.token, 10000);
    check('C other requests are served while id_token grants wait for keys', d2.status === 200 && Date.now() - t0 < 1500, `${d2.status} after ${Date.now() - t0}ms`);
    check('C the slow grants still succeed', (await Promise.all(grants)).every(r => r.status === 200));
    f.jwksDelay = 0;
    f.discoveryDown = true;
    const m = await call('GET', '/authorize?provider=slow');
    check('M failed discovery refuses the provider', m.status >= 400 && !m.location, `${m.status} ${m.location}`);
    f.discoveryDown = false;
    const m2 = await call('GET', '/authorize?provider=slow');
    check('M a failed discovery is not remembered', m2.status === 302, m2.status);
    await stop();
  } else check('server restarts (oauth)', false, serverErr);
  f.close();
}

// --- B ---------------------------------------------------------------------
async function accountsGroup() {
  const f = await fakeProvider();
  const mail = await mailSink();
  const env = { ...f.env('FAKE', 'fake', 'fake-client'), SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mail.port), SMTP_ADMIN_EMAIL: 'noreply@example.com' };
  if (!await start(env)) { check('server starts (accounts)', false, serverErr); f.close(); mail.close(); return; }

  // Somebody signs up with an address that is not theirs.
  async function squat(tag) {
    const email = `b-${tag}${run}@example.com`;
    const r = await call('POST', '/signup', { email, password: 'attacker-pw', data: { planted: 'yes' } });
    check(`B ${tag}: squatter signup is unconfirmed`, r.status === 200 && !r.body.access_token, JSON.stringify(r.body));
    return email;
  }
  function cleaned(tag, email) {
    const [, noPassword, confirmed, planted] = userRow(email);
    check(`B ${tag}: the squatter's password and metadata are gone`, noPassword === 'true' && confirmed === 'true' && planted === '', `${noPassword} ${confirmed} ${planted}`);
  }
  const refused = async (tag, email) => {
    const r = await login(email, 'attacker-pw');
    check(`B ${tag}: the squatter's password no longer signs in`, r.status === 400, `${r.status}`);
  };

  {
    const email = await squat('oauth');
    const got = await oauth(f, 'fake', { userinfo: { sub: `b1-${run}`, email, email_verified: true } });
    check('B oauth: the owner signs in', !!got.token, got.location);
    cleaned('oauth', email); await refused('oauth', email);
    check('B oauth: only the provider identity remains', providersOf(email) === 'fake', providersOf(email));
  }
  {
    const email = await squat('idtoken');
    const r = await idGrant({ iss: `${f.base}/fake`, aud: 'fake-client', sub: `b2-${run}`, email, email_verified: true, exp: nowS() + 600, iat: nowS() });
    check('B id_token: the owner signs in', r.status === 200, JSON.stringify(r.body));
    cleaned('id_token', email); await refused('id_token', email);
  }
  for (const [tag, route, type] of [['magiclink', '/otp', 'magiclink'], ['recovery', '/recover', 'recovery']]) {
    const email = await squat(tag);
    await call('POST', route, { email });
    const tok = await mail.link(email, type);
    const v = await call('GET', `/verify?token=${tok}&type=${type}`);
    check(`B ${tag}: the owner's link signs in`, v.location.includes('access_token='), v.location);
    cleaned(tag, email); await refused(tag, email);
  }
  {
    const email = await squat('invite');
    const inv = await call('POST', '/invite', { email }, svc);
    check('B invite: inviting an unconfirmed account works', inv.status === 200, JSON.stringify(inv.body));
    const tok = await mail.link(email, 'invite');
    const v = await call('GET', `/verify?token=${tok}&type=invite`);
    check('B invite: the invited person signs in', v.location.includes('access_token='), v.location);
    cleaned('invite', email); await refused('invite', email);
  }
  {
    const email = await squat('adminlink');
    const link = await call('POST', '/admin/generate_link', { type: 'magiclink', email }, svc);
    const v = await call('GET', `/verify?token=${link.body.hashed_token}&type=magiclink`);
    check('B generate_link: the link signs in', v.location.includes('access_token='), v.location);
    cleaned('generate_link', email); await refused('generate_link', email);
  }
  {
    // A pending e-mail change and a factor of the squatted account go too.
    const email = await squat('leftovers');
    const [id] = userRow(email);
    sql(`update auth.users set email_change='evil${run}@example.com' where id='${id}'`);
    sql(`insert into auth.mfa_factors (id,user_id,factor_type,status,created_at,updated_at,secret) values (gen_random_uuid(),'${id}','totp','verified',now(),now(),'x')`);
    await oauth(f, 'fake', { userinfo: { sub: `b9-${run}`, email, email_verified: true } });
    const left = sql(`select (select count(*) from auth.mfa_factors where user_id='${id}') + (select count(*) from auth.one_time_tokens where user_id='${id}') + (select count(*) from auth.sessions where user_id='${id}' and not exists (select 1 from auth.mfa_amr_claims a where a.session_id = sessions.id and a.authentication_method='oauth')) || '|' || coalesce((select email_change from auth.users where id='${id}'),'')`);
    check('B factors, pending tokens and the pending change are removed', left === '0|', left);
  }
  {
    // The ordinary confirmation keeps the password that the person chose.
    const email = `b-own${run}@example.com`;
    await call('POST', '/signup', { email, password: PW, data: { planted: 'mine' } });
    const tok = await mail.link(email, 'signup');
    const v = await call('GET', `/verify?token=${tok}&type=signup`);
    check('B own signup: confirmation signs in', v.location.includes('access_token='), v.location);
    check('B own signup: password and metadata stay', (await login(email)).status === 200 && userRow(email)[3] === 'mine');
    const email2 = `b-otp${run}@example.com`;
    await call('POST', '/signup', { email: email2, password: PW });
    const gen = sql(`select token_hash from auth.one_time_tokens t join auth.users u on u.id=t.user_id where u.email='${email2}' and token_type='confirmation_token'`);
    const code = '424242';
    sql(`update auth.one_time_tokens set link_token_hash='${crypto.createHash('sha256').update(code).digest('hex')}' where token_hash='${gen}'`);
    const r = await call('POST', '/verify', { type: 'email', email: email2, token: code });
    check('B own signup: confirming with type email keeps the password', r.status === 200 && (await login(email2)).status === 200, JSON.stringify(r.body));
  }
  await stop(); f.close(); mail.close();
}

// --- D, E ------------------------------------------------------------------
function b32(s) {
  const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0, v = 0; const out = [];
  for (const c of s) { v = ((v << 5) | a.indexOf(c)) & 0xffffff; bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function totp(secret, offset = 0) {
  const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset));
  const h = crypto.createHmac('sha1', b32(secret)).update(c).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
}
/** A code that is not valid now. */
function wrong(secret) {
  const good = [-1, 0, 1, 2].map(o => totp(secret, o));
  for (let n = 0; ; n++) { const c = String(n).padStart(6, '0'); if (!good.includes(c)) return c; }
}
const enroll = (tok, name) => call('POST', '/factors', { factor_type: 'totp', friendly_name: name }, tok);
async function verify(tok, factor, code) {
  const ch = await call('POST', `/factors/${factor}/challenge`, {}, tok);
  return call('POST', `/factors/${factor}/verify`, { challenge_id: ch.body?.id, code }, tok);
}
async function withFactor(tag) {
  const email = `e-${tag}${run}@example.com`;
  const u = await confirmedUser(email);
  const e = await enroll(u.token, 'one');
  const spare = await enroll(u.token, 'spare');
  const v = await verify(u.token, e.body.id, totp(e.body.totp.secret));
  return { email, id: u.id, factor: e.body.id, secret: e.body.totp.secret, spare: spare.body, aal2: v.body.access_token, aal2Refresh: v.body.refresh_token };
}
async function mfaGroup() {
  if (!await start({})) { check('server starts (mfa)', false, serverErr); return; }
  {
    const a = await withFactor('gate');
    const low = (await login(a.email)).body;
    const en = await enroll(low.access_token, 'intruder');
    check('E aal1 cannot enrol beside a verified factor', en.status === 403 && en.body.error_code === 'insufficient_aal', `${en.status} ${en.body.error_code}`);
    const vs = await verify(low.access_token, a.spare.id, totp(a.spare.totp.secret));
    check('E aal1 cannot verify a further factor', vs.status === 403 && vs.body.error_code === 'insufficient_aal', `${vs.status} ${vs.body.error_code}`);
    const del = await call('DELETE', `/factors/${a.factor}`, undefined, low.access_token);
    check('E aal1 cannot delete a verified factor', del.status === 422 && del.body.error_code === 'insufficient_aal', `${del.status} ${del.body.error_code}`);
    const delSpare = await call('DELETE', `/factors/${a.spare.id}`, undefined, low.access_token);
    check('E aal1 may delete an unverified factor', delSpare.status === 200, delSpare.status);
    const other = await confirmedUser(`e-other${run}@example.com`);
    const theirs = await call('DELETE', `/factors/${a.factor}`, undefined, other.token);
    check('E factors of others are out of reach', theirs.status === 404 && (await call('POST', `/factors/${a.factor}/challenge`, {}, other.token)).status === 404 && (await call('POST', `/factors/${a.factor}/verify`, { challenge_id: '00000000-0000-0000-0000-000000000000', code: totp(a.secret, 1) }, other.token)).status === 404, theirs.status);
    const ref = await call('POST', '/token?grant_type=refresh_token', { refresh_token: low.refresh_token });
    check('E refresh keeps aal1', claimsOf(ref.body.access_token).aal === 'aal1');
    const up = await verify(ref.body.access_token, a.factor, totp(a.secret, 1));
    check('E aal1 steps up with the verified factor', up.status === 200 && claimsOf(up.body.access_token).aal === 'aal2', JSON.stringify(up.body).slice(0, 200));
    const gone = await call('DELETE', `/factors/${a.factor}`, undefined, a.aal2);
    check('E aal2 deletes the verified factor', gone.status === 200, JSON.stringify(gone.body));
    for (const [n, t] of [['own', a.aal2Refresh], ['other', up.body.refresh_token]]) {
      const r = await call('POST', '/token?grant_type=refresh_token', { refresh_token: t });
      const c = claimsOf(r.body?.access_token);
      check(`E deleting the last verified factor lowers the ${n} session`, c.aal === 'aal1' && !c.amr?.some(m => m.method === 'totp'), JSON.stringify([c.aal, c.amr]));
    }
  }
  {
    const a = await withFactor('admin');
    await call('DELETE', `/admin/users/${a.id}/factors/${a.factor}`, undefined, svc);
    const r = await call('POST', '/token?grant_type=refresh_token', { refresh_token: a.aal2Refresh });
    check('E admin deletion of the last factor lowers sessions', claimsOf(r.body?.access_token).aal === 'aal1', claimsOf(r.body?.access_token).aal);
  }
  {
    // D: the same code in parallel with different challenges works once.
    const a = await withFactor('par');
    let worst = 0;
    for (let round = 0; round < 3; round++) {
      const tok = (await login(a.email)).body.access_token;
      const chs = [];
      for (let i = 0; i < 4; i++) chs.push((await call('POST', `/factors/${a.factor}/challenge`, {}, tok)).body.id);
      const code = totp(a.secret, round === 0 ? 1 : 0);
      if (round === 2) break;
      const rs = await Promise.all(chs.map(id => call('POST', `/factors/${a.factor}/verify`, { challenge_id: id, code }, tok)));
      worst = Math.max(worst, rs.filter(r => r.status === 200).length);
    }
    check('D one code is accepted once across parallel challenges', worst === 1, `${worst} accepted`);
  }
  {
    // D: fresh challenges do not give unlimited guesses.
    const a = await withFactor('guess');
    const tok = (await login(a.email)).body.access_token;
    let n = 0, last = {};
    for (; n < 25; n++) { last = await verify(tok, a.factor, wrong(a.secret)); if (last.status === 429) break; }
    check('D guesses are limited across challenges', last.status === 429 && n <= 15, `${n} guesses, then ${last.status}`);
    const right = await verify(tok, a.factor, totp(a.secret, 1));
    check('D the limit holds for the right code too', right.status === 429, right.status);
    const tok2 = (await login(a.email)).body.access_token;
    check('D a new session does not reset the limit', (await verify(tok2, a.factor, totp(a.secret, 1))).status === 429);
    await stop();
    if (await start({})) {
      const tok3 = (await login(a.email)).body.access_token;
      check('D a restart does not reset the limit', (await verify(tok3, a.factor, totp(a.secret, 1))).status === 429);
      const n2 = await enroll((await confirmedUser(`n-len${run}@example.com`)).token, 'x'.repeat(2000));
      check('N an over-long friendly_name is refused', n2.status === 400, n2.status);
      const u3 = await confirmedUser(`n-iss${run}@example.com`);
      const n3 = await call('POST', '/factors', { factor_type: 'totp', issuer: 'i'.repeat(2000) }, u3.token);
      check('N an over-long issuer is refused, not a server error', n3.status === 400, n3.status);
    }
  }
  await stop();
}

// --- F, G ------------------------------------------------------------------
async function smtpGroup() {
  const env = (host, port, more = {}) => ({ SMTP_HOST: host, SMTP_PORT: String(port), SMTP_ADMIN_EMAIL: 'noreply@example.com', BLOODBASE_WORKERS: '4', ...more });
  async function send(tag) {
    const email = `g-${tag}${run}@example.com`;
    await call('POST', '/admin/users', { email, email_confirm: true }, svc);
    return call('POST', '/recover', { email }, undefined, 20000);
  }
  for (const mode of ['silent', 'endless']) {
    const sink = await mailSink('127.0.0.1', mode);
    if (await start(env('127.0.0.1', sink.port))) {
      const t0 = Date.now();
      const r = await send(mode);
      check(`F a ${mode} mail server releases the request`, r.status === 200 && Date.now() - t0 < 16000, `${r.status} after ${Date.now() - t0}ms`);
      await stop();
    } else check('server starts (smtp)', false, serverErr);
    sink.close();
  }
  // G: an address of this computer that is not loopback.
  const ifs = os.networkInterfaces();
  const own = [...(ifs.docker0 || []), ...Object.values(ifs).flat()].find(i => i && i.family === 'IPv4' && !i.internal)?.address;
  if (!own) { check('G needs a non-loopback address of this computer', false); return; }
  for (const [tag, more, want] of [['closed', {}, 0], ['allowed', { BLOODBASE_SMTP_ALLOW_PLAINTEXT: 'true' }, 1]]) {
    const sink = await mailSink(own);
    if (await start(env(own, sink.port, more))) {
      await send(tag);
      await sleep(300);
      check(`G clear text to another host is ${want ? 'sent when the setting allows it' : 'refused'}`, sink.messages.length === want, sink.messages.length);
      await stop();
    } else check('server starts (smtp)', false, serverErr);
    sink.close();
  }
}

// --- K, L ------------------------------------------------------------------
async function configGroup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-env-'));
  const file = path.join(dir, 'settings.env');
  const write = (extra) => fs.writeFileSync(file, Object.entries({ ...baseEnv(), ...extra }).filter(([k]) => !['PATH', 'HOME'].includes(k)).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  async function fromFile() {
    server = spawn(BIN, [], { env: { BLOODBASE_ENV_FILE: file }, cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    serverErr = '';
    server.stderr.on('data', d => { serverErr += d; });
    for (let i = 0; i < 80; i++) {
      if (server.exitCode !== null) return false;
      if (await portBusy()) return true;
      await sleep(100);
    }
    return false;
  }
  write({ GOTRUE_SECURITY_MANUAL_LINKING_ENABLED: 'false', GOTRUE_EXTERNAL_GITHUB_ENABLED: 'true', GOTRUE_EXTERNAL_GITHUB_CLIENT_ID: 'x', GOTRUE_EXTERNAL_EMAIL_ENABLED: 'true' });
  if (await fromFile()) {
    const u = await confirmedUser(`k${run}@example.com`);
    const d = await call('DELETE', '/user/identities/00000000-0000-0000-0000-000000000000', undefined, u.token);
    check('K manual linking switch is read from the .env file', d.body?.error_code === 'manual_linking_disabled', JSON.stringify(d.body));
    const s = await call('GET', '/settings');
    check('K provider switch is read from the .env file', s.body?.external?.github === true, JSON.stringify(s.body?.external));
  } else check('K server starts from a .env file alone', false, serverErr);
  await stop();
  for (const [name, extra] of [
    ['GOTRUE_SECURITY_MANUAL_LINKING_ENABLED', { GOTRUE_SECURITY_MANUAL_LINKING_ENABLED: 'flase' }],
    ['GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI', { GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: 'true', GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI: 'https://x' }],
    ['GOTRUE_EXTERNAL_GITHUB_CLIENT_ID', { GOTRUE_EXTERNAL_GITHUB_ENABLED: 'true' }],
  ]) {
    write(extra);
    const up = await fromFile();
    check(`K a bad ${name} stops the start and is named`, !up && serverErr.includes(name), up ? 'started' : serverErr);
    await stop();
  }
  // L: hooks.
  const fn = `bb_dec_${run}`, claimsFn = `bb_claims_${run}`;
  sql(`create table public.${fn}_mode (v text); insert into public.${fn}_mode values ('continue');
    create table public.${claimsFn}_mode (v text); insert into public.${claimsFn}_mode values ('ok');
    grant select on public.${fn}_mode, public.${claimsFn}_mode to supabase_auth_admin;
    create function public.${fn}(event jsonb) returns jsonb language sql as $$ select case v when 'none' then '{}'::jsonb else jsonb_build_object('decision', v) end from public.${fn}_mode $$;
    create function public.${claimsFn}(event jsonb) returns jsonb language sql as $$ select case v when 'ok' then event when 'exp' then jsonb_set(event, '{claims,exp}', '"later"') when 'amr' then jsonb_set(event, '{claims,amr}', '{}') else jsonb_set(event, '{claims,is_anonymous}', '"no"') end from public.${claimsFn}_mode $$;
    grant execute on function public.${fn}(jsonb), public.${claimsFn}(jsonb) to supabase_auth_admin;`, 'supabase_admin');
  try {
    if (await start({ GOTRUE_HOOK_PASSWORD_VERIFICATION_ATTEMPT_ENABLED: 'true', GOTRUE_HOOK_PASSWORD_VERIFICATION_ATTEMPT_URI: `pg-functions://postgres/public/${fn}`, GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: 'true', GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI: `pg-functions://postgres/public/${claimsFn}` })) {
      const email = `l${run}@example.com`;
      const u = await confirmedUser(email);
      check('L continue lets through', !!u.token);
      for (const v of ['none', 'Continue', 'allow']) {
        sql(`update public.${fn}_mode set v='${v}'`, 'supabase_admin');
        const r = await login(email);
        check(`L decision ${v} is a failure`, r.status >= 400 && !r.body.access_token, r.status);
      }
      sql(`update public.${fn}_mode set v='continue'`, 'supabase_admin');
      for (const v of ['exp', 'amr', 'anon']) {
        sql(`update public.${claimsFn}_mode set v='${v}'`, 'supabase_admin');
        const r = await login(email);
        check(`L claims with a wrong ${v} type are refused`, r.status === 500 && !r.body.access_token, r.status);
      }
      await stop();
    } else check('server starts (hooks)', false, serverErr);
  } finally {
    sql(`drop function public.${fn}(jsonb), public.${claimsFn}(jsonb); drop table public.${fn}_mode, public.${claimsFn}_mode`, 'supabase_admin');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The sign-up switch holds on every path, and asking for a code confirms nobody.
async function signupGroup() {
  const f = await fakeProvider();
  const sink = await mailSink('127.0.0.1', 'plain');
  const env = { ...f.env('FAKE', 'fake', 'fake-client'), SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), SMTP_ADMIN_EMAIL: 'noreply@example.com' };
  const count = (email) => sql(`select count(*) from auth.users where email = '${email}'`).trim();
  const mail = (n) => `s-${n}${run}@example.com`;
  if (await start({ ...env, DISABLE_SIGNUP: 'true' })) {
    const otp = await call('POST', '/otp', { email: mail('otp') });
    check('S closed: a code creates no account', otp.status === 422 && otp.body.error_code === 'signup_disabled' && count(mail('otp')) === '0', JSON.stringify(otp.body));
    await call('POST', '/magiclink', { email: mail('ml') });
    check('S closed: a magic link creates no account', count(mail('ml')) === '0');
    const o = await oauth(f, 'fake', { userinfo: { sub: `s-o-${run}`, email: mail('oauth'), email_verified: true } });
    check('S closed: a provider creates no account', !o.token && count(mail('oauth')) === '0', o.location);
    const old = await confirmedUser(mail('old'));
    const again = await oauth(f, 'fake', { userinfo: { sub: `s-old-${run}`, email: mail('old'), email_verified: true } });
    check('S closed: an existing account still signs in', !!old.token && !!again.token, again.location);
    await stop();
  } else check('server starts (signup closed)', false, serverErr);
  if (await start(env)) {
    const r = await call('POST', '/otp', { email: mail('open') });
    check('S open: asking for a code leaves the address unconfirmed', r.status === 200 && userRow(mail('open'))[2] === 'false', userRow(mail('open')));
    const none = await call('POST', '/otp', { email: mail('no'), create_user: false });
    check('S open: create_user false answers as the official server', none.status === 422 && none.body.error_code === 'otp_disabled' && count(mail('no')) === '0', JSON.stringify(none.body));
    await stop();
  } else check('server starts (signup open)', false, serverErr);
  sink.close(); f.close();
}

const groups = { signup: signupGroup, oauth: oauthGroup, accounts: accountsGroup, mfa: mfaGroup, smtp: smtpGroup, config: configGroup };
for (const g of GROUPS) {
  console.log(`-- ${g}`);
  try { await groups[g](); } catch (e) { check(`${g} group finished`, false, e.stack); }
  await stop();
}
console.log(`${passed}/${passed + failed} passing`);
process.exit(failed ? 1 : 0);
