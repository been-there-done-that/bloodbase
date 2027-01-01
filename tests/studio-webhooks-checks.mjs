// Browser checks of Integrations > Database Webhooks: menu and triggers links, create, edit,
// switch, delete, recent calls, light and dark themes and a narrow window.
// Run from a folder with playwright installed: node <repo>/tests/studio-webhooks-checks.mjs <url> <db>
// Creates and removes only schema zz_whui and a receiver on 127.0.0.1:8478.
import { createRequire } from 'node:module';
import http from 'node:http';
import { execFileSync } from 'node:child_process';

const pick = async (locator, want) => {
  await locator.click();
  const value = typeof want === 'string' ? want : want.value;
  const label = typeof want === 'string' ? null : want.label;
  await locator.page().evaluate(({ value, label }) => {
    const opts = [...document.querySelectorAll('.picker-pop [role="option"]')];
    const o = opts.find((x) => label === null ? x.dataset.value === value : x.querySelector('.picker-option-text')?.textContent.trim() === label);
    if (!o) throw new Error('picker option not found: ' + (label ?? value));
    o.click();
  }, { value, label });
};
const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const base = process.argv[2] || 'http://127.0.0.1:8470';
const db = process.argv[3] || 'webhooks_ui';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-qAtc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
const S = 'zz_whui';
const RECEIVER = 8478;
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)); };
let savedName = '';
let foreignMade = false;
const clean = () => {
  sql(`drop schema if exists ${S} cascade;`);
  if (foreignMade) sql('drop function if exists supabase_functions.http_request() cascade');
  if (savedName) {
    sql(`do $$ begin if to_regprocedure('supabase_functions.${savedName}()') is not null and to_regprocedure('supabase_functions.http_request()') is null then alter function supabase_functions.${savedName}() rename to http_request; end if; end $$;`);
    savedName = '';
  }
  foreignMade = false;
};
clean();
sql(`create schema ${S} authorization postgres; set role postgres;
  create table ${S}.people (id int primary key, name text not null);`);

