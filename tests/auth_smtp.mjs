// SMTP wiring checks against a small in-process SMTP sink.
// Starts a second Bloodbase instance with SMTP configured; default base of the first instance is unused.
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';

const BIN = process.env.AUTH_BIN || '/tmp/bloodbase-8143';
let PORT = Number(process.env.SMTP_TEST_PORT || 0);
let BASE = '';
const SECRET = 'reallyreallyreallyreallyverysafe';
const PGHOST = process.env.POSTGRES_HOST || '127.0.0.1';
const PGPORT = process.env.POSTGRES_PORT || '5455';
const PGPASSWORD = process.env.POSTGRES_PASSWORD || 'spec';
const DB = process.env.POSTGRES_DB || 'auth_b';

if (!fs.existsSync(BIN)) {
  console.error(`missing binary ${BIN}; start sh tools/dev.sh 8143 once first`);
  process.exit(2);
}

function sql(query) {
  return execFileSync('psql', ['-h', PGHOST, '-p', PGPORT, '-U', 'postgres', '-d', DB, '-tA', '-c', query], {
    env: { ...process.env, PGPASSWORD },
    encoding: 'utf8'
  }).trim();
}

const messages = [];
const authSeen = [];
let authFail = false;
const sink = net.createServer(sock => {
  let buf = '';
  let state = 'cmd';
  let dataLines = [];
  let current = null;
  let authUser = '';
  let authLoginStep = 0;
  sock.write('220 sink.local ESMTP\r\n');
  const send = s => sock.write(s);
  const handleLine = line => {
    if (state === 'data') {
      if (line === '.') {
        state = 'cmd';
        const msg = { ...current, data: dataLines.join('\r\n') };
        messages.push(msg);
        current = null;
        dataLines = [];
        send('250 2.0.0 queued\r\n');
      } else {
        dataLines.push(line.startsWith('..') ? line.slice(1) : line);
      }
      return;
    }
    if (authLoginStep === 1) {
      authUser = Buffer.from(line, 'base64').toString('utf8');
      authLoginStep = 2;
      send('334 UGFzc3dvcmQ6\r\n');
      return;
    }
    if (authLoginStep === 2) {
      const pass = Buffer.from(line, 'base64').toString('utf8');
      authSeen.push(`LOGIN:${authUser}:${pass}`);
      if (authUser === 'sinkuser' && pass === 'sinkpass') send('235 2.7.0 ok\r\n');
      else { authFail = true; send('535 5.7.8 bad auth\r\n'); }
      authLoginStep = 0;
      return;
    }
    const upper = line.toUpperCase();
    if (upper.startsWith('EHLO')) {
      send('250-sink.local\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n');
    } else if (upper.startsWith('AUTH PLAIN')) {
      const b64 = line.slice('AUTH PLAIN'.length).trim();
      const raw = Buffer.from(b64, 'base64').toString('utf8');
      const parts = raw.split('\0');
      const user = parts[1] || '';
      const pass = parts[2] || '';
      authSeen.push(`PLAIN:${user}:${pass}`);
      if (user === 'sinkuser' && pass === 'sinkpass') send('235 2.7.0 ok\r\n');
      else { authFail = true; send('535 5.7.8 bad auth\r\n'); }
    } else if (upper.startsWith('AUTH LOGIN')) {
      authLoginStep = 1;
      send('334 VXNlcm5hbWU6\r\n');
    } else if (upper.startsWith('MAIL FROM')) {
      current = { from: line };
      send('250 2.1.0 ok\r\n');
    } else if (upper.startsWith('RCPT TO')) {
      if (current) current.to = line;
      send('250 2.1.5 ok\r\n');
    } else if (upper === 'DATA') {
      state = 'data';
      send('354 go ahead\r\n');
    } else if (upper === 'QUIT') {
      send('221 bye\r\n');
      sock.end();
    } else {
      send('250 ok\r\n');
    }
  };
  sock.on('data', chunk => {
    buf += chunk.toString('utf8');
    while (true) {
      const idx = buf.indexOf('\r\n');
      if (idx < 0) break;
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      handleLine(line);
    }
  });
  sock.on('error', () => {});
});

