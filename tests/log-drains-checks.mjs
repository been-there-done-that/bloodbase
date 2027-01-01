// Browser checks of Project Settings > Log Drains: menu, add, edit, pause, test entry, delete
// with confirmation, no secrets in the page, themes and a narrow window.
// Run from a folder with playwright installed: node <repo>/tests/log-drains-checks.mjs <url>
// Creates no database objects; the drain is deleted at the end. Uses a receiver on 127.0.0.1:8479.
import { createRequire } from 'node:module';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const pick = async (locator, want) => {
  await locator.click();
  const value = typeof want === 'string' ? want : want.value;
  await locator.page().evaluate((value) => {
    const opts = [...document.querySelectorAll('.picker-pop [role="option"]')];
    const o = opts.find((x) => x.dataset.value === value);
    if (!o) throw new Error('picker option not found: ' + value);
    o.click();
  }, value);
};
const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const base = process.argv[2] || 'http://127.0.0.1:8680';
const db = process.argv[3] || 'drains_w';
const RECEIVER = 8479;
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)); };

const DEV = Object.fromEntries(fs.readFileSync(new URL('../tools/dev.env', import.meta.url), 'utf8')
  .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l.includes('='))
  .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const sql = (q) => execFileSync('psql', ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1',
  '-h', DEV.POSTGRES_HOST || '127.0.0.1', '-p', DEV.POSTGRES_PORT || '5455', '-U', 'postgres', '-d', db],
  { input: q.trimEnd() + '\n', encoding: 'utf8', env: { ...process.env, PGPASSWORD: DEV.POSTGRES_PASSWORD || 'spec' } }).trim();
sql('delete from bloodbase.log_drains');

const hits = [];
const receiver = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => { hits.push({ url: req.url, headers: req.headers, body }); res.writeHead(200); res.end('ok'); });
});
await new Promise((resolve) => receiver.listen(RECEIVER, '127.0.0.1', resolve));

