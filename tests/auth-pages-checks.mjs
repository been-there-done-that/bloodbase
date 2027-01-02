// Browser checks of the Authentication configuration pages: menu order, every page opens with
// the right values for two configurations, provider rows and copy buttons, no secret in the
// page or JSON, XSS text in provider names and audit entries, audit search/filter/pages/details,
// honest empty audit page, and layouts without sideways scroll at 1280 and 1440 px.
// Run from a folder with playwright installed:
//   node <repo>/tests/auth-pages-checks.mjs <program>
// Creates database authpages_w fresh (dropped first) and uses ports 8750-8759.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const root = new URL('..', import.meta.url).pathname;
const bin = path.resolve(process.argv[2] || '');
if (!process.argv[2] || !fs.existsSync(bin)) {
  console.log('usage: node tests/auth-pages-checks.mjs <program>');
  process.exit(2);
}
const DB = 'authpages_w';
const DB_CONTAINER = 'bloodbase-dev-db';
const envFile = Object.fromEntries(fs.readFileSync(path.join(root, 'tools/dev.env'), 'utf8')
  .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l.includes('='))
  .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = 0, all = 0;
const check = (name, pass, detail = '') => {
  all++;
  if (pass) ok++;
  else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 800) : JSON.stringify(detail).slice(0, 800));
};
const psql = (q, db = DB, user = 'postgres') => {
  const r = spawnSync('docker', ['exec', DB_CONTAINER, 'psql', '-U', user, '-h', '127.0.0.1', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAtc', q],
    { encoding: 'utf8', maxBuffer: 16 << 20 });
  if (r.status !== 0) throw new Error(`psql failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const psqlAuth = (q) => psql(q, DB, 'supabase_auth_admin');

const secrets = [
  'gh-secret-main-canary', 'twilio-auth-main-canary', 'AC-main-canary', 'MG-main-canary',
  'captcha-secret-main-canary', 'hook-secret-main-canary', 'hook-query-main-canary',
  'email-hook-secret-main-canary', 'email-hook-query-canary', 'custom-secret-main-canary',
  'google-secret-alt-canary', 'sms-alt-secret-canary', envFile.JWT_SECRET
].filter(Boolean);
const noSecrets = (text, where) => check(`no secret value in ${where}`, secrets.every((s) => !text.includes(s)), secrets.filter((s) => text.includes(s)).join(', '));

const servers = [];
const work = fs.mkdtempSync(path.join(os.tmpdir(), `bb-authpages-${process.pid}-`));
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
async function stopServers() {
  for (const srv of servers) {
    if (srv.proc.exitCode === null) {
      const done = new Promise((r) => srv.proc.once('exit', r));
      srv.proc.kill('SIGTERM');
      await Promise.race([done, sleep(2000)]);
      if (srv.proc.exitCode === null) { try { srv.proc.kill('SIGKILL'); } catch {} await Promise.race([done, sleep(1000)]); }
    }
  }
  servers.length = 0;
}

const pick = async (locator, value) => {
  await locator.click();
  await locator.page().evaluate((value) => {
    const opts = [...document.querySelectorAll('.picker-pop [role="option"]')];
    const o = opts.find((x) => x.dataset.value === value);
    if (!o) throw new Error('picker option not found: ' + value);
    o.click();
  }, value);
};

let browser;
let ctx;
let altCtx;
try {
  psql(`drop database if exists ${DB} with (force)`, 'postgres');
  psql(`create database ${DB}`, 'postgres');
  const main = await startServer(8750, {
    GOTRUE_EXTERNAL_GITHUB_ENABLED: 'true',
    GOTRUE_EXTERNAL_GITHUB_CLIENT_ID: 'gh-client-id-main',
    GOTRUE_EXTERNAL_GITHUB_SECRET: 'gh-secret-main-canary',
    GOTRUE_EXTERNAL_GITHUB_REDIRECT_URI: 'https://app.example.test/oauth/callback',
    ENABLE_ANONYMOUS_USERS: 'true',
    GOTRUE_SECURITY_MANUAL_LINKING_ENABLED: 'false',
    GOTRUE_SAML_ENABLED: 'true',
    GOTRUE_SAML_EXTERNAL_URL: 'https://auth.example.test/auth/v1',
    GOTRUE_EXTERNAL_WEB3_SOLANA_ENABLED: 'true',
    GOTRUE_EXTERNAL_WEB3_ETHEREUM_ENABLED: 'false',
    GOTRUE_SMS_PROVIDER: 'twilio',
    GOTRUE_SMS_TWILIO_ACCOUNT_SID: 'AC-main-canary',
    GOTRUE_SMS_TWILIO_AUTH_TOKEN: 'twilio-auth-main-canary',
    GOTRUE_SMS_TWILIO_MESSAGE_SERVICE_SID: 'MG-main-canary',
    GOTRUE_PASSKEY_ENABLED: 'true',
    GOTRUE_WEBAUTHN_RP_ID: 'example.test',
    GOTRUE_WEBAUTHN_RP_DISPLAY_NAME: 'Example Passkeys',
    GOTRUE_WEBAUTHN_RP_ORIGINS: 'https://example.test,https://app.example.test',
    GOTRUE_PASSKEY_MAX_PASSKEYS_PER_USER: '7',
    GOTRUE_WEBAUTHN_CHALLENGE_EXPIRY_DURATION: '4m',
    JWT_EXPIRY: '1800',
    GOTRUE_MFA_PHONE_ENROLL_ENABLED: 'true',
    GOTRUE_MFA_PHONE_VERIFY_ENABLED: 'true',
    GOTRUE_MFA_WEB_AUTHN_ENROLL_ENABLED: 'true',
    GOTRUE_MFA_WEB_AUTHN_VERIFY_ENABLED: 'false',
    GOTRUE_SECURITY_CAPTCHA_ENABLED: 'true',
    GOTRUE_SECURITY_CAPTCHA_PROVIDER: 'turnstile',
    GOTRUE_SECURITY_CAPTCHA_SECRET: 'captcha-secret-main-canary',
    GOTRUE_SECURITY_CAPTCHA_TIMEOUT: '15s',
    GOTRUE_PASSWORD_HIBP_ENABLED: 'true',
    GOTRUE_PASSWORD_HIBP_FAIL_CLOSED: 'true',
    GOTRUE_HOOK_BEFORE_USER_CREATED_ENABLED: 'true',
    GOTRUE_HOOK_BEFORE_USER_CREATED_URI: 'http://localhost:9999/hook?token=hook-query-main-canary',
    GOTRUE_HOOK_BEFORE_USER_CREATED_SECRETS: 'v1,whsec_hook-secret-main-canary',
    GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: 'true',
    GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI: 'pg-functions://postgres/public/custom_access_token_hook',
    GOTRUE_HOOK_SEND_EMAIL_ENABLED: 'true',
    GOTRUE_HOOK_SEND_EMAIL_URI: 'https://hooks.example.test/email?key=email-hook-query-canary',
    GOTRUE_HOOK_SEND_EMAIL_SECRETS: 'v1,whsec_email-hook-secret-canary'
  });
  const alt = await startServer(8751, {
    BLOODBASE_SETUP: 'false',
    GOTRUE_AUDIT_LOG_DISABLE_POSTGRES: 'true',
    GOTRUE_EXTERNAL_GOOGLE_ENABLED: 'true',
    GOTRUE_EXTERNAL_GOOGLE_CLIENT_ID: 'google-client-id-alt',
    GOTRUE_EXTERNAL_GOOGLE_SECRET: 'google-secret-alt-canary',
    ENABLE_ANONYMOUS_USERS: 'false',
    GOTRUE_SECURITY_MANUAL_LINKING_ENABLED: 'true',
    GOTRUE_SAML_ENABLED: 'false',
    GOTRUE_EXTERNAL_WEB3_SOLANA_ENABLED: 'false',
    GOTRUE_EXTERNAL_WEB3_ETHEREUM_ENABLED: 'true',
    JWT_EXPIRY: '900',
    GOTRUE_PASSKEY_ENABLED: 'false',
    GOTRUE_MFA_PHONE_ENROLL_ENABLED: 'false',
    GOTRUE_MFA_PHONE_VERIFY_ENABLED: 'false',
    GOTRUE_MFA_WEB_AUTHN_ENROLL_ENABLED: 'false',
    GOTRUE_MFA_WEB_AUTHN_VERIFY_ENABLED: 'false',
    GOTRUE_SECURITY_CAPTCHA_ENABLED: 'false',
    GOTRUE_SECURITY_CAPTCHA_PROVIDER: 'hcaptcha',
    GOTRUE_PASSWORD_HIBP_ENABLED: 'true',
    GOTRUE_PASSWORD_HIBP_FAIL_CLOSED: 'false',
    GOTRUE_HOOK_BEFORE_USER_CREATED_ENABLED: 'true',
    GOTRUE_HOOK_BEFORE_USER_CREATED_URI: 'https://hooks.example.test/alt?key=1',
    GOTRUE_HOOK_BEFORE_USER_CREATED_SECRETS: 'v1,whsec_sms-alt-secret-canary'
  });

  await fetch(main.base + '/auth/v1/user');
  psqlAuth(`insert into auth.custom_oauth_providers
    (provider_type, identifier, name, client_id, client_secret, issuer, enabled)
    values ('oidc', 'zz-authpages-custom', 'zz_custom <img src=x onerror=window.__authPageXss=1>',
      'custom-client-id-main', 'custom-secret-main-canary', 'https://id.custom.example.test', true)`);
  psqlAuth(`insert into auth.custom_oauth_providers
    (provider_type, identifier, name, client_id, client_secret, authorization_url, token_url, userinfo_url, enabled)
    values ('oauth2', 'zz-authpages-off', 'zz_disabled_custom', 'off-client-id', '',
      'https://off.example.test/auth', 'https://off.example.test/token', 'https://off.example.test/me', false)`);

  for (const endpoint of ['sign-in', 'passkeys', 'sessions', 'mfa', 'attack-protection', 'hooks', 'audit-logs', 'audit-logs/entry?id=00000000-0000-4000-8000-000000000001']) {
    const r = await fetch(`${main.base}/api/auth-pages/${endpoint}`);
    check(`${endpoint} needs the dashboard session`, r.status === 401, String(r.status));
  }

  browser = await chromium.launch({ channel: 'chrome' });
  ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  await ctx.addInitScript(() => {
    window.__authPageXss = undefined;
    window.__auditXss = undefined;
    window.__copied = [];
    try {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (text) => { window.__copied.push(String(text)); } },
        configurable: true
      });
    } catch (_) { /* clipboard cannot be replaced */ }
  });
  const p = await ctx.newPage();
  p.setDefaultTimeout(9000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  p.on('dialog', (d) => { errors.push(`browser dialog: ${d.message()}`); d.dismiss(); });
  const login = async (page, base) => {
    await page.goto(base + '/');
    await page.fill('#username', 'owner');
    await page.fill('#password', 'correct-horse-battery');
    await page.click('button[type=submit]');
    await page.waitForSelector('.shell');
  };
  const go = async (page, base, hash, selector) => {
    await page.goto(`${base}/#/${hash}`);
    await page.waitForSelector('.page');
    if (selector) await page.waitForSelector(selector);
    await page.waitForFunction(() => !document.querySelector('.page .skeleton') && !document.querySelector('#main [aria-busy="true"]'));
  };
  const methodRow = (page, name) => page.locator('.provider-row').filter({ has: page.locator('.provider-name', { hasText: name }) }).first();
  const badgeOf = async (row) => (await row.locator('.badge').first().innerText()).trim();
  const openMethod = async (page, name) => {
    const row = methodRow(page, name);
    await row.locator('.provider-toggle').click();
    const details = row.locator('.provider-details');
    await details.waitFor({ state: 'visible' });
    return { row, details };
  };
  const toastSays = (page, text) => page.locator('.toast-msg', { hasText: text }).first().waitFor();
  const step = async (name, run) => {
    try { await run(); } catch (err) {
      check(name, false, err.message.split('\n').slice(0, 4).join(' | '));
      await p.keyboard.press('Escape');
      await p.evaluate(() => document.querySelectorAll('dialog').forEach((d) => { try { d.close(); } catch (_) {} d.remove(); }));
    }
  };

  await login(p, main.base);

  await step('Authentication menu order and words', async () => {
    await p.goto(`${main.base}/#/auth/users`);
    await p.waitForSelector('.users');
    const items = (await p.locator('.side-item').allInnerTexts()).map((s) => s.trim());
    const want = ['Users', 'OAuth Apps', 'Policies', 'Sign In / Providers', 'Passkeys', 'OAuth Server', 'Sessions', 'Rate Limits', 'Email Templates', 'Multi-Factor', 'URL Configuration', 'Attack Protection', 'Auth Hooks', 'Audit Logs'];
    check('menu order matches Supabase', JSON.stringify(items) === JSON.stringify(want), items);
  });

  await step('old addresses still work', async () => {
    await go(p, main.base, 'auth/providers', '.providers-page');
    check('old auth/providers shows Sign In / Providers', await p.locator('.page-title').innerText() === 'Sign In / Providers');
    await go(p, main.base, 'auth/url-configuration', '.auth-pages-page .config-card');
    check('old auth/url-configuration works', (await p.locator('.page-title').innerText()) === 'URL Configuration');
    await go(p, main.base, 'auth/templates', '.mt-editor');
    check('old auth/templates works', (await p.locator('.page-title').innerText()) === 'Email Templates');
    await go(p, main.base, 'auth/rate-limits', '.auth-pages-page .config-card');
    check('old auth/rate-limits works', (await p.locator('.page-title').innerText()) === 'Rate Limits');
    await go(p, main.base, 'auth/oauth-server', '.oauth-server-page .set-card');
    check('old auth/oauth-server works', (await p.locator('.page-title').innerText()) === 'OAuth Server');
    await go(p, main.base, 'auth/policies', '.page-title');
    check('old auth/policies still redirects to Policies', (await p.locator('.page-title').innerText()) === 'Policies' && p.url().includes('#/database/policies'), p.url());
  });

  await step('Sign In / Providers values, rows, copy and secrets', async () => {
    await go(p, main.base, 'auth/providers', '.providers-page .provider-row');
    check('Email is enabled', await badgeOf(methodRow(p, 'Email')) === 'Enabled');
    const phone = methodRow(p, 'Phone');
    check('Phone enabled with SMS service in use', await badgeOf(phone) === 'Enabled' && (await phone.innerText()).includes('SMS service: twilio'), await phone.innerText());
    check('Anonymous, manual linking, SAML and Web3 states', await badgeOf(methodRow(p, 'Anonymous')) === 'Enabled' && await badgeOf(methodRow(p, 'Manual linking')) === 'Disabled' &&
      await badgeOf(methodRow(p, 'SAML 2.0')) === 'Enabled' && await badgeOf(methodRow(p, 'Web3 Wallet (Solana)')) === 'Enabled' && await badgeOf(methodRow(p, 'Web3 Wallet (Ethereum)')) === 'Disabled');
    check('OAuth config providers shown enabled and disabled', await badgeOf(methodRow(p, 'GitHub')) === 'Enabled' && await badgeOf(methodRow(p, 'GitLab')) === 'Disabled');
    const gh = await openMethod(p, 'GitHub');
    const ghText = await gh.details.innerText();
    check('GitHub settings show client ID, redirect URL and secret Set',
      ghText.includes('gh-client-id-main') && ghText.includes('https://app.example.test/oauth/callback') &&
      ghText.includes('GOTRUE_EXTERNAL_GITHUB_CLIENT_ID') && ghText.includes('GOTRUE_EXTERNAL_GITHUB_REDIRECT_URI') &&
      ghText.includes('GOTRUE_EXTERNAL_GITHUB_SECRET') && ghText.includes('Set'), ghText);
    await gh.details.getByRole('button', { name: 'Copy redirect URL' }).click();
    await toastSays(p, 'Redirect URL copied');
    check('copy button copies redirect URL', await p.evaluate(() => window.__copied.at(-1)) === 'https://app.example.test/oauth/callback');
    const gl = await openMethod(p, 'GitLab');
    const glText = await gl.details.innerText();
    check('disabled provider shows Not set and default redirect with copy',
      glText.includes('Not set') && glText.includes('http://localhost:8000/auth/v1/callback') &&
      await gl.details.getByRole('button', { name: 'Copy redirect URL' }).count() === 1, glText);

    const customRow = methodRow(p, 'zz_custom');
    const customText = await customRow.innerText();
    check('custom provider name and state are shown as text',
      customText.includes('zz_custom <img src=x onerror=window.__authPageXss=1>') && await badgeOf(customRow) === 'Enabled', customText);
    check('no HTML or script from a provider name', await p.locator('.providers-page img').count() === 0 &&
      await p.locator('.providers-page script').count() === 0 && await p.evaluate(() => window.__authPageXss === undefined));
    const custom = await openMethod(p, 'zz_custom');
    const customDetails = await custom.details.innerText();
    check('custom provider settings show client ID, redirect and secret Set',
      customDetails.includes('custom-client-id-main') && customDetails.includes('http://localhost:8000/auth/v1/callback') &&
      customDetails.includes('Client secret') && customDetails.includes('Set') && customDetails.includes('https://id.custom.example.test'), customDetails);
    await custom.details.getByRole('button', { name: 'Copy redirect URL' }).click();
    await toastSays(p, 'Redirect URL copied');
    check('custom redirect copied', await p.evaluate(() => window.__copied.at(-1)) === 'http://localhost:8000/auth/v1/callback');
    const offRow = methodRow(p, 'zz_disabled_custom');
    check('disabled custom provider shown Disabled', await badgeOf(offRow) === 'Disabled');
    noSecrets(await p.locator('#main').innerText(), 'Sign In / Providers page');
    for (const [endpoint, name] of [['/api/auth-pages/sign-in', 'sign-in'], ['/api/auth-pages/passkeys', 'passkeys'], ['/api/auth-pages/sessions', 'sessions'], ['/api/auth-pages/mfa', 'mfa'], ['/api/auth-pages/attack-protection', 'attack-protection'], ['/api/auth-pages/hooks', 'hooks']]) {
      const text = await p.evaluate(async (url) => (await fetch(url)).text(), endpoint);
      noSecrets(text, `${name} JSON`);
    }
  });

  await step('Passkeys page values', async () => {
    await go(p, main.base, 'auth/passkeys', '.auth-pages-page .config-card');
    const text = await p.locator('#main').innerText();
    check('passkeys on, relying party and origins shown',
      text.includes('Passkeys') && text.includes('Enabled') && text.includes('example.test') &&
      text.includes('Example Passkeys') && text.includes('https://example.test, https://app.example.test') &&
      text.includes('GOTRUE_PASSKEY_ENABLED') && text.includes('GOTRUE_WEBAUTHN_RP_ID') &&
      text.includes('GOTRUE_WEBAUTHN_RP_DISPLAY_NAME') && text.includes('GOTRUE_WEBAUTHN_RP_ORIGINS'), text.slice(0, 700));
    check('passkey limit and challenge expiry shown', text.includes('7') && text.includes('GOTRUE_PASSKEY_MAX_PASSKEYS_PER_USER') && text.includes('240 seconds') && text.includes('GOTRUE_WEBAUTHN_CHALLENGE_EXPIRY_DURATION'), text.slice(0, 700));
  });

  await step('Sessions page values', async () => {
    await go(p, main.base, 'auth/sessions', '.auth-pages-page .config-card');
    const text = await p.locator('#main').innerText();
    check('sessions shows access lifetime and reuse interval',
      text.includes('Access token lifetime') && text.includes('1800 seconds') && text.includes('JWT_EXPIRY') &&
      text.includes('Refresh token reuse interval') && text.includes('10 seconds'), text.slice(0, 700));
    check('sessions does not list settings the server ignores', !text.includes('GOTRUE_SESSIONS'), text);
  });

  await step('Multi-Factor page values', async () => {
    await go(p, main.base, 'auth/mfa', '.auth-pages-page .config-card');
    const text = await p.locator('#main').innerText();
    check('multi-factor lists TOTP, phone, WebAuthn and max factors',
      text.includes('App codes (TOTP)') && text.includes('Phone') && text.includes('WebAuthn') &&
      text.includes('Maximum factors per user') && text.includes('10') && text.includes('GOTRUE_MFA_PHONE_ENROLL_ENABLED') &&
      text.includes('GOTRUE_MFA_WEB_AUTHN_ENROLL_ENABLED') && text.includes('GOTRUE_MFA_PHONE_VERIFY_ENABLED'), text.slice(0, 900));
    check('phone and WebAuthn states follow config',
      (await p.locator('.config-card[aria-label="Phone"]').innerText()).includes('Enabled') &&
      (await p.locator('.config-card[aria-label="WebAuthn"]').innerText()).includes('Enabled') &&
      (await p.locator('.config-card[aria-label="WebAuthn"]').innerText()).includes('Disabled'));
  });

  await step('Attack Protection page values', async () => {
    await go(p, main.base, 'auth/attack-protection', '.auth-pages-page .config-card');
    const text = await p.locator('#main').innerText();
    check('captcha state, service and secret state shown',
      text.includes('CAPTCHA') && text.includes('Enabled') && text.includes('turnstile') &&
      text.includes('GOTRUE_SECURITY_CAPTCHA_ENABLED') && text.includes('GOTRUE_SECURITY_CAPTCHA_PROVIDER') &&
      text.includes('GOTRUE_SECURITY_CAPTCHA_SECRET') && text.includes('Set'), text.slice(0, 800));
    check('leaked password check and failure mode shown',
      text.includes('GOTRUE_PASSWORD_HIBP_ENABLED') && text.includes('GOTRUE_PASSWORD_HIBP_FAIL_CLOSED') &&
      text.includes('Refuse the password (fail closed)'), text.slice(0, 900));
    noSecrets(text, 'Attack Protection page');
  });

  await step('Auth Hooks page values and sanitized addresses', async () => {
    await go(p, main.base, 'auth/hooks', '.auth-pages-page .config-card');
    const text = await p.locator('#main').innerText();
    check('all six hooks listed', ['Before User Created', 'Custom Access Token', 'Send Email', 'Send SMS', 'MFA Verification Attempt', 'Password Verification Attempt'].every((n) => text.includes(n)), text.slice(0, 800));
    check('http hook address has no query values and secret is Set',
      text.includes('http://localhost:9999/hook') && !text.includes('hook-query-main-canary') && text.includes('Set'), text.slice(0, 1000));
    check('pg-functions hook address shown and secret Not set',
      text.includes('pg-functions://authpages_w/public/custom_access_token_hook') && text.includes('GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI'), text.slice(0, 1300));
    check('email hook address query stripped', text.includes('https://hooks.example.test/email') && !text.includes('email-hook-query-canary'));
    check('disabled hooks say Not configured', text.includes('GOTRUE_HOOK_SEND_SMS_ENABLED') && text.includes('Not configured') && text.includes('Disabled'));
    noSecrets(text, 'Auth Hooks page');
  });

  await step('Audit Logs honest empty page with writes enabled', async () => {
    await go(p, main.base, 'auth/audit-logs', '.audit-page .audit-card');
    const text = await p.locator('#main').innerText();
    check('empty audit page says the server writes entries',
      text.includes('No audit log entries') && text.includes('Bloodbase writes authentication audit entries to auth.audit_log_entries') &&
      !text.includes('does not write'), text.slice(0, 700));
    check('audit empty footer shows zero entries', text.includes('Total: 0 entries'));
  });

  await step('Audit Logs list, XSS, search, filter, pages and details', async () => {
    psqlAuth(`insert into auth.audit_log_entries (id, payload, created_at, ip_address)
      select gen_random_uuid(),
        jsonb_build_object('action', case when i % 5 = 0 then 'login' else 'user_signedup' end,
          'actor_name', 'User ' || i,
          'actor_username', 'user' || i || '@example.test',
          'actor_id', '00000000-0000-4000-8000-' || lpad(i::text, 12, '0')),
        now() - (i || ' seconds')::interval, '203.0.113.10'
      from generate_series(1, 105) i`);
    psqlAuth(`insert into auth.audit_log_entries (id, payload, created_at, ip_address) values
      (gen_random_uuid(),
       '{"action":"zz_hostile <img src=x onerror=window.__auditXss=1>","actor_name":"<script>window.__auditXss=2</script>","actor_username":"zz_audit_search_marker@example.test","actor_id":"zz-actor","traits":{"note":"<svg onload=window.__auditXss=3>"}}',
       now() + interval '1 second', '198.51.100.7')`);
    await p.getByRole('button', { name: 'Refresh' }).click();
    await p.waitForSelector('.audit-table tbody tr');
    check('newest 100 entries on page 1 and two pages total',
      await p.locator('.audit-table tbody tr').count() === 100 &&
      (await p.locator('.db-foot').innerText()).includes('Total: 106 entries') &&
      (await p.locator('.db-foot').innerText()).includes('Page 1 of 2'), await p.locator('.db-foot').innerText());
    const firstRowText = await p.locator('.audit-table tbody tr').first().innerText();
    check('hostile audit action and actor stay text and newest is first',
      firstRowText.includes('zz_hostile <img src=x onerror=window.__auditXss=1>') &&
      firstRowText.includes('<script>window.__auditXss=2</script>'), firstRowText);
    check('no script or image runs from audit data',
      await p.locator('.audit-table img').count() === 0 && await p.locator('.audit-table script').count() === 0 &&
      await p.evaluate(() => window.__auditXss === undefined));

    const search = p.getByLabel('Search audit logs');
    await search.fill('zz_audit_search_marker');
    await p.waitForFunction(() => document.querySelectorAll('.audit-table tbody tr').length === 1);
    const searched = await p.locator('.audit-table tbody tr').first().innerText();
    check('search finds the entry by payload or actor', searched.includes('zz_audit_search_marker') && (await p.locator('.db-foot').innerText()).includes('Total: 1 entry'), searched);
    await search.fill('');
    await p.waitForFunction(() => document.querySelectorAll('.audit-table tbody tr').length === 100);

    await pick(p.getByRole('combobox', { name: 'Filter by action' }), 'login');
    await p.waitForFunction(() => document.querySelectorAll('.audit-table tbody tr').length === 21);
    const filtered = await p.locator('.audit-table tbody').innerText();
    check('action filter narrows entries', !filtered.includes('user_signedup') && filtered.includes('login') && (await p.locator('.db-foot').innerText()).includes('Total: 21 entries'), filtered.slice(0, 300));
    await pick(p.getByRole('combobox', { name: 'Filter by action' }), '');
    await p.waitForFunction(() => document.querySelectorAll('.audit-table tbody tr').length === 100);

    await p.getByRole('button', { name: 'Next' }).click();
    await p.waitForFunction(() => document.querySelectorAll('.audit-table tbody tr').length === 6);
    check('page 2 has the remaining entries', (await p.locator('.db-foot').innerText()).includes('Page 2 of 2'));
    await p.getByRole('button', { name: 'Previous' }).click();
    await p.waitForFunction(() => document.querySelectorAll('.audit-table tbody tr').length === 100);

    await p.locator('.audit-table tbody tr').first().click();
    const panel = p.locator('.side-panel');
    await panel.locator('.audit-payload').waitFor();
    const panelText = await panel.innerText();
    check('entry details show fields and payload as text',
      panelText.includes('Entry ID') && panelText.includes('Created at') && panelText.includes('Action') &&
      panelText.includes('Actor') && panelText.includes('Payload') && panelText.includes('zz_audit_search_marker') &&
      panelText.includes('<svg onload=window.__auditXss=3>'), panelText.slice(0, 900));
    check('entry details create no HTML or script', await panel.locator('img, script, svg').count() === 0 && await p.evaluate(() => window.__auditXss === undefined));
    await panel.locator('.panel-head button').click();
    await p.waitForFunction(() => !document.querySelector('.side-panel'));
  });

  if (alt) await step('second configuration shows different values', async () => {
    altCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
    await altCtx.addInitScript(() => { window.__copied = []; try { Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => window.__copied.push(String(t)) }, configurable: true }); } catch (_) {} });
    const q = await altCtx.newPage();
    q.setDefaultTimeout(9000);
    q.on('pageerror', (e) => errors.push(`alt: ${String(e)}`));
    q.on('console', (m) => { if (m.type() === 'error') errors.push(`alt: ${m.text()}`); });
    await login(q, alt.base);

    await go(q, alt.base, 'auth/providers', '.providers-page .provider-row');
    const altStates = {
      Google: await badgeOf(methodRow(q, 'Google')), GitHub: await badgeOf(methodRow(q, 'GitHub')),
      Ethereum: await badgeOf(methodRow(q, 'Web3 Wallet (Ethereum)')), Solana: await badgeOf(methodRow(q, 'Web3 Wallet (Solana)')),
      Phone: await badgeOf(methodRow(q, 'Phone')), Anonymous: await badgeOf(methodRow(q, 'Anonymous')),
      Manual: await badgeOf(methodRow(q, 'Manual linking')), SAML: await badgeOf(methodRow(q, 'SAML 2.0'))
    };
    check('alt providers: Google on, GitHub off, Ethereum on, Solana off, phone off',
      altStates.Google === 'Enabled' && altStates.GitHub === 'Disabled' &&
      altStates.Ethereum === 'Enabled' && altStates.Solana === 'Disabled' &&
      altStates.Phone === 'Disabled' && altStates.Anonymous === 'Disabled' &&
      altStates.Manual === 'Enabled' && altStates.SAML === 'Disabled', altStates);
    const google = await openMethod(q, 'Google');
    const googleText = await google.details.innerText();
    check('alt Google settings show its client ID and default redirect secret Set',
      googleText.includes('google-client-id-alt') && googleText.includes('http://localhost:8000/auth/v1/callback') && googleText.includes('Set'), googleText);
    noSecrets(await q.locator('#main').innerText(), 'alt Sign In / Providers page');

    await go(q, alt.base, 'auth/passkeys', '.auth-pages-page .config-card');
    const pk = await q.locator('#main').innerText();
    check('alt passkeys off and unset', pk.includes('Disabled') && pk.includes('Relying party ID') && pk.includes('Not set') && pk.includes('10') && pk.includes('300 seconds'), pk.slice(0, 700));

    await go(q, alt.base, 'auth/sessions', '.auth-pages-page .config-card');
    check('alt sessions lifetime 900 seconds', (await q.locator('#main').innerText()).includes('900 seconds'));

    await go(q, alt.base, 'auth/mfa', '.auth-pages-page .config-card');
    const mfa = await q.locator('#main').innerText();
    check('alt MFA phone and WebAuthn off', mfa.includes('GOTRUE_MFA_PHONE_ENROLL_ENABLED') && (await q.locator('.config-card[aria-label="Phone"]').innerText()).includes('Disabled') &&
      (await q.locator('.config-card[aria-label="WebAuthn"]').innerText()).includes('Disabled'), mfa.slice(0, 700));

    await go(q, alt.base, 'auth/attack-protection', '.auth-pages-page .config-card');
    const atk = await q.locator('#main').innerText();
    check('alt attack protection captcha off hcaptcha secret unset and fail open',
      atk.includes('CAPTCHA') && atk.includes('Disabled') && atk.includes('hcaptcha') && atk.includes('Not set') &&
      atk.includes('Allow the password (fail open)'), atk.slice(0, 800));

    await go(q, alt.base, 'auth/hooks', '.auth-pages-page .config-card');
    const hooks = await q.locator('#main').innerText();
    check('alt hooks show Before User Created enabled with sanitized address and Set secret',
      hooks.includes('Before User Created') && hooks.includes('Enabled') && hooks.includes('https://hooks.example.test/alt') &&
      !hooks.includes('sms-alt-secret-canary') && hooks.includes('Set') && hooks.includes('Not configured'), hooks.slice(0, 1000));
    check('alt hooks show Send SMS disabled', (await q.locator('.config-card[aria-label="Send SMS"]').innerText()).includes('Disabled'));
    noSecrets(hooks, 'alt Auth Hooks page');
    await go(q, alt.base, 'auth/audit-logs', '.audit-page .audit-card');
    check('audit page says the server does not write when the setting is off',
      (await q.locator('#main').innerText()).includes('Bloodbase does not write entries to auth.audit_log_entries today'));
    await altCtx.close();
    altCtx = null;
  });

  await step('layouts at 1280 and 1440 in light and dark', async () => {
    const pages = [
      ['auth/providers', '.providers-page .provider-row'],
      ['auth/passkeys', '.auth-pages-page .config-card'],
      ['auth/sessions', '.auth-pages-page .config-card'],
      ['auth/mfa', '.auth-pages-page .config-card'],
      ['auth/attack-protection', '.auth-pages-page .config-card'],
      ['auth/hooks', '.auth-pages-page .config-card'],
      ['auth/audit-logs', '.audit-page .audit-table tbody tr'],
      ['auth/url-configuration', '.auth-pages-page .config-card'],
      ['auth/rate-limits', '.auth-pages-page .config-card'],
      ['auth/templates', '.mt-editor'],
      ['auth/oauth-server', '.oauth-server-page .set-card']
    ];
    for (const theme of ['light', 'dark']) {
      for (const width of [1280, 1440]) {
        await p.setViewportSize({ width, height: 900 });
        await p.evaluate((t) => localStorage.setItem('bb-theme', t), theme);
        for (const [hash, selector] of pages) {
          await p.goto(`${main.base}/#/${hash}`);
          await p.reload();
          await p.waitForSelector(selector);
          await p.waitForFunction(() => !document.querySelector('.page .skeleton') && !document.querySelector('#main [aria-busy="true"]'));
          const over = await p.evaluate(() => Math.max(
            document.documentElement.scrollWidth - innerWidth,
            (document.querySelector('#main, main')?.scrollWidth ?? 0) - (document.querySelector('#main, main')?.clientWidth ?? 0)));
          check(`${hash} fits ${width} ${theme}`, over <= 1, `overflows by ${over}`);
        }
      }
    }
  });

  check('no console or page errors', errors.length === 0, errors.slice(0, 8).join(' | '));
  await p.close();
} catch (err) {
  check('the browser suite ran to its end', false, err.stack || err.message);
} finally {
  if (altCtx) try { await altCtx.close(); } catch (_) {}
  if (browser) await browser.close();
  await stopServers();
  try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
}
console.log(`auth pages (browser): ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
