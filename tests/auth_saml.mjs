// SAML 2.0 SSO checks against a Bloodbase auth server: node tests/auth_saml.mjs <base url>
// The identity provider is written here with node:crypto and pre-canonical XML. Optional
// AUTH_BIN starts extra servers on free ports 8420..8429 for the second-server, disabled,
// private-key, short-relay and rate-limit checks.
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const RAW_BASE = (process.argv[2] || 'http://127.0.0.1:8421/auth/v1').replace(/\/+$/, '');
const BASE = RAW_BASE;
const BASE_URL = new URL(BASE);
const SITE_URL = process.env.SITE_URL || 'http://localhost:3000';
const SECRET = process.env.JWT_SECRET || 'reallyreallyreallyreallyverysafe';
const AUTH_BIN = process.env.AUTH_BIN || '/tmp/bloodbase-saml';
const run = Date.now().toString(36);
const RUN = `${run}${process.pid.toString(36)}`;

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) passed++;
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).slice(0, 400) : ''}`); }
}
function section(name) { console.log(`-- ${name}`); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---- database inspection (optional) --------------------------------------
const pg = {
  host: process.env.POSTGRES_HOST || '127.0.0.1',
  port: process.env.POSTGRES_PORT || '5455',
  database: process.env.POSTGRES_DB || 'auth_saml',
  password: process.env.POSTGRES_PASSWORD || 'spec',
  user: process.env.SAML_PGUSER || 'supabase_auth_admin'
};
function pgTry(user, query) {
  return execFileSync('psql', ['-h', pg.host, '-p', pg.port, '-U', user, '-d', pg.database, '-tA', '-c', query], {
    env: { ...process.env, PGPASSWORD: pg.password }, encoding: 'utf8'
  }).trim();
}
let hasDb = true;
try { pgTry(pg.user, 'select 1'); } catch {
  try { pg.user = 'postgres'; pgTry(pg.user, 'select 1'); } catch { hasDb = false; }
}
function sql(query) {
  if (!hasDb) throw new Error('database not reachable');
  return pgTry(pg.user, query);
}

// ---- HTTP helpers ---------------------------------------------------------
function b64url(v) { return Buffer.from(JSON.stringify(v)).toString('base64url'); }
const nowS = () => Math.floor(Date.now() / 1000);
function jwt(role) {
  const h = b64url({ alg: 'HS256', typ: 'JWT' });
  const p = b64url({ role, aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 });
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`;
}
const SVC = jwt('service_role');
const ANON = jwt('anon');

async function call(base, method, p, body, token, extra = {}) {
  const headers = { ...extra };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(base + p, {
    method, headers,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    redirect: 'manual', signal: AbortSignal.timeout(20000)
  });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, body: json, text, location: r.headers.get('location') || '', headers: r.headers };
}
async function postAcs(base, params, extra = {}) {
  const body = new URLSearchParams(params).toString();
  const r = await fetch(base + '/sso/saml/acs', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...extra },
    body, redirect: 'manual', signal: AbortSignal.timeout(30000)
  });
  const text = await r.text();
  return { status: r.status, text, location: r.headers.get('location') || '', headers: r.headers };
}
function parseJwt(token) {
  try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')); }
  catch { return {}; }
}
function fragment(location) {
  const u = new URL(location);
  return { u, frag: Object.fromEntries(new URLSearchParams(u.hash.slice(1))), query: Object.fromEntries(u.searchParams) };
}
function safeError(res, site = SITE_URL) {
  if (res.status !== 303 || !res.location) return false;
  const u = new URL(res.location);
  const p = u.searchParams;
  if (`${u.origin}${u.pathname}` !== `${new URL(site).origin}${new URL(site).pathname}`) return false;
  if (!p.get('error') || !p.get('error_code') || !p.get('error_description')) return false;
  if (p.has('access_token') || p.has('code')) return false;
  const msg = res.location + res.text;
  if (msg.includes('<') || msg.includes('BEGIN CERTIFICATE') || msg.includes('samlp:') || msg.includes('ds:Signature') || /\bselect\b/i.test(msg)) return false;
  return true;
}

