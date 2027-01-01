// HTTP auth hooks across request rounds: one precheck, one provider exchange, one SMS,
// stable identifiers, bounded hook waits and calls, retry-after handling and bcrypt reuse.
// Run: node tests/auth_hooks_rounds.mjs <program>
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const BIN = process.argv[2] || '/tmp/bloodbase-8660';
const PORT = 8662;
const RECV_PORT = 8663;
const BASE = `http://127.0.0.1:${PORT}`;
const AUTH = `${BASE}/auth/v1`;
const HOOK_BASE = `http://127.0.0.1:${RECV_PORT}`;
const DB = 'hooks_w';
const PG = { host: '127.0.0.1', port: '5455', user: 'postgres', password: 'spec', database: DB };
const SECRET_A = 'whsec_' + crypto.randomBytes(24).toString('base64');
const SECRET_B = 'whsec_' + crypto.randomBytes(24).toString('base64');
const SECRETS = `${SECRET_A}|${SECRET_B}`;
const HOOK_KEYS = [SECRET_A.slice(6), SECRET_B.slice(6)];
const JWT_SECRET = 'reallyreallyreallyreallyverysafe';
const RUN = Date.now().toString(36);
const MAX_HOOK_BYTES = 20_480;

let passed = 0, failed = 0, child = null, receiver = null;
const check = (name, ok, more = '') => {
  if (ok) passed++;
  else { failed++; console.log(`FAIL ${name}${ok ? '' : '  ' + String(more).slice(0, 500)}`); }
};
const sql = (q, user = PG.user) => execFileSync('psql', ['-h', PG.host, '-p', PG.port, '-U', user, '-d', PG.database, '-tA', '-c', q], {
  env: { ...process.env, PGPASSWORD: PG.password }, encoding: 'utf8'
}).trim();
const sqlAdmin = (q) => sql(q, 'supabase_auth_admin');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const nowS = () => Math.floor(Date.now() / 1000);
const b64url = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
const jwt = (payload) => {
  const h = b64url({ alg: 'HS256', typ: 'JWT' });
  const p = b64url(payload);
  return `${h}.${p}.${crypto.createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest('base64url')}`;
};
const SVC = jwt({ role: 'service_role', aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 });
const claims = (tok) => { try { return JSON.parse(Buffer.from(String(tok || '').split('.')[1], 'base64url').toString('utf8')); } catch { return {}; } };

function verifySignature(raw, headers) {
  const id = headers['webhook-id'] || '', ts = headers['webhook-timestamp'] || '';
  const sigs = (headers['webhook-signature'] || '').split(' ').filter(Boolean);
  if (!id || !ts || sigs.length === 0) return false;
  const signed = Buffer.from(`${id}.${ts}.${raw}`, 'utf8');
  for (const s of sigs) {
    if (!s.startsWith('v1,')) continue;
    const got = Buffer.from(s.slice(3), 'base64');
    for (const key of HOOK_KEYS) {
      const want = crypto.createHmac('sha256', Buffer.from(key, 'base64')).update(signed).digest();
      if (got.length === want.length && crypto.timingSafeEqual(got, want)) return true;
    }
  }
  return false;
}

// ---- local stand-in: hooks, OIDC provider, captcha, send_sms ----
const rsakey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const rsaPub = rsakey.publicKey.export({ format: 'jwk' });
const issuer = `${HOOK_BASE}/oidc`;
const receiverState = {
  mode: { name: 'allow', delay: 0, delayKind: '', retryKind: '', retried: false, mutate: 0 },
  received: [],
  captchaUsed: new Set(),
  captchaCalls: 0,
  codeCalls: new Map(),
  nonce: '',
  sub: '',
  email: '',
};
const received = receiverState.received;
const ofKind = (kind) => received.filter(r => r.kind === kind);
const countFor = (kind, field, value) => received.filter(r => r.kind === kind && r.payload && (field ? (r.payload[field] === value || r.payload?.user?.[field] === value || r.payload?.claims?.[field] === value) : true)).length;
const lastFor = (kind, field, value) => received.filter(r => r.kind === kind && (!field || r.payload?.[field] === value || r.payload?.user?.[field] === value || r.payload?.claims?.[field] === value)).at(-1);

function signedIdToken(over = {}) {
  const now = nowS();
  const payload = {
    iss: issuer, sub: receiverState.sub, aud: 'fake-client', exp: now + 3600, iat: now,
    nonce: receiverState.nonce, email: receiverState.email, email_verified: true, name: 'Hook OAuth', ...over,
  };
  const input = `${b64url({ alg: 'RS256', typ: 'JWT', kid: 'k1' })}.${b64url(payload)}`;
  const sig = crypto.sign('sha256', Buffer.from(input), rsakey.privateKey).toString('base64url');
  return `${input}.${sig}`;
}

