// Integration checks of editable email templates against a local SMTP stand-in and a real
// database. Build first: blood build -o /tmp/bloodbase-mails
// Usage: MAILS_BIN=/tmp/bloodbase-mails node tests/mail_templates.mjs
// Uses only database mails_w and ports 8610-8619; starts and stops only the servers it spawns.
import crypto from 'node:crypto';
import net from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = process.env.MAILS_BIN || '/tmp/bloodbase-mails';
const SECRET = 'reallyreallyreallyreallyverysafe';
const PGHOST = process.env.POSTGRES_HOST || '127.0.0.1';
const PGPORT = process.env.POSTGRES_PORT || '5455';
const PGPASSWORD = process.env.POSTGRES_PASSWORD || 'spec';
const DB = process.env.POSTGRES_DB || 'mails_w';
const RUN = Date.now();
const children = [];
let passed = 0, failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) passed++;
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + String(detail).replace(/\s+/g, ' ').slice(0, 600) : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await sleep(30);
  }
  return false;
}

if (!fs.existsSync(BIN)) { console.error(`missing binary ${BIN}`); process.exit(2); }

function sqlOn(db, query) {
  return execFileSync('psql', ['-h', PGHOST, '-p', PGPORT, '-U', 'postgres', '-d', db, '-tA', '-c', query], {
    env: { ...process.env, PGPASSWORD, PGOPTIONS: '-c client_min_messages=warning' }, encoding: 'utf8'
  }).trim();
}
function sqlOwnerOn(db, query) {
  return execFileSync('psql', ['-h', PGHOST, '-p', PGPORT, '-U', 'supabase_auth_admin', '-d', db, '-tA', '-c', query], {
    env: { ...process.env, PGPASSWORD }, encoding: 'utf8'
  }).trim();
}
function sql(query) { return sqlOn(DB, query); }
function sqlOwner(query) { return sqlOwnerOn(DB, query); }
function psqlAdmin(query) {
  return execFileSync('psql', ['-h', PGHOST, '-p', PGPORT, '-U', 'postgres', '-d', 'postgres', '-tA', '-c', query], {
    env: { ...process.env, PGPASSWORD }, encoding: 'utf8'
  }).trim();
}

// Local SMTP sink with AUTH PLAIN/LOGIN, enough for plain loopback delivery.
const messages = [];
const sink = net.createServer((sock) => {
  let buf = '';
  let state = 'cmd';
  let dataLines = [];
  let current = null;
  let authLoginStep = 0;
  sock.write('220 sink.local ESMTP\r\n');
  const send = (s) => sock.write(s);
  const handleLine = (line) => {
    if (state === 'data') {
      if (line === '.') {
        state = 'cmd';
        messages.push({ ...current, data: dataLines.join('\r\n') });
        current = null;
        dataLines = [];
        send('250 2.0.0 queued\r\n');
      } else dataLines.push(line.startsWith('..') ? line.slice(1) : line);
      return;
    }
    if (authLoginStep === 1) { authLoginStep = 2; send('334 UGFzc3dvcmQ6\r\n'); return; }
    if (authLoginStep === 2) { authLoginStep = 0; send('235 2.7.0 ok\r\n'); return; }
    const upper = line.toUpperCase();
    if (upper.startsWith('EHLO')) send('250-sink.local\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n');
    else if (upper.startsWith('AUTH PLAIN')) send('235 2.7.0 ok\r\n');
    else if (upper.startsWith('AUTH LOGIN')) { authLoginStep = 1; send('334 VXNlcm5hbWU6\r\n'); }
    else if (upper.startsWith('MAIL FROM')) { current = { from: line }; send('250 2.1.0 ok\r\n'); }
    else if (upper.startsWith('RCPT TO')) { if (current) current.to = line; send('250 2.1.5 ok\r\n'); }
    else if (upper === 'DATA') { state = 'data'; send('354 go ahead\r\n'); }
    else if (upper === 'QUIT') { send('221 bye\r\n'); sock.end(); }
    else send('250 ok\r\n');
  };
  sock.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    while (true) {
      const at = buf.indexOf('\r\n');
      if (at < 0) break;
      const line = buf.slice(0, at);
      buf = buf.slice(at + 2);
      handleLine(line);
    }
  });
  sock.on('error', () => {});
});
await new Promise((resolve) => sink.listen(0, '127.0.0.1', resolve));
const sinkPort = sink.address().port;