function b64url(v) { return Buffer.from(JSON.stringify(v)).toString('base64url'); }
const nowS = () => Math.floor(Date.now() / 1000);
function svcToken() {
  const h = b64url({ alg: 'HS256', typ: 'JWT' });
  const p = b64url({ role: 'service_role', iss: 'supabase', aud: 'authenticated', iat: nowS(), exp: nowS() + 3600 });
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`;
}

async function call(method, path, body, token, extra = {}) {
  const headers = { ...extra };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch((path.startsWith('http') ? path : BASE + path), {
    method,
    headers,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    redirect: 'manual'
  });
  const text = await r.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: r.status, body: parsed, location: r.headers.get('location') || '' };
}

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) passed++;
  else { failed++; console.log(`FAIL ${name}${detail ? ': ' + detail : ''}`); }
}
function waitFor(pred, ms = 3000) {
  const start = Date.now();
  return new Promise(resolve => {
    const tick = () => {
      if (pred()) return resolve(true);
      if (Date.now() - start > ms) return resolve(false);
      setTimeout(tick, 25);
    };
    tick();
  });
}

await new Promise(resolve => sink.listen(0, '127.0.0.1', resolve));
const sinkPort = sink.address().port;
if (!PORT) {
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  PORT = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
}
BASE = `http://127.0.0.1:${PORT}/auth/v1`;

const env = {
  ...process.env,
  POSTGRES_HOST: PGHOST,
  POSTGRES_PORT: PGPORT,
  POSTGRES_DB: DB,
  POSTGRES_PASSWORD: PGPASSWORD,
  JWT_SECRET: SECRET,
  BLOODBASE_PORT: String(PORT),
  BLOODBASE_WORKERS: '2',
  BLOODBASE_REQUIRE_APIKEY: 'false',
  PGRST_DB_PRE_REQUEST: '',
  ENABLE_ANONYMOUS_USERS: 'true',
  SITE_URL: 'http://localhost:3000',
  SUPABASE_PUBLIC_URL: `http://127.0.0.1:${PORT}`,
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: String(sinkPort),
  SMTP_USER: 'sinkuser',
  SMTP_PASS: 'sinkpass',
  SMTP_ADMIN_EMAIL: 'noreply@example.com',
  SMTP_SENDER_NAME: 'Bloodbase',
  ADDITIONAL_REDIRECT_URLS: 'http://localhost:4000/**,http://localhost:4001/app/*/done'
};
const child = spawn(BIN, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let stderr = '';
child.stderr.on('data', d => { stderr += d.toString(); });
let started = false;
for (let i = 0; i < 100; i++) {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/health`);
    if (r.ok) { started = true; break; }
  } catch {}
  await new Promise(r => setTimeout(r, 100));
}
if (!started) {
  console.error(`server did not start: ${stderr}`);
  child.kill();
  sink.close();
  process.exit(2);
}

const run = Date.now();
try {
  // Settings reflect config
  const st = await call('GET', '/settings');
  check('settings reflect smtp and config', st.status === 200 && st.body.mailer_autoconfirm === false && st.body.disable_signup === false && st.body.external?.anonymous_users === true, JSON.stringify(st.body));

  // Signup without autoconfirm: user only, no session, one mail
  const email = `smtp${run}@example.com`;
  const su = await call('POST', '/signup', { email, password: 'secret123' });
  check('signup answers user without session', su.status === 200 && !su.body.access_token && su.body.email === email && typeof su.body.id === 'string', JSON.stringify(su.body).slice(0, 300));
  await waitFor(() => messages.some(m => m.data.toLowerCase().includes(email)));
  const signupMail = messages.find(m => m.data.toLowerCase().includes(email));
  check('signup sends confirmation mail', !!signupMail && /Subject: Confirm your email/.test(signupMail.data), signupMail?.data.slice(0, 200));
  check('smtp authenticated with configured credentials', authSeen.some(a => a.includes('sinkuser') && a.includes('sinkpass')) && !authFail, JSON.stringify(authSeen));
  const tokenMatch = signupMail?.data.match(/verify\?token=([A-Za-z0-9]+)&(?:amp;)?type=signup/);
  check('signup mail contains verify link', !!tokenMatch, signupMail?.data.slice(-300));

  const loginUnconf = await call('POST', '/token?grant_type=password', { email, password: 'secret123' });
  check('unconfirmed password login is email_not_confirmed', loginUnconf.status === 400 && loginUnconf.body.error_code === 'email_not_confirmed' && loginUnconf.body.msg === 'Email not confirmed', JSON.stringify(loginUnconf.body));

  // Duplicate signup must not send mail (nothing after failed transaction)
  const countBeforeDup = messages.length;
  const dup = await call('POST', '/signup', { email, password: 'secret123' });
  await new Promise(r => setTimeout(r, 250));
  check('failed signup sends no mail after rollback', dup.status === 422 && messages.length === countBeforeDup, `${dup.status} ${countBeforeDup}/${messages.length}`);

  // Verify the mailed link
  const v = await call('GET', `/verify?token=${encodeURIComponent(tokenMatch?.[1] || '')}&type=signup`);
  check('mailed signup link verifies', v.status === 303 && /[#]access_token=/.test(v.location), v.location.slice(0, 120));
  const loginOk = await call('POST', '/token?grant_type=password', { email, password: 'secret123' });
  check('login works after confirmation', loginOk.status === 200 && loginOk.body.access_token);
  if (loginOk.body.access_token) {
    const u = await call('GET', '/user', undefined, loginOk.body.access_token);
    check('confirmed user has email_confirmed_at', u.status === 200 && typeof u.body.email_confirmed_at === 'string');
  }

  // Redirect allow-list globs (on another account so recovery tokens stay unrelated)
  const svc = svcToken();
  const redirEmail = `smtpredir${run}@example.com`;
  await call('POST', '/signup', { email: redirEmail, password: 'secret123' });
  for (const [target, ok] of [
    ['http://localhost:4000/a/b/c', true],
    ['http://localhost:4001/app/one/done', true],
    ['http://localhost:4001/app/a/b/done', false],
    ['http://localhost:4000.evil.com/a', false],
    ['http://localhost:4000@evil.com/a', false],
    ['http://localhost:3000/app', true]
  ]) {
    const g = await call('POST', '/admin/generate_link', { type: 'magiclink', email: redirEmail, redirect_to: target }, svc);
    const expected = ok ? target : 'http://localhost:3000';
    check(`redirect_allow ${target}`, g.status === 200 && g.body.redirect_to === expected, `${g.status} ${JSON.stringify(g.body).slice(0,200)}`);
  }

  // Recover sends mail; repeated recover is silent and sends nothing
  const recCountBefore = messages.length;
  const rec1 = await call('POST', '/recover', { email });
  await waitFor(() => messages.length > recCountBefore);
  const recMail = messages[messages.length - 1];
  check('recover sends reset mail', rec1.status === 200 && recMail.data.includes('Reset your password') && recMail.data.includes(email), recMail?.data.slice(0, 160));
  const rec2 = await call('POST', '/recover', { email });
  await new Promise(r => setTimeout(r, 250));
  check('repeated recover answers 200 and sends nothing', rec2.status === 200 && messages.length === recCountBefore + 1, `${rec2.status} ${messages.length}/${recCountBefore + 1}`);

  // Parallel recover sends exactly one mail (user row lock + token insert)
  const pe = `parsmtp${run}@example.com`;
  await call('POST', '/signup', { email: pe, password: 'secret123' });
  await waitFor(() => messages.some(m => m.data.toLowerCase().includes(pe)));
  await new Promise(r => setTimeout(r, 100));
  const beforePar = messages.filter(m => m.data.toLowerCase().includes(pe) && m.data.includes('Reset your password')).length;
  const all = await Promise.all([1, 2, 3, 4].map(() => call('POST', '/recover', { email: pe })));
  await new Promise(r => setTimeout(r, 500));
  const afterPar = messages.filter(m => m.data.toLowerCase().includes(pe) && m.data.includes('Reset your password')).length;
  check('parallel recover sends exactly one mail', all.every(r => r.status === 200) && afterPar - beforePar === 1, `${beforePar}->${afterPar} ${JSON.stringify(all.map(r => [r.status,r.body]))} msgs=${JSON.stringify(messages.map(m=>m.data.slice(0,80)))}`);

  // disable_signup and anonymous_users=false reflected in settings and signup refusal
  {
    const probe = net.createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port2 = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const env2 = { ...env, BLOODBASE_PORT: String(port2), DISABLE_SIGNUP: 'true', ENABLE_ANONYMOUS_USERS: 'false', SMTP_HOST: '' };
    const child2 = spawn(BIN, [], { env: env2, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr2 = '';
    child2.stderr.on('data', d => { stderr2 += d.toString(); });
    try {
      let up = false;
      for (let i = 0; i < 100; i++) {
        try { const r = await fetch(`http://127.0.0.1:${port2}/health`); if (r.ok) { up = true; break; } } catch {}
        await new Promise(r => setTimeout(r, 100));
      }
      check('second instance starts', up, stderr2);
      if (up) {
        const base2 = `http://127.0.0.1:${port2}/auth/v1`;
        const st2 = await call('GET', `${base2}/settings`);
        check('settings reflect disable_signup and anonymous_users', st2.status === 200 && st2.body.disable_signup === true && st2.body.external?.anonymous_users === false && st2.body.mailer_autoconfirm === true, JSON.stringify(st2.body));
        const sd = await call('POST', `${base2}/signup`, { email: `off${run}@example.com`, password: 'secret123' });
        check('disable_signup refuses email signup', sd.status === 422 && sd.body.error_code === 'signup_disabled', JSON.stringify(sd.body));
        const anDisabled = await call('POST', `${base2}/signup`, {});
        check('disable_signup also refuses anonymous signup', anDisabled.status === 422 && anDisabled.body.error_code === 'signup_disabled', JSON.stringify(anDisabled.body));
      }
    } finally {
      child2.kill('SIGTERM');
      await new Promise(r => { const t = setTimeout(r, 1500); child2.once('exit', () => { clearTimeout(t); r(); }); });
    }
    const probe3 = net.createServer();
    await new Promise(resolve => probe3.listen(0, '127.0.0.1', resolve));
    const port3 = probe3.address().port;
    await new Promise(resolve => probe3.close(resolve));
    const env3 = { ...env, BLOODBASE_PORT: String(port3), DISABLE_SIGNUP: 'false', ENABLE_ANONYMOUS_USERS: 'false', SMTP_HOST: '' };
    const child3 = spawn(BIN, [], { env: env3, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      let up3 = false;
      for (let i = 0; i < 100; i++) {
        try { const r = await fetch(`http://127.0.0.1:${port3}/health`); if (r.ok) { up3 = true; break; } } catch {}
        await new Promise(r => setTimeout(r, 100));
      }
      check('third instance starts', up3);
      if (up3) {
        const base3 = `http://127.0.0.1:${port3}/auth/v1`;
        const an = await call('POST', `${base3}/signup`, {});
        check('anonymous_users=false refuses anonymous signup', an.status === 422 && an.body.error_code === 'anonymous_provider_disabled', JSON.stringify(an.body));
        const e3 = await call('POST', `${base3}/signup`, { email: `on${run}@example.com`, password: 'secret123' });
        check('disable_signup=false still allows email signup', e3.status === 200 && e3.body.access_token);
      }
    } finally {
      child3.kill('SIGTERM');
      await new Promise(r => { const t = setTimeout(r, 1500); child3.once('exit', () => { clearTimeout(t); r(); }); });
    }
  }
  // --- SMTP TLS, STARTTLS and certificate checks ---
  {
    const opensslOk = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
    if (opensslOk) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-smtp-tls-'));
      const keyPath = path.join(tmp, 'key.pem');
      const certPath = path.join(tmp, 'cert.pem');
      const caKeyPath = path.join(tmp, 'ca.key');
      const caPath = path.join(tmp, 'ca.pem');
      const csrPath = path.join(tmp, 'server.csr');
      const extPath = path.join(tmp, 'ext.cnf');
      fs.writeFileSync(extPath, 'subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKeyPath, '-out', caPath, '-days', '1', '-subj', '/CN=Auth Test CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign'], { stdio: 'ignore' });
      execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', csrPath, '-subj', '/CN=localhost'], { stdio: 'ignore' });
      execFileSync('openssl', ['x509', '-req', '-in', csrPath, '-CA', caPath, '-CAkey', caKeyPath, '-CAcreateserial', '-out', certPath, '-days', '1', '-extfile', extPath], { stdio: 'ignore' });
      const keyPem = fs.readFileSync(keyPath);
      const certPem = fs.readFileSync(certPath);

      const makeTlsSink = (opts) => new Promise((resolve) => {
        const ctx = { messages: [], authSeen: [], preAuth: false, upgrades: 0, connections: 0 };
        const attach = (sock, isTls, greet) => {
          const conn = { state: 'cmd', dataLines: [], current: null, authStep: 0, authUser: '', tls: isTls, buf: '' };
          let dead = false;
          const send = (line) => { if (!dead) { try { sock.write(line); } catch { dead = true; } } };
          const handleLine = (line) => {
            if (conn.state === 'data') {
              if (line === '.') {
                conn.state = 'cmd';
                ctx.messages.push({ ...conn.current, data: conn.dataLines.join('\r\n') });
                conn.current = null; conn.dataLines = [];
                send('250 2.0.0 queued\r\n');
              } else conn.dataLines.push(line.startsWith('..') ? line.slice(1) : line);
              return;
            }
            if (conn.authStep === 1) {
              conn.authUser = Buffer.from(line, 'base64').toString('utf8');
              conn.authStep = 2;
              send('334 UGFzc3dvcmQ6\r\n');
              return;
            }
            if (conn.authStep === 2) {
              const pass = Buffer.from(line, 'base64').toString('utf8');
              if (!conn.tls) ctx.preAuth = true;
              ctx.authSeen.push(`LOGIN:${conn.authUser}:${pass}`);
              conn.authStep = 0;
              if (conn.authUser === 'sinkuser' && pass === 'sinkpass') send('235 2.7.0 ok\r\n');
              else send('535 5.7.8 bad auth\r\n');
              return;
            }
            const upper = line.toUpperCase();
            if (upper.startsWith('EHLO')) {
              if (opts.starttls && !conn.tls) send('250-sink.local\r\n250-STARTTLS\r\n250 AUTH PLAIN LOGIN\r\n');
              else send('250-sink.local\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n');
            } else if (upper.startsWith('STARTTLS')) {
              if (opts.starttls && !conn.tls) {
                send('220 2.0.0 Ready to start TLS\r\n');
                dead = true;
                sock.removeAllListeners('data');
                const secure = new tls.TLSSocket(sock, { isServer: true, secureContext: tls.createSecureContext({ key: opts.key || keyPem, cert: opts.cert || certPem }) });
                secure.on('error', () => {});
                ctx.upgrades++;
                attach(secure, true, false);
              } else send('454 4.7.0 TLS not available\r\n');
            } else if (upper.startsWith('AUTH PLAIN')) {
              const raw = Buffer.from(line.slice('AUTH PLAIN'.length).trim(), 'base64').toString('utf8');
              const parts = raw.split('\0');
              if (!conn.tls) ctx.preAuth = true;
              ctx.authSeen.push(`PLAIN:${parts[1] || ''}:${parts[2] || ''}`);
              if (parts[1] === 'sinkuser' && parts[2] === 'sinkpass') send('235 2.7.0 ok\r\n');
              else send('535 5.7.8 bad auth\r\n');
            } else if (upper.startsWith('AUTH LOGIN')) {
              conn.authStep = 1;
              send('334 VXNlcm5hbWU6\r\n');
            } else if (upper.startsWith('MAIL FROM')) {
              conn.current = { from: line }; send('250 2.1.0 ok\r\n');
            } else if (upper.startsWith('RCPT TO')) {
              if (conn.current) conn.current.to = line; send('250 2.1.5 ok\r\n');
            } else if (upper === 'DATA') {
              conn.state = 'data'; send('354 go ahead\r\n');
            } else if (upper === 'QUIT') {
              send('221 bye\r\n'); sock.end();
            } else send('250 ok\r\n');
          };
          sock.on('data', (chunk) => {
            conn.buf += chunk.toString('utf8');
            while (true) {
              const at = conn.buf.indexOf('\r\n');
              if (at < 0) break;
              const line = conn.buf.slice(0, at);
              conn.buf = conn.buf.slice(at + 2);
              handleLine(line);
            }
          });
          sock.on('error', () => {});
          if (greet) send('220 sink.local ESMTP\r\n');
        };
        const server = opts.implicitTls
          ? tls.createServer({ key: opts.key || keyPem, cert: opts.cert || certPem }, (sock) => { ctx.connections++; attach(sock, true, true); })
          : net.createServer((sock) => { ctx.connections++; attach(sock, false, true); });
        server.on('error', () => resolve(null));
        server.listen(opts.port || 0, opts.host || '127.0.0.1', () => resolve({ server, port: server.address().port, ctx }));
      });
      const startInstance = async (extra) => {
        const probe = net.createServer();
        await new Promise(r => probe.listen(0, '127.0.0.1', r));
        const p = probe.address().port;
        await new Promise(r => probe.close(r));
        const child2 = spawn(BIN, [], { env: { ...env, BLOODBASE_PORT: String(p), ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
        let err2 = ''; child2.stderr.on('data', d => { err2 += d.toString(); });
        let ok = false;
        for (let i = 0; i < 100; i++) {
          try { const r = await fetch(`http://127.0.0.1:${p}/health`); if (r.ok) { ok = true; break; } } catch {}
          await new Promise(r => setTimeout(r, 100));
        }
        return { base: `http://127.0.0.1:${p}/auth/v1`, child: child2, ok, err: err2, stop: async () => { child2.kill('SIGTERM'); await new Promise(r => { const t = setTimeout(r, 1500); child2.once('exit', () => { clearTimeout(t); r(); }); }); } };
      };
      const stopAfter = async (inst) => { if (inst && inst.child) await inst.stop(); };
      let inst1 = null, inst2 = null, inst3 = null, inst4 = null;
      const sink1 = await makeTlsSink({ starttls: true });
      const sink2 = await makeTlsSink({ starttls: false });
      let sink465 = null;
      let sinkPlain = null;
      try {
        // Positive STARTTLS with a trusted certificate.
        inst1 = await startInstance({ SMTP_HOST: 'localhost', SMTP_PORT: String(sink1.port), SMTP_USER: 'sinkuser', SMTP_PASS: 'sinkpass', SMTP_ADMIN_EMAIL: 'noreply@example.com', SSL_CERT_FILE: caPath });
        check('tls instance starts', inst1.ok, inst1.err.slice(0, 300));
        const tlsEmail = `tlsok${Date.now()}@example.com`;
        await call('POST', `${inst1.base}/signup`, { email: tlsEmail, password: 'secret123' });
        await waitFor(() => sink1.ctx.messages.some(m => m.data.toLowerCase().includes(tlsEmail)), 4000);
        check('STARTTLS upgrade carries mail and credentials after TLS', sink1.ctx.messages.some(m => m.data.toLowerCase().includes(tlsEmail)) && sink1.ctx.authSeen.some(a => a.includes('sinkuser') && a.includes('sinkpass')) && sink1.ctx.upgrades >= 1 && !sink1.ctx.preAuth, JSON.stringify({ msgs: sink1.ctx.messages.length, auth: sink1.ctx.authSeen, upgrades: sink1.ctx.upgrades, preAuth: sink1.ctx.preAuth }));
        // Certificate is checked: an untrusted self-signed certificate is refused.
        const beforeMsgs = sink1.ctx.messages.length;
        const beforeAuth = sink1.ctx.authSeen.length;
        inst2 = await startInstance({ SMTP_HOST: 'localhost', SMTP_PORT: String(sink1.port), SMTP_USER: 'sinkuser', SMTP_PASS: 'sinkpass', SMTP_ADMIN_EMAIL: 'noreply@example.com' });
        check('untrusted tls instance starts', inst2.ok, inst2.err.slice(0, 300));
        const badEmail = `tlsbad${Date.now()}@example.com`;
        await call('POST', `${inst2.base}/signup`, { email: badEmail, password: 'secret123' });
        await new Promise(r => setTimeout(r, 900));
        check('SMTP TLS rejects an untrusted certificate before credentials', sink1.ctx.messages.length === beforeMsgs && sink1.ctx.authSeen.length === beforeAuth && !sink1.ctx.messages.some(m => m.data.toLowerCase().includes(badEmail)), JSON.stringify({ msgs: sink1.ctx.messages.length, auth: sink1.ctx.authSeen.length }));
        // ...and so is a trusted certificate made out to another name.
        const wrongExt = path.join(tmp, 'wrong.cnf');
        const wrongPath = path.join(tmp, 'wrong.pem');
        fs.writeFileSync(wrongExt, 'subjectAltName=DNS:wrong.example\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
        execFileSync('openssl', ['x509', '-req', '-in', csrPath, '-CA', caPath, '-CAkey', caKeyPath, '-CAcreateserial', '-out', wrongPath, '-days', '1', '-extfile', wrongExt], { stdio: 'ignore' });
        const sinkWrong = await makeTlsSink({ implicitTls: false, starttls: true, cert: fs.readFileSync(wrongPath) });
        const inst5 = await startInstance({ SMTP_HOST: 'localhost', SMTP_PORT: String(sinkWrong.port), SMTP_USER: 'sinkuser', SMTP_PASS: 'sinkpass', SMTP_ADMIN_EMAIL: 'noreply@example.com', SSL_CERT_FILE: caPath });
        await call('POST', `${inst5.base}/signup`, { email: `tlsname${Date.now()}@example.com`, password: 'secret123' });
        await new Promise(r => setTimeout(r, 900));
        check('SMTP TLS rejects a certificate for another host name', inst5.ok && sinkWrong.ctx.connections >= 1 && sinkWrong.ctx.messages.length === 0 && sinkWrong.ctx.authSeen.length === 0, JSON.stringify({ conns: sinkWrong.ctx.connections, msgs: sinkWrong.ctx.messages.length }));
        await inst5.stop();
        sinkWrong.server.close();
        // A non-loopback host without STARTTLS refuses to send the password in clear.
        const ifaces = os.networkInterfaces();
        let nonLoop = '';
        for (const name of Object.keys(ifaces)) {
          for (const a of ifaces[name] || []) {
            if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('127.')) { nonLoop = a.address; break; }
          }
          if (nonLoop) break;
        }
        if (nonLoop) {
          sinkPlain = await makeTlsSink({ starttls: false, host: nonLoop });
          inst3 = await startInstance({ SMTP_HOST: nonLoop, SMTP_PORT: String(sinkPlain.port), SMTP_USER: 'sinkuser', SMTP_PASS: 'sinkpass', SMTP_ADMIN_EMAIL: 'noreply@example.com' });
          if (inst3.ok) {
            const clearEmail = `tlsplain${Date.now()}@example.com`;
            await call('POST', `${inst3.base}/signup`, { email: clearEmail, password: 'secret123' });
            await new Promise(r => setTimeout(r, 700));
            check('plain SMTP to non-loopback refuses credentials and mail', sinkPlain.ctx.authSeen.length === 0 && sinkPlain.ctx.messages.length === 0 && !sinkPlain.ctx.preAuth, JSON.stringify({ conns: sinkPlain.ctx.connections, auth: sinkPlain.ctx.authSeen, msgs: sinkPlain.ctx.messages.length }));
          }
        }
        // Implicit TLS on port 465 when the test can bind it.
        sink465 = await makeTlsSink({ implicitTls: true, port: 465, host: '127.0.0.1' });
        if (sink465) {
          inst4 = await startInstance({ SMTP_HOST: 'localhost', SMTP_PORT: '465', SMTP_USER: 'sinkuser', SMTP_PASS: 'sinkpass', SMTP_ADMIN_EMAIL: 'noreply@example.com', SSL_CERT_FILE: caPath });
          if (inst4.ok) {
            const impEmail = `tls465${Date.now()}@example.com`;
            await call('POST', `${inst4.base}/signup`, { email: impEmail, password: 'secret123' });
            await waitFor(() => sink465.ctx.messages.some(m => m.data.toLowerCase().includes(impEmail)), 4000);
            check('implicit TLS port 465 sends mail', sink465.ctx.messages.some(m => m.data.toLowerCase().includes(impEmail)) && sink465.ctx.authSeen.some(a => a.includes('sinkuser')), JSON.stringify(sink465.ctx.authSeen));
          }
        }
      } finally {
        await stopAfter(inst1); await stopAfter(inst2); await stopAfter(inst3); await stopAfter(inst4);
        sink1.server.close(); sink2.server.close();
        if (sinkPlain) sinkPlain.server.close();
        if (sink465) sink465.server.close();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
      }
    }
  }

} catch (e) {
  failed++;
  console.log(`FAIL unexpected: ${e?.stack || e}`);
} finally {
  // remove the bogus query branch above? harmless; just close
  child.kill('SIGTERM');
  await new Promise(r => { const t = setTimeout(r, 1500); child.once('exit', () => { clearTimeout(t); r(); }); });
  sink.close();
}

if (failed) console.log('server stderr:\n' + stderr);
console.log(`${passed}/${passed + failed}`);
process.exit(failed === 0 ? 0 : 1);