const hits = [];
const receiver = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => { hits.push({ url: req.url, method: req.method, headers: req.headers, body }); res.writeHead(200, { 'content-type': 'text/plain' }); res.end('<b>ok</b> answer'); });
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
  const act = async (text, label) => { await row(text).first().getByRole('button', { name: /^Actions for/ }).click(); await p.getByRole('menuitem', { name: label }).click(); };
  const sheet = () => p.locator('dialog.sheet').last();
  const press = async (name, scope = sheet()) => scope.getByRole('button', { name }).first().click();
  const gone = () => p.waitForFunction(() => !document.querySelector('dialog.sheet'));
  const toasted = (text) => p.locator('.toast', { hasText: text }).first().waitFor();
  const step = async (name, run) => {
    try { await run(); check(name, true); }
    catch (err) { check(name, false, err.message.split('\n')[0]); await p.screenshot({ path: `${process.cwd()}/wh-fail-${name.replace(/\W+/g, '-')}.png` }); await p.keyboard.press('Escape'); await p.evaluate(() => document.querySelectorAll('dialog').forEach((d) => d.remove())); }
  };

  await step('menu and Triggers link lead to Database Webhooks', async () => {
    await go('integrations');
    check('Integrations menu lists Database Webhooks', await p.locator('.side-item', { hasText: 'Database Webhooks' }).count() > 0);
    await go('database/triggers');
    const link = p.locator('a', { hasText: 'Database Webhooks' });
    check('Triggers page links to Database Webhooks', await link.count() === 1);
    await link.click();
    await p.waitForFunction(() => location.hash.includes('integrations/database_webhooks') && document.querySelector('.page-title')?.textContent === 'Database Webhooks');
    check('the page is titled Database Webhooks', (await p.locator('.page-title').innerText()) === 'Database Webhooks');
  });

  await step('create, list, edit and secret header values', async () => {
    await go('integrations/database_webhooks');
    await p.locator('.db-tools').getByRole('button', { name: 'New webhook' }).click();
    const form = sheet();
    await form.waitFor();
    await pick(form.getByLabel('Type of webhook'), { value: 'edge', label: 'Edge Function' });
    await pick(form.getByLabel('Edge Function'), 'hello');
    check('Edge Function fills the address', (await form.getByLabel('Address', { exact: true }).inputValue()).endsWith('/functions/v1/hello') && !(await form.getByLabel('Address', { exact: true }).isEditable()));
    check('Edge Function shows the Authorization header choice', await form.getByLabel('Authorization header').isVisible());
    await pick(form.getByLabel('Type of webhook'), { value: 'http', label: 'HTTP Request' });
    check('HTTP Request shows the Authorization choice only for Edge Functions', !(await form.getByLabel('Authorization header').isVisible()));
    await form.getByLabel('Name', { exact: true }).fill('zz_whui_hook');
    await pick(form.getByLabel('Table', { exact: true }), { label: `${S}.people` });
    await form.getByRole('checkbox', { name: 'Insert' }).check();
    await form.getByRole('checkbox', { name: 'Update' }).check();
    await form.getByLabel('Address', { exact: true }).fill(`http://127.0.0.1:${RECEIVER}/ui-hook`);
    await form.getByLabel('Header name').first().fill('X-Secret');
    await form.getByLabel('Header value').first().fill('top secret value');
    await form.getByLabel('Parameter name').first().fill('source');
    await form.getByLabel('Parameter value').first().fill('ui');
    await press(/^Create webhook/);
    await gone();
    await toasted('Created webhook zz_whui_hook');
    await row('zz_whui_hook').waitFor();
    const text = await row('zz_whui_hook').innerText();
    check('row shows name, table, events, method and address', text.includes('zz_whui_hook') && text.includes(`${S}.people`) && text.includes('INSERT') && text.includes('UPDATE') && text.includes('POST') && text.includes('ui-hook'), text);
    check('row shows header names and never the secret value', text.includes('Headers: X-Secret') && !text.includes('top secret value') && !(await p.locator('#main').innerText()).includes('top secret value'), text);
    await row('zz_whui_hook').locator('.db-link').first().click();
    const edit = sheet();
    await edit.waitFor();
    check('editing shows the secret header value', await edit.getByLabel('Header value').first().inputValue() === 'top secret value');
    check('editing shows the parameter value', await edit.getByLabel('Parameter value').first().inputValue() === 'ui');
    await edit.getByLabel('Name', { exact: true }).fill('zz_whui_edited');
    await pick(edit.getByLabel('Method'), 'GET');
    await press(/^Save webhook/);
    await gone();
    await toasted('Updated webhook zz_whui_edited');
    await row('zz_whui_edited').waitFor();
    check('edited row shows GET', (await row('zz_whui_edited').innerText()).includes('GET'));
  });

  await step('a real call arrives and appears under Recent calls as text', async () => {
    sql(`insert into ${S}.people values (1, 'first')`);
    const end = Date.now() + 5000;
    while (hits.length < 1 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    check('receiver got the GET call with its parameter', hits[0]?.method === 'GET' && hits[0]?.url === '/ui-hook?source=ui' && hits[0]?.body === '', hits[0]);
    await p.reload();
    await p.waitForSelector('.db-page');
    await p.waitForFunction(() => !document.querySelector('.db-page .skeleton') && !document.querySelector('#main [aria-busy]'));
    await p.waitForFunction(() => document.querySelector('.webhook-recent .webhook-calls'));
    const recent = p.locator('section[aria-label="Recent calls"]');
    await recent.locator('.webhook-calls .badge', { hasText: '200' }).first().waitFor();
    const recentText = await recent.innerText();
    check('recent calls states 6 hours and waiting calls', /Results are kept 6 hours\./.test(recentText) && /Waiting calls are \d+\./.test(recentText), recentText);
    check('answer is shown as text, not HTML', recentText.includes('<b>ok</b> answer') && await recent.locator('b').count() === 0, recentText);
  });

  await step('switch off and on, then delete by typed name', async () => {
    await row('zz_whui_edited').getByRole('switch', { name: 'Webhook zz_whui_edited enabled' }).click();
    await toasted('zz_whui_edited disabled');
    const before = hits.length;
    sql(`insert into ${S}.people values (2, 'off')`);
    await new Promise((r) => setTimeout(r, 700));
    check('off sends nothing', hits.length === before);
    await row('zz_whui_edited').getByRole('switch', { name: 'Webhook zz_whui_edited enabled' }).click();
    await toasted('zz_whui_edited enabled');
    sql(`insert into ${S}.people values (3, 'on')`);
    const end = Date.now() + 5000;
    while (hits.length <= before && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    check('on sends again', hits.length > before, hits.length);
    await act('zz_whui_edited', 'Delete webhook');
    const d = p.locator('dialog.modal');
    const del = d.getByRole('button', { name: 'Delete webhook' });
    check('delete stays disabled until the name is typed', await del.isDisabled());
    await d.getByLabel('Webhook name').fill('wrong');
    check('wrong name does not enable delete', await del.isDisabled());
    await d.getByLabel('Webhook name').fill('zz_whui_edited');
    await del.click();
    await row('zz_whui_edited').waitFor({ state: 'detached' });
    check('trigger dropped', sql(`select count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = '${S}' and c.relname = 'people' and t.tgname = 'zz_whui_edited'`) === '0');
  });

  await step('the pg_net function shows a sentence and allows a new webhook, with no results', async () => {
    savedName = 'http_request_zz_ui_saved';
    sql(`alter function supabase_functions.http_request() rename to ${savedName};
      create function supabase_functions.http_request() returns trigger language plpgsql as $$ begin return new; end $$;`);
    foreignMade = true;
    await p.reload();
    await p.waitForSelector('.page');
    await p.waitForFunction(() => !document.querySelector('.page .skeleton') && !document.querySelector('#main [aria-busy]'));
    const text = await p.locator('#main').innerText();
    check('pg_net sentence is shown', text.includes("pg_net http_request() function") && text.includes('no results to show'), text.slice(0, 500));
    check('a new webhook is still offered with the pg_net function', await p.locator('.db-tools').getByRole('button', { name: 'New webhook' }).isEnabled());
    sql('drop function supabase_functions.http_request() cascade');
    sql(`alter function supabase_functions.${savedName}() rename to http_request`);
    savedName = '';
    foreignMade = false;
  });

  await step('light, dark and narrow window without sideways scrolling', async () => {
    for (const theme of ['light', 'dark']) {
      for (const width of [1280, 390]) {
        await p.setViewportSize({ width, height: 844 });
        await p.evaluate((t) => localStorage.setItem('bb-theme', t), theme);
        for (const path of ['integrations/database_webhooks', 'database/triggers']) {
          await go(path);
          const over = await p.evaluate(() => { const m = document.querySelector('#main, main'); return Math.max(document.documentElement.scrollWidth - innerWidth, m.scrollWidth - m.clientWidth); });
          check(`${path} at ${width} ${theme}`, over <= 0, `overflows by ${over}`);
        }
      }
    }
  });
  check('no console errors', errors.length === 0, errors.slice(0, 5).join(' | '));
  await p.close();
} finally {
  await browser.close();
  receiver.closeAllConnections?.();
  await new Promise((resolve) => receiver.close(resolve));
  clean();
}
console.log(`studio webhooks (browser): ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