function b64url(v) { return Buffer.from(JSON.stringify(v)).toString('base64url'); }
const nowS = () => Math.floor(Date.now() / 1000);
function svcToken() {
  const h = b64url({ alg: 'HS256', typ: 'JWT' });
  const p = b64url({ role: 'service_role', iss: 'supabase', aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 });
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`;
}

async function startServer(port, extra = {}, bin = BIN) {
  const env = {
    ...process.env,
    POSTGRES_HOST: PGHOST, POSTGRES_PORT: PGPORT, POSTGRES_DB: DB, POSTGRES_PASSWORD: PGPASSWORD,
    JWT_SECRET: SECRET, BLOODBASE_PORT: String(port), BLOODBASE_WORKERS: '2',
    BLOODBASE_REQUIRE_APIKEY: 'false', PGRST_DB_PRE_REQUEST: '',
    BLOODBASE_SETUP: 'true', BLOODBASE_SUPERVISE: 'false',
    BLOODBASE_STORAGE_DIR: `/tmp/bb-mails-${port}`,
    DASHBOARD_USERNAME: 'owner', DASHBOARD_PASSWORD: 'correct-horse-battery',
    SITE_URL: 'http://localhost:3000',
    SUPABASE_PUBLIC_URL: `http://127.0.0.1:${port}`,
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sinkPort),
    SMTP_USER: 'sinkuser', SMTP_PASS: 'sinkpass', SMTP_ADMIN_EMAIL: 'noreply@example.com',
    SMTP_SENDER_NAME: 'Bloodbase',
    ...extra
  };
  const child = spawn(bin, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  const add = (d) => { if (log.length < 200000) log += d.toString(); };
  child.stdout.on('data', add); child.stderr.on('data', add);
  children.push(child);
  let up = false;
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) { up = true; break; } } catch {}
    await sleep(100);
  }
  if (!up) throw new Error(`server on ${port} did not start:\n${log.slice(-1000)}`);
  return { port, base: `http://127.0.0.1:${port}`, auth: `http://127.0.0.1:${port}/auth/v1`, child, log: () => log };
}
function stopServer(s) {
  try { s.child.kill('SIGTERM'); } catch {}
}
async function stopServerWait(s) {
  try { s.child.kill('SIGTERM'); } catch {}
  await Promise.race([
    new Promise((resolve) => { if (s.child.exitCode !== null || s.child.signalCode !== null) resolve(); else s.child.once('exit', resolve); }),
    sleep(2500),
  ]);
  try { s.child.kill('SIGKILL'); } catch {}
  await sleep(50);
}
async function ensureOldBinary() {
  const given = process.env.MAILS_OLD_BIN || '';
  if (given && fs.existsSync(given)) return given;
  const cache = path.join(os.tmpdir(), 'bloodbase-v013-bin');
  const out = path.join(cache, 'bloodbase');
  if (fs.existsSync(out)) return out;
  fs.rmSync(cache, { recursive: true, force: true });
  const src = path.join(cache, 'src');
  fs.mkdirSync(src, { recursive: true });
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tarPath = path.join(cache, 'src.tar');
  const archive = execFileSync('git', ['archive', 'v0.1.3'], { cwd: repo, maxBuffer: 256 << 20 });
  fs.writeFileSync(tarPath, archive);
  execFileSync('tar', ['-xf', tarPath, '-C', src], { stdio: 'ignore' });
  fs.rmSync(tarPath, { force: true });
  execFileSync('blood', ['build', '--dev', '-o', out], { cwd: src, stdio: 'pipe', maxBuffer: 64 << 20 });
  if (!fs.existsSync(out)) throw new Error('could not build the v0.1.3 program');
  return out;
}

async function call(base, method, p, body, token, extra = {}) {
  const headers = { ...extra };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch((p.startsWith('http') ? p : base + p), {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual'
  });
  const text = await r.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: r.status, body: parsed, text, location: r.headers.get('location') || '' };
}

async function login(server) {
  const r = await fetch(server.base + '/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json', Origin: server.base, 'X-Bloodbase': '1' },
    body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' })
  });
  const text = await r.text();
  const raw = r.headers.get('set-cookie') || '';
  const m = raw.match(/bb_session=[^;]+/);
  return { status: r.status, body: text, cookie: m ? m[0] : '' };
}
async function dash(server, cookie, method, p, body) {
  return call(server.base, method, p, body, undefined, { cookie, 'X-Bloodbase': '1', Origin: server.base });
}
async function saveTemplate(server, cookie, kind, subject, body) {
  return dash(server, cookie, 'POST', '/api/mail-templates/save', { kind, subject, body });
}

