// Redirect pattern suite: node tests/redirects.mjs <program>
// Starts <program> with tests/redirects-allow.txt on port 8740 against database redirects_w,
// compares every probe address with tests/redirects-official.txt, checks 60+ hostile addresses
// and completes a sign-in with an app address on each auth route.
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn } from 'node:child_process';

const BIN = process.argv[2];
if (!BIN || !fs.existsSync(BIN)) { console.error('usage: node tests/redirects.mjs <program>'); process.exit(2) }
const PORT = 8740;
const BASE = `http://127.0.0.1:${PORT}/auth/v1`;
const DB = 'redirects_w';
const SECRET = 'reallyreallyreallyreallyverysafe';
const SITE = 'http://localhost:3000';
const APP = 'com.app.four://callback';
const run = Date.now().toString(36) + process.pid.toString(36);
const allow = fs.readFileSync('tests/redirects-allow.txt', 'utf8').trim().replace(/^GOTRUE_URI_ALLOW_LIST=/, '');
const officialLines = fs.readFileSync('tests/redirects-official.txt', 'utf8').trim().split('\n');
const splitLine = (line) => {
  const i = line.indexOf(' => ');
  return [JSON.parse(line.slice(0, i)), line.slice(i + 4)];
};
const PROBE = officialLines.map(l => splitLine(l)[0]);
const OFFICIAL = new Map(officialLines.map(splitLine));

// Differences we keep on purpose, each named after the rule in the brief.
const EXCEPTIONS = new Map([
  ['https://u@a.one.example/', 'rule b: userinfo is never allowed'],
  ['https://u:p@a.one.example/', 'rule b: userinfo is never allowed'],
  ['https://a.one.example/ ', 'rule b: raw space is never allowed'],
  ['https://evil.example/x.three.example/', 'rule a: host wildcard cannot reach into the path'],
  ['https://evil.example/?.three.example/', 'rule a: host wildcard cannot reach into the path'],
  ['com.app.four://callback?code=1', 'app callback accepts query and fragment parameters'],
  ['com.app.five://', 'app empty authority keeps // instead of GoTrue bare scheme:'],
  ['six://', 'app empty authority keeps // instead of GoTrue bare scheme:'],
  ['https://eight.example/', 'rule c: allow entry without a path allows all its paths'],
  ['https://eight.example/x', 'rule c: allow entry without a path allows all its paths'],
  ['https://eight.example?x=1', 'rule c: allow entry without a path allows all its paths'],
  ['https://a.thirteen.example/', 'rule c: allow entry without a path allows all its paths'],
  ['https://a.thirteen.example/x', 'rule c: allow entry without a path allows all its paths'],
  ['https://seven.example/a?x=/b', 'a pattern without a question mark allows any query, as before'],
  ['https://ela.example/', 'pattern language: {a,b} alternation is supported'],
  ['exp://192.168.1.4:8081', 'Expo sends the address without a slash'],
  ['exp://192.168.1.4:8081/--/auth', 'Expo LAN IP matches 192.168.*.*']
]);

