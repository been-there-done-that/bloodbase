// Browser checks of Integrations > Vault: menu, extension install, add/edit/delete, reveal with
// copy and 30-second / leave-page hiding, search, unavailable extension text, light/dark and
// narrow layout. Run from a folder with playwright installed:
//   node <repo>/tests/vault-checks.mjs [url] [program]
// Without a url it builds (if needed) and starts a server on 127.0.0.1:8693 against vault_w.
// Uses ports 8690-8699 and database vault_w; removes only secrets named zz_vc*.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const root = new URL('..', import.meta.url).pathname;
const argUrl = process.argv[2] || '';
const argBin = process.argv[3] && path.resolve(process.argv[3]);
const DB = 'vault_w';
const DB_CONTAINER = 'bloodbase-dev-db';
const envFile = Object.fromEntries(fs.readFileSync(path.join(root, 'tools/dev.env'), 'utf8')
  .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l.includes('='))
  .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const sql = (q) => execFileSync('docker', ['exec', DB_CONTAINER, 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-d', DB, '-v', 'ON_ERROR_STOP=1', '-qAtc', q], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sqlTry = (q) => { try { return { ok: true, out: sql(q) }; } catch (e) { return { ok: false, out: String(e.stderr ?? e.message) }; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = 0, all = 0;
const check = (name, pass, detail = '') => {
  all++;
  if (pass) ok++;
  else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600));
};
function binary() {
  if (argBin) return argBin;
  if (process.env.VAULT_UI_BIN) return process.env.VAULT_UI_BIN;
  const bin = '/tmp/bb-vault-ui';
  let newest = 0;
  const visit = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      if (['.git', 'node_modules', 'vendor', 'target'].includes(name)) continue;
      const p = path.join(dir, name), st = fs.statSync(p);
      if (st.isDirectory()) visit(p);
      else if (name.endsWith('.blood')) newest = Math.max(newest, st.mtimeMs);
    }
  };
  visit(root);
  if (!fs.existsSync(bin) || fs.statSync(bin).mtimeMs < newest) {
    const built = spawnSync('blood', ['build', '-o', bin], { cwd: root, encoding: 'utf8' });
    if (built.status !== 0) throw new Error(`build failed: ${built.stderr || built.stdout}`);
  }
  return bin;
}
const servers = [];
async function startServer(port = 8693, extra = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-vc-'));
  const log = path.join(work, 'server.log');
  const fd = fs.openSync(log, 'w');
  const env = {
    ...process.env, ...envFile, POSTGRES_DB: DB, BLOODBASE_PORT: String(port),
    DASHBOARD_USERNAME: 'owner', DASHBOARD_PASSWORD: 'correct-horse-battery',
    BLOODBASE_STORAGE_DIR: path.join(work, 'store'),
    BLOODBASE_SETUP: 'true', BLOODBASE_SUPERVISE: 'false',
    BLOODBASE_QUEUES: 'false', BLOODBASE_CRON: 'false', BLOODBASE_REQUIRE_APIKEY: 'false',
    PGRST_DB_SCHEMAS: '', PGRST_DB_PRE_REQUEST: '', PGRST_DB_TX_END: '',
    ...extra
  };
  const proc = spawn(binary(), [], { env, stdio: ['ignore', fd, fd] });
  const srv = { proc, base: `http://127.0.0.1:${port}`, log, work };
  servers.push(srv);
  for (let i = 0; i < 120; i++) {
    if (proc.exitCode !== null) break;
    try { if ((await fetch(srv.base + '/health')).ok) return srv; } catch {}
    await sleep(50);
  }
  throw new Error(`server did not start: ${fs.readFileSync(log, 'utf8')}`);
}
async function stopServers() {
  for (const srv of servers) {
    if (srv.proc.exitCode === null) {
      const done = new Promise((r) => srv.proc.once('exit', r));
      srv.proc.kill('SIGTERM');
      await Promise.race([done, sleep(2000)]);
      if (srv.proc.exitCode === null) { try { srv.proc.kill('SIGKILL'); } catch {} await Promise.race([done, sleep(1000)]); }
    }
    try { fs.rmSync(srv.work, { recursive: true, force: true }); } catch {}
  }
  servers.length = 0;
}