// ---- identity provider ----------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'saml-test-'));
function makeKey(name) {
  const base = path.join(tmp, name);
  execFileSync('openssl', ['genrsa', '-out', base + '.key', '2048'], { stdio: 'ignore' });
  execFileSync('openssl', ['req', '-x509', '-new', '-key', base + '.key', '-out', base + '.crt', '-days', '3650', '-nodes', '-subj', `/CN=${name}`, '-sha256'], { stdio: 'ignore' });
  execFileSync('openssl', ['x509', '-in', base + '.crt', '-outform', 'DER', '-out', base + '.der'], { stdio: 'ignore' });
  return { name, priv: fs.readFileSync(base + '.key', 'utf8'), certB64: fs.readFileSync(base + '.der').toString('base64') };
}
const keyA = makeKey('idp-a'), keyB = makeKey('idp-b'), keyC = makeKey('idp-c');
function entityFor(label) { return `https://${label}-${RUN}.idp.test`; }
function metadataXml(key, entity, opts = {}) {
  const valid = opts.validUntil ? ` validUntil="${opts.validUntil}"` : '';
  const sso = opts.ssoUrl || `https://${new URL(entity).hostname}/sso`;
  const idpName = opts.entity || entity;
  return `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="${idpName}"${valid}><IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${key.certB64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></KeyDescriptor><SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${sso}"/></IDPSSODescriptor></EntityDescriptor>`;
}
const DS = 'http://www.w3.org/2000/09/xmldsig#';
const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\r/g, '&#xD;').replace(/\n/g, '&#xA;').replace(/\t/g, '&#x9;');
}
function attrs(o) {
  return Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => ` ${k}="${xmlEscape(o[k])}"`).join('');
}
const tag = (name, o, inner) => `<${name}${attrs(o)}>${inner}</${name}>`;
const empty = (name, o) => `<${name}${attrs(o)}></${name}>`;
function buildResponse(key, o) {
  const now = o.now ?? Date.now();
  const inst = iso(new Date(now));
  const nbf = iso(new Date(now - (o.nbfOffset ?? 60000)));
  const nooa = iso(new Date(now + (o.nooaOffset ?? 300000)));
  const assertionId = o.assertionId || ('_a' + crypto.randomBytes(10).toString('hex'));
  const issuer = o.issuer;
  const acs = o.acs, sp = o.spEntity, reqId = o.inResponseTo;
  const nameId = o.nameId ?? 'saml-user';
  const nameFormat = o.nameIdFormat ?? 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent';
  const attributes = o.attributes ?? [];
  const attrXml = attributes.length ? '<AttributeStatement>' + attributes.map(a => tag('Attribute', { Name: a.name, FriendlyName: a.friendlyName }, (a.values || []).map(v => tag('AttributeValue', {}, xmlEscape(v))).join(''))).join('') + '</AttributeStatement>' : '';
  const scd = { NotOnOrAfter: nooa, Recipient: acs };
  if (reqId) scd.InResponseTo = reqId;
  if (o.noInResponseTo) delete scd.InResponseTo;
  const subject = tag('Subject', {}, tag('NameID', { Format: nameFormat }, xmlEscape(nameId)) + tag('SubjectConfirmation', { Method: 'urn:oasis:names:tc:SAML:2.0:cm:bearer' }, empty('SubjectConfirmationData', scd)));
  const condAttrs = { NotOnOrAfter: o.badNooa || nooa };
  if (!o.noNotBefore) condAttrs.NotBefore = o.badNbf || nbf;
  const conditions = tag('Conditions', condAttrs, tag('AudienceRestriction', {}, tag('Audience', {}, xmlEscape(o.audience || sp))));
  const authnAttrs = { AuthnInstant: inst };
  if (o.sessionNooa) authnAttrs.SessionNotOnOrAfter = iso(new Date(now + o.sessionNooa));
  if (o.sessionIndex !== null) authnAttrs.SessionIndex = o.sessionIndex ?? '_s1';
  const authn = empty('AuthnStatement', authnAttrs);
  const children = `<Issuer>${xmlEscape(issuer)}</Issuer>` + subject + conditions + authn + attrXml;
  const sign = o.sign !== false;
  let assertion;
  if (sign) {
    const unsigned = `<Assertion xmlns="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${inst}" Version="2.0">${children}</Assertion>`;
    const digest = crypto.createHash('sha256').update(unsigned).digest('base64');
    const signedInfo = `<ds:SignedInfo xmlns:ds="${DS}"><ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod><ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod><ds:Reference URI="#${assertionId}"><ds:Transforms><ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></ds:Transform><ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform></ds:Transforms><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod><ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
    const sig = crypto.sign('sha256', Buffer.from(signedInfo), o.signKey || key.priv).toString('base64');
    const sigBlock = `<ds:Signature xmlns:ds="${DS}">${signedInfo}<ds:SignatureValue>${sig}</ds:SignatureValue></ds:Signature>`;
    const issEnd = `<Issuer>${xmlEscape(issuer)}</Issuer>`.length;
    assertion = `<Assertion xmlns="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${inst}" Version="2.0">${children.slice(0, issEnd)}${sigBlock}${children.slice(issEnd)}</Assertion>`;
  } else {
    assertion = `<Assertion xmlns="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${inst}" Version="2.0">${children}</Assertion>`;
  }
  const respAttrs = { ID: '_r' + crypto.randomBytes(8).toString('hex'), Version: '2.0', IssueInstant: inst };
  if (o.destination !== null) respAttrs.Destination = o.destination || acs;
  if (reqId && !o.noResponseInResponseTo) respAttrs.InResponseTo = reqId;
  const response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"${attrs(respAttrs)}><saml:Issuer>${xmlEscape(o.responseIssuer || issuer)}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"></samlp:StatusCode></samlp:Status>${assertion}</samlp:Response>`;
  return { response, assertionId };
}
function decodeRequest(url) {
  const u = new URL(url);
  const saml = u.searchParams.get('SAMLRequest') || '';
  const xml = zlib.inflateRawSync(Buffer.from(saml, 'base64')).toString();
  return {
    url: u, saml, xml,
    relayState: u.searchParams.get('RelayState') || '',
    reqId: (xml.match(/ ID="([^"]+)"/) || [])[1] || '',
    spEntity: (xml.match(/<saml:Issuer[^>]*>([^<]+)</) || [])[1] || '',
    acs: (xml.match(/AssertionConsumerServiceURL="([^"]+)"/) || [])[1] || '',
    destination: (xml.match(/Destination="([^"]+)"/) || [])[1] || ''
  };
}

// ---- provider helpers -----------------------------------------------------
const created = [];
async function adminCreate(base, body) {
  return call(base, 'POST', '/admin/sso/providers', body, SVC);
}
async function createProvider(base, label, key, opts = {}) {
  const entity = opts.entity || entityFor(label);
  const domain = opts.domain || `${label}-${RUN}.example.test`;
  const body = {
    type: 'saml', metadata_xml: metadataXml(key, entity, opts), domains: opts.domains || [domain],
    ...(opts.mapping ? { attribute_mapping: opts.mapping } : {}),
    ...(opts.name_id_format ? { name_id_format: opts.name_id_format } : {}),
    ...(opts.disabled !== undefined ? { disabled: opts.disabled } : {}),
    ...(opts.resource_id ? { resource_id: opts.resource_id } : {})
  };
  const r = await adminCreate(base, body);
  if (r.status !== 201) throw new Error(`create provider ${label}: ${r.status} ${r.text.slice(0, 200)}`);
  created.push({ base, id: r.body.id });
  return { ...r.body, entity, domain, key };
}
async function startSso(base, body) {
  const r = await call(base, 'POST', '/sso', body, undefined);
  return r;
}
function acsRequest(base) {
  return { acs: `${base}/sso/saml/acs`, spEntity: `${base}/sso/saml/metadata` };
}
async function signIn(base, prov, key, opts = {}, ssoOpts = {}) {
  const started = await startSso(base, { provider_id: prov.id, skip_http_redirect: true, ...ssoOpts });
  if (started.status !== 200 || !started.body.url) throw new Error(`sso start failed ${started.status} ${started.text.slice(0, 200)}`);
  const req = decodeRequest(started.body.url);
  const payload = buildResponse(key, { issuer: prov.entity, acs: req.acs, spEntity: req.spEntity, inResponseTo: req.reqId, ...opts });
  const res = await postAcs(base, { SAMLResponse: Buffer.from(payload.response).toString('base64'), RelayState: req.relayState });
  return { started, req, payload, res };
}
async function idpResponse(base, prov, key, opts = {}, headers = {}) {
  const { acs, spEntity } = acsRequest(base);
  const payload = buildResponse(key, { issuer: prov.entity, acs, spEntity, ...opts });
  const params = { SAMLResponse: Buffer.from(payload.response).toString('base64') };
  if (opts.relayState) params.RelayState = opts.relayState;
  const res = await postAcs(base, params, headers);
  return { payload, res };
}

// ---- optional spawned servers --------------------------------------------
let nextPort = 8429;
async function portFree(port) {
  return new Promise(resolve => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}
function basePort() { return Number(BASE_URL.port || 80); }
async function startServer(env = {}) {
  if (!fs.existsSync(AUTH_BIN)) return null;
  let port = 0;
  for (let p = nextPort; p >= 8420; p--) {
    if (p === basePort()) continue;
    if (await portFree(p)) { port = p; break; }
  }
  if (!port) return null;
  nextPort = port - 1;
  let err = '';
  const child = spawn(AUTH_BIN, [], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME,
      POSTGRES_HOST: pg.host, POSTGRES_PORT: pg.port, POSTGRES_DB: pg.database, POSTGRES_PASSWORD: pg.password,
      JWT_SECRET: SECRET, BLOODBASE_PORT: String(port), BLOODBASE_WORKERS: '8', BLOODBASE_SUPERVISE: 'false',
      BLOODBASE_REQUIRE_APIKEY: 'false', SITE_URL, SUPABASE_PUBLIC_URL: `http://127.0.0.1:${port}`,
      GOTRUE_SAML_ENABLED: 'true', GOTRUE_SAML_EXTERNAL_URL: `http://127.0.0.1:${port}/auth/v1`,
      ...env
    },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  child.stderr.on('data', d => { err += d; });
  const base = `http://127.0.0.1:${port}/auth/v1`;
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) return null;
    try { if ((await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(400) })).ok) {
      return { child, port, base, stderr: () => err, stop: async () => {
        if (child.exitCode === null) {
          child.kill('SIGTERM');
          await new Promise(r => { const t = setTimeout(() => { child.kill('SIGKILL'); r(); }, 3000); child.once('exit', () => { clearTimeout(t); r(); }); });
        }
      } };
    } } catch {}
    await sleep(100);
  }
  child.kill('SIGKILL');
  return null;
}