function sendJson(res, status, obj, extra = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...extra });
  res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
}

async function openReceiver() {
  receiver = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/control') {
      let raw = '';
      req.on('data', c => raw += c);
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        if (body.mode) receiverState.mode = { name: 'allow', delay: 0, delayKind: '', retryKind: '', retried: false, mutate: 0, ...body.mode };
        for (const key of ['nonce', 'sub', 'email']) if (body[key] !== undefined) receiverState[key] = body[key];
        if (body.reset === true) { received.length = 0; receiverState.codeCalls.clear(); }
        sendJson(res, 200, {});
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/siteverify') {
      let raw = '';
      req.on('data', c => raw += c);
      req.on('end', () => {
        receiverState.captchaCalls++;
        const token = new URLSearchParams(raw).get('response') || '';
        if (receiverState.captchaUsed.has(token)) return sendJson(res, 200, { success: false, 'error-codes': ['timeout-or-duplicate'] });
        if (!token.startsWith('once-')) return sendJson(res, 200, { success: false, 'error-codes': ['invalid-input-response'] });
        receiverState.captchaUsed.add(token);
        sendJson(res, 200, { success: true, 'error-codes': [] });
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/oidc/.well-known/openid-configuration') {
      return sendJson(res, 200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, userinfo_endpoint: `${issuer}/userinfo`, jwks_uri: `${issuer}/jwks` });
    }
    if (req.method === 'GET' && req.url === '/oidc/jwks') {
      return sendJson(res, 200, { keys: [{ ...rsaPub, kid: 'k1', alg: 'RS256', use: 'sig' }] });
    }
    if (req.method === 'POST' && req.url === '/oidc/token') {
      let raw = '';
      req.on('data', c => raw += c);
      req.on('end', () => {
        const code = new URLSearchParams(raw).get('code') || '';
        const seen = receiverState.codeCalls.get(code) || 0;
        receiverState.codeCalls.set(code, seen + 1);
        if (seen > 0) return sendJson(res, 400, { error: 'invalid_grant' });
        sendJson(res, 200, { access_token: `provider-access-${code}`, refresh_token: `provider-refresh-${code}`, token_type: 'bearer', id_token: signedIdToken() });
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/hook') {
      let raw = '';
      req.on('data', c => raw += c);
      req.on('end', () => {
        const valid = verifySignature(raw, req.headers);
        let payload = null;
        try { payload = JSON.parse(raw); } catch {}
        const kind = payload?.metadata?.name || (payload?.claims ? 'custom-access-token' : payload?.email_data ? 'send-email'
          : payload?.sms ? 'send-sms' : payload?.factor_id ? 'mfa-verification-attempt'
          : payload?.valid !== undefined ? 'password-verification-attempt' : 'unknown');
        received.push({ kind, valid, payload, headers: req.headers });
        const mode = receiverState.mode;
        const delay = (mode.delayKind && mode.delayKind !== kind) ? 0 : (mode.delay || 0);
        const answer = () => {
          if (mode.name === 'retry503' && kind === mode.retryKind && !mode.retried) {
            mode.retried = true;
            return sendJson(res, 503, { error: 'busy' }, { 'retry-after': '1' });
          }
          if (kind === 'before-user-created' && (mode.name === 'exact' || mode.name === 'over')) {
            const total = mode.name === 'exact' ? MAX_HOOK_BYTES : MAX_HOOK_BYTES + 1;
            const prefix = '{"pad":"';
            const body = prefix + 'x'.repeat(total - prefix.length - 2) + '"}';
            return sendJson(res, 200, body);
          }
          if (wide(kind) === 'before-user-created') return sendJson(res, 200, {});
          if (wide(kind) === 'send-email') { res.writeHead(204); res.end(); return; }
          if (wide(kind) === 'send-sms') return sendJson(res, 200, {});
          if (wide(kind) === 'custom-access-token') {
            if (mode.name === 'mutate') {
              mode.mutate++;
              const uid = payload.claims.sub;
              sqlAdmin(`update auth.users set raw_user_meta_data = jsonb_set(coalesce(raw_user_meta_data,'{}'::jsonb),'{round}','"${mode.mutate}"') where id='${uid}'::uuid`);
            }
            return sendJson(res, 200, { claims: { ...payload.claims, copied_sub: payload.claims.sub, copied_sid: payload.claims.session_id } });
          }
          if (kind === 'mfa-verification-attempt' || kind === 'password-verification-attempt') return sendJson(res, 200, { decision: 'continue' });
          sendJson(res, 200, {});
        };
        function wide(k) { return k; }
        if (delay > 0) setTimeout(answer, delay);
        else answer();
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => receiver.listen(RECV_PORT, '127.0.0.1', r));
}

const setMode = (mode) => fetch(`${HOOK_BASE}/control`, { method: 'POST', body: JSON.stringify({ mode }) });
const setProvider = (v) => fetch(`${HOOK_BASE}/control`, { method: 'POST', body: JSON.stringify(v) });

const BASE_ENV = {
  POSTGRES_HOST: PG.host, POSTGRES_PORT: PG.port, POSTGRES_DB: DB, POSTGRES_PASSWORD: PG.password,
  JWT_SECRET, BLOODBASE_PORT: String(PORT), BLOODBASE_REQUIRE_APIKEY: 'false',
  BLOODBASE_SETUP: 'false', BLOODBASE_SUPERVISE: 'false',
  PGRST_DB_SCHEMAS: 'public', PGRST_DB_ANON_ROLE: 'anon', PGRST_DB_PRE_REQUEST: '',
  PGRST_DB_TX_END: 'rollback-allow-override', PGRST_DB_EXTRA_SEARCH_PATH: '',
  SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', SMTP_ADMIN_EMAIL: 'noreply@example.com',
  ENABLE_EMAIL_AUTOCONFIRM: 'true', ENABLE_ANONYMOUS_USERS: 'true',
  SITE_URL: 'http://localhost:3000', SUPABASE_PUBLIC_URL: BASE,
  GOTRUE_SAML_ENABLED: 'true', GOTRUE_SAML_EXTERNAL_URL: `${AUTH}`,
  GOTRUE_EXTERNAL_FAKE_ENABLED: 'true', GOTRUE_EXTERNAL_FAKE_CLIENT_ID: 'fake-client',
  GOTRUE_EXTERNAL_FAKE_SECRET: 'fake-secret', GOTRUE_EXTERNAL_FAKE_URL: `${issuer}`,
  GOTRUE_EXTERNAL_FAKE_REDIRECT_URI: `${AUTH}/callback`,
};
const HOOK_ENV = {
  GOTRUE_HOOK_BEFORE_USER_CREATED_ENABLED: 'true', GOTRUE_HOOK_BEFORE_USER_CREATED_URI: `${HOOK_BASE}/hook`,
  GOTRUE_HOOK_BEFORE_USER_CREATED_SECRETS: SECRETS,
  GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: 'true', GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI: `${HOOK_BASE}/hook`,
  GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_SECRETS: SECRETS,
  GOTRUE_HOOK_SEND_SMS_ENABLED: 'true', GOTRUE_HOOK_SEND_SMS_URI: `${HOOK_BASE}/hook`,
  GOTRUE_HOOK_SEND_SMS_SECRETS: SECRETS,
};
const PASSWORD_HOOK_ENV = {
  GOTRUE_HOOK_PASSWORD_VERIFICATION_ATTEMPT_ENABLED: 'true',
  GOTRUE_HOOK_PASSWORD_VERIFICATION_ATTEMPT_URI: `${HOOK_BASE}/hook`,
  GOTRUE_HOOK_PASSWORD_VERIFICATION_ATTEMPT_SECRETS: SECRETS,
};

async function start(extra = {}) {
  child = spawn(BIN, [], { env: { ...BASE_ENV, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', d => err += d.toString());
  child.stdout.on('data', d => err += d.toString());
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${err.slice(0, 600)}`);
    try { const r = await fetch(`${BASE}/health`); if (r.ok) return; } catch {}
    await sleep(100);
  }
  throw new Error(`server did not start: ${err.slice(0, 600)}`);
}
async function stop() {
  if (!child) return;
  const p = child; child = null;
  p.kill('SIGTERM');
  await new Promise(r => { const t = setTimeout(() => { p.kill('SIGKILL'); r(); }, 2000); p.once('exit', () => { clearTimeout(t); r(); }); });
}
async function call(method, p, body, token, extra = {}) {
  const headers = { ...extra };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(AUTH + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, body: json, text, location: r.headers.get('location') || '', headers: r.headers };
}
const restRead = async () => {
  const t = Date.now();
  const r = await fetch(`${BASE}/rest/v1/hook_probe?select=id&limit=1`);
  await r.text();
  return { status: r.status, ms: Date.now() - t };
};
const emailOf = (label) => `hooks.${RUN}.${label}.${Math.random().toString(36).slice(2, 8)}@example.com`;
const fragment = (loc) => new URLSearchParams(String(loc).split('#')[1] || '');

// ---- minimal SAML identity provider (same construction as tests/auth_saml.mjs) ----
const samlTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-saml-'));
function makeKey(name) {
  const base = path.join(samlTmp, name);
  execFileSync('openssl', ['genrsa', '-out', base + '.key', '2048'], { stdio: 'ignore' });
  execFileSync('openssl', ['req', '-x509', '-new', '-key', base + '.key', '-out', base + '.crt', '-days', '2', '-nodes', '-subj', `/CN=${name}`, '-sha256'], { stdio: 'ignore' });
  execFileSync('openssl', ['x509', '-in', base + '.crt', '-outform', 'DER', '-out', base + '.der'], { stdio: 'ignore' });
  return { priv: fs.readFileSync(base + '.key', 'utf8'), certB64: fs.readFileSync(base + '.der').toString('base64') };
}
function metadataXml(key, entity) {
  return `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="${entity}"><IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${key.certB64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></KeyDescriptor><SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example.test/sso"/></IDPSSODescriptor></EntityDescriptor>`;
}
const xmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
function buildAssertion(key, o) {
  const now = Date.now(), inst = iso(new Date(now));
  const assertionId = '_a' + crypto.randomBytes(10).toString('hex');
  const nooa = iso(new Date(now + 300000));
  const nbf = iso(new Date(now - 60000));
  const scd = (o.inResponseTo ? `InResponseTo="${xmlEscape(o.inResponseTo)}" ` : '') + `NotOnOrAfter="${nooa}" Recipient="${xmlEscape(o.acs)}"`;
  const attrs = `<AttributeStatement><Attribute Name="email"><AttributeValue>${xmlEscape(o.email)}</AttributeValue></Attribute></AttributeStatement>`;
  const children = `<Issuer>${xmlEscape(o.issuer)}</Issuer><Subject><NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent">${xmlEscape(o.nameId)}</NameID><SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><SubjectConfirmationData ${scd}></SubjectConfirmationData></SubjectConfirmation></Subject><Conditions NotBefore="${nbf}" NotOnOrAfter="${nooa}"><AudienceRestriction><Audience>${xmlEscape(o.spEntity)}</Audience></AudienceRestriction></Conditions><AuthnStatement AuthnInstant="${inst}" SessionIndex="_s1"></AuthnStatement>${attrs}`;
  const unsigned = `<Assertion xmlns="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${inst}" Version="2.0">${children}</Assertion>`;
  const digest = crypto.createHash('sha256').update(unsigned).digest('base64');
  const DS = 'http://www.w3.org/2000/09/xmldsig#';
  const signedInfo = `<ds:SignedInfo xmlns:ds="${DS}"><ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod><ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod><ds:Reference URI="#${assertionId}"><ds:Transforms><ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></ds:Transform><ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform></ds:Transforms><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod><ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
  const sig = crypto.sign('sha256', Buffer.from(signedInfo), key.priv).toString('base64');
  const sigBlock = `<ds:Signature xmlns:ds="${DS}">${signedInfo}<ds:SignatureValue>${sig}</ds:SignatureValue></ds:Signature>`;
  const issEnd = `<Issuer>${xmlEscape(o.issuer)}</Issuer>`.length;
  const assertion = `<Assertion xmlns="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${inst}" Version="2.0">${children.slice(0, issEnd)}${sigBlock}${children.slice(issEnd)}</Assertion>`;
  const respAttrs = `ID="_r${crypto.randomBytes(8).toString('hex')}" Version="2.0" IssueInstant="${inst}" Destination="${xmlEscape(o.acs)}"` + (o.inResponseTo ? ` InResponseTo="${xmlEscape(o.inResponseTo)}"` : '');
  return `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ${respAttrs}><saml:Issuer>${xmlEscape(o.issuer)}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"></samlp:StatusCode></samlp:Status>${assertion}</samlp:Response>`;
}

try {
  sql('drop table if exists public.hook_probe');
  sql('create table public.hook_probe (id int primary key)');
  sql('grant select on public.hook_probe to anon, authenticated');
  sql('create extension if not exists pg_stat_statements');
  await openReceiver();

  // ---- 1. Base hooks: identity consistency, OAuth, SAML, SMS, retries, size, concurrency ----
  await setMode({ name: 'allow' });
  await start(HOOK_ENV);

  // signup with auto-confirm: same ids in before hook, claims, auth.users and token; ip unknown
  {
    const email = emailOf('signup');
    const su = await call('POST', '/signup', { email, password: 'correct horse 1' }, undefined, { 'X-Forwarded-For': '203.0.113.200' });
    const trueId = sqlAdmin(`select id::text from auth.users where email='${email}'`);
    const tok = claims(su.body?.access_token || '');
    const before = lastFor('before-user-created', 'email', email)?.payload;
    const custom = lastFor('custom-access-token', 'email', email)?.payload;
    check('signup with both hooks succeeds', su.status === 200 && !!su.body?.access_token, `${su.status} ${su.text.slice(0, 200)}`);
    check('signup: before user id, custom sub, users row and token sub agree',
      before?.user?.id === trueId && custom?.claims?.sub === trueId && tok.sub === trueId,
      `${before?.user?.id} / ${custom?.claims?.sub} / ${trueId} / ${tok.sub}`);
    check('signup: copied sub and session_id claims are right',
      tok.copied_sub === tok.sub && tok.copied_sid === tok.session_id && custom?.claims?.session_id === tok.session_id,
      `${tok.copied_sub} ${tok.copied_sid} ${tok.session_id} ${custom?.claims?.session_id}`);
    check('signup: before and custom hooks each called once',
      countFor('before-user-created', 'email', email) === 1 && countFor('custom-access-token', 'email', email) === 1,
      `${countFor('before-user-created', 'email', email)} ${countFor('custom-access-token', 'email', email)}`);
    check('signup: spoofed X-Forwarded-For is ignored without RATE_LIMIT_HEADER',
      before?.metadata?.ip_address !== '203.0.113.200' && (before?.metadata?.ip_address === 'unknown' || before?.metadata?.ip_address === ''),
      JSON.stringify(before?.metadata));
  }

  // anonymous signup identity consistency
  {
    const beforeLen = ofKind('before-user-created').length;
    const customLen = ofKind('custom-access-token').length;
    const su = await call('POST', '/signup', {});
    const tok = claims(su.body?.access_token || '');
    const uid = su.body?.user?.id || '';
    const before = ofKind('before-user-created').slice(beforeLen).at(-1)?.payload;
    const custom = ofKind('custom-access-token').slice(customLen).at(-1)?.payload;
    check('anonymous signup with hooks succeeds', su.status === 200 && !!uid, `${su.status} ${su.text.slice(0, 200)}`);
    check('anonymous: ids agree in before hook, custom hook, row and token',
      before?.user?.id === uid && custom?.claims?.sub === uid && tok.sub === uid &&
      sqlAdmin(`select count(*) from auth.users where id='${uid}'`) === '1' && tok.copied_sub === uid &&
      tok.copied_sid === tok.session_id && custom?.claims?.session_id === tok.session_id,
      `${before?.user?.id} ${custom?.claims?.sub} ${uid} ${tok.sub}`);
  }

  // OAuth code flow with before_user_created and custom_access_token
  {
    const email = emailOf('oauth'), sub = `osub-${RUN}-${Math.random().toString(36).slice(2, 8)}`, code = `code-${RUN}-${Math.random().toString(36).slice(2, 8)}`;
    const startFlow = await call('GET', `/authorize?provider=fake&redirect_to=${encodeURIComponent('http://localhost:3000/cb')}`);
    const au = new URL(startFlow.location || 'http://bad/');
    receiverState.nonce = au.searchParams.get('nonce') || '';
    await setProvider({ sub, email, nonce: receiverState.nonce });
    const cb = await call('GET', `/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(au.searchParams.get('state') || '')}`);
    const frag = fragment(cb.location);
    const tok = claims(frag.get('access_token') || '');
    const before = lastFor('before-user-created', 'email', email)?.payload;
    const custom = lastFor('custom-access-token', 'email', email)?.payload;
    const trueId = sqlAdmin(`select id::text from auth.users where email='${email}'`);
    check('OAuth code login with both hooks succeeds', cb.status === 303 && !!frag.get('access_token'), `${cb.status} ${cb.location.slice(0, 200)}`);
    check('OAuth code exchanged exactly once', receiverState.codeCalls.get(code) === 1, receiverState.codeCalls.get(code));
    check('OAuth hooks each called once', countFor('before-user-created', 'email', email) === 1 && countFor('custom-access-token', 'email', email) === 1,
      `${countFor('before-user-created', 'email', email)} ${countFor('custom-access-token', 'email', email)}`);
    check('OAuth ids agree in before hook, custom hook, users row and token',
      before?.user?.id === trueId && custom?.claims?.sub === trueId && tok.sub === trueId && tok.copied_sub === trueId &&
      tok.copied_sid === tok.session_id && custom?.claims?.session_id === tok.session_id,
      `${before?.user?.id} ${custom?.claims?.sub} ${trueId} ${tok.sub}`);
  }

  // id_token grant with hooks
  {
    const email = emailOf('idtoken'), sub = `id-sub-${RUN}-${Math.random().toString(36).slice(2, 8)}`, nonce = `n-${RUN}`;
    receiverState.email = email; receiverState.sub = sub; receiverState.nonce = nonce;
    const tokenCallsBefore = [...receiverState.codeCalls.values()].reduce((a, b) => a + b, 0);
    const idt = signedIdToken({ nonce });
    const r = await call('POST', '/token?grant_type=id_token', { provider: 'fake', id_token: idt, nonce });
    const tok = claims(r.body?.access_token || '');
    const before = lastFor('before-user-created', 'email', email)?.payload;
    const custom = lastFor('custom-access-token', 'email', email)?.payload;
    const trueId = sqlAdmin(`select id::text from auth.users where email='${email}'`);
    check('id_token grant with both hooks succeeds', r.status === 200 && !!r.body?.access_token, `${r.status} ${r.text.slice(0, 200)}`);
    check('id_token hooks each called once and no token endpoint call',
      countFor('before-user-created', 'email', email) === 1 && countFor('custom-access-token', 'email', email) === 1 &&
      [...receiverState.codeCalls.values()].reduce((a, b) => a + b, 0) === tokenCallsBefore,
      `${countFor('before-user-created', 'email', email)} ${countFor('custom-access-token', 'email', email)}`);
    check('id_token grant ids agree in before hook, custom hook, users row and token',
      before?.user?.id === trueId && custom?.claims?.sub === trueId && tok.sub === trueId && tok.copied_sub === trueId &&
      tok.copied_sid === tok.session_id,
      `${before?.user?.id} ${custom?.claims?.sub} ${trueId} ${tok.sub}`);
  }

  // SAML login with hooks
  {
    const key = makeKey('idp');
    const entity = `https://idp-${RUN}.example.test`;
    const domain = `saml-${RUN}.example.test`;
    const created = await call('POST', '/admin/sso/providers', {
      type: 'saml', metadata_xml: metadataXml(key, entity), domains: [domain],
      name_id_format: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
    }, SVC);
    const prov = created.body || {};
    const started = await call('POST', '/sso', { provider_id: prov.id, skip_http_redirect: true });
    const url = new URL(started.body?.url || 'http://bad/');
    const relay = url.searchParams.get('RelayState') || '';
    const samlXml = zlib.inflateRawSync(Buffer.from(url.searchParams.get('SAMLRequest') || '', 'base64')).toString();
    const reqId = (samlXml.match(/ ID="([^"]+)"/) || [])[1] || '';
    const email = emailOf('saml'), nameId = `saml-sub-${RUN}-${Date.now()}`;
    const response = buildAssertion(key, {
      issuer: entity, acs: `${AUTH}/sso/saml/acs`, spEntity: `${AUTH}/sso/saml/metadata`,
      inResponseTo: reqId, email, nameId,
    });
    const acs = await fetch(`${AUTH}/sso/saml/acs`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ SAMLResponse: Buffer.from(response).toString('base64'), RelayState: relay }).toString(),
      redirect: 'manual',
    });
    const loc = acs.headers.get('location') || '';
    const frag = fragment(loc);
    const tok = claims(frag.get('access_token') || '');
    const before = lastFor('before-user-created', 'email', email)?.payload;
    const custom = lastFor('custom-access-token', 'email', email)?.payload;
    const trueId = sqlAdmin(`select id::text from auth.users where email='${email}'`);
    check('SAML login with both hooks succeeds', created.status === 201 && acs.status === 302 && !!frag.get('access_token'), `${created.status} ${acs.status} ${loc.slice(0, 200)}`);
    check('SAML hooks each called once', countFor('before-user-created', 'email', email) === 1 && countFor('custom-access-token', 'email', email) === 1,
      `${countFor('before-user-created', 'email', email)} ${countFor('custom-access-token', 'email', email)}`);
    check('SAML ids agree in before hook, custom hook, users row and token',
      before?.user?.id === trueId && custom?.claims?.sub === trueId && tok.sub === trueId && tok.copied_sub === trueId &&
      tok.copied_sid === tok.session_id,
      `${before?.user?.id} ${custom?.claims?.sub} ${trueId} ${tok.sub}`);
    if (prov.id) await call('DELETE', `/admin/sso/providers/${prov.id}`, undefined, SVC);
  }

  // phone OTP sends exactly one SMS
  {
    const phone = `+1555${String(Date.now() % 10000000).padStart(7, '0')}`;
    const beforeSms = ofKind('send-sms').length;
    const r = await call('POST', '/otp', { phone });
    const sms = ofKind('send-sms').slice(beforeSms);
    check('phone OTP with hooks succeeds and sends exactly one SMS',
      r.status === 200 && sms.length === 1 && /^\d{6}$/.test(sms[0]?.payload?.sms?.otp || '') &&
      sms[0]?.payload?.user?.phone === phone.replace(/^\+/, '') && sms[0]?.valid,
      `${r.status} sms=${sms.length} ${r.text.slice(0, 120)}`);
  }

  // 503 with Retry-After is retried once
  {
    await setMode({ name: 'retry503', retryKind: 'before-user-created' });
    const email = emailOf('retry');
    const t0 = Date.now();
    const r = await call('POST', '/signup', { email, password: 'correct horse 1' });
    check('hook answer 503 with Retry-After is retried and then allowed',
      r.status === 200 && !!r.body?.access_token && countFor('before-user-created', 'email', email) === 2 && Date.now() - t0 >= 1500,
      `${r.status} calls=${countFor('before-user-created', 'email', email)} ms=${Date.now() - t0}`);
  }

  // exactly MAX_BYTES accepted, one byte more refused
  {
    await setMode({ name: 'exact' });
    const e1 = emailOf('exact');
    const r1 = await call('POST', '/signup', { email: e1, password: 'correct horse 1' });
    await setMode({ name: 'over' });
    const e2 = emailOf('over');
    const r2 = await call('POST', '/signup', { email: e2, password: 'correct horse 1' });
    check('hook answer of exactly the maximum size is allowed',
      r1.status === 200 && !!r1.body?.access_token, `${r1.status} ${r1.text.slice(0, 180)}`);
    check('hook answer one byte over the maximum is refused',
      r2.status >= 400 && !r2.body?.access_token && sqlAdmin(`select count(*) from auth.users where email='${e2}'`) === '0',
      `${r2.status} ${r2.text.slice(0, 180)}`);
  }

  // at most 4 hook calls for a request
  {
    const email = emailOf('cap'), pw = 'correct horse 1';
    await setMode({ name: 'allow' });
    const su = await call('POST', '/signup', { email, password: pw });
    await setMode({ name: 'mutate' });
    const beforeCalls = ofKind('custom-access-token').length;
    const r = await call('POST', '/token?grant_type=password', { email, password: pw });
    const calls = ofKind('custom-access-token').length - beforeCalls;
    check('a request calls HTTP hooks at most 4 times', r.status >= 400 && calls <= 4 && calls >= 1,
      `status=${r.status} calls=${calls}`);
    await setMode({ name: 'allow' });
  }

  // bcrypt is checked once per sign-in even across hook rounds
  {
    const email = emailOf('bcrypt'), pw = 'correct horse 1';
    await setMode({ name: 'allow' });
    await call('POST', '/signup', { email, password: pw });
    const cryptQuery = "select coalesce(sum(calls),0) from pg_stat_statements where query ilike '%extensions.crypt($1, $2)%' and query not ilike '%gen_salt%'";
    const cryptBefore = Number(sql(cryptQuery));
    const r = await call('POST', '/token?grant_type=password', { email, password: pw });
    const cryptCalls = Number(sql(cryptQuery)) - cryptBefore;
    check('password sign-in with hooks checks bcrypt once', r.status === 200 && cryptCalls === 1, `status=${r.status} crypt=${cryptCalls}`);
  }

  // 60 sign-ins wait on a slow hook: half the workers stay free for REST
  {
    const email = emailOf('slow'), pw = 'correct horse 1';
    await setMode({ name: 'allow' });
    const su = await call('POST', '/signup', { email, password: pw });
    await setMode({ name: 'allow', delay: 3000, delayKind: 'custom-access-token' });
    const logins = Array.from({ length: 60 }, () => call('POST', '/token?grant_type=password', { email, password: pw }));
    const maxSamples = [];
    for (let i = 0; i < 45; i++) {
      const rd = await restRead();
      maxSamples.push(rd.ms);
      await sleep(60);
    }
    const responses = await Promise.all(logins);
    const ok = responses.filter(r => r.status === 200).length;
    const busy = responses.filter(r => r.status === 503);
    check('slow hooks keep REST reads under 200 ms',
      maxSamples.every(ms => ms < 200) && maxSamples.length > 0,
      `max=${Math.max(...maxSamples)} samples=${maxSamples.slice(0, 12).join(',')}`);
    check('over the hook wait cap answers 503 with Retry-After at once',
      busy.length > 0 && busy.every(r => (r.headers.get('retry-after') || '') !== '') && ok > 0 &&
      responses.every(r => r.status === 200 || r.status === 503),
      `ok=${ok} busy=${busy.length} statuses=${[...new Set(responses.map(r => r.status))].join(',')}`);
    await setMode({ name: 'allow' });
  }
  await stop();

  // ---- 2. Trusted client address and shared limits counted once ----
  await setMode({ name: 'allow' });
  await start({ ...HOOK_ENV, ...PASSWORD_HOOK_ENV, RATE_LIMIT_HEADER: 'X-Forwarded-For', BLOODBASE_SHARED_LIMITS: 'true' });
  {
    const email = emailOf('addr');
    const su = await call('POST', '/signup', { email, password: 'correct horse 1' }, undefined, { 'X-Forwarded-For': '198.51.100.1, 203.0.113.77' });
    const before = lastFor('before-user-created', 'email', email)?.payload;
    check('client address comes from the last trusted RATE_LIMIT_HEADER entry',
      su.status === 200 && before?.metadata?.ip_address === '203.0.113.77',
      `${su.status} ${JSON.stringify(before?.metadata)}`);
    const N = 3;
    const wrongEmail = emailOf('wrong'), actualPw = 'correct horse 1', wrongPw = 'not the password';
    const created = await call('POST', '/signup', { email: wrongEmail, password: actualPw });
    check('user for wrong-password counting is created', created.status === 200, `${created.status} ${created.text.slice(0, 140)}`);
    sqlAdmin('delete from auth.bloodbase_limits');
    for (let i = 0; i < N; i++) {
      await call('POST', '/token?grant_type=password', { email: wrongEmail, password: wrongPw }, undefined, { 'X-Forwarded-For': '203.0.113.88' });
    }
    const counts = sqlAdmin("select string_agg(name || '=' || count, ',' order by name) from auth.bloodbase_limits where name in ('login-account','login-address','token-refresh-address')");
    const map = Object.fromEntries(counts.split(',').filter(Boolean).map(s => s.split('=')));
    check('N wrong passwords are counted N times, not 2N',
      Number(map['login-account']) === N && Number(map['login-address']) === N && Number(map['token-refresh-address']) === N,
      counts);
  }
  await stop();

  // ---- 3. CAPTCHA is asked once even with two hook rounds ----
  await setMode({ name: 'allow' });
  await start({
    ...HOOK_ENV,
    GOTRUE_SECURITY_CAPTCHA_ENABLED: 'true', GOTRUE_SECURITY_CAPTCHA_PROVIDER: 'hcaptcha',
    GOTRUE_SECURITY_CAPTCHA_SECRET: 'test-captcha-secret', BLOODBASE_CAPTCHA_VERIFY_URL: `${HOOK_BASE}/siteverify`,
  });
  {
    const capBefore = receiverState.captchaCalls;
    const email = emailOf('captcha');
    const r = await call('POST', '/signup', { email, password: 'correct horse 1', gotrue_meta_security: { captcha_token: `once-${RUN}-${Date.now()}` } });
    check('sign-up with one-use CAPTCHA and two hooks succeeds with one CAPTCHA call',
      r.status === 200 && !!r.body?.access_token && receiverState.captchaCalls - capBefore === 1 &&
      countFor('before-user-created', 'email', email) === 1 && countFor('custom-access-token', 'email', email) === 1,
      `status=${r.status} captcha=${receiverState.captchaCalls - capBefore} hooks=${countFor('before-user-created', 'email', email)}/${countFor('custom-access-token', 'email', email)} ${r.text.slice(0, 140)}`);
  }
} catch (e) {
  check('the test ran to its end', false, e.stack || e.message);
} finally {
  await stop();
  if (receiver) await new Promise(r => receiver.close(r));
  try { fs.rmSync(samlTmp, { recursive: true, force: true }); } catch {}
  try { sql('drop table if exists public.hook_probe'); } catch {}
}
console.log(`${passed}/${passed + failed} HTTP hook round checks`);
process.exit(failed ? 1 : 0);