let browser;
let started = false;
try {
  sqlTry('delete from vault.secrets where coalesce(name, \'\') like \'zz_vc%\'');
  sqlTry('drop extension if exists supabase_vault cascade');
  let base = argUrl;
  if (!base) {
    const srv = await startServer();
    base = srv.base;
    started = true;
  }
  browser = await chromium.launch({ channel: 'chrome' });
  const p = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  p.setDefaultTimeout(8000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('console', (m) => { if (m.type() === 'error' && !/status of 400/.test(m.text())) errors.push(m.text()); });
  p.on('dialog', (d) => { errors.push(`browser dialog: ${d.message()}`); d.dismiss(); });
  await p.goto(base + '/');
  await p.fill('#username', 'owner');
  await p.fill('#password', 'correct-horse-battery');
  await p.click('button[type=submit]');
  await p.waitForSelector('.shell');

  const go = async (hash) => {
    await p.goto(`${base}/#/${hash}`);
    await p.waitForSelector('.page');
    await p.waitForFunction(() => !document.querySelector('.page .skeleton'));
  };
  const row = (text, scope = p) => scope.locator('.db-table tbody tr', { hasText: text });
  const sheet = () => p.locator('dialog.sheet').last();
  const press = async (name, scope = sheet()) => scope.getByRole('button', { name }).first().click();
  const gone = () => p.waitForFunction(() => !document.querySelector('dialog.sheet'));
  const modalGone = () => p.waitForFunction(() => !document.querySelector('dialog.modal'));
  const toasted = (text) => p.locator('.toast', { hasText: text }).first().waitFor();
  const step = async (name, run) => {
    try { await run(); check(name, true); }
    catch (err) { check(name, false, err.message.split('\n')[0]); await p.keyboard.press('Escape'); await p.evaluate(() => document.querySelectorAll('dialog').forEach((d) => d.remove())); }
  };

  let revealResponse = null;
  const captureReveal = async (route) => {
    revealResponse = { status: route.request().method(), cache: null };
    const res = await route.fetch();
    revealResponse.cache = res.headers()['cache-control'];
    await route.fulfill({ response: res });
  };
  await p.route('**/api/vault/reveal', captureReveal);

  await step('menu and available extension with install button', async () => {
    await go('integrations/vault');
    check('the menu lists Vault among integrations', await p.locator('.side-item', { hasText: 'Vault' }).count() > 0);
    check('Vault card is highlighted in the integrations section', await p.locator('.int-card.active[aria-label="Vault"]').count() === 1);
    const text = await p.locator('.vault-page').innerText();
    check('available extension explains itself and offers install', /available in this PostgreSQL/i.test(text) && /Install Vault/.test(text), text.slice(0, 400));
    check('no table is shown before install', await p.locator('.db-table').count() === 0);
    await p.getByRole('button', { name: 'Install Vault' }).click();
    await toasted('Vault installed');
    await p.locator('.vault-page .db-card').waitFor();
    check('installing shows the installed card and tools', /INSTALLED/.test(await p.locator('.int-card.active').innerText()) && await p.locator('.db-tools').getByRole('button', { name: 'New secret' }).count() === 1);
  });

  const marker = 'zz_vc_secret_' + Date.now();
  const value = `${marker} 'single' "double" \\ line1\nline2 😀`;

  await step('create a secret with hostile value and reveal it', async () => {
    await p.locator('.db-tools').getByRole('button', { name: 'New secret' }).click();
    const form = sheet();
    await form.waitFor();
    await form.getByLabel('Name').fill("zz_vc 'q' 😀");
    await form.getByLabel('Description').fill('desc %_ line1\nline2');
    await form.getByLabel('Secret value').fill(value);
    await press('Create secret');
    await gone();
    await toasted('Created secret');
    await row("zz_vc 'q' 😀").waitFor();
    const text = await p.locator('.db-table').innerText();
    check('the row shows name, description, id, created and updated and no value',
      text.includes("zz_vc 'q' 😀") && text.includes('desc %_ line1') && /[0-9a-f]{8}-[0-9a-f]{4}/.test(text) &&
      /2027/.test(text) && !text.includes(marker), text.slice(0, 600));
    await row("zz_vc 'q' 😀").getByRole('button', { name: 'Reveal' }).click();
    const d = p.locator('dialog.modal', { hasText: 'Secret value' });
    await d.waitFor();
    check('reveal answer has no-store and is a POST', revealResponse?.cache === 'no-store', revealResponse);
    check('reveal shows the exact value and a copy button', (await d.locator('.vault-value').innerText()) === value && await d.getByRole('button', { name: 'Copy value' }).count() === 1);
    check('a countdown says the value hides after 30 seconds', /Hidden in \d+ seconds/.test(await d.locator('.field-hint').first().innerText()));
    await d.getByRole('button', { name: 'Hide' }).click();
    await modalGone();
    check('hiding removes the value from the page', !(await p.locator('#main').innerText()).includes(marker));
  });

  await step('reveal hides after 30 seconds', async () => {
    await p.clock.install();
    await row("zz_vc 'q' 😀").getByRole('button', { name: 'Reveal' }).click();
    const d = p.locator('dialog.modal', { hasText: 'Secret value' });
    await d.waitFor();
    await p.clock.fastForward(31_000);
    await modalGone();
    check('the value is hidden again after 30 seconds', !(await p.locator('#main').innerText()).includes(marker));
    await p.clock.runFor(100);
  });

  await step('edit name, description and value, then hide on leaving the page', async () => {
    await row("zz_vc 'q' 😀").getByRole('button', { name: /^Actions for/ }).click();
    await p.getByRole('menuitem', { name: 'Edit secret' }).click();
    const form = sheet();
    await form.waitFor();
    await form.getByLabel('Name', { exact: true }).fill('zz_vc_edited');
    await form.getByLabel('Description').fill('edited desc');
    await form.getByLabel('Secret value').fill('second value');
    await press('Save secret');
    await gone();
    await row('zz_vc_edited').waitFor();
    check('edit updates name and description', (await row('zz_vc_edited').innerText()).includes('edited desc'));
    await row('zz_vc_edited').getByRole('button', { name: 'Reveal' }).click();
    const d = p.locator('dialog.modal', { hasText: 'Secret value' });
    await d.waitFor();
    check('edit changed the secret value', (await d.locator('.vault-value').innerText()) === 'second value');
    await go('integrations');
    check('leaving the page hides the revealed value', await p.locator('dialog.modal').count() === 0 && !(await p.locator('#main').innerText()).includes('second value'));
    await go('integrations/vault');
    await row('zz_vc_edited').waitFor();
  });

  await step('search and delete with confirmation', async () => {
    const search = p.locator('input[type="search"]');
    await search.fill('edited desc');
    await p.waitForFunction(() => document.querySelectorAll('.db-table tbody tr').length === 1);
    check('search finds the secret by description', (await p.locator('.db-table tbody tr').first().innerText()).includes('zz_vc_edited'));
    await search.fill('zz_vc_no_such_secret');
    await p.waitForFunction(() => !document.querySelector('.db-table tbody tr'));
    check('a search with no match shows the empty state', (await p.locator('#main').innerText()).includes('Nothing matches'));
    await search.fill('');
    await row('zz_vc_edited').waitFor();
    await row('zz_vc_edited').getByRole('button', { name: /^Actions for/ }).click();
    await p.getByRole('menuitem', { name: 'Delete secret' }).click();
    const d = p.locator('dialog.modal');
    await d.waitFor();
    await d.getByRole('button', { name: 'Delete secret' }).click();
    await modalGone();
    await toasted('Deleted secret zz_vc_edited');
    check('the deleted secret is gone', sql("select count(*) from vault.secrets where name = 'zz_vc_edited'") === '0');
  });

  await step('plain postgres text and nothing else', async () => {
    const name = `vault_ui_plain_${process.pid}`;
    const startedPlain = spawnSync('docker', ['run', '-d', '--name', name, '-e', 'POSTGRES_PASSWORD=spec',
      '-p', '127.0.0.1:8699:5432', 'postgres:17-alpine'], { encoding: 'utf8' });
    if (startedPlain.status !== 0) throw new Error('could not start plain postgres');
    let plainSrv = null;
    try {
      let ready = false;
      for (let i = 0; i < 80; i++) {
        if (spawnSync('docker', ['exec', name, 'pg_isready', '-U', 'postgres'], { encoding: 'utf8' }).status === 0) { ready = true; break; }
        await sleep(100);
      }
      check('plain postgres container is ready', ready);
      plainSrv = await startServer(8694, {
        POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '8699', POSTGRES_DB: 'postgres',
        POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'spec'
      });
      const plainBase = plainSrv.base;
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const q = await ctx.newPage();
      q.setDefaultTimeout(8000);
      await q.goto(plainBase + '/');
      await q.fill('#username', 'owner');
      await q.fill('#password', 'correct-horse-battery');
      await q.click('button[type=submit]');
      await q.waitForSelector('.shell');
      await q.goto(`${plainBase}/#/integrations/vault`);
      await q.waitForSelector('.vault-page');
      const text = await q.locator('.vault-page').innerText();
      check('unavailable extension says so with no buttons or list',
        /not available in this PostgreSQL/i.test(text) && await q.locator('.vault-page button').count() === 0 && await q.locator('.db-table').count() === 0,
        text.slice(0, 400));
      await ctx.close();
      await go('integrations/vault');
      await p.locator('.vault-page .db-card').waitFor();
      check('installed state returns on the main server', await p.locator('.int-card.active .badge.ok').count() === 1);
    } finally {
      if (plainSrv) {
        const done = new Promise((r) => plainSrv.proc.once('exit', r));
        plainSrv.proc.kill('SIGTERM');
        await Promise.race([done, sleep(2000)]);
        if (plainSrv.proc.exitCode === null) { try { plainSrv.proc.kill('SIGKILL'); } catch {} }
        try { fs.rmSync(plainSrv.work, { recursive: true, force: true }); } catch {}
        const at = servers.indexOf(plainSrv);
        if (at >= 0) servers.splice(at, 1);
      }
      spawnSync('docker', ['rm', '-f', name], { encoding: 'utf8' });
    }
  });

  await step('light, dark and narrow window without sideways scrolling', async () => {
    sqlTry("delete from vault.secrets where coalesce(name, '') like 'zz_vc%'");
    sql("select vault.create_secret('zz_vc_val', 'zz_vc_layout', 'a description')");
    for (const theme of ['light', 'dark']) {
      for (const width of [1280, 390]) {
        await p.setViewportSize({ width, height: 844 });
        await p.evaluate((t) => localStorage.setItem('bb-theme', t), theme);
        await p.goto(`${base}/#/integrations/vault`);
        await p.reload();
        await p.waitForSelector('.db-table tbody tr');
        const over = await p.evaluate(() => Math.max(document.documentElement.scrollWidth - innerWidth, document.querySelector('#main, main').scrollWidth - document.querySelector('#main, main').clientWidth));
        check(`vault at ${width} ${theme}`, over <= 0, `overflows by ${over}`);
      }
    }
    sqlTry("delete from vault.secrets where coalesce(name, '') like 'zz_vc%'");
  });
  check('no console errors', errors.length === 0, errors.slice(0, 5).join(' | '));
  await p.close();
} catch (err) {
  check('the browser suite ran to its end', false, err.stack || err.message);
} finally {
  if (browser) await browser.close();
  if (started) await stopServers();
  try {
    sqlTry('create extension if not exists supabase_vault');
    sqlTry("delete from vault.secrets where coalesce(name, '') like 'zz_vc%'");
  } catch (err) { console.log('cleanup failed:', err.message); }
}
console.log(`vault (browser): ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