try {
  // 0. settings and metadata ------------------------------------------------
  section('settings and metadata');
  const settings = await call(BASE, 'GET', '/settings');
  check('settings reports saml_enabled true', settings.status === 200 && settings.body.saml_enabled === true, settings.text);
  const md = await fetch(BASE + '/sso/saml/metadata');
  const mdText = await md.text();
  check('metadata is XML', md.status === 200 && (md.headers.get('content-type') || '').includes('xml'), md.status);
  check('metadata entityID is external base + /sso/saml/metadata', mdText.includes(`entityID="${BASE}/sso/saml/metadata"`), mdText.slice(0, 300));
  check('metadata advertises the ACS', mdText.includes(`Location="${BASE}/sso/saml/acs"`), mdText.slice(0, 600));
  check('metadata says AuthnRequestsSigned=false', mdText.includes('AuthnRequestsSigned="false"'), mdText.slice(0, 600));
  check('metadata advertises no signing certificate', !mdText.includes('X509Certificate') && !mdText.includes('KeyDescriptor'), mdText.slice(0, 600));
  const mdDl = await fetch(BASE + '/sso/saml/metadata?download=true');
  check('metadata download sets attachment', mdDl.status === 200 && (mdDl.headers.get('content-disposition') || '').includes('metadata.xml'));

  // 1. administration -------------------------------------------------------
  section('administration');
  const noAuth = await call(BASE, 'GET', '/admin/sso/providers');
  check('admin requires a bearer token', noAuth.status === 401 && noAuth.body.error_code === 'no_authorization', noAuth.text);
  const anonList = await call(BASE, 'GET', '/admin/sso/providers', undefined, ANON);
  check('admin refuses non-service role', anonList.status === 403 && anonList.body.error_code === 'not_admin', anonList.text);
  const list0 = await call(BASE, 'GET', '/admin/sso/providers', undefined, SVC);
  check('admin list answers items', list0.status === 200 && Array.isArray(list0.body.items));
  check('missing type rejected', (await adminCreate(BASE, { metadata_xml: metadataXml(keyA, entityFor('bad')) })).body.error_code === 'validation_failed');
  check('both metadata rejected', (await adminCreate(BASE, { type: 'saml', metadata_xml: metadataXml(keyA, entityFor('bad')), metadata_url: 'https://idp.example/meta' })).body.msg.includes('Only one'));
  check('no metadata rejected', (await adminCreate(BASE, { type: 'saml' })).body.msg.includes('Either metadata_xml or metadata_url'));
  const httpMeta = await adminCreate(BASE, { type: 'saml', metadata_url: 'http://idp.example/meta' });
  check('metadata_url must be HTTPS', httpMeta.status === 400 && httpMeta.body.msg.includes('HTTPS'), httpMeta.text);
  const privMeta = await adminCreate(BASE, { type: 'saml', metadata_url: 'https://10.0.0.1/metadata' });
  check('metadata_url to a private address is refused', privMeta.status === 400 && privMeta.body.error_code === 'validation_failed', privMeta.text);
  const badMetaXml = await adminCreate(BASE, { type: 'saml', metadata_xml: '<not-metadata/>' });
  check('bad metadata XML is refused safely', badMetaXml.status >= 400 && badMetaXml.status < 500 && !badMetaXml.text.includes('<not'), badMetaXml.text);
  const noEntity = await adminCreate(BASE, { type: 'saml', metadata_xml: '<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata"/>' });
  check('metadata without EntityID is refused', noEntity.status === 400 && noEntity.body.msg.includes('EntityID'), noEntity.text);
  const badNameId = await adminCreate(BASE, { type: 'saml', metadata_xml: metadataXml(keyA, entityFor('badname')), name_id_format: 'bogus' });
  check('bad name_id_format is refused', badNameId.status === 400 && badNameId.body.error_code === 'validation_failed', badNameId.text);
  const badMap = await adminCreate(BASE, { type: 'saml', metadata_xml: metadataXml(keyA, entityFor('badmap')), attribute_mapping: { keys: { x: { name: 5 } } } });
  check('bad attribute_mapping is refused', badMap.status === 400, badMap.text);
  const provAdmin = await createProvider(BASE, 'admin', keyA, {
    domain: `admin-${RUN}.example.test`,
    mapping: { keys: { email: { name: 'mail' }, groups: { name: 'groups', array: true } } },
    name_id_format: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
    disabled: true,
    resource_id: `res-${RUN}`
  });
  check('admin create returns the official shape',
    provAdmin.id && provAdmin.disabled === true && provAdmin.saml.entity_id === provAdmin.entity &&
    provAdmin.saml.metadata_xml.includes('EntityDescriptor') && provAdmin.saml.name_id_format === 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress' &&
    Array.isArray(provAdmin.domains) && provAdmin.domains[0].domain === provAdmin.domain && provAdmin.created_at && provAdmin.updated_at,
    JSON.stringify(provAdmin).slice(0, 400));
  const getProv = await call(BASE, 'GET', '/admin/sso/providers/' + provAdmin.id, undefined, SVC);
  check('admin get includes metadata_xml', getProv.status === 200 && getProv.body.saml.metadata_xml.includes('EntityDescriptor') && getProv.body.disabled === true);
  const listOne = await call(BASE, 'GET', '/admin/sso/providers?resource_id=' + encodeURIComponent(`res-${RUN}`), undefined, SVC);
  check('admin list filters by resource_id', listOne.status === 200 && listOne.body.items.some(x => x.id === provAdmin.id));
  const listPrefix = await call(BASE, 'GET', '/admin/sso/providers?resource_id_prefix=res-' + RUN.slice(0, 2), undefined, SVC);
  check('admin list filters by resource_id_prefix', listPrefix.status === 200 && listPrefix.body.items.some(x => x.id === provAdmin.id));
  const dupEntity = await adminCreate(BASE, { type: 'saml', metadata_xml: metadataXml(keyB, provAdmin.entity), domains: [`other-${RUN}.example.test`] });
  check('duplicate EntityID answers saml_idp_already_exists', dupEntity.status === 422 && dupEntity.body.error_code === 'saml_idp_already_exists' && dupEntity.body.msg.includes(provAdmin.entity), dupEntity.text);
  const dupDom = await adminCreate(BASE, { type: 'saml', metadata_xml: metadataXml(keyB, entityFor('domdup')), domains: [provAdmin.domain] });
  check('duplicate domain answers sso_domain_already_exists', dupDom.status === 400 && dupDom.body.error_code === 'sso_domain_already_exists', dupDom.text);
  const newEntity = entityFor('adminnew');
  const mismatch = await call(BASE, 'PUT', '/admin/sso/providers/' + provAdmin.id, { metadata_xml: metadataXml(keyA, newEntity) }, SVC);
  check('update refuses a changed EntityID', mismatch.status === 400 && mismatch.body.error_code === 'saml_entity_id_mismatch', mismatch.text);
  const putBoth = await call(BASE, 'PUT', '/admin/sso/providers/' + provAdmin.id, { metadata_xml: metadataXml(keyA, provAdmin.entity), metadata_url: 'https://x.example/m' }, SVC);
  check('update refuses both metadata forms', putBoth.status === 400 && putBoth.body.error_code === 'validation_failed', putBoth.text);
  const upd = await call(BASE, 'PUT', '/admin/sso/providers/' + provAdmin.id, {
    domains: [`admin2-${RUN}.example.test`], attribute_mapping: { keys: { email: { name: 'mail' } } }, disabled: false,
    name_id_format: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent'
  }, SVC);
  check('update changes domains, mapping, format and disabled',
    upd.status === 200 && upd.body.disabled === false && upd.body.domains.length === 1 && upd.body.domains[0].domain === `admin2-${RUN}.example.test` &&
    upd.body.saml.name_id_format === 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent' && upd.body.saml.attribute_mapping.keys.email.name === 'mail', upd.text.slice(0, 400));
  const delProv = await call(BASE, 'DELETE', '/admin/sso/providers/' + provAdmin.id, undefined, SVC);
  check('delete returns the removed provider', delProv.status === 200 && delProv.body.id === provAdmin.id && delProv.body.saml.entity_id === provAdmin.entity, delProv.text.slice(0, 300));
  const gone = await call(BASE, 'GET', '/admin/sso/providers/' + provAdmin.id, undefined, SVC);
  check('deleted provider is not found', gone.status === 404 && gone.body.error_code === 'sso_provider_not_found', gone.text);
  created.splice(created.findIndex(x => x.id === provAdmin.id), 1);

  // 2. POST /sso and AuthnRequest ------------------------------------------
  section('start sign-in and AuthnRequest');
  const provA = await createProvider(BASE, 'a', keyA, { name_id_format: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress' });
  const provB = await createProvider(BASE, 'b', keyB);
  const provC = await createProvider(BASE, 'c', keyC);
  check('missing provider_id/domain rejected', (await startSso(BASE, {})).body.msg === 'A provider_id or domain needs to be provided');
  check('both provider_id and domain rejected', (await startSso(BASE, { provider_id: provA.id, domain: provA.domain })).body.msg === 'Only one of provider_id or domain supported');
  check('unknown provider rejected', (await startSso(BASE, { provider_id: '11111111-1111-1111-1111-111111111111' })).status === 404);
  check('unknown domain rejected', (await startSso(BASE, { domain: `none-${RUN}.example.test` })).body.error_code === 'sso_provider_not_found');
  const shortChallenge = await startSso(BASE, { provider_id: provA.id, code_challenge: 'abc', code_challenge_method: 's256' });
  check('short PKCE challenge rejected', shortChallenge.status === 400 && shortChallenge.body.msg.includes('43 and 128'), shortChallenge.text);
  const noMethod = await startSso(BASE, { provider_id: provA.id, code_challenge: 'a'.repeat(50) });
  check('PKCE without method rejected', noMethod.status === 400 && noMethod.body.msg.includes('PKCE flow requires'), noMethod.text);
  const badMethod = await startSso(BASE, { provider_id: provA.id, code_challenge: 'a'.repeat(50), code_challenge_method: 'bad' });
  check('bad PKCE method rejected', badMethod.status === 400 && badMethod.body.msg.includes('Invalid code_challenge_method'), badMethod.text);
  const startedA = await startSso(BASE, { provider_id: provA.id, redirect_to: 'https://evil.example/x', skip_http_redirect: true });
  check('skip_http_redirect returns JSON url', startedA.status === 200 && typeof startedA.body.url === 'string', startedA.text.slice(0, 200));
  const reqA = decodeRequest(startedA.body.url);
  const idPart = reqA.reqId.replace(/^id-/, '');
  check('AuthnRequest ID has at least 128 random bits', /^[0-9a-f]{32,}$/i.test(idPart), reqA.reqId);
  check('AuthnRequest has Destination and ACS',
    reqA.destination === `https://${new URL(provA.entity).hostname}/sso` && reqA.acs === `${BASE}/sso/saml/acs` &&
    reqA.spEntity === `${BASE}/sso/saml/metadata`, JSON.stringify({ d: reqA.destination, a: reqA.acs, i: reqA.spEntity }));
  check('AuthnRequest has NameIDPolicy when set', reqA.xml.includes('<samlp:NameIDPolicy Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress" AllowCreate="true">'), reqA.xml);
  check('AuthnRequest is not signed', !reqA.url.searchParams.has('SigAlg') && !reqA.url.searchParams.has('Signature'), startedA.body.url.slice(0, 200));
  check('RelayState is a UUID', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reqA.relayState), reqA.relayState);
  check('RelayState is not an address', !reqA.relayState.includes('http') && !startedA.body.url.includes('RelayState=https'));
  if (hasDb) {
    const rows = sql(`select count(*) from auth.saml_relay_states where id = '${reqA.relayState}' and sso_provider_id = '${provA.id}' and request_id = '${reqA.reqId}'`);
    check('RelayState is a row in auth.saml_relay_states', rows === '1', rows);
  }
  const redirect303 = await startSso(BASE, { provider_id: provA.id });
  check('POST /sso redirects 303 to IdP', redirect303.status === 303 && redirect303.location.startsWith(`https://${new URL(provA.entity).hostname}/sso?SAMLRequest=`), redirect303.location.slice(0, 120));
  const domainStart = await startSso(BASE, { domain: provA.domain.toUpperCase(), skip_http_redirect: true });
  check('domain lookup is case-insensitive', domainStart.status === 200 && domainStart.body.url.includes('SAMLRequest='), domainStart.text.slice(0, 120));

  // 3. accounts, metadata and SSO-only rules -------------------------------
  section('account, mapping and SSO isolation');
  const mapProv = await createProvider(BASE, 'map', keyA, {
    mapping: {
      keys: {
        email: { name: 'mail' }, name: { name: 'display' },
        groups: { name: 'groups', array: true },
        role: { names: ['role', 'Role'], default: 'member' },
        region: { name: 'missing', default: 'eu' },
        first_name: { name: 'given' }
      }
    }
  });
  const mapLogin = await signIn(BASE, mapProv, keyA, {
    nameId: `map-user-${RUN}`, sessionNooa: 1_800_000,
    attributes: [
      { name: 'mail', values: [`map-${RUN}@example.test`] },
      { name: 'display', values: ['Map User'] },
      { name: 'groups', values: ['g1', 'g2'] },
      { name: 'Role', values: ['admin'] },
      { name: 'given', values: ['Map'] }
    ]
  });
  check('mapped sign-in redirects with implicit fragment', mapLogin.res.status === 302 && mapLogin.res.location.startsWith(SITE_URL + '#'), mapLogin.res.location);
  const mapLoc = fragment(mapLogin.res.location);
  const mapClaims = parseJwt(mapLoc.frag.access_token);
  check('fragment carries access, refresh and bearer token',
    !!mapLoc.frag.access_token && !!mapLoc.frag.refresh_token && mapLoc.frag.token_type === 'bearer' &&
    Number(mapLoc.frag.expires_in) > 0 && Number(mapLoc.frag.expires_at) > nowS(), JSON.stringify(mapLoc.frag).slice(0, 300));
  check('SSO app_metadata names the provider',
    mapClaims.app_metadata?.provider === `sso:${mapProv.id}` &&
    JSON.stringify(mapClaims.app_metadata?.providers) === JSON.stringify([`sso:${mapProv.id}`]), JSON.stringify(mapClaims.app_metadata));
  const um = mapClaims.user_metadata || {};
  check('user_metadata has iss, sub, email, email_verified and phone_verified',
    um.iss === mapProv.entity && um.sub === `map-user-${RUN}` && um.email === `map-${RUN}@example.test` &&
    um.email_verified === true && um.phone_verified === false && um.name === 'Map User', JSON.stringify(um));
  check('mapped custom_claims include array, names/default and key',
    JSON.stringify(um.custom_claims?.groups) === '["g1","g2"]' && um.custom_claims?.role === 'admin' &&
    um.custom_claims?.region === 'eu' && um.custom_claims?.first_name === 'Map', JSON.stringify(um.custom_claims));
  check('amr has sso/saml and provider uuid',
    Array.isArray(mapClaims.amr) && mapClaims.amr[0]?.method === 'sso/saml' && mapClaims.amr[0]?.provider === mapProv.id, JSON.stringify(mapClaims.amr));
  check('session token carries sub and role', mapClaims.aud === 'authenticated' && mapClaims.role === 'authenticated' && mapClaims.is_anonymous === false && mapClaims.sub);
  if (hasDb) {
    const uid = mapClaims.sub;
    check('SSO user row is_sso_user and email confirmed',
      sql(`select is_sso_user::text || '|' || (email_confirmed_at is not null)::text from auth.users where id = '${uid}'`) === 'true|true');
    check('SSO identity provider and provider_id',
      sql(`select provider || '|' || provider_id from auth.identities where user_id = '${uid}'`) === `sso:${mapProv.id}|map-user-${RUN}`);
    if (mapLoc.frag && mapClaims.session_id) {
      const notAfter = Number(sql(`select coalesce(floor(extract(epoch from not_after))::bigint::text, '0') from auth.sessions where id = '${mapClaims.session_id}'`));
      check('session not_after comes from SessionNotOnOrAfter', notAfter >= nowS() + 1700 && notAfter <= nowS() + 1900, String(notAfter));
    }
    const arow = sql(`select count(*) from auth.bloodbase_saml_assertions where assertion_id = '${mapLogin.payload.assertionId}' and sso_provider_id = '${mapProv.id}' and expires_at > now()`);
    check('accepted assertion is remembered in the shared table', arow === '1', arow);
  }
  const userGet = await call(BASE, 'GET', '/user', undefined, mapLoc.frag.access_token);
  check('GET /user lists the SSO identity data',
    userGet.status === 200 && userGet.body.identities?.some(i => i.provider === `sso:${mapProv.id}` && i.id === `map-user-${RUN}` && i.identity_data?.custom_claims?.groups?.[0] === 'g1'), userGet.text.slice(0, 300));
  const ssoPut = await call(BASE, 'PUT', '/user', { password: 'newpass123' }, mapLoc.frag.access_token);
  check('SSO account cannot change password', ssoPut.status === 422 && ssoPut.body.error_code === 'user_sso_managed', ssoPut.text);
  const ssoEmailPut = await call(BASE, 'PUT', '/user', { email: `other-${RUN}@example.test` }, mapLoc.frag.access_token);
  check('SSO account cannot change email', ssoEmailPut.status === 422 && ssoEmailPut.body.error_code === 'user_sso_managed', ssoEmailPut.text);
  const ssoDataPut = await call(BASE, 'PUT', '/user', { data: { preference: 'dark' } }, mapLoc.frag.access_token);
  check('SSO account can still update user metadata', ssoDataPut.status === 200 && ssoDataPut.body.user_metadata?.preference === 'dark', ssoDataPut.text.slice(0, 200));

  // ordinary account and SSO account with the same email stay separate
  const ordinaryEmail = `iso-${RUN}@example.test`;
  const ordinary = await call(BASE, 'POST', '/signup', { email: ordinaryEmail, password: 'secret123' });
  check('ordinary signup works', ordinary.status === 200 && ordinary.body.user?.id, ordinary.text.slice(0, 200));
  const isoLogin = await signIn(BASE, provC, keyC, { nameId: `iso-${RUN}`, attributes: [{ name: 'email', values: [ordinaryEmail] }] });
  const isoClaims = parseJwt(fragment(isoLogin.res.location).frag.access_token);
  check('SSO with an ordinary account email creates another account',
    isoLogin.res.status === 302 && isoClaims.sub && isoClaims.sub !== ordinary.body.user.id && isoClaims.email === ordinaryEmail, `${isoLogin.res.status} ${isoClaims.sub} ${ordinary.body.user?.id}`);
  const ordinaryLogin = await call(BASE, 'POST', '/token?grant_type=password', { email: ordinaryEmail, password: 'secret123' });
  check('ordinary password sign-in still reaches the ordinary account', ordinaryLogin.status === 200 && ordinaryLogin.body.user?.id === ordinary.body.user.id, ordinaryLogin.text.slice(0, 200));
  const ssoFirstEmail = `ssofirst-${RUN}@example.test`;
  const ssoFirst = await signIn(BASE, provC, keyC, { nameId: `ssofirst-${RUN}`, attributes: [{ name: 'email', values: [ssoFirstEmail] }] });
  const ssoFirstClaims = parseJwt(fragment(ssoFirst.res.location).frag.access_token);
  const ordinaryAfter = await call(BASE, 'POST', '/signup', { email: ssoFirstEmail, password: 'secret123' });
  check('ordinary signup with an SSO account email creates another account',
    ssoFirst.res.status === 302 && ordinaryAfter.status === 200 && ordinaryAfter.body.user?.id !== ssoFirstClaims.sub, `${ordinaryAfter.status} ${ordinaryAfter.text.slice(0, 150)}`);
  if (hasDb) {
    const rows = sql(`select count(*) from auth.users where email = '${ssoFirstEmail}'`);
    const ssoCount = sql(`select count(*) from auth.users where email = '${ssoFirstEmail}' and is_sso_user = true`);
    check('both accounts exist with one SSO user', rows === '2' && ssoCount === '1', `${rows}/${ssoCount}`);
  }

  // attribute/id detection forms
  const emailFmt = await signIn(BASE, provB, keyB, { nameId: `nid-email-${RUN}@example.test`, nameIdFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress', attributes: [] });
  const emailFmtClaims = parseJwt(fragment(emailFmt.res.location).frag.access_token);
  check('emailAddress NameID supplies email when no attribute exists', emailFmt.res.status === 302 && emailFmtClaims.email === `nid-email-${RUN}@example.test`, emailFmt.res.location);
  const noEmail = await signIn(BASE, provB, keyB, { nameId: `no-email-${RUN}`, attributes: [] });
  check('assertion without email is refused', safeError(noEmail.res) && new URL(noEmail.res.location).searchParams.get('error_code') === 'saml_assertion_no_email', noEmail.res.location);
  const subj = await signIn(BASE, provB, keyB, {
    nameId: `nid-ignored-${RUN}`, nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient',
    attributes: [{ name: 'email', values: [`subj-${RUN}@example.test`] }, { name: 'urn:oasis:names:tc:SAML:attribute:subject-id', values: [`subject-id-${RUN}`] }]
  });
  const subjClaims = parseJwt(fragment(subj.res.location).frag.access_token);
  check('subject-id attribute overrides NameID', subj.res.status === 302 && subjClaims.user_metadata?.sub === `subject-id-${RUN}`, subj.res.location);
  const transientNoId = await signIn(BASE, provB, keyB, {
    nameId: `transient-${RUN}`, nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient',
    attributes: [{ name: 'email', values: [`transient-${RUN}@example.test`] }]
  });
  check('transient NameID without subject-id is refused', safeError(transientNoId.res) && new URL(transientNoId.res.location).searchParams.get('error_code') === 'saml_assertion_no_user_id', transientNoId.res.location);

  // 4. PKCE flow ------------------------------------------------------------
  section('PKCE flow');
  const verifier = crypto.randomBytes(40).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const pkce = await signIn(BASE, provB, keyB, {
    nameId: `pkce-${RUN}`, sessionNooa: 1_800_000, attributes: [{ name: 'email', values: [`pkce-${RUN}@example.test`] }]
  }, { redirect_to: `${SITE_URL}/pkce-callback`, code_challenge: challenge, code_challenge_method: 's256' });
  check('PKCE ACS returns a code in the query', pkce.res.status === 302 && new URL(pkce.res.location).searchParams.get('code') && !pkce.res.location.includes('access_token'), pkce.res.location);
  const pkceCode = new URL(pkce.res.location).searchParams.get('code');
  const exchange = await call(BASE, 'POST', '/token?grant_type=pkce', { auth_code: pkceCode, code_verifier: verifier }, undefined);
  const pkceClaims = parseJwt(exchange.body?.access_token);
  check('PKCE exchange creates a session with sso/saml amr',
    exchange.status === 200 && pkceClaims.amr?.[0]?.method === 'sso/saml' && pkceClaims.amr?.[0]?.provider === provB.id, exchange.text.slice(0, 250));
  const reuse = await call(BASE, 'POST', '/token?grant_type=pkce', { auth_code: pkceCode, code_verifier: verifier }, undefined);
  check('PKCE code works once', reuse.status >= 400, reuse.text.slice(0, 120));
  if (hasDb && pkceClaims.session_id) {
    const notAfter = Number(sql(`select coalesce(floor(extract(epoch from not_after))::bigint::text, '0') from auth.sessions where id = '${pkceClaims.session_id}'`));
    check('PKCE session not_after comes from SessionNotOnOrAfter', notAfter >= nowS() + 1700, String(notAfter));
  }
  const plainVerifier = 'p'.repeat(50);
  const plain = await signIn(BASE, provB, keyB, { nameId: `plain-${RUN}`, attributes: [{ name: 'email', values: [`plain-${RUN}@example.test`] }] },
    { redirect_to: `${SITE_URL}/plain`, code_challenge: plainVerifier, code_challenge_method: 'plain' });
  const plainCode = new URL(plain.res.location).searchParams.get('code');
  const plainEx = await call(BASE, 'POST', '/token?grant_type=pkce', { auth_code: plainCode, code_verifier: plainVerifier }, undefined);
  check('PKCE plain method works', plain.res.status === 302 && plainEx.status === 200, plainEx.text.slice(0, 120));

  // 5. RelayState, IdP-initiated, replay, wrong provider --------------------
  section('RelayState, IdP-initiated, replay and providers');
  const firstLogin = await signIn(BASE, provA, keyA, {
    nameId: `relay-${RUN}`, attributes: [{ name: 'email', values: [`relay-${RUN}@example.test`] }]
  }, { redirect_to: `${SITE_URL}/welcome` });
  check('SP-initiated sign-in returns to redirect_to', firstLogin.res.status === 302 && firstLogin.res.location.startsWith(`${SITE_URL}/welcome#access_token=`), firstLogin.res.location.slice(0, 150));
  const reusedRelay = await postAcs(BASE, { SAMLResponse: Buffer.from(firstLogin.payload.response).toString('base64'), RelayState: firstLogin.req.relayState });
  check('used RelayState is refused', safeError(reusedRelay) && new URL(reusedRelay.location).searchParams.get('error_code') === 'saml_relay_state_not_found', reusedRelay.location);
  const unknownRelay = await postAcs(BASE, { SAMLResponse: Buffer.from(firstLogin.payload.response).toString('base64'), RelayState: '11111111-1111-1111-1111-111111111111' });
  check('unknown UUID RelayState is refused', safeError(unknownRelay) && new URL(unknownRelay.location).searchParams.get('error_code') === 'saml_relay_state_not_found', unknownRelay.location);
  const malformedRelay = await idpResponse(BASE, provA, keyA, { nameId: `malrelay-${RUN}`, attributes: [{ name: 'email', values: [`malrelay-${RUN}@example.test`] }], relayState: 'not-a-uuid-or-url' });
  check('malformed RelayState is refused', safeError(malformedRelay.res) && new URL(malformedRelay.res.location).searchParams.get('error_code') === 'validation_failed', malformedRelay.res.location);

  const idpInit = await idpResponse(BASE, provA, keyA, { nameId: `idp-${RUN}`, attributes: [{ name: 'email', values: [`idp-${RUN}@example.test`] }] });
  check('IdP-initiated sign-in works without RelayState', idpInit.res.status === 302 && idpInit.res.location.startsWith(SITE_URL + '#'), idpInit.res.location.slice(0, 160));
  const replay = await postAcs(BASE, { SAMLResponse: Buffer.from(idpInit.payload.response).toString('base64') });
  check('replayed assertion is refused', safeError(replay) && new URL(replay.location).searchParams.get('error_code') === 'saml_assertion_replayed', replay.location);
  const allowedRelay = await idpResponse(BASE, provA, keyA, {
    nameId: `idp-site-${RUN}`, attributes: [{ name: 'email', values: [`idp-site-${RUN}@example.test`] }], relayState: `${SITE_URL}/ok`
  });
  check('IdP-initiated RelayState allowed by the list is used', allowedRelay.res.status === 302 && allowedRelay.res.location.startsWith(`${SITE_URL}/ok#`), allowedRelay.res.location.slice(0, 160));
  const evilRelay = await idpResponse(BASE, provA, keyA, {
    nameId: `idp-evil-${RUN}`, attributes: [{ name: 'email', values: [`idp-evil-${RUN}@example.test`] }], relayState: 'https://evil.example/steal'
  });
  check('IdP-initiated RelayState outside the list falls back to site URL', evilRelay.res.status === 302 && evilRelay.res.location.startsWith(SITE_URL + '#'), evilRelay.res.location.slice(0, 160));

  // wrong provider: assertion signed by A sent with a RelayState of B
  const startedB = await startSso(BASE, { provider_id: provB.id, skip_http_redirect: true });
  const reqB = decodeRequest(startedB.body.url);
  const signedByA = buildResponse(keyA, { issuer: provA.entity, acs: reqB.acs, spEntity: reqB.spEntity, inResponseTo: reqB.reqId, nameId: `wrong-${RUN}`, attributes: [{ name: 'email', values: [`wrong-${RUN}@example.test`] }] });
  const wrongProv = await postAcs(BASE, { SAMLResponse: Buffer.from(signedByA.response).toString('base64'), RelayState: reqB.relayState });
  check('assertion signed by provider A with RelayState of B is refused', safeError(wrongProv) && new URL(wrongProv.location).searchParams.get('error_code') === 'validation_failed', wrongProv.location);

  // an assertion of A that names an account of B makes a new account for A
  const sharedName = `shared-name-${RUN}`;
  const bLogin = await signIn(BASE, provB, keyB, { nameId: sharedName, attributes: [{ name: 'email', values: [`shared-${RUN}@example.test`] }] });
  const bSub = parseJwt(fragment(bLogin.res.location).frag.access_token).sub;
  const aLogin = await signIn(BASE, provA, keyA, { nameId: sharedName, attributes: [{ name: 'email', values: [`shared-${RUN}@example.test`] }] });
  const aClaims = parseJwt(fragment(aLogin.res.location).frag.access_token);
  check('assertion of A naming an account of B signs into a separate A account',
    aLogin.res.status === 302 && aClaims.sub && bSub !== aClaims.sub && aClaims.app_metadata?.provider === `sso:${provA.id}`, `${aLogin.res.status} ${aClaims.sub} ${bSub}`);
  if (hasDb) {
    check('both provider identities exist with the same provider_id',
      sql(`select count(*) from auth.identities where provider_id = '${sharedName}' and provider in ('sso:${provA.id}', 'sso:${provB.id}')`) === '2');
  }

  // 6. errors and encrypted assertions -------------------------------------
  section('errors and encrypted assertions');
  const site = SITE_URL;
  const missing = await postAcs(BASE, {});
  check('missing SAMLResponse gives official redirect error', safeError(missing, site) && new URL(missing.location).searchParams.get('error_description').includes('missing'), missing.location);
  const bad64 = await postAcs(BASE, { SAMLResponse: '***not-base64***' });
  check('invalid base64 gives redirect error', safeError(bad64, site), bad64.location);
  const badXml = await postAcs(BASE, { SAMLResponse: Buffer.from('<not-saml/>').toString('base64') });
  check('invalid XML gives redirect error without XML', safeError(badXml, site), badXml.location);
  const doctype = await postAcs(BASE, { SAMLResponse: Buffer.from('<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><Response>&e;</Response>').toString('base64') });
  check('DOCTYPE/entity payload is refused safely', safeError(doctype, site), doctype.location);
  const expired = await idpResponse(BASE, provA, keyA, { nameId: `exp-${RUN}`, attributes: [{ name: 'email', values: [`exp-${RUN}@example.test`] }], nooaOffset: -1000000 });
  check('expired assertion is refused', safeError(expired.res, site) && new URL(expired.res.location).searchParams.get('error_code') === 'validation_failed', expired.res.location);
  const nyv = await idpResponse(BASE, provA, keyA, { nameId: `nyv-${RUN}`, attributes: [{ name: 'email', values: [`nyv-${RUN}@example.test`] }], nbfOffset: -3600000 });
  check('not-yet-valid assertion is refused', safeError(nyv.res, site), nyv.res.location);
  const unsigned = await idpResponse(BASE, provA, keyA, { nameId: `uns-${RUN}`, attributes: [{ name: 'email', values: [`uns-${RUN}@example.test`] }], sign: false });
  check('unsigned assertion is refused', safeError(unsigned.res, site), unsigned.res.location);
  const wrongAud = await idpResponse(BASE, provA, keyA, { nameId: `aud-${RUN}`, attributes: [{ name: 'email', values: [`aud-${RUN}@example.test`] }], audience: 'https://elsewhere.example' });
  check('wrong Audience is refused', safeError(wrongAud.res, site), wrongAud.res.location);
  const wrongRec = await idpResponse(BASE, provA, keyA, { nameId: `rec-${RUN}`, attributes: [{ name: 'email', values: [`rec-${RUN}@example.test`] }], acs: 'https://elsewhere.example/acs' });
  check('wrong Recipient is refused', safeError(wrongRec.res, site), wrongRec.res.location);
  const wrongDest = await idpResponse(BASE, provA, keyA, { nameId: `dest-${RUN}`, attributes: [{ name: 'email', values: [`dest-${RUN}@example.test`] }], destination: 'https://elsewhere.example/acs' });
  check('wrong Destination is refused', safeError(wrongDest.res, site), wrongDest.res.location);
  const wrongIrt = await idpResponse(BASE, provA, keyA, { nameId: `irt-${RUN}`, attributes: [{ name: 'email', values: [`irt-${RUN}@example.test`] }], noInResponseTo: true, inResponseTo: '_unexpected' });
  check('unexpected InResponseTo is refused', safeError(wrongIrt.res, site), wrongIrt.res.location);
  const wrongKey = await idpResponse(BASE, provA, keyB, { nameId: `sig-${RUN}`, attributes: [{ name: 'email', values: [`sig-${RUN}@example.test`] }] });
  check('wrong signing key is refused without certificate or XML text', safeError(wrongKey.res, site), wrongKey.res.location);
  const encXml = fs.readFileSync(new URL('./saml/encrypted_assertion.xml', import.meta.url), 'utf8');
  const enc = await postAcs(BASE, { SAMLResponse: Buffer.from(encXml).toString('base64') });
  check('encrypted assertion is refused in the official error form', safeError(enc, site) && new URL(enc.location).searchParams.get('error_code') === 'validation_failed', enc.location);
  // xmlsec-made vector from tests/saml/ is parsed and refused safely (acceptance is covered by Blood unit tests)
  const vecXml = fs.readFileSync(new URL('./saml/response_rsa256.xml', import.meta.url), 'utf8');
  const vec = await postAcs(BASE, { SAMLResponse: Buffer.from(vecXml).toString('base64') });
  check('xmlsec vector from tests/saml is handled without leaking its XML', safeError(vec, site), vec.location);

  // 7. disabled provider ----------------------------------------------------
  section('disabled provider');
  const disabledProv = await createProvider(BASE, 'disabled', keyC);
  const pre = await startSso(BASE, { provider_id: disabledProv.id, skip_http_redirect: true });
  const preReq = decodeRequest(pre.body.url);
  const prePayload = buildResponse(keyC, { issuer: disabledProv.entity, acs: preReq.acs, spEntity: preReq.spEntity, inResponseTo: preReq.reqId, nameId: `dis-${RUN}`, attributes: [{ name: 'email', values: [`dis-${RUN}@example.test`] }] });
  await call(BASE, 'PUT', '/admin/sso/providers/' + disabledProv.id, { disabled: true }, SVC);
  const disStart = await startSso(BASE, { provider_id: disabledProv.id });
  check('/sso refuses a disabled provider', disStart.status === 404 && disStart.body.error_code === 'sso_provider_disabled', disStart.text);
  const disRelay = await postAcs(BASE, { SAMLResponse: Buffer.from(prePayload.response).toString('base64'), RelayState: preReq.relayState });
  check('ACS refuses a RelayState of a now-disabled provider', safeError(disRelay) && new URL(disRelay.location).searchParams.get('error_code') === 'sso_provider_disabled', disRelay.location);
  const disIdp = await idpResponse(BASE, disabledProv, keyC, { nameId: `dis2-${RUN}`, attributes: [{ name: 'email', values: [`dis2-${RUN}@example.test`] }] });
  check('ACS refuses an IdP-initiated assertion of a disabled provider', safeError(disIdp.res) && new URL(disIdp.res.location).searchParams.get('error_code') === 'sso_provider_disabled', disIdp.res.location);

  // 8. deleting a provider keeps its users and tokens, as the official service does
  section('deleting a provider');
  const delProv2 = await createProvider(BASE, 'del', keyC);
  const delLogin = await signIn(BASE, delProv2, keyC, { nameId: `del-${RUN}`, attributes: [{ name: 'email', values: [`del-${RUN}@example.test`] }] });
  const delFrag = fragment(delLogin.res.location).frag;
  const delClaims = parseJwt(delFrag.access_token);
  const delResp = await call(BASE, 'DELETE', '/admin/sso/providers/' + delProv2.id, undefined, SVC);
  check('deleting a provider answers 200 with it', delResp.status === 200 && delResp.body.id === delProv2.id);
  const stillUser = await call(BASE, 'GET', '/user', undefined, delFrag.access_token);
  check('existing SSO session still reads the user after provider deletion', stillUser.status === 200 && stillUser.body.id === delClaims.sub, stillUser.text.slice(0, 120));
  if (hasDb) {
    check('users, identities and sessions remain after provider deletion',
      sql(`select count(*) from auth.users where id = '${delClaims.sub}'`) === '1' &&
      sql(`select count(*) from auth.identities where user_id = '${delClaims.sub}'`) === '1' &&
      sql(`select count(*) from auth.sessions where user_id = '${delClaims.sub}'`) === '1');
  }
  created.splice(created.findIndex(x => x.id === delProv2.id), 1);

  // Clean-up and metadata addresses that do not answer
  if (hasDb) {
    section('clean-up and metadata refresh');
    sql(`insert into auth.bloodbase_saml_assertions (assertion_id, sso_provider_id, expires_at) values ('old-${RUN}', gen_random_uuid(), now() - interval '2 hours'), ('new-${RUN}', gen_random_uuid(), now() + interval '5 minutes')`);
    const gone = decodeRequest((await startSso(BASE, { provider_id: provC.id, skip_http_redirect: true })).body.url).relayState;
    const kept = decodeRequest((await startSso(BASE, { provider_id: provC.id, skip_http_redirect: true })).body.url).relayState;
    const flow = sql(`select flow_state_id from auth.saml_relay_states where id = '${gone}'`);
    sql(`update auth.saml_relay_states set created_at = now() - interval '2 days' where id = '${gone}'`);
    // 192.0.2.1 belongs to nobody (RFC 5737); metadata read long ago makes every sign-in want it again.
    sql(`update auth.saml_providers set metadata_url = 'https://192.0.2.1/metadata' where sso_provider_id = '${provC.id}'`);
    sql(`update auth.bloodbase_saml_metadata set fetched_at = 'epoch' where sso_provider_id = '${provC.id}'`);
    const tried = () => sql(`select tried_at from auth.bloodbase_saml_metadata where sso_provider_id = '${provC.id}'`);
    const one = await startSso(BASE, { provider_id: provC.id, skip_http_redirect: true });
    const first = tried(), t0 = Date.now();
    const more = await Promise.all(Array.from({ length: 5 }, () => startSso(BASE, { provider_id: provC.id, skip_http_redirect: true })));
    check('sign-in starts while the metadata address does not answer', one.status === 200 && more.every(r => r.status === 200), one.text);
    check('the address is tried once, not by everybody', first !== '' && tried() === first && Date.now() - t0 < 2000, `${first} ${tried()} ${Date.now() - t0} ms`);
    check('old used assertions are removed, newer ones kept', sql(`select string_agg(assertion_id, ',') from auth.bloodbase_saml_assertions where assertion_id in ('old-${RUN}', 'new-${RUN}')`) === `new-${RUN}`);
    check('abandoned sign-ins are removed, newer ones kept', sql(`select (select count(*) from auth.flow_state where id = '${flow}') || ',' || (select count(*) from auth.saml_relay_states where id in ('${gone}', '${kept}'))`) === '0,1');
    sql(`update auth.saml_providers set metadata_url = null where sso_provider_id = '${provC.id}'; delete from auth.bloodbase_saml_assertions where assertion_id = 'new-${RUN}'`);
  }

  // 9. 20 parallel posts of one response -----------------------------------
  section('parallel replay');
  const { acs: parAcs, spEntity: parSp } = acsRequest(BASE);
  const par = buildResponse(keyC, { issuer: provC.entity, acs: parAcs, spEntity: parSp, nameId: `par-${RUN}`, attributes: [{ name: 'email', values: [`par-${RUN}@example.test`] }] });
  const parB64 = Buffer.from(par.response).toString('base64');
  const many = await Promise.all(Array.from({ length: 20 }, () => postAcs(BASE, { SAMLResponse: parB64 })));
  const okMany = many.filter(r => r.status === 302 && r.location.includes('access_token'));
  const tokens = new Set(okMany.map(r => fragment(r.location).frag.access_token));
  check('20 parallel posts of one response make exactly one session',
    okMany.length === 1 && tokens.size === 1 && many.every(r => r.status === 302 || safeError(r)),
    `ok=${okMany.length} statuses=${many.map(r => r.status).join(',')} first=${many.find(r => r.status !== 302)?.location?.slice(0, 160) || ''}`);
  if (hasDb && okMany.length === 1) {
    const parSub = parseJwt([...tokens][0]).sub;
    check('one audit entry for the parallel replay, without the token', sql(`select count(*) || ' ' || coalesce(bool_or(payload::text like '%eyJ%'), false) from auth.audit_log_entries where payload->>'actor_id' = '${parSub}' and payload->>'action' = 'login'`) === '1 false');
    check('only one session row exists for the parallel replay', sql(`select count(*) from auth.sessions where user_id = '${parSub}'`) === '1');
  }

  // 10. limits: body size, relay expiry, rate limit, disabled server, key line
  section('limits and separate servers');
  const hugeBody = 'SAMLResponse=' + 'A'.repeat(1_600_000);
  const huge = await fetch(BASE + '/sso/saml/acs', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: hugeBody, redirect: 'manual' });
  const hugeText = await huge.text();
  check('ACS body over 1.5 MB is refused', huge.status === 413 && !hugeText.includes('access_token') && !hugeText.includes('Location'), `${huge.status} ${hugeText.slice(0, 100)}`);

  const shortServer = await startServer({ GOTRUE_SAML_RELAY_STATE_VALIDITY_PERIOD: '1s', GOTRUE_SAML_PRIVATE_KEY: 'c2V0' });
  if (shortServer) {
    check('startup line says the key is ignored, requests unsigned and encrypted assertions refused',
      /not signed/.test(shortServer.stderr()) && /encrypted assertions are refused/.test(shortServer.stderr()), shortServer.stderr().slice(0, 300));
    const ss = await call(shortServer.base, 'GET', '/settings');
    check('spawned server reports saml_enabled true', ss.status === 200 && ss.body.saml_enabled === true);
    const md2 = await (await fetch(shortServer.base + '/sso/saml/metadata')).text();
    check('spawned server metadata has AuthnRequestsSigned=false', md2.includes('AuthnRequestsSigned="false"'));
    const p = await createProvider(shortServer.base, 'short', keyA, { domain: `short-${RUN}.example.test`, entity: entityFor('short') });
    const fresh = await signIn(shortServer.base, p, keyA, { nameId: `short-fresh-${RUN}`, attributes: [{ name: 'email', values: [`short-fresh-${RUN}@example.test`] }] });
    check('relay state works inside the validity period', fresh.res.status === 302 && fresh.res.location.includes('access_token'), fresh.res.location.slice(0, 140));
    const startedOld = await startSso(shortServer.base, { provider_id: p.id, skip_http_redirect: true });
    const oldReq = decodeRequest(startedOld.body.url);
    await sleep(1300);
    const oldPayload = buildResponse(keyA, { issuer: p.entity, acs: oldReq.acs, spEntity: oldReq.spEntity, inResponseTo: oldReq.reqId, nameId: `short-old-${RUN}`, attributes: [{ name: 'email', values: [`short-old-${RUN}@example.test`] }] });
    const oldRes = await postAcs(shortServer.base, { SAMLResponse: Buffer.from(oldPayload.response).toString('base64'), RelayState: oldReq.relayState });
    check('relay state older than the validity period is refused', safeError(oldRes) && new URL(oldRes.location).searchParams.get('error_code') === 'saml_relay_state_expired', oldRes.location);
    const delShort = await call(shortServer.base, 'DELETE', '/admin/sso/providers/' + p.id, undefined, SVC);
    check('short server cleanup delete works', delShort.status === 200);
    await shortServer.stop();
  } else {
    console.log('SKIP spawned server checks: AUTH_BIN not found at ' + AUTH_BIN);
  }

  const rateServer = await startServer({ RATE_LIMIT_HEADER: 'X-Forwarded-For', GOTRUE_SAML_RATE_LIMIT_ASSERTION: '2' });
  if (rateServer) {
    const p = await createProvider(rateServer.base, 'rate', keyA, { domain: `rate-${RUN}.example.test`, entity: entityFor('rate') });
    const opts = { nameId: `rate-${RUN}`, attributes: [{ name: 'email', values: [`rate-${RUN}@example.test`] }] };
    const hdrA = { 'X-Forwarded-For': '198.51.100.10' };
    const hdrB = { 'X-Forwarded-For': '198.51.100.11' };
    const hdrC = { 'X-Forwarded-For': '198.51.100.12' };
    const a = await idpResponse(rateServer.base, p, keyA, opts, hdrA);
    const b = await idpResponse(rateServer.base, p, keyA, opts, hdrA);
    const c = await idpResponse(rateServer.base, p, keyA, opts, hdrA);
    check('assertion rate limit allows the configured attempts', a.res.status === 302 && b.res.status === 302, `${a.res.status}/${b.res.status}`);
    check('assertion rate limit refuses the third request from the same address', c.res.status === 429, `${c.res.status} ${c.res.text.slice(0, 120)}`);
    const d1 = await postAcs(rateServer.base, { SAMLResponse: 'x' }, hdrB);
    const d2 = await postAcs(rateServer.base, { SAMLResponse: 'x' }, hdrB);
    const d3 = await postAcs(rateServer.base, { SAMLResponse: 'x' }, hdrB);
    check('assertion rate limit is per client address and answers 429', d1.status === 303 && d2.status === 303 && d3.status === 429, `${d1.status}/${d2.status}/${d3.status}`);
    check('another address is not rate limited', (await postAcs(rateServer.base, { SAMLResponse: 'x' }, hdrC)).status === 303);
    const delRate = await call(rateServer.base, 'DELETE', '/admin/sso/providers/' + p.id, undefined, SVC);
    check('rate server cleanup delete works', delRate.status === 200);
    await rateServer.stop();
  }

  const offServer = await startServer({ GOTRUE_SAML_ENABLED: 'false' });
  if (offServer) {
    const st = await call(offServer.base, 'GET', '/settings');
    check('SAML off by default: settings report false', st.status === 200 && st.body.saml_enabled === false, st.text);
    const ssoOff = await call(offServer.base, 'POST', '/sso', {});
    const acsOff = await call(offServer.base, 'POST', '/sso/saml/acs', 'SAMLResponse=x', undefined, { 'content-type': 'application/x-www-form-urlencoded' });
    const mdOff = await call(offServer.base, 'GET', '/sso/saml/metadata');
    check('SAML off answers like the official service',
      ssoOff.status === 404 && ssoOff.body.error_code === 'saml_provider_disabled' && ssoOff.body.msg === 'SAML 2.0 is disabled' &&
      acsOff.status === 404 && acsOff.body.error_code === 'saml_provider_disabled' &&
      mdOff.status === 404 && mdOff.body.error_code === 'saml_provider_disabled', `${ssoOff.text} ${acsOff.text} ${mdOff.text}`);
    const offAdmin = await call(offServer.base, 'GET', '/admin/sso/providers', undefined, SVC);
    check('admin routes still work with SAML off', offAdmin.status === 200 && Array.isArray(offAdmin.body.items));
    await offServer.stop();
  }

  // 11. second server shares the replay table ------------------------------
  section('second server');
  const second = await startServer({ GOTRUE_SAML_EXTERNAL_URL: BASE });
  if (second) {
    const p = await createProvider(BASE, 'shared', keyB, { domain: `shared-${RUN}.example.test`, entity: entityFor('shared') });
    const r1 = await idpResponse(BASE, p, keyB, { nameId: `shared2-${RUN}`, attributes: [{ name: 'email', values: [`shared2-${RUN}@example.test`] }] });
    check('first server accepts its assertion', r1.res.status === 302 && r1.res.location.includes('access_token'));
    const secondPost = await postAcs(second.base, { SAMLResponse: Buffer.from(r1.payload.response).toString('base64') });
    check('second server refuses the assertion the first already used', safeError(secondPost) && new URL(secondPost.location).searchParams.get('error_code') === 'saml_assertion_replayed', secondPost.location);
    const delSecond = await call(BASE, 'DELETE', '/admin/sso/providers/' + p.id, undefined, SVC);
    check('second server cleanup delete works', delSecond.status === 200);
    await second.stop();
  } else {
    console.log('SKIP second-server check: AUTH_BIN not found at ' + AUTH_BIN);
  }
} finally {
  for (const p of created) {
    try { await call(p.base, 'DELETE', '/admin/sso/providers/' + p.id, undefined, SVC); } catch {}
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`${passed}/${passed + failed}`);
process.exit(failed === 0 ? 0 : 1);