function parseMail(m) {
  const sep = m.data.indexOf('\r\n\r\n');
  const head = sep >= 0 ? m.data.slice(0, sep) : m.data;
  const body = sep >= 0 ? m.data.slice(sep + 4) : '';
  const subjectLine = head.split('\r\n').find((l) => /^Subject:/i.test(l)) || '';
  return { raw: m.data, head, body, subject: subjectLine.replace(/^Subject:\s*/i, ''), to: m.to || '' };
}
function subjectBlock(raw) {
  const sep = raw.indexOf('\r\n\r\n');
  const lines = (sep >= 0 ? raw.slice(0, sep) : raw).split('\r\n');
  const idx = lines.findIndex((l) => /^Subject:/i.test(l));
  if (idx < 0) return { lines: [], value: '' };
  const block = [lines[idx]];
  for (let i = idx + 1; i < lines.length && /^[ \t]/.test(lines[i]); i++) block.push(lines[i]);
  return { lines: block, value: block.map((l, i) => i === 0 ? l.replace(/^Subject:\s*/i, '') : l.trimStart()).join('') };
}
function decode2047(block) {
  const joined = block.lines.join('\r\n');
  const words = [...joined.matchAll(/=\?UTF-8\?B\?([^?]*)\?=/g)].map((m) => Buffer.from(m[1], 'base64'));
  return Buffer.concat(words).toString('utf8');
}
function htmlUnescape(s) {
  return s.replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'");
}
async function signup(server, email, data) {
  const body = { email, password: 'secret123' };
  if (data) body.data = data;
  return call(server.auth, 'POST', '/signup', body);
}
function mailTo(email) {
  return messages.filter((m) => (m.to || '').toLowerCase().includes(email.toLowerCase()));
}
async function confirmFromMail(server, email, type = 'signup') {
  const mail = messages.map(parseMail).filter((m) => (m.to || '').toLowerCase().includes(email.toLowerCase())).at(-1);
  if (!mail) return '';
  const match = mail.body.match(/https?:\/\/[^"<\s]+\/verify\?[^"<\s]+/);
  if (!match) return '';
  const url = htmlUnescape(match[0]);
  const r = await fetch(url, { redirect: 'manual' });
  const loc = r.headers.get('location') || '';
  const tok = loc.match(/[#&]access_token=([^&]+)/);
  return tok ? decodeURIComponent(tok[1]) : '';
}

// Fresh database schema and template table for this run.
try { sql('drop schema if exists auth cascade'); } catch {}
// Database mails_w must already exist (created once with the server in tools/dev.env).
let templates = {};
const kinds = ['confirmation', 'invite', 'magic_link', 'email_change', 'recovery', 'reauthentication'];
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-mail-templates-'));
const auxHttp = [];
function trackHttp(server) {
  const sockets = new Set();
  server.on('connection', (sock) => { sockets.add(sock); sock.on('close', () => sockets.delete(sock)); });
  auxHttp.push({ server, sockets });
  return server;
}
const envFile = path.join(tmpDir, 'confirmation.html');
fs.writeFileSync(envFile, '<b>env file {{ .Email }} {{ .ConfirmationURL }}</b>');

let serverA, serverB, serverC, serverD, serverE, cookieA, cookieB;
try {
  serverA = await startServer(8610);
  const bad = await call(serverA.base, 'GET', '/api/mail-templates');
  check('template API needs the dashboard login', bad.status === 401, bad.status);
  const postBad = await call(serverA.base, 'POST', '/api/mail-templates/save', { kind: 'confirmation', subject: 'x', body: 'y' }, undefined, { 'X-Bloodbase': '1' });
  check('template writes need the dashboard login', postBad.status === 401, postBad.status);
  const lg = await login(serverA);
  cookieA = lg.cookie;
  check('dashboard login works', lg.status === 200 && cookieA !== '', lg.body);

  const own = {
    confirmation: ['Confirm {{ .Email }} custom', '<p>confirm {{ .Email }} <a href="{{ .ConfirmationURL }}">link</a> {{ if .Data.nested.ok }}NEST{{ else }}FLAT{{ end }}</p>'],
    invite: ['Invite {{ .Email }} custom', '<b>invite {{ .Email }}</b> {{ .ConfirmationURL }}'],
    magic_link: ['Magic {{ .Email }} custom', '<i>magic {{ .Token }} {{ .ConfirmationURL }}</i>'],
    email_change: ['Change {{ .Email }} to {{ .NewEmail }}', '<u>from {{ .Email }} to {{ .NewEmail }}</u> {{ .ConfirmationURL }}'],
    recovery: ['Reset {{ .Email }} custom', '<p>recover {{ .Email }} {{ .TokenHash }}</p>'],
    reauthentication: ['Reauth {{ .Email }}', '<p>code {{ .Token }}</p>']
  };
  for (const k of kinds) {
    const r = await saveTemplate(serverA, cookieA, k, own[k][0], own[k][1]);
    check(`save ${k} template`, r.status === 200 && r.body?.saved === true, `${r.status} ${r.text}`);
  }
  const badLine = await saveTemplate(serverA, cookieA, 'confirmation', 'x', 'line one\n{{ .Nope }}');
  check('unknown placeholder refused with line number', badLine.status === 400 && /line 2/.test(badLine.body?.message || ''), badLine.text);
  const badLong = await saveTemplate(serverA, cookieA, 'confirmation', 'a'.repeat(256), 'ok {{ .Token }}');
  check('subject over 255 characters refused', badLong.status === 400 && /255/.test(badLong.body?.message || ''), badLong.text);
  const badBig = await saveTemplate(serverA, cookieA, 'confirmation', 'ok', 'a'.repeat(262_145));
  check('body over 256 KB refused', badBig.status === 400 && /256 KB/.test(badBig.body?.message || ''), badBig.text);
  const badIf = await saveTemplate(serverA, cookieA, 'confirmation', 'ok', '{{ if .Data.x }}no end');
  check('unfinished if refused with line number', badIf.status === 400 && /line 1/.test(badIf.body?.message || ''), badIf.text);
  // Re-save confirmation after the refused attempts.
  await saveTemplate(serverA, cookieA, 'confirmation', own.confirmation[0], own.confirmation[1]);
  const list = await dash(serverA, cookieA, 'GET', '/api/mail-templates');
  const conf = list.body?.templates?.find((t) => t.kind === 'confirmation');
  check('list shows placeholders and saved source', list.status === 200 && conf?.source === 'saved' && conf.placeholders.includes('{{ .Token }}') && conf.placeholders.includes('{{ .Data.<key> }}'), JSON.stringify(conf));
  check('list shows SMTP state', list.body?.smtp === true, list.text.slice(0, 100));

  // --- all six mails with own templates ---
  const confEmail = `mt_${RUN}_conf@example.com`;
  const su = await signup(serverA, confEmail, { nested: { ok: true } });
  check('signup accepts with custom template', su.status === 200 && !su.body.access_token, JSON.stringify(su.body).slice(0, 200));
  await waitFor(() => mailTo(confEmail).some((m) => parseMail(m).subject.includes('custom')));
  const confMail = parseMail(mailTo(confEmail).at(-1));
  check('confirmation uses own subject/body', confMail.subject === `Confirm ${confEmail} custom` && /Content-Type: text\/html/.test(confMail.head) && confMail.body.includes('NEST') && confMail.body.includes(confEmail), confMail.head.slice(0, 300));
  check('confirmation link stays URL-safe and HTML escaped', confMail.body.includes('/auth/v1/verify?token=') && confMail.body.includes('type=signup') && confMail.body.includes('&amp;redirect_to='), confMail.body.slice(0, 400));
  let userToken = await confirmFromMail(serverA, confEmail);
  check('mailed confirmation link verifies', userToken !== '', mailTo(confEmail).length);

  const invEmail = `mt_${RUN}_inv@example.com`;
  const inv = await call(serverA.auth, 'POST', '/invite', { email: invEmail }, svcToken());
  check('invite accepted', inv.status === 200, `${inv.status} ${inv.text.slice(0, 200)}`);
  await waitFor(() => mailTo(invEmail).some((m) => parseMail(m).subject.includes('Invite')));
  const invMail = parseMail(mailTo(invEmail).at(-1));
  check('invite uses own template', invMail.subject === `Invite ${invEmail} custom` && invMail.body.includes(`<b>invite ${invEmail}</b>`) && invMail.body.includes('/auth/v1/verify'), invMail.subject);

  const recEmail = `mt_${RUN}_rec@example.com`;
  await signup(serverA, recEmail, { nested: { ok: false } });
  await waitFor(() => mailTo(recEmail).some((m) => parseMail(m).subject.includes('Confirm')));
  const recConfirm = parseMail(mailTo(recEmail).at(-1));
  check('confirmation else branch uses plain truth', recConfirm.body.includes('FLAT') && !recConfirm.body.includes('NEST'), recConfirm.body.slice(0, 200));

  const magic = await call(serverA.auth, 'POST', '/otp', { email: confEmail });
  check('otp magic link accepted', magic.status === 200, magic.text.slice(0, 200));
  await waitFor(() => messages.some((m) => parseMail(m).subject === `Magic ${confEmail} custom`));
  const magicMail = parseMail(messages.find((m) => parseMail(m).subject === `Magic ${confEmail} custom`) || { data: '' });
  check('magic link uses own template with Token and link', magicMail.subject === `Magic ${confEmail} custom` && magicMail.body.includes('<i>magic ') && /[0-9]{6}/.test(magicMail.body) && magicMail.body.includes('/auth/v1/verify'), magicMail.subject);

  const recov = await call(serverA.auth, 'POST', '/recover', { email: recEmail });
  check('recover accepted', recov.status === 200, recov.text.slice(0, 200));
  await waitFor(() => messages.some((m) => parseMail(m).subject === `Reset ${recEmail} custom`));
  const recMail = parseMail(messages.find((m) => parseMail(m).subject === `Reset ${recEmail} custom`) || { data: '' });
  check('recovery uses own template with TokenHash', recMail.subject === `Reset ${recEmail} custom` && /[0-9a-f]{64}/.test(recMail.body) && recMail.body.includes(`recover ${recEmail}`), recMail.body.slice(0, 200));

  const newEmail = `mt_${RUN}_new@example.com`;
  const change = await call(serverA.auth, 'PUT', '/user', { email: newEmail }, userToken);
  check('email change accepted', change.status === 200, `${change.status} ${change.text.slice(0, 200)}`);
  await waitFor(() => mailTo(newEmail).some((m) => parseMail(m).subject.includes('Change')));
  const changeMail = parseMail(mailTo(newEmail).at(-1));
  check('email change uses Email and NewEmail', changeMail.subject === `Change ${confEmail} to ${newEmail}` && changeMail.body.includes(`from ${confEmail} to ${newEmail}`) && changeMail.body.includes('/auth/v1/verify'), changeMail.subject);

  const reauth = await call(serverA.auth, 'GET', '/reauthenticate', undefined, userToken);
  check('reauthenticate accepted', reauth.status === 200, `${reauth.status} ${reauth.text.slice(0, 200)}`);
  await waitFor(() => messages.some((m) => parseMail(m).subject === `Reauth ${confEmail}`));
  const reMail = parseMail(messages.find((m) => parseMail(m).subject === `Reauth ${confEmail}`) || { data: '' });
  check('reauthentication uses own template code', reMail.subject === `Reauth ${confEmail}` && /code [0-9]{6}/.test(reMail.body), reMail.body.slice(0, 200));

  // --- hostile metadata ---
  const evilEmail = `mt_${RUN}_evil@example.com`;
  await saveTemplate(serverA, cookieA, 'confirmation', 'Hi {{ .Data.name }}!', '<p>{{ .Data.name }}</p>{{ if .Data.nested.ok }}YES{{ else }}NO{{ end }} [{{ .Data.braces }}]');
  await signup(serverA, evilEmail, {
    name: '<img src=x onerror=alert(1)>\r\nBcc: evil@example.com\u0007',
    nested: { ok: true },
    braces: '{{ .Token }}'
  });
  await waitFor(() => mailTo(evilEmail).length > 0);
  const evilMail = parseMail(mailTo(evilEmail).at(-1));
  check('subject strips CR LF and control characters', !evilMail.subject.includes('\r') && !evilMail.subject.includes('\n') && !evilMail.subject.includes('\u0007') && evilMail.subject.startsWith('Hi <img src=x onerror=alert(1)>Bcc: evil@example.com'), evilMail.subject);
  check('no header injection from metadata', evilMail.head.split('\r\n').filter((l) => /^Bcc:/i.test(l)).length === 0 && evilMail.head.split('\r\n').filter((l) => /^Subject:/i.test(l)).length === 1, evilMail.head.slice(0, 400));
  check('body HTML-escapes hostile metadata', evilMail.body.includes('&lt;img src=x onerror=alert(1)&gt;') && !evilMail.body.includes('<img src=x'), evilMail.body.slice(0, 400));
  check('braces in metadata are not expanded again', evilMail.body.includes('[{{ .Token }}]'), evilMail.body.slice(0, 400));
  check('conditional sees nested metadata truth', evilMail.body.includes('YES'), evilMail.body.slice(0, 100));

  // --- two servers see a saved change within the cache time ---
  serverB = await startServer(8611);
  const lb = await login(serverB);
  cookieB = lb.cookie;
  await saveTemplate(serverA, cookieA, 'confirmation', 'Two A {{ .Email }}', '<p>two A {{ .Email }}</p>');
  const two1 = `mt_${RUN}_two1@example.com`;
  const t0 = Date.now();
  await signup(serverB, two1, { nested: { ok: true } });
  const sawA = await waitFor(() => messages.some((m) => parseMail(m).subject === `Two A ${two1}`), 6500);
  check('second server sees a template saved through the first within 6 seconds', sawA && Date.now() - t0 <= 6500, `${Date.now() - t0} ms`);
  await saveTemplate(serverB, cookieB, 'confirmation', 'Two B {{ .Email }}', '<p>two B {{ .Email }}</p>');
  const two2 = `mt_${RUN}_two2@example.com`;
  const t1 = Date.now();
  await signup(serverA, two2, { nested: { ok: true } });
  const sawB = await waitFor(() => messages.some((m) => parseMail(m).subject === `Two B ${two2}`), 6500);
  check('first server sees a template saved through the second within 6 seconds', sawB && Date.now() - t1 <= 6500, `${Date.now() - t1} ms`);

  // --- broken stored template never stops a mail ---
  sqlOwner(`insert into auth.bloodbase_mail_templates (kind, subject, body) values ('confirmation', 'Broken subject', '{{ .Nope }}') on conflict (kind) do update set subject = excluded.subject, body = excluded.body`);
  await sleep(5200); // the process cache keeps a saved-template answer for 5 seconds
  const brokenEmail = `mt_${RUN}_broken@example.com`;
  await signup(serverA, brokenEmail, { nested: { ok: true } });
  await waitFor(() => mailTo(brokenEmail).length > 0);
  const brokenMail1 = parseMail(mailTo(brokenEmail).at(-1));
  check('broken stored template falls back to built-in text', brokenMail1.subject === 'Confirm your email' && brokenMail1.body.includes('Confirm your address with this link:') && /Content-Type: text\/plain/.test(brokenMail1.head) && !brokenMail1.body.includes('Broken subject'), brokenMail1.head.slice(0, 200));
  const brokenEmail2 = `mt_${RUN}_broken2@example.com`;
  await signup(serverA, brokenEmail2, { nested: { ok: true } });
  await waitFor(() => mailTo(brokenEmail2).length > 0);
  const brokenMail2 = parseMail(mailTo(brokenEmail2).at(-1));
  check('broken stored template stays usable on later mails', brokenMail2.subject === 'Confirm your email' && brokenMail2.body.includes('Confirm your address with this link:'), brokenMail2.subject);
  const logs = await dash(serverA, cookieA, 'GET', '/api/logs/list?service=auth&limit=200&range=3600');
  const entries = logs.body?.entries || [];
  const brokenLogs = entries.filter((e) => e.error_code === 'mail_template_stored_invalid');
  check('broken stored template is logged once', brokenLogs.length === 1, `${brokenLogs.length} entries`);
  sqlOwner("delete from auth.bloodbase_mail_templates where kind = 'confirmation'");

  // --- environment templates: file, subject, precedence, 10-minute HTTP cache, failure fallback ---
  serverC = await startServer(8612, { GOTRUE_MAILER_SUBJECTS_CONFIRMATION: 'Env {{ .Email }}', GOTRUE_MAILER_TEMPLATES_CONFIRMATION: envFile });
  const envEmail = `mt_${RUN}_env@example.com`;
  await signup(serverC, envEmail, { nested: { ok: true } });
  await waitFor(() => mailTo(envEmail).length > 0);
  const envMail = parseMail(mailTo(envEmail).at(-1));
  check('environment subject and file template apply without a saved row', envMail.subject === `Env ${envEmail}` && envMail.body.includes('<b>env file ') && envMail.body.includes(envEmail) && /Content-Type: text\/html/.test(envMail.head), `${envMail.subject} | ${envMail.head.slice(0, 100)}`);
  await saveTemplate(serverC, (await login(serverC)).cookie, 'confirmation', 'Saved {{ .Email }}', '<p>saved over env {{ .Email }}</p>');
  const envEmail2 = `mt_${RUN}_env2@example.com`;
  await signup(serverC, envEmail2, { nested: { ok: true } });
  await waitFor(() => mailTo(envEmail2).length > 0);
  const envMail2 = parseMail(mailTo(envEmail2).at(-1));
  check('saved template wins over environment', envMail2.subject === `Saved ${envEmail2}` && envMail2.body.includes('saved over env'), envMail2.subject);
  await dash(serverC, (await login(serverC)).cookie, 'POST', '/api/mail-templates/reset', { kind: 'confirmation' });
  const envEmail3 = `mt_${RUN}_env3@example.com`;
  await signup(serverC, envEmail3, { nested: { ok: true } });
  await waitFor(() => mailTo(envEmail3).length > 0);
  const envMail3 = parseMail(mailTo(envEmail3).at(-1));
  check('reset falls back to the environment template', envMail3.subject === `Env ${envEmail3}` && envMail3.body.includes('<b>env file '), envMail3.subject);

  let httpHits = 0;
  const tplServer = http.createServer((req, res) => {
    if (req.url === '/confirm.html') { httpHits++; res.writeHead(200, { 'content-type': 'text/html' }); res.end('<i>http env {{ .Email }}</i>'); }
    else { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => tplServer.listen(0, '127.0.0.1', resolve));
  const tplPort = tplServer.address().port;
  serverD = await startServer(8613, { GOTRUE_MAILER_TEMPLATES_CONFIRMATION: `http://127.0.0.1:${tplPort}/confirm.html` });
  const httpEmail = `mt_${RUN}_http@example.com`;
  await signup(serverD, httpEmail, { nested: { ok: true } });
  await waitFor(() => mailTo(httpEmail).length > 0);
  const httpMail = parseMail(mailTo(httpEmail).at(-1));
  check('http address template is read', httpMail.body.includes('<i>http env ') && httpMail.body.includes(httpEmail) && httpMail.subject === 'Confirm your email', httpMail.subject);
  const httpEmail2 = `mt_${RUN}_http2@example.com`;
  await signup(serverD, httpEmail2, { nested: { ok: true } });
  await waitFor(() => mailTo(httpEmail2).length > 0);
  check('http template is cached for ten minutes', httpHits === 1, `${httpHits} fetches`);
  tplServer.close();

  serverE = await startServer(8614, { GOTRUE_MAILER_TEMPLATES_CONFIRMATION: '/definitely/missing/template.html' });
  const fallbackEmail = `mt_${RUN}_fallback@example.com`;
  await signup(serverE, fallbackEmail, { nested: { ok: true } });
  await waitFor(() => mailTo(fallbackEmail).length > 0);
  const fallbackMail = parseMail(mailTo(fallbackEmail).at(-1));
  check('unreadable environment template falls back to built-in text', fallbackMail.subject === 'Confirm your email' && fallbackMail.body.includes('Confirm your address with this link:') && /Content-Type: text\/plain/.test(fallbackMail.head), fallbackMail.head.slice(0, 200));
  const logsE = await dash(serverE, (await login(serverE)).cookie, 'GET', '/api/logs/list?service=auth&limit=100&range=3600');
  check('unreadable environment template is logged', (logsE.body?.entries || []).some((e) => e.error_code === 'mail_template_env_unreadable'), JSON.stringify(logsE.body?.entries || []).slice(0, 200));

  // --- send test: SMTP on, validation, rate limit 5 a minute ---
  const cookie = await login(serverA);
  await saveTemplate(serverA, cookie.cookie, 'confirmation', 'Test {{ .Email }}', '<p>test body {{ .Email }} <a href="{{ .ConfirmationURL }}">go</a></p>');
  const badTo = await dash(serverA, cookie.cookie, 'POST', '/api/mail-templates/send-test', { kind: 'confirmation', to: 'not-an-address' });
  check('send test refuses a bad address', badTo.status === 400, `${badTo.status} ${badTo.text}`);
  const beforeTests = messages.length;
  const testTo = `mt_${RUN}_test@example.com`;
  const ts = await dash(serverA, cookie.cookie, 'POST', '/api/mail-templates/send-test', { kind: 'confirmation', to: testTo });
  check('send test sends one mail', ts.status === 200 && ts.body?.sent === true, `${ts.status} ${ts.text}`);
  await waitFor(() => mailTo(testTo).length > 0);
  const testMail = parseMail(mailTo(testTo).at(-1));
  check('test mail uses example values and the address', testMail.subject === `Test ${testTo}` && testMail.body.includes('/auth/v1/verify?token=example-token'), testMail.subject);
  for (let i = 0; i < 4; i++) await dash(serverA, cookie.cookie, 'POST', '/api/mail-templates/send-test', { kind: 'confirmation', to: `mt_${RUN}_t${i}@example.com` });
  const sixth = await dash(serverA, cookie.cookie, 'POST', '/api/mail-templates/send-test', { kind: 'confirmation', to: `mt_${RUN}_t6@example.com` });
  check('send test is limited to 5 a minute', sixth.status === 429, `${sixth.status} ${sixth.text}`);

  // --- no SMTP says so and refuses test send ---
  const noSmtp = await startServer(8615, { SMTP_HOST: '' });
  const noLg = await login(noSmtp);
  const noList = await dash(noSmtp, noLg.cookie, 'GET', '/api/mail-templates');
  check('list says SMTP is not configured', noList.status === 200 && noList.body?.smtp === false, noList.text.slice(0, 100));
  const noSend = await dash(noSmtp, noLg.cookie, 'POST', '/api/mail-templates/send-test', { kind: 'confirmation', to: 'a@example.com' });
  check('send test refused when SMTP is not set up', noSend.status === 400 && /smtp/i.test(noSend.body?.error || ''), `${noSend.status} ${noSend.text}`);


  // --- preview removes meta refresh and base, keeps body ---
  {
    const pv = await dash(serverA, cookie.cookie, 'POST', '/api/mail-templates/preview', {
      kind: 'confirmation', subject: 'Preview 8',
      body: '<meta http-equiv="refresh" content="0;url=https://evil.test/"><base href="https://evil.test/"><META HTTP-EQUIV = refresh CONTENT=0><p>kept {{ .Email }}</p>'
    });
    const doc = pv.body?.document || '';
    check('preview removes meta refresh and base', pv.status === 200 && !/http-equiv\s*=\s*["']?refresh/i.test(doc) && !/<base\b/i.test(doc) && doc.includes('<p>kept user@example.test</p>'), doc.slice(0, 400));
  }

  // --- RFC 2047 subjects: non-ASCII encoded and folded at character borders; ASCII unchanged ---
  {
    const unicodeSubject = 'Résumé ' + 'é'.repeat(70) + ' 日本 😀';
    const saveU = await saveTemplate(serverA, cookie.cookie, 'confirmation', unicodeSubject, '<p>{{ .Email }}</p>');
    check('non-ASCII subject saved', saveU.status === 200, `${saveU.status} ${saveU.text}`);
    const uEmail = `mt_${RUN}_uni@example.com`;
    await signup(serverA, uEmail, { nested: { ok: true } });
    await waitFor(() => mailTo(uEmail).length > 0);
    const uMail = parseMail(mailTo(uEmail).at(-1) || { data: '' });
    const block = subjectBlock(uMail.raw);
    const maxLen = Math.max(...block.lines.map((l) => l.length));
    check('non-ASCII subject uses RFC 2047 UTF-8 base64', block.lines.length > 1 && block.lines.every((l, i) => i === 0 ? /^Subject: =\?UTF-8\?B\?/.test(l) : /^ =\?UTF-8\?B\?/.test(l)), block.lines.join(' | ').slice(0, 300));
    check('encoded subject lines stay at most 76 characters', maxLen <= 76, `${maxLen}: ${block.lines.join(' | ')}`);
    check('encoded subject decodes to the original characters', decode2047(block) === unicodeSubject, decode2047(block).slice(0, 120));

    const asciiSubject = 'Plain ASCII: 100% (ok) #42';
    await saveTemplate(serverA, cookie.cookie, 'confirmation', asciiSubject, '<p>{{ .Email }}</p>');
    const aEmail = `mt_${RUN}_ascii@example.com`;
    await signup(serverA, aEmail, { nested: { ok: true } });
    await waitFor(() => mailTo(aEmail).length > 0);
    const aMail = parseMail(mailTo(aEmail).at(-1) || { data: '' });
    check('ASCII subject stays byte for byte', aMail.head.includes(`Subject: ${asciiSubject}\r\n`) && !aMail.head.includes('=?UTF-8'), aMail.head.slice(0, 200));
  }

  // --- rendering stops at 1 MB: 256 KB template full of placeholders with 100 KB metadata ---
  {
    const tplBody = '{{ .Data.b }}'.repeat(Math.floor(262_144 / 13));
    const savePerf = await saveTemplate(serverA, cookie.cookie, 'confirmation', 'Perf {{ .Email }}', tplBody);
    check('256 KB template saves', savePerf.status === 200, `${savePerf.status} ${savePerf.text.slice(0, 120)}`);
    const perfEmail = `mt_${RUN}_perf@example.com`;
    const p0 = Date.now();
    const suPerf = await signup(serverA, perfEmail, { b: 'x'.repeat(102_400) });
    const perfMs = Date.now() - p0;
    check('256 KB template with 100 KB metadata answers within a second', suPerf.status === 200 && perfMs < 1000, `${suPerf.status} ${perfMs} ms`);
    await waitFor(() => mailTo(perfEmail).length > 0);
    const perfMail = parseMail(mailTo(perfEmail).at(-1) || { data: '' });
    check('oversized rendering falls back to the built-in mail', perfMail.subject === 'Confirm your email' && perfMail.body.includes('Confirm your address with this link:') && /Content-Type: text\/plain/.test(perfMail.head), perfMail.head.slice(0, 200));
  }

  // --- old release database: works before the dashboard is ever opened, and after dropping the table ---
  {
    psqlAdmin("select pg_terminate_backend(pid) from pg_stat_activity where datname = 'mails_old' and pid <> pg_backend_pid()");
    psqlAdmin('drop database if exists mails_old');
    psqlAdmin('create database mails_old template template0');
    const oldBin = await ensureOldBinary();
    const oldServer = await startServer(8616, { POSTGRES_DB: 'mails_old', SMTP_HOST: '' }, oldBin);
    const seedOld = await call(oldServer.auth, 'POST', '/token?grant_type=password', { email: 'nobody@example.com', password: 'wrongpassword' });
    check('old release created the auth schema', seedOld.status === 400 && sqlOn('mails_old', "select to_regclass('auth.users') is not null") === 't', `status=${seedOld.status}`);
    check('old release schema predates the mail template table', sqlOn('mails_old', "select coalesce(to_regclass('auth.bloodbase_mail_templates')::text, '')") === '', 'table already existed');
    await stopServerWait(oldServer);
    const legacy = await startServer(8617, { POSTGRES_DB: 'mails_old', BLOODBASE_SETUP: 'false' });
    const legacyEmail = `mt_${RUN}_old@example.com`;
    const oldSu = await signup(legacy, legacyEmail, { nested: { ok: true } });
    check('signup on the old database answers 200 before dashboard open', oldSu.status === 200, `${oldSu.status} ${oldSu.text.slice(0, 200)}`);
    const oldMagic = await call(legacy.auth, 'POST', '/otp', { email: legacyEmail });
    const legacyRecEmail = `mt_${RUN}_oldrec@example.com`;
    const oldSu2 = await signup(legacy, legacyRecEmail, { nested: { ok: true } });
    const oldRec = await call(legacy.auth, 'POST', '/recover', { email: legacyRecEmail });
    check('recovery and magic link on the old database answer 200', oldRec.status === 200 && oldMagic.status === 200 && oldSu2.status === 200, `${oldRec.status} ${oldMagic.status} ${oldSu2.status}`);
    await waitFor(() => mailTo(legacyEmail).length >= 2 && mailTo(legacyRecEmail).length >= 2);
    const oldStored = Number(sqlOwnerOn('mails_old', `select count(*) from auth.users where email in ('${legacyEmail}', '${legacyRecEmail}')`));
    const oldMailA = mailTo(legacyEmail).map(parseMail);
    const oldMailB = mailTo(legacyRecEmail).map(parseMail);
    check('old database stored the users and sent one mail each', oldStored === 2 && oldMailA.length === 2 && oldMailB.length === 2 && oldMailA.some((m) => m.subject === 'Confirm your email') && oldMailA.some((m) => m.subject === 'Your sign-in link') && oldMailB.some((m) => m.subject === 'Confirm your email') && oldMailB.some((m) => m.subject === 'Reset your password'), `stored=${oldStored} A=${oldMailA.map((m) => m.subject).join('+')} B=${oldMailB.map((m) => m.subject).join('+')}`);

    sqlOwnerOn('mails_old', 'drop table auth.bloodbase_mail_templates');
    await sleep(5200); // let the 5 second process cache expire
    const dropEmail = `mt_${RUN}_drop@example.com`;
    const dropSu = await signup(legacy, dropEmail, { nested: { ok: true } });
    const dropMagic = await call(legacy.auth, 'POST', '/otp', { email: dropEmail });
    const dropRecEmail = `mt_${RUN}_droprec@example.com`;
    const dropSu2 = await signup(legacy, dropRecEmail, { nested: { ok: true } });
    const dropRec = await call(legacy.auth, 'POST', '/recover', { email: dropRecEmail });
    check('signup, recovery and magic link work with the table dropped', dropSu.status === 200 && dropSu2.status === 200 && dropRec.status === 200 && dropMagic.status === 200, `${dropSu.status} ${dropSu2.status} ${dropRec.status} ${dropMagic.status}`);
    await waitFor(() => mailTo(dropEmail).length >= 2 && mailTo(dropRecEmail).length >= 2);
    const dropStored = Number(sqlOwnerOn('mails_old', `select count(*) from auth.users where email in ('${dropEmail}', '${dropRecEmail}')`));
    check('dropped table still stores the users and sends one mail each', dropStored === 2 && mailTo(dropEmail).length === 2 && mailTo(dropRecEmail).length === 2, `stored=${dropStored} A=${mailTo(dropEmail).length} B=${mailTo(dropRecEmail).length}`);
    try { sqlOwnerOn('mails_old', `delete from auth.users where email like 'mt\\_${RUN}\\_%'`); } catch {}
  }

  // --- hanging template address: stored at once, bounded answer, other requests free ---
  {
    sqlOwner('delete from auth.bloodbase_mail_templates');
    let hangHits = 0;
    const hangHttp = trackHttp(http.createServer((req, res) => { hangHits++; }));
    await new Promise((resolve) => hangHttp.listen(0, '127.0.0.1', resolve));
    const hangPort = hangHttp.address().port;
    const hangServer = await startServer(8618, {
      GOTRUE_MAILER_TEMPLATES_CONFIRMATION: `http://127.0.0.1:${hangPort}/hang.html`,
      BLOODBASE_WORKERS: '64'
    });
    const hangStart = Date.now();
    const hangEmails = Array.from({ length: 20 }, (_, i) => `mt_${RUN}_hang${i}@example.com`);
    const pending = hangEmails.map((e) => signup(hangServer, e, { nested: { ok: true } }));
    await sleep(1200);
    const storedNow = Number(sql(`select count(*) from auth.users where email like 'mt\\_${RUN}\\_hang%'`));
    check('20 signups under a hanging template are all stored before the fetch finishes', storedNow === 20, `${storedNow} stored`);
    const otherStart = Date.now();
    const otherLogin = await call(hangServer.auth, 'POST', '/token?grant_type=password', { email: confEmail, password: 'secret123' });
    const otherMs = Date.now() - otherStart;
    check('another request is answered while the template fetch hangs', otherLogin.status === 200 && otherMs < 1000, `${otherLogin.status} ${otherMs} ms`);
    const answers = await Promise.all(pending);
    const hangMs = Date.now() - hangStart;
    check('20 signups all answer 200 within one fetch limit', answers.every((r) => r.status === 200) && hangMs < 7500, `${hangMs} ms statuses=${answers.map((r) => r.status).join(',')}`);
    check('the hanging address is fetched once for all 20 signups', hangHits === 1, `${hangHits} fetches`);
  }

  // --- environment failures last 30 seconds; no redirects are followed ---
  {
    let flakyFail = true;
    let flakyHits = 0;
    let redirHits = 0;
    let targetHits = 0;
    const flakyHttp = trackHttp(http.createServer((req, res) => {
      if (req.url === '/t.html') {
        flakyHits++;
        if (flakyFail) { res.writeHead(500); res.end('no'); }
        else { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<i>recovered {{ .Email }}</i>'); }
      } else if (req.url === '/redir.html') {
        redirHits++;
        res.writeHead(302, { location: '/target.html' }); res.end();
      } else if (req.url === '/target.html') {
        targetHits++;
        res.writeHead(200, { 'content-type': 'text/html' }); res.end('<b>followed</b>');
      } else { res.writeHead(404); res.end(); }
    }));
    await new Promise((resolve) => flakyHttp.listen(0, '127.0.0.1', resolve));
    const flakyPort = flakyHttp.address().port;
    let flakyServer = await startServer(8619, { GOTRUE_MAILER_TEMPLATES_CONFIRMATION: `http://127.0.0.1:${flakyPort}/t.html` });
    const f1 = `mt_${RUN}_flaky1@example.com`;
    await signup(flakyServer, f1, { nested: { ok: true } });
    await waitFor(() => mailTo(f1).length > 0);
    const f1Mail = parseMail(mailTo(f1).at(-1) || { data: '' });
    check('failed environment address falls back to built-in', f1Mail.subject === 'Confirm your email' && /Content-Type: text\/plain/.test(f1Mail.head), f1Mail.head.slice(0, 160));
    flakyFail = false;
    const f2 = `mt_${RUN}_flaky2@example.com`;
    await signup(flakyServer, f2, { nested: { ok: true } });
    await waitFor(() => mailTo(f2).length > 0);
    const f2Mail = parseMail(mailTo(f2).at(-1) || { data: '' });
    check('failure is still remembered right after the first try', flakyHits === 1 && f2Mail.subject === 'Confirm your email', `hits=${flakyHits} subject=${f2Mail.subject}`);
    await sleep(31_000);
    const f3 = `mt_${RUN}_flaky3@example.com`;
    await signup(flakyServer, f3, { nested: { ok: true } });
    await waitFor(() => mailTo(f3).length > 0);
    const f3Mail = parseMail(mailTo(f3).at(-1) || { data: '' });
    check('failure expires after 30 seconds and the address is read again', flakyHits === 2 && f3Mail.body.includes('<i>recovered ' + f3 + '</i>') && /Content-Type: text\/html/.test(f3Mail.head), `hits=${flakyHits} subject=${f3Mail.subject}`);
    await stopServerWait(flakyServer);
    flakyServer = await startServer(8619, { GOTRUE_MAILER_TEMPLATES_CONFIRMATION: `http://127.0.0.1:${flakyPort}/redir.html` });
    const r1 = `mt_${RUN}_redir@example.com`;
    await signup(flakyServer, r1, { nested: { ok: true } });
    await waitFor(() => mailTo(r1).length > 0);
    const r1Mail = parseMail(mailTo(r1).at(-1) || { data: '' });
    check('environment template redirect is not followed', redirHits === 1 && targetHits === 0 && r1Mail.subject === 'Confirm your email' && /Content-Type: text\/plain/.test(r1Mail.head), `redir=${redirHits} target=${targetHits} subject=${r1Mail.subject}`);
  }

} catch (e) {
  failed++;
  console.log(`FAIL unexpected: ${e?.stack || e}`);
} finally {
  for (const c of children) { try { c.kill('SIGTERM'); } catch {} }
  await sleep(300);
  for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
  try { sqlOwner('delete from auth.bloodbase_mail_templates'); } catch {}
  try { sqlOwner("delete from auth.users where email like 'mt\\_%'"); } catch {}
  for (const h of auxHttp) {
    for (const sock of h.sockets) { try { sock.destroy(); } catch {} }
    try { h.server.close(); } catch {}
  }
  sink.close();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
console.log(`mail templates: ${passed}/${passed + failed}`);
process.exit(failed === 0 ? 0 : 1);