const HOSTILE = [
  // look-alike hosts
  'https://a.one.example.evil.example/',
  'https://my-app-team.two.example.evil.example/',
  'https://a.b.three.example.evil.example/',
  'https://ela.example.evil.example/',
  'https://twa.example.evil.example/',
  'https://fourteen.example.evil.example/x//y',
  'https://evil.example/a.one.example/',
  'https://evil.example/x.three.example/',
  'https://evil.example/.three.example/',
  'https://evil.example/?.three.example/',
  'https://one.example/',
  'https://x.my-team.two.example/',
  // encoded slashes and dots
  'https://evil.example%2fa.one.example/',
  'https://a.one.example%2f.evil.example/',
  'https://evil.example%2Fx.three.example/',
  'https://a%2eone.example/',
  'https://a.one.example%2eevil.example/',
  'https://evil.example/%2e.three.example/',
  'https://evil.example/%2e%2e/.three.example/',
  'https://evil.example/%252f..%252f.three.example/',
  'http://localhost%3a3000@evil.example/x',
  'com.app.four://callback%2f..',
  // tabs and control characters
  'https://a.one.example/\t',
  'https://a.one.example/\r',
  'https://a.one.example/\x00',
  'https://a.one.example/\x1f',
  '\thttps://a.one.example/',
  'https://a.one.example/a\nb',
  'https://a.one.example/a\x7fb',
  // unicode hosts and confusables
  'https://é.one.example/',
  'https://а.one.example/',
  'https://my-app-teаm.two.example/',
  'https://a.one.example\u200b/',
  'https://twa\u200b.example/',
  'https://ela\u0301.example/',
  // doubled schemes and malformed authorities
  'https://https://a.one.example/',
  'http://https://a.one.example/',
  'https://http://a.one.example/',
  'com.app.four://https://callback',
  'six://https://one',
  'https:///a.one.example/',
  // @ and userinfo confusion
  'https://evil.example@a.one.example/',
  'https://a.one.example@evil.example/',
  'https://u:p@a.one.example/',
  'https://localhost:3000@a.one.example/x',
  'com.app.four://callback@evil.example',
  'com.app.five://anything@evil.example/x',
  'exp://192.168.1.4:8081@evil.example/x',
  'https://@a.one.example/',
  // ports with letters or out of range
  'http://localhost:80a/x',
  'http://localhost:x/y',
  'https://fifteen.example:8443x/',
  'https://a.one.example:443a/',
  'https://a.one.example:99999/',
  'com.app.five://anything:80x/x',
  'exp://192.168.1.4:80a/x',
  // backslashes, dangerous schemes, literal patterns, oversized address
  'https://a.one.example\\@evil.example/',
  'https://evil.example\\.one.example/',
  'com.app.four://callback\\x',
  'javascript://a.one.example/x',
  'data:text/html,https://a.one.example/',
  'vbscript:msgbox(1)',
  'file://a.one.example/x',
  'blob:https://a.one.example/1',
  'HTTPS://A.ONE.EXAMPLE/',
  'https://*.one.example/',
  'https://**/**',
  `https://a.one.example/${'x'.repeat(2100)}`
];

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) passed++;
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).slice(0, 300) : ''}`) }
}

const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);
const jwt = (role = 'service_role') => {
  const h = b64({ alg: 'HS256', typ: 'JWT' });
  const p = b64({ role, aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 });
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`;
};
const SVC = jwt();
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function call(method, p, body, token, extra = {}) {
  const headers = { ...extra };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(BASE + p, {
    method, headers,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    redirect: 'manual', signal: AbortSignal.timeout(20000)
  });
  const text = await r.text();
  let json; try { json = JSON.parse(text) } catch { json = text }
  return { status: r.status, body: json, text, location: r.headers.get('location') || '' };
}

