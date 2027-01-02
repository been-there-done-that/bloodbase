// Browser checks of Authentication > OAuth Apps and OAuth Server: menu, empty state, create
// (confidential and public), secret dialog with copy and shown-once wording, edit, type
// transition, regenerate and delete confirmations, search/filter, hostile names/addresses as
// text, server page warnings/copy, disabled server page, light/dark and narrow layout.
// Run from a folder with playwright installed:
//   node <repo>/tests/oauth-apps-checks.mjs <program>
// Creates database oauthui_w fresh (dropped first) and uses ports 8713-8719.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const root = new URL('..', import.meta.url).pathname;
const args = process.argv.slice(2);
const externalUrl = args.find((a) => /^https?:\/\//.test(a)) || '';
const bin = args.filter((a) => !/^https?:\/\//.test(a)).map((a) => path.resolve(a))[0] || '';
if (!bin || !fs.existsSync(bin)) {
  console.log('usage: node tests/oauth-apps-checks.mjs <program>');
  process.exit(2);
}
const DB = 'oauthui_w';
const DB_CONTAINER = 'bloodbase-dev-db';
const envFile = Object.fromEntries(fs.readFileSync(path.join(root, 'tools/dev.env'), 'utf8')
  .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l.includes('='))
  .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = 0, all = 0;
const check = (name, pass, detail = '') => {
  all++;
  if (pass) ok++;
  else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 700) : JSON.stringify(detail).slice(0, 700));
};
const psql = (q, db = DB) => {
  const r = spawnSync('docker', ['exec', DB_CONTAINER, 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAtc', q],
    { encoding: 'utf8', maxBuffer: 16 << 20 });
  if (r.status !== 0) throw new Error(`psql failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const psqlAuth = (q) => {
  const r = spawnSync('docker', ['exec', DB_CONTAINER, 'psql', '-U', 'supabase_auth_admin', '-h', '127.0.0.1', '-d', DB, '-v', 'ON_ERROR_STOP=1', '-qAtc', q],
    { encoding: 'utf8', maxBuffer: 16 << 20 });
  if (r.status !== 0) throw new Error(`psql auth failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
function genEC(kid) {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, kid, alg: 'ES256', use: 'sig', key_ops: ['sign', 'verify'] };
}
const servers = [];
const work = fs.mkdtempSync(path.join(os.tmpdir(), `bb-oauthui-${process.pid}-`));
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
try {
  let mainBase, offBase;
  if (externalUrl) {
    mainBase = externalUrl;
  } else {
    psql(`drop database if exists ${DB} with (force)`, 'postgres');
    psql(`create database ${DB}`, 'postgres');
    const main = await startServer(8713, {
      GOTRUE_OAUTH_SERVER_ENABLED: 'true',
      GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION: 'true',
      GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH: '/oauth/consent',
      GOTRUE_JWT_KEYS: JSON.stringify([genEC('ui-es')]),
      SITE_URL: 'http://localhost:3000'
    });
    mainBase = main.base;
    const off = await startServer(8714, {
      BLOODBASE_SETUP: 'false',
      GOTRUE_OAUTH_SERVER_ENABLED: 'false'
    });
    offBase = off.base;
  }
  browser = await chromium.launch({ channel: 'chrome' });
  ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  await ctx.addInitScript(() => {
    window.__oauthXss = undefined;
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
  const go = async (page, hash, selector) => {
    await page.goto(`${mainBase}/#/${hash}`);
    await page.waitForSelector('.page');
    if (selector) await page.waitForSelector(selector);
    await page.waitForFunction(() => !document.querySelector('.page .skeleton') && !document.querySelector('#main [aria-busy="true"]'));
  };
  const sheet = () => p.locator('dialog.sheet').last();
  const modal = () => p.locator('dialog.modal').last();
  const confirm = () => p.locator('dialog.modal.confirm').last();
  const row = (text) => p.locator('.oauth-table tbody tr', { hasText: text });
  const toastSays = (text) => p.locator('.toast-msg', { hasText: text }).first().waitFor();
  const waitRows = (n) => p.waitForFunction((count) => document.querySelectorAll('.oauth-table tbody tr').length === count, n);
  const step = async (name, run) => {
    try { await run(); } catch (err) {
      check(name, false, err.message.split('\n').slice(0, 4).join(' | '));
      await p.keyboard.press('Escape');
      await p.evaluate(() => document.querySelectorAll('dialog').forEach((d) => { try { d.close(); } catch (_) {} d.remove(); }));
    }
  };
  const closeModal = async () => {
    const d = modal();
    if (await d.count()) { await d.getByRole('button', { name: 'Close', exact: true }).click(); await p.waitForFunction(() => !document.querySelector('dialog.modal')); }
  };

  let createCapture = null;
  await p.route('**/api/oauth-apps/create', async (route) => {
    const res = await route.fetch();
    createCapture = { method: route.request().method(), status: res.status(), cache: res.headers()['cache-control'] || '' };
    await route.fulfill({ response: res });
  });
  let regenCapture = null;

  await login(p, mainBase);
  await go(p, 'auth/oauth-apps', '.oauth-page');
  check('Authentication Manage menu has OAuth Apps and OAuth Server',
    await p.locator('.side-item', { hasText: 'OAuth Apps' }).count() > 0 && await p.locator('.side-item', { hasText: 'OAuth Server' }).count() > 0);

  let confSecret = '';
  await step('empty state and create confidential app', async () => {
    await p.waitForSelector('.oauth-page .empty');
    const emptyText = await p.locator('.oauth-page .empty').innerText();
    check('empty state explains OAuth apps and has the add button',
      /No OAuth apps yet/i.test(emptyText) && await p.locator('.oauth-page .empty').getByRole('button', { name: 'Add a new client' }).count() === 1, emptyText);
    await p.locator('.oauth-page .empty').getByRole('button', { name: 'Add a new client' }).click();
    const form = sheet();
    await form.waitFor();
    check('create sheet has the documented fields',
      await form.getByLabel('Client name').count() === 1 && await form.getByLabel('Redirect URIs').count() === 1 &&
      await form.getByRole('combobox', { name: 'Client type' }).count() === 1 &&
      (await form.innerText()).includes('Public') && (await form.innerText()).includes('Confidential'), await form.innerText());
    await form.getByLabel('Client name').fill('zz_oc_conf');
    await form.getByLabel('Redirect URIs').fill('https://app.example/cb\nhttp://localhost:3000/cb');
    await form.getByRole('button', { name: 'Create' }).click();
    const d = modal();
    await d.waitFor();
    check('create answer is POST with no-store', createCapture?.method === 'POST' && createCapture.status === 200 && createCapture.cache === 'no-store', createCapture);
    const hidden = await d.locator('.oauth-secret').allInnerTexts();
    confSecret = hidden[hidden.length - 1] || '';
    check('created dialog shows client ID and one-time secret', hidden.length === 2 && /^[0-9a-f-]{36}$/.test(hidden[0]) && /^[A-Za-z0-9_-]{43}$/.test(confSecret), hidden);
    const dText = await d.innerText();
    check('created dialog says the secret is shown once and has copy buttons',
      /shown only once/i.test(dText) && /shown once/i.test(dText) &&
      await d.getByRole('button', { name: 'Copy Client ID' }).count() === 1 &&
      await d.getByRole('button', { name: 'Copy Client Secret' }).count() === 1, dText.slice(0, 400));
    await d.getByRole('button', { name: 'Copy Client Secret' }).click();
    await toastSays('Client secret copied');
    check('copy button copies the secret', await p.evaluate(() => window.__copied.at(-1)) === confSecret);
    await closeModal();
    await row('zz_oc_conf').waitFor();
    check('secret is not in the list or browser storage after closing',
      !(await p.locator('#main').innerText()).includes(confSecret) &&
      await p.evaluate((s) => !JSON.stringify(localStorage).includes(s) && !JSON.stringify(sessionStorage).includes(s), confSecret));
  });

  await step('create public app', async () => {
    await p.getByRole('button', { name: 'Add a new client' }).first().click();
    const form = sheet();
    await form.waitFor();
    await form.getByLabel('Client name').fill('zz_oc_pub');
    await form.getByLabel('Redirect URIs').fill('https://public.example/cb');
    await pick(form.getByRole('combobox', { name: 'Client type' }), 'public');
    await form.getByRole('button', { name: 'Create' }).click();
    const d = modal();
    await d.waitFor();
    const text = await d.innerText();
    check('public client dialog has no client secret',
      /does not have a client secret/i.test(text) && await d.getByText('Client Secret', { exact: true }).count() === 0, text.slice(0, 400));
    await closeModal();
    await row('zz_oc_pub').waitFor();
    const r = await row('zz_oc_pub').innerText();
    check('public row shows type and no regenerate secret button',
      r.includes('Public') && r.includes('Dashboard / API') && await row('zz_oc_pub').getByRole('button', { name: /Regenerate secret/ }).count() === 0, r);
  });

  const hostileId = crypto.randomUUID();
  await step('hostile names and addresses stay text', async () => {
    psqlAuth(`insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name, client_uri, logo_uri, client_type, token_endpoint_auth_method)
      values ('${hostileId}', 'dynamic', '["https://hostile.example/cb"]', '["authorization_code","refresh_token"]',
        'zz_oc_hostile <img src=x onerror=window.__oauthXss=1>', 'javascript:alert(1)', 'javascript:alert(2)', 'public', 'none')`);
    await p.reload();
    await p.waitForSelector('.oauth-table');
    const hr = row('zz_oc_hostile');
    await hr.waitFor();
    const text = await hr.innerText();
    check('hostile name, client URI and logo URI are shown as text',
      text.includes('<img src=x onerror=window.__oauthXss=1>') && text.includes('Client URI: javascript:alert(1)') &&
      text.includes('Logo URI: javascript:alert(2)'), text);
    check('no HTML element or javascript link is created from client data',
      await p.evaluate(() => window.__oauthXss === undefined) &&
      await p.locator('.oauth-table img').count() === 0 &&
      await p.locator('.oauth-table a').count() === 0, await p.locator('.oauth-table').innerText());
    check('dynamic registration label is shown', text.includes('Dynamic'), text);
    await hr.getByRole('button', { name: /^Edit/ }).click();
    const form = sheet();
    await form.waitFor();
    const formText = await form.innerText();
    check('edit sheet shows client and logo addresses as text',
      formText.includes('Client URI') && formText.includes('javascript:alert(1)') && formText.includes('Logo URI') && formText.includes('javascript:alert(2)') &&
      await form.locator('a').count() === 0 && await form.locator('img').count() === 0, formText.slice(0, 400));
    await form.getByRole('button', { name: 'Cancel' }).click();
    await p.waitForFunction(() => !document.querySelector('dialog.sheet'));
  });

  await step('search and filters', async () => {
    const search = p.getByLabel('Search OAuth apps');
    await search.fill('zz_oc_conf');
    await waitRows(1);
    check('search matches name', (await p.locator('.oauth-table').innerText()).includes('zz_oc_conf'));
    await search.fill('no-such-oauth-app');
    await p.waitForSelector('.empty');
    check('no match shows empty state', (await p.locator('.oauth-page').innerText()).includes('No apps match'));
    await p.getByRole('button', { name: 'Clear filters' }).click();
    await p.waitForFunction(() => document.querySelectorAll('.oauth-table tbody tr').length >= 3);
    await search.fill('');
    await pick(p.getByRole('combobox', { name: 'Filter by type' }), 'public');
    await p.waitForFunction(() => document.querySelectorAll('.oauth-table tbody tr').length === 2);
    const pubText = await p.locator('.oauth-table').innerText();
    check('type filter shows only public apps', pubText.includes('zz_oc_pub') && pubText.includes('zz_oc_hostile') && !pubText.includes('zz_oc_conf'), pubText);
    await pick(p.getByRole('combobox', { name: 'Filter by registration' }), 'dynamic');
    await waitRows(1);
    check('registration filter narrows to dynamic apps', (await p.locator('.oauth-table').innerText()).includes('zz_oc_hostile'));
    await pick(p.getByRole('combobox', { name: 'Filter by type' }), '');
    await pick(p.getByRole('combobox', { name: 'Filter by registration' }), '');
    await p.waitForFunction(() => document.querySelectorAll('.oauth-table tbody tr').length >= 3);
  });

  await step('the list fits a window 1280 wide', async () => {
    const m = await p.evaluate(() => {
      const table = document.querySelector('.oauth-table'); const room = table.closest('.db-card').getBoundingClientRect();
      const cut = [...table.querySelectorAll('button')].filter((b) => { const r = b.getBoundingClientRect(); return r.right > room.right + 1; }).length;
      const tall = Math.max(...[...table.querySelectorAll('.oauth-name')].map((n) => (n.textContent.length <= 24 ? n.getBoundingClientRect().height : 0)));
      return { cut, tall };
    });
    check('no button is cut off and short names stay on one line', m.cut === 0 && m.tall > 0 && m.tall < 30, JSON.stringify(m));
  });

  await step('edit name, redirect URIs and type', async () => {
    await row('zz_oc_conf').getByRole('button', { name: /^Edit/ }).click();
    const form = sheet();
    await form.waitFor();
    check('edit form is prefilled',
      await form.getByLabel('Client name').inputValue() === 'zz_oc_conf' &&
      (await form.getByLabel('Redirect URIs').inputValue()).includes('https://app.example/cb') &&
      await form.getByRole('combobox', { name: 'Client type' }).innerText() === 'Confidential');
    await form.getByLabel('Client name').fill('zz_oc_edited');
    await form.getByLabel('Redirect URIs').fill('https://app.example/new');
    await form.getByRole('button', { name: 'Save' }).click();
    await p.waitForFunction(() => !document.querySelector('dialog.sheet'));
    await row('zz_oc_edited').waitFor();
    check('edited name replaces row and old name is gone', await row('zz_oc_conf').count() === 0 &&
      (await row('zz_oc_edited').innerText()).includes('Confidential'));

    await row('zz_oc_edited').getByRole('button', { name: /^Edit/ }).click();
    const form2 = sheet();
    await form2.waitFor();
    await pick(form2.getByRole('combobox', { name: 'Client type' }), 'public');
    await form2.getByRole('button', { name: 'Save' }).click();
    await toastSays('client secret was removed');
    await p.waitForFunction(() => !document.querySelector('dialog.sheet'));
    const pubRow = await row('zz_oc_edited').innerText();
    check('changing to public shows Public and no regenerate button',
      pubRow.includes('Public') && await row('zz_oc_edited').getByRole('button', { name: /Regenerate secret/ }).count() === 0, pubRow);

    await row('zz_oc_edited').getByRole('button', { name: /^Edit/ }).click();
    const form3 = sheet();
    await form3.waitFor();
    await pick(form3.getByRole('combobox', { name: 'Client type' }), 'confidential');
    await form3.getByRole('button', { name: 'Save' }).click();
    await toastSays('Regenerate a client secret');
    await p.waitForFunction(() => !document.querySelector('dialog.sheet'));
    check('changing back to confidential offers regenerate and flags no secret',
      (await row('zz_oc_edited').innerText()).includes('Confidential') &&
      await row('zz_oc_edited').getByRole('button', { name: /Regenerate secret/ }).count() === 1 &&
      await row('zz_oc_edited').locator('.badge', { hasText: 'No secret' }).count() === 1);
  });

  await step('regenerate asks for confirmation and shows secret once', async () => {
    let calls = 0;
    await p.route('**/api/oauth-apps/regenerate', async (route) => {
      calls++;
      const res = await route.fetch();
      regenCapture = { method: route.request().method(), status: res.status(), cache: res.headers()['cache-control'] || '' };
      await route.fulfill({ response: res });
    });
    await row('zz_oc_edited').getByRole('button', { name: /Regenerate secret/ }).click();
    const c = confirm();
    await c.waitFor();
    const cText = await c.innerText();
    check('regenerate confirmation says the old secret stops working',
      /stops working/i.test(cText) && /shown only once/i.test(cText), cText);
    await c.getByRole('button', { name: 'Cancel' }).click();
    await p.waitForFunction(() => !document.querySelector('dialog.confirm'));
    check('cancelling regenerate sends no request', calls === 0, calls);
    await row('zz_oc_edited').getByRole('button', { name: /Regenerate secret/ }).click();
    const c2 = confirm();
    await c2.waitFor();
    await c2.getByRole('button', { name: 'Regenerate secret' }).click();
    const d = modal();
    await d.waitFor();
    const secret = (await d.locator('.oauth-secret').allInnerTexts()).at(-1) || '';
    check('regenerate answer is POST with no-store and a new secret',
      regenCapture?.method === 'POST' && regenCapture.status === 200 && regenCapture.cache === 'no-store' &&
      /^[A-Za-z0-9_-]{43}$/.test(secret), regenCapture);
    check('regenerated secret dialog says shown once and has copy button',
      /shown only once/i.test(await d.innerText()) && await d.getByRole('button', { name: 'Copy Client Secret' }).count() === 1);
    await d.getByRole('button', { name: 'Copy Client Secret' }).click();
    await toastSays('Client secret copied');
    check('regenerated secret is copied', await p.evaluate(() => window.__copied.at(-1)) === secret);
    await closeModal();
    check('regenerated secret is not left in the page', !(await p.locator('#main').innerText()).includes(secret));
    await p.unroute('**/api/oauth-apps/regenerate');
  });

  await step('delete asks for confirmation', async () => {
    let deleteCalls = 0;
    await p.route('**/api/oauth-apps/delete', async (route) => {
      deleteCalls++;
      await route.continue();
    });
    await row('zz_oc_pub').getByRole('button', { name: /^Delete/ }).click();
    const c = confirm();
    await c.waitFor();
    const ct = await c.innerText();
    check('delete confirmation names sessions, grants and irreversibility',
      /sessions/i.test(ct) && /refresh tokens/i.test(ct) && /grants/i.test(ct) && /cannot be undone/i.test(ct), ct);
    await c.getByRole('button', { name: 'Cancel' }).click();
    await p.waitForFunction(() => !document.querySelector('dialog.confirm'));
    check('cancelling delete sends no request and keeps the row', deleteCalls === 0 && await row('zz_oc_pub').count() === 1);
    await row('zz_oc_pub').getByRole('button', { name: /^Delete/ }).click();
    const c2 = confirm();
    await c2.waitFor();
    await c2.getByRole('button', { name: 'Delete app' }).click();
    await toastSays('Deleted OAuth app');
    await p.waitForFunction(() => !document.querySelector('dialog.confirm'));
    await p.waitForFunction(() => !document.querySelector('.oauth-table') || !document.querySelector('.oauth-table').innerText.includes('zz_oc_pub'));
    check('deleted app leaves the list', await row('zz_oc_pub').count() === 0 && deleteCalls === 1, deleteCalls);
    await p.unroute('**/api/oauth-apps/delete');
  });

  await step('OAuth Server page shows state, addresses, copy and warnings', async () => {
    await go(p, 'auth/oauth-server', '.oauth-server-page .set-card');
    const text = await p.locator('.oauth-server-page').innerText();
    check('server page shows enabled states and authorization path',
      text.includes('OAuth 2.1 server') && text.includes('Enabled') && text.includes('Dynamic registration') &&
      text.includes('/oauth/consent') && text.includes('GOTRUE_OAUTH_SERVER_ENABLED') &&
      text.includes('GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION') && text.includes('GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH'), text.slice(0, 600));
    check('server page shows issuer and discovery addresses',
      text.includes('http://localhost:8000/auth/v1') &&
      text.includes('http://localhost:8000/auth/v1/.well-known/oauth-authorization-server') &&
      text.includes('http://localhost:8000/auth/v1/.well-known/openid-configuration') &&
      text.includes('http://localhost:8000/.well-known/oauth-authorization-server/auth/v1') &&
      text.includes('http://localhost:8000/auth/v1/.well-known/jwks.json'), text.slice(0, 800));
    check('server page explains the setting variables',
      text.includes('SUPABASE_PUBLIC_URL') && text.includes('GOTRUE_JWT_KEYS') && text.includes('SITE_URL'), text);
    check('default public URL warning names the opened address',
      /public url is the default/i.test(text) && text.includes('SUPABASE_PUBLIC_URL') && text.includes('127.0.0.1:8713'), text);
    check('no ES256 warning is absent when a signing key is configured', !/No ES256 signing key/i.test(text));
    const copyButtons = await p.locator('.oauth-server-page').getByRole('button', { name: /^Copy / }).count();
    check('issuer and discovery addresses have copy buttons', copyButtons >= 5, copyButtons);
    await p.locator('.oauth-server-page').getByRole('button', { name: 'Copy issuer' }).click();
    await toastSays('Issuer copied');
    check('issuer copy button copies the issuer', await p.evaluate(() => window.__copied.at(-1)) === 'http://localhost:8000/auth/v1');
  });

  if (offBase) await step('disabled server pages', async () => {
    const q = await ctx.newPage();
    q.setDefaultTimeout(9000);
    q.on('pageerror', (e) => errors.push(String(e)));
    await q.goto(offBase + '/#/auth/oauth-apps');
    await q.waitForSelector('.oauth-disabled');
    const text = await q.locator('.oauth-page').innerText();
    check('disabled apps page tells how to switch on and has no add button or table',
      text.includes('GOTRUE_OAUTH_SERVER_ENABLED=true') && /switched off/i.test(text) &&
      await q.locator('.oauth-page').getByRole('button', { name: 'Add a new client' }).count() === 0 &&
      await q.locator('.oauth-table').count() === 0, text.slice(0, 500));
    await q.goto(offBase + '/#/auth/oauth-server');
    await q.waitForSelector('.oauth-server-page .set-card');
    const serverText = await q.locator('.oauth-server-page').innerText();
    check('disabled server page shows Disabled and the missing ES256 warning',
      serverText.includes('Disabled') && /No ES256 signing key/i.test(serverText) && /ID tokens/i.test(serverText) &&
      /GOTRUE_OAUTH_SERVER_ENABLED=true/.test(serverText), serverText.slice(0, 700));
    await q.close();
  });

  await step('light, dark and narrow layouts without sideways scroll', async () => {
    for (const theme of ['light', 'dark']) {
      for (const width of [1280, 390]) {
        await p.setViewportSize({ width, height: 844 });
        await p.evaluate((t) => localStorage.setItem('bb-theme', t), theme);
        for (const [hash, selector] of [['auth/oauth-apps', '.oauth-page'], ['auth/oauth-server', '.oauth-server-page']]) {
          await p.goto(`${mainBase}/#/${hash}`);
          await p.reload();
          await p.waitForSelector(selector);
          if (hash === 'auth/oauth-apps') await p.waitForSelector('.oauth-table tbody tr');
          else await p.waitForSelector('.oauth-server-page .set-card');
          const over = await p.evaluate(() => Math.max(document.documentElement.scrollWidth - innerWidth,
            document.querySelector('#main, main').scrollWidth - document.querySelector('#main, main').clientWidth));
          check(`${hash} fits ${width} ${theme}`, over <= 1, `overflows by ${over}`);
        }
      }
    }
  });

  check('no console or page errors', errors.length === 0, errors.slice(0, 6).join(' | '));
  await p.close();
} catch (err) {
  check('the browser suite ran to its end', false, err.stack || err.message);
} finally {
  if (browser) await browser.close();
  await stopServers();
  try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
}
console.log(`oauth apps (browser): ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