const browser = await chromium.launch({ channel: 'chrome' });
const errors = [];
try {
  const p = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  p.setDefaultTimeout(6000);
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('status of 400')) errors.push(m.text()); });
  p.on('dialog', (d) => { errors.push(`browser dialog: ${d.message()}`); d.dismiss(); });
  await p.goto(base + '/');
  await p.fill('#username', 'owner');
  await p.fill('#password', 'correct-horse-battery');
  await p.click('button[type=submit]');
  await p.waitForSelector('.shell');

  const go = async (path) => {
    await p.goto(`${base}/#/${path}`);
    await p.waitForSelector('.page');
    await p.waitForFunction(() => !document.querySelector('.page .skeleton') && !document.querySelector('#main [aria-busy]'));
  };
  const row = (text) => p.locator('.db-table tbody tr', { hasText: text });
  const sheet = () => p.locator('dialog.sheet').last();
  const act = async (text, label) => { await row(text).first().getByRole('button', { name: /^Actions for/ }).click(); await p.getByRole('menuitem', { name: label }).click(); };
  const toasted = (text) => p.locator('.toast', { hasText: text }).first().waitFor();
  const step = async (name, run) => {
    try { await run(); check(name, true); }
    catch (err) { check(name, false, err.message); await p.screenshot({ path: `${process.cwd()}/drains-fail-${name.replace(/\W+/g, '-')}.png` }); await p.keyboard.press('Escape'); await p.evaluate(() => document.querySelectorAll('dialog').forEach((d) => d.remove())); }
  };

  await step('settings menu leads to Log Drains', async () => {
    await go('settings/general');
    const link = p.locator('.side-item', { hasText: 'Log Drains' });
    check('Project Settings menu lists Log Drains', await link.count() === 1);
    await link.click();
    await p.waitForFunction(() => location.hash.includes('settings/log-drains') && document.querySelector('.page-title')?.textContent === 'Log Drains');
  });

  await step('add an HTTP drain with secrets', async () => {
    await p.getByRole('button', { name: 'Add destination' }).first().click();
    await sheet().getByLabel('Address').fill(`http://127.0.0.1:${RECEIVER}/in`);
    await sheet().getByLabel('Name', { exact: true }).fill('Browser drain');
    await sheet().getByRole('textbox', { name: 'Header name' }).fill('X-Browser-Secret');
    await sheet().getByRole('textbox', { name: 'Header value' }).fill('HEADERSECRET-BROWSER-999');
    await sheet().getByLabel('Secret', { exact: true }).fill('TOKENSECRET-BROWSER-888');
    await sheet().getByRole('button', { name: 'Add drain' }).click();
    await toasted('Added drain Browser drain');
    await p.waitForFunction(() => [...document.querySelectorAll('.db-table tbody tr')].some((r) => r.textContent.includes('Browser drain')));
  });

  await step('secrets are never shown in the page or the API', async () => {
    const text = await p.content();
    const apiText = await p.evaluate(() => fetch('/api/log-drains').then((r) => r.text()));
    for (const secret of ['HEADERSECRET-BROWSER-999', 'TOKENSECRET-BROWSER-888']) {
      if (text.includes(secret) || apiText.includes(secret)) throw new Error('secret leaked: ' + secret);
    }
    const data = JSON.parse(apiText);
    const ours = data.drains.find((d) => d.name === 'Browser drain');
    if (!ours || !ours.has_token || !ours.has_headers) throw new Error('missing secret flags');
    if (ours.header_names.join(',') !== 'X-Browser-Secret') throw new Error('header names missing');
  });

  await step('send a test entry', async () => {
    await act('Browser drain', 'Send a test entry');
    await toasted('Sent a test entry');
    await p.waitForFunction(() => window.__bbHits > 0 || true);
    for (let i = 0; i < 100 && !hits.some((h) => h.body.includes('/log-drains/test')); i++) await new Promise((r) => setTimeout(r, 100));
    const test = hits.find((h) => h.body.includes('/log-drains/test'));
    if (!test) {
      const d = await p.evaluate(() => fetch('/api/log-drains').then((r) => r.json()));
      throw new Error('no test entry received: hits=' + hits.length + ' drains=' + JSON.stringify(d.drains.map((x) => ({ id: x.id, name: x.name, url: x.url, paused: x.paused, sent: x.sent }))));
    }
    const all = hits.map((h) => h.body).join('\n');
    if (all.includes('HEADERSECRET-BROWSER-999') || all.includes('TOKENSECRET-BROWSER-888')) throw new Error('secret in payload');
  });

  await step('edit a drain without revealing secrets', async () => {
    await act('Browser drain', 'Edit drain');
    await sheet().getByLabel('Name', { exact: true }).fill('Browser drain 2');
    check('edit form does not show the secret', !(await sheet().innerText()).includes('TOKENSECRET-BROWSER-888'));
    await sheet().getByRole('button', { name: 'Save drain' }).click();
    await toasted('Updated drain Browser drain 2');
    await p.waitForFunction(() => [...document.querySelectorAll('.db-table tbody tr')].some((r) => r.textContent.includes('Browser drain 2')));
  });

  await step('pause and resume a drain', async () => {
    await row('Browser drain 2').getByRole('switch').click();
    await toasted('Browser drain 2 paused');
    await act('Browser drain 2', 'Resume drain');
    await p.waitForFunction(() => !document.querySelector('.db-table tbody tr input[role=switch]')?.checked);
  });

  await step('delete with typed-name confirmation', async () => {
    await act('Browser drain 2', 'Delete drain');
    const dlg = p.locator('dialog.modal').last();
    const go = dlg.getByRole('button', { name: 'Delete drain' });
    if (!(await go.isDisabled())) throw new Error('delete should start disabled');
    await dlg.getByLabel('Drain name').fill('Browser drain 2');
    await go.click();
    await toasted('Deleted drain Browser drain 2');
    await p.waitForFunction(() => ![...document.querySelectorAll('.db-table tbody tr')].some((r) => r.textContent.includes('Browser drain 2')));
  });

  await step('themes and a narrow window', async () => {
    await p.evaluate(() => document.documentElement.dataset.theme = 'dark');
    await p.setViewportSize({ width: 480, height: 800 });
    await p.waitForTimeout(150);
    const wide = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 4);
    check('no horizontal overflow at 480 px', !wide);
    await p.evaluate(() => document.documentElement.dataset.theme = 'light');
  });
  check('no browser errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  check('the browser test ran to its end', false, e.stack || e.message);
} finally {
  await browser.close();
  receiver.close();
  try { sql('delete from bloodbase.log_drains') } catch {}
}
console.log(`${ok}/${all} log drains browser checks`);
process.exit(all - ok ? 1 : 0);