async function probeOne(u) {
  const r = await fetch(`${BASE}/verify?type=signup&token=nope&redirect_to=${encodeURIComponent(u)}`, { redirect: 'manual' });
  const l = r.headers.get('location') ?? `status ${r.status}`;
  if (l.startsWith(SITE) && !u.startsWith(SITE)) return 'no';
  return l.replace(/[?#&]error=.*$/s, '').slice(0, 90);
}

// Minimal SMTP sink so mail links can be completed.
async function mailSink() {
  const box = { messages: [], socks: new Set() };
  const srv = net.createServer(sock => {
    box.socks.add(sock);
    sock.on('error', () => {});
    sock.on('close', () => box.socks.delete(sock));
    let buf = '', data = false, lines = [];
    sock.write('220 sink\r\n');
    sock.on('data', d => {
      buf += d;
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data) {
          if (line === '.') { data = false; box.messages.push(lines.join('\n')); lines = []; sock.write('250 ok\r\n') }
          else lines.push(line);
        } else if (/^EHLO/i.test(line)) sock.write('250-sink\r\n250 OK\r\n');
        else if (/^DATA/i.test(line)) { data = true; sock.write('354 go\r\n') }
        else if (/^QUIT/i.test(line)) sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  box.port = srv.address().port;
  box.close = () => { for (const s of box.socks) s.destroy(); srv.close() };
  box.link = async (to, type) => {
    for (let i = 0; i < 60; i++) {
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

// Minimal OIDC provider for /authorize and /callback sign-ins.
async function oidcProvider() {
  const state = { nonce: '', email: `oidc-${run}@example.com` };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) };
    if (u.pathname === '/.well-known/openid-configuration') {
      return send(200, {
        issuer: base, authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`, userinfo_endpoint: `${base}/userinfo`
      });
    }
    if (u.pathname === '/token') {
      return send(200, { access_token: 'fake-access', token_type: 'bearer' });
    }
    if (u.pathname === '/userinfo') {
      return send(200, { sub: `oidc-sub-${run}`, email: state.email, email_verified: true });
    }
    send(404, { error: 'not_found' });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  state.base = base;
  state.close = () => srv.close();
  return state;
}

// Compact SAML IdP helpers (only what one complete sign-in needs).
const DS = 'http://www.w3.org/2000/09/xmldsig#';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-redirects-'));
function makeKey(name) {
  const base = path.join(tmp, name);
  execFileSync('openssl', ['genrsa', '-out', base + '.key', '2048'], { stdio: 'ignore' });
  execFileSync('openssl', ['req', '-x509', '-new', '-key', base + '.key', '-out', base + '.crt', '-days', '3650', '-nodes', '-subj', `/CN=${name}`, '-sha256'], { stdio: 'ignore' });
  execFileSync('openssl', ['x509', '-in', base + '.crt', '-outform', 'DER', '-out', base + '.der'], { stdio: 'ignore' });
  return { priv: fs.readFileSync(base + '.key', 'utf8'), certB64: fs.readFileSync(base + '.der').toString('base64') };
}
const xmlEscape = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const attrs = o => Object.keys(o).sort().map(k => ` ${k}="${xmlEscape(o[k])}"`).join('');
const iso = d => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
function samlResponse(key, o) {
  const now = Date.now(), inst = iso(new Date(now));
  const aid = '_a' + crypto.randomBytes(10).toString('hex');
  const issuer = `https://idp-${run}.idp.test`;
  const scd = { NotOnOrAfter: iso(new Date(now + 300000)), Recipient: o.acs, InResponseTo: o.reqId };
  const subject = `<Subject><NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${xmlEscape(o.nameId)}</NameID><SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><SubjectConfirmationData${attrs(scd)}></SubjectConfirmationData></SubjectConfirmation></Subject>`;
  const conditions = `<Conditions NotBefore="${iso(new Date(now - 60000))}" NotOnOrAfter="${iso(new Date(now + 300000))}"><AudienceRestriction><Audience>${xmlEscape(o.spEntity)}</Audience></AudienceRestriction></Conditions>`;
  const attrStatement = `<AttributeStatement><Attribute Name="email"><AttributeValue>${xmlEscape(o.nameId)}</AttributeValue></Attribute></AttributeStatement>`;
  const children = `<Issuer>${issuer}</Issuer>${subject}${conditions}<AuthnStatement AuthnInstant="${inst}" SessionIndex="_s1"></AuthnStatement>${attrStatement}`;
  const unsigned = `<Assertion xmlns="urn:oasis:names:tc:SAML:2.0:assertion" ID="${aid}" IssueInstant="${inst}" Version="2.0">${children}</Assertion>`;
  const digest = crypto.createHash('sha256').update(unsigned).digest('base64');
  const signedInfo = `<ds:SignedInfo xmlns:ds="${DS}"><ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod><ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod><ds:Reference URI="#${aid}"><ds:Transforms><ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></ds:Transform><ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform></ds:Transforms><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod><ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
  const sig = crypto.sign('sha256', Buffer.from(signedInfo), key.priv).toString('base64');
  const sigBlock = `<ds:Signature xmlns:ds="${DS}">${signedInfo}<ds:SignatureValue>${sig}</ds:SignatureValue></ds:Signature>`;
  const issEnd = `<Issuer>${issuer}</Issuer>`.length;
  const assertion = `<Assertion xmlns="urn:oasis:names:tc:SAML:2.0:assertion" ID="${aid}" IssueInstant="${inst}" Version="2.0">${children.slice(0, issEnd)}${sigBlock}${children.slice(issEnd)}</Assertion>`;
  const respAttrs = { ID: '_r' + crypto.randomBytes(8).toString('hex'), Version: '2.0', IssueInstant: inst, Destination: o.acs, InResponseTo: o.reqId };
  return `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"${attrs(respAttrs)}><saml:Issuer>${issuer}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"></samlp:StatusCode></samlp:Status>${assertion}</samlp:Response>`;
}

async function ensureDb() {
  const exists = execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'postgres', '-tAc',
    `select 1 from pg_database where datname='${DB}'`], { encoding: 'utf8' }).trim();
  if (!exists) execFileSync('docker', ['exec', 'bloodbase-dev-db', 'createdb', '-U', 'postgres', DB], { stdio: 'ignore' });
}

async function waitHealth() {
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/health`); if (r.ok) return true } catch {}
    await sleep(100);
  }
  return false;
}

let srv, sink, oidc;
try {
  await ensureDb();
  sink = await mailSink();
  oidc = await oidcProvider();
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-redirects-storage-'));
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    POSTGRES_HOST: process.env.POSTGRES_HOST || '127.0.0.1',
    POSTGRES_PORT: process.env.POSTGRES_PORT || '5455',
    POSTGRES_DB: DB, POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD || 'spec',
    JWT_SECRET: SECRET, BLOODBASE_PORT: String(PORT), BLOODBASE_WORKERS: '4',
    BLOODBASE_SUPERVISE: 'false', BLOODBASE_REQUIRE_APIKEY: 'false', BLOODBASE_SETUP: 'true',
    BLOODBASE_STORAGE_DIR: storage, SITE_URL: SITE, SUPABASE_PUBLIC_URL: `http://127.0.0.1:${PORT}`,
    ADDITIONAL_REDIRECT_URLS: allow,
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), SMTP_ADMIN_EMAIL: 'noreply@example.com',
    GOTRUE_SAML_ENABLED: 'true', BLOODBASE_ALLOW_PRIVATE_PROVIDER_ADDRESSES: 'true'
  };
  srv = spawn(BIN, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = '';
  srv.stdout.on('data', d => { serverLog += d });
  srv.stderr.on('data', d => { serverLog += d });
  if (!await waitHealth()) { console.error('server did not start:', serverLog.slice(-2000)); process.exit(1) }

  // 1. Official answers, with named exceptions only.
  let diffs = 0, unexpected = 0;
  const seen = new Set();
  for (const u of PROBE) {
    const got = await probeOne(u);
    const want = OFFICIAL.get(u);
    if (got === want) continue;
    diffs++;
    const why = EXCEPTIONS.get(u);
    if (why) seen.add(u);
    else unexpected++;
    console.log(`${why ? 'DIFF (expected, ' + why + ')' : 'DIFF (UNEXPECTED)'} ${JSON.stringify(u)}: official=${JSON.stringify(want)} ours=${JSON.stringify(got)}`);
  }
  check('all differences are named exceptions', unexpected === 0, `${unexpected} unexpected of ${diffs} differences`);
  for (const u of EXCEPTIONS.keys()) check(`exception still differs: ${u}`, !PROBE.includes(u) || seen.has(u));

  // 2. Hostile addresses against the same allow list.
  for (const u of HOSTILE) {
    const got = await probeOne(u);
    check(`hostile refused: ${u.slice(0, 70)}`, got === 'no' || got === 'status 400', got);
  }

  // 3. Complete sign-ins with an app address on every route.
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const bearer = async tok => {
    const r = await call('GET', '/user', undefined, tok);
    return r.status === 200 && r.body?.email;
  };

  // magic link
  const magicEmail = `r-magic-${run}@example.com`;
  check('magiclink request 200', (await call('POST', '/magiclink', { email: magicEmail, redirect_to: APP })).status === 200);
  const magicToken = await sink.link(magicEmail, 'magiclink');
  const magicVerify = await call('GET', `/verify?token=${magicToken}&type=magiclink&redirect_to=${encodeURIComponent(APP)}`);
  const magicAccess = (magicVerify.location.match(/access_token=([^&]+)/) || [])[1] || '';
  check('magiclink /verify returns to app with session', magicVerify.status === 303 && magicVerify.location.startsWith(`${APP}#`) && magicAccess !== '' && await bearer(magicAccess), magicVerify.location.slice(0, 120));

  // recovery
  const recEmail = `r-rec-${run}@example.com`;
  await call('POST', '/signup', { email: recEmail, password: 'secret123' });
  check('recover request 200', (await call('POST', '/recover', { email: recEmail, redirect_to: APP })).status === 200);
  const recToken = await sink.link(recEmail, 'recovery');
  const recVerify = await call('GET', `/verify?token=${recToken}&type=recovery&redirect_to=${encodeURIComponent(APP)}`);
  const recAccess = (recVerify.location.match(/access_token=([^&]+)/) || [])[1] || '';
  check('recovery /verify returns to app with session', recVerify.status === 303 && recVerify.location.startsWith(`${APP}#`) && await bearer(recAccess), recVerify.location.slice(0, 120));

  // invite
  const invEmail = `r-inv-${run}@example.com`;
  check('invite request 200', (await call('POST', '/invite', { email: invEmail, redirect_to: APP }, SVC)).status === 200);
  const invToken = await sink.link(invEmail, 'invite');
  const invVerify = await call('GET', `/verify?token=${invToken}&type=invite&redirect_to=${encodeURIComponent(APP)}`);
  const invAccess = (invVerify.location.match(/access_token=([^&]+)/) || [])[1] || '';
  check('invite /verify returns to app with session', invVerify.status === 303 && invVerify.location.startsWith(`${APP}#`) && await bearer(invAccess), invVerify.location.slice(0, 120));

  // signup mail link + /verify PKCE
  const signEmail = `r-sign-${run}@example.com`;
  check('signup request 200', (await call('POST', '/signup', { email: signEmail, password: 'secret123', redirect_to: APP })).status === 200);
  const signToken = await sink.link(signEmail, 'signup');
  const pkceVerify = await call('GET', `/verify?token=${signToken}&type=signup&redirect_to=${encodeURIComponent(APP)}&code_challenge=${challenge}&code_challenge_method=s256`);
  const pkceCode = (pkceVerify.location.match(/[?&]code=([^&]+)/) || [])[1] || '';
  const pkceTok = pkceCode ? await call('POST', '/token?grant_type=pkce', { auth_code: pkceCode, code_verifier: verifier }) : { status: 0 };
  check('signup mail link + PKCE completes sign-in', pkceVerify.status === 303 && pkceVerify.location.startsWith(`${APP}?code=`) && pkceTok.status === 200 && await bearer(pkceTok.body?.access_token), `${pkceVerify.location.slice(0, 90)} / ${pkceTok.status}`);

  // OAuth provider: /authorize + /callback, implicit and PKCE
  const provider = `custom:redir-${run}`;
  const provBody = {
    provider_type: 'oidc', identifier: provider, name: 'Redirect Test',
    client_id: 'cid', client_secret: 'very-secret-value',
    issuer: oidc.base, discovery_url: `${oidc.base}/.well-known/openid-configuration`, scopes: ['openid', 'email']
  };
  const prov = await call('POST', '/admin/custom-providers', provBody, SVC);
  check('custom provider registered', prov.status === 200 || prov.status === 201, prov.text.slice(0, 160));

  const authorize = await call('GET', `/authorize?provider=${encodeURIComponent(provider)}&redirect_to=${encodeURIComponent(APP)}`);
  const state = (() => { try { return new URL(authorize.location).searchParams.get('state') || '' } catch { return '' } })();
  const cb = state ? await call('GET', `/callback?code=ok&state=${encodeURIComponent(state)}`) : { status: 0, location: '' };
  const cbAccess = (cb.location.match(/access_token=([^&]+)/) || [])[1] || '';
  check('/authorize + /callback returns to app with session', authorize.status === 302 && state !== '' && cb.status === 303 && cb.location.startsWith(`${APP}#`) && await bearer(cbAccess), cb.location.slice(0, 140));

  const errAuth = await call('GET', `/authorize?provider=${encodeURIComponent(provider)}&redirect_to=${encodeURIComponent(APP)}`);
  const errState = (() => { try { return new URL(errAuth.location).searchParams.get('state') || '' } catch { return '' } })();
  const errCb = errState ? await call('GET', `/callback?error=access_denied&state=${encodeURIComponent(errState)}`) : { status: 0, location: '' };
  check('/callback error returns to app', errCb.status === 303 && errCb.location.startsWith(`${APP}?error=access_denied`), errCb.location.slice(0, 140));

  const authPkce = await call('GET', `/authorize?provider=${encodeURIComponent(provider)}&redirect_to=${encodeURIComponent(APP)}&code_challenge=${challenge}&code_challenge_method=s256`);
  const pkceState = (() => { try { return new URL(authPkce.location).searchParams.get('state') || '' } catch { return '' } })();
  const pkceCb = pkceState ? await call('GET', `/callback?code=ok&state=${encodeURIComponent(pkceState)}`) : { status: 0, location: '' };
  const oauthCode = (pkceCb.location.match(/[?&]code=([^&]+)/) || [])[1] || '';
  const oauthPkceTok = oauthCode ? await call('POST', '/token?grant_type=pkce', { auth_code: oauthCode, code_verifier: verifier }) : { status: 0 };
  check('OAuth PKCE returns to app and completes sign-in', pkceCb.status === 303 && pkceCb.location.startsWith(`${APP}?code=`) && oauthPkceTok.status === 200 && await bearer(oauthPkceTok.body?.access_token), `${pkceCb.location.slice(0, 90)} / ${oauthPkceTok.status}`);

  // SAML: /sso + /sso/saml/acs with an app address
  const key = makeKey('idp');
  const entity = `https://idp-${run}.idp.test`;
  const metadataXml = `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="${DS}" entityID="${entity}"><IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${key.certB64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></KeyDescriptor><SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${entity}/sso"/></IDPSSODescriptor></EntityDescriptor>`;
  const sp = await call('POST', '/admin/sso/providers', {
    type: 'saml', metadata_xml: metadataXml, domains: [`saml-${run}.example.test`]
  }, SVC);
  check('SAML provider registered', sp.status === 201, sp.text.slice(0, 160));
  const sso = await call('POST', '/sso', { provider_id: sp.body?.id, skip_http_redirect: true, redirect_to: APP, code_challenge: challenge, code_challenge_method: 's256' });
  let acs = { status: 0, location: '' };
  if (sso.status === 200 && sso.body?.url) {
    const u = new URL(sso.body.url);
    const reqXml = zlib.inflateRawSync(Buffer.from(u.searchParams.get('SAMLRequest'), 'base64')).toString();
    const reqId = (reqXml.match(/ ID="([^"]+)"/) || [])[1] || '';
    const spEntity = (reqXml.match(/<saml:Issuer[^>]*>([^<]+)</) || [])[1] || '';
    const respXml = samlResponse(key, {
      acs: `${BASE}/sso/saml/acs`, spEntity, reqId,
      nameId: `saml-${run}@example.com`, email: `saml-${run}@example.com`
    });
    const body = new URLSearchParams({ SAMLResponse: Buffer.from(respXml).toString('base64'), RelayState: u.searchParams.get('RelayState') || '' }).toString();
    acs = await call('POST', '/sso/saml/acs', body);
  }
  const samlCode = (acs.location.match(/[?&]code=([^&]+)/) || [])[1] || '';
  const samlTok = samlCode ? await call('POST', '/token?grant_type=pkce', { auth_code: samlCode, code_verifier: verifier }) : { status: 0 };
  check('SAML /sso + /sso/saml/acs returns to app and completes sign-in', acs.status === 302 && acs.location.startsWith(`${APP}?code=`) && samlTok.status === 200 && await bearer(samlTok.body?.access_token), `${acs.location.slice(0, 90)} / ${samlTok.status}`);

  console.log(`redirects: passed=${passed} failed=${failed} official_diffs=${diffs} (expected=${seen.size}, unexpected=${unexpected}) hostile=${HOSTILE.length}`);
  if (failed > 0) process.exitCode = 1;
} catch (e) {
  console.error('redirects suite error:', e);
  process.exitCode = 1;
} finally {
  if (srv) { srv.kill('SIGTERM'); await new Promise(r => { const t = setTimeout(() => { srv.kill('SIGKILL'); r() }, 2000); srv.once('exit', () => { clearTimeout(t); r() }) }) }
  if (sink) sink.close();
  if (oidc) oidc.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
