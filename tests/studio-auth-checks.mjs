// Browser checks of the Authentication screens. Run from a folder where playwright is installed:
//   cd /tmp/bb-shots && node <repo>/tests/studio-auth-checks.mjs <url> <db>
// Makes and removes only users whose email begins with zz_ui_.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

// Choose a value from the dashboard's combobox/listbox component.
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
const base = process.argv[2] || 'http://127.0.0.1:8148';
const db = process.argv[3] || 'zz_studio_d';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-Atc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, detail); };
const clean = () => { try { sql("delete from auth.users where email like 'zz\\_ui\\_%'"); } catch (_) { /* no schema yet */ } };

const b = await chromium.launch({ channel: 'chrome' });
const errors = [];
let dialogs = 0;
async function open(width, height, theme) {
  const p = await b.newPage({ viewport: { width, height } });
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('console', (m) => { if (m.type() === 'error' && !/status of (400|422)/.test(m.text())) errors.push(m.text()); });
  p.on('dialog', (d) => { dialogs++; d.dismiss(); });
  await p.addInitScript((t) => localStorage.setItem('bb-theme', t), theme);
  p.setDefaultTimeout(8000);
  await p.goto(base + '/');
  await p.fill('#username', 'owner');
  await p.fill('#password', 'correct-horse-battery');
  await p.click('button[type=submit]');
  await p.waitForSelector('.topbar');
  return p;
}
let page0; const step = async (name, run) => { try { await run(); } catch (e) { await page0?.screenshot({ path: '/tmp/bb-shots/own-fail.png' }); all++; console.log('FAIL', name, e.message.split('\n').slice(0, 4).join(' | ')); } };
const toastSays = (p, text) => p.locator('.toast-msg', { hasText: text }).first().waitFor();
const shot = (p, name) => p.screenshot({ path: `${process.cwd()}/own-${name}.png` });
const noSideways = (p) => p.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('.main, main')?.scrollWidth <= document.querySelector('.main, main')?.clientWidth + 1);
const row = (p, text) => p.locator('.users-table tbody tr', { hasText: text });

try {
  const p = await open(1280, 800, 'dark'); page0 = p;
  await p.goto(`${base}/#/auth/users`);
  await p.waitForSelector('.users-table table, .users-table .empty');
  clean();
  await p.reload();
  await p.waitForSelector('.users-table table, .users-table .empty');

  await step('add a user', async () => {
    await p.getByRole('button', { name: 'Add user' }).click();
    await p.getByRole('menuitem', { name: 'Create new user' }).click();
    await p.getByRole('button', { name: /Create user/ }).click();
    await p.getByText('Email is required').waitFor();
    await p.getByLabel('Email address').fill('zz_ui_a@example.com');
    await p.getByLabel('User Password').fill('123');
    await p.getByRole('button', { name: /Create user/ }).click();
    await toastSays(p, 'at least 6');
    await p.getByLabel('User Password').fill('secret123');
    await p.getByRole('button', { name: /Create user/ }).click();
    await row(p, 'zz_ui_a@example.com').waitFor();
    check('add a user', true);
  });
  await step('invite', async () => {
    await p.getByRole('button', { name: 'Add user' }).click();
    await p.getByRole('menuitem', { name: 'Send invitation' }).click();
    await p.getByLabel('User email').fill('zz_ui_b@example.com');
    await p.getByRole('button', { name: /Invite user/ }).click();
    await row(p, 'zz_ui_b@example.com').locator('.badge', { hasText: 'Invited' }).waitFor();
    check('invite', true);
  });
  await step('html in user data is text', async () => {
    sql(`update auth.users set raw_user_meta_data = '{"display_name":"<img src=x onerror=alert(1)>"}' where email = 'zz_ui_a@example.com'`);
    await p.getByRole('button', { name: 'Refresh' }).click();
    await row(p, '<img src=x').waitFor();
    check('html in user data is text', await p.locator('.users-table img').count() === 0 && dialogs === 0);
  });
  await step('search, filter and sort', async () => {
    await p.getByLabel('Search users').fill('zz_ui_b');
    await p.waitForFunction(() => document.querySelectorAll('.users-table tbody tr').length === 1);
    check('search', /q=zz_ui_b/.test(p.url()), p.url());
    await p.getByLabel('Search users').fill('nobody-at-all');
    await p.getByText('No users found').waitFor();
    await p.getByRole('button', { name: 'Clear the filters' }).click();
    await row(p, 'zz_ui_a').waitFor();
    await pick(await p.getByLabel('Filter by state'), 'unconfirmed');
    await p.waitForFunction(() => !document.querySelector('.users-table')?.textContent.includes('zz_ui_a@'));
    await pick(await p.getByLabel('Filter by state'), '');
    await p.locator('.users-sort', { hasText: 'Email' }).click();
    await p.waitForFunction(() => document.querySelector('th[aria-sort]')?.textContent.includes('Email'));
    check('filter and sort', true);
  });
  await step('columns', async () => {
    await p.getByRole('button', { name: 'Columns' }).click();
    await p.getByRole('checkbox', { name: 'Phone', exact: true }).uncheck();
    await p.keyboard.press('Escape');
    check('column choice', await p.locator('.users-table th', { hasText: 'Phone' }).count() === 0);
    await p.getByRole('button', { name: 'Columns' }).click();
    await p.getByRole('button', { name: 'Reset' }).click();
    await p.keyboard.press('Escape');
  });
  await step('panel', async () => {
    await row(p, 'zz_ui_a').focus();
    await p.keyboard.press('Enter');
    const panel = p.locator('.side-panel');
    await panel.getByText('Provider Information').waitFor();
    check('no link without mail', await panel.getByRole('button', { name: 'Send password recovery' }).isDisabled());
    await shot(p, 'user-panel');
    await panel.getByRole('tab', { name: 'Raw JSON' }).click();
    const json = await panel.locator('.user-json').textContent();
    check('raw json', json.includes('"zz_ui_a@example.com"') && !json.includes('password'), json.slice(0, 200));
    await panel.getByRole('tab', { name: 'Overview' }).click();
    await panel.getByRole('button', { name: 'Ban user', exact: true }).click();
    await p.getByRole('button', { name: 'Confirm ban' }).click();
    await panel.getByRole('button', { name: 'Unban user' }).click();
    await panel.getByRole('button', { name: 'Ban user', exact: true }).waitFor();
    check('ban and unban', sql("select banned_until is null from auth.users where email='zz_ui_a@example.com'") === 't');
    await panel.getByRole('button', { name: 'Delete user' }).click();
    await p.locator('dialog.confirm').getByRole('button', { name: 'Cancel' }).click();
    check('delete asks first', sql("select count(*) from auth.users where email='zz_ui_a@example.com'") === '1');
  });
  await step('delete several', async () => {
    await p.goto(`${base}/#/auth/users?q=zz_ui_`);
    await p.reload();
    await row(p, 'zz_ui_a').waitFor();
    await p.getByLabel('Choose all users on this page').check();
    await p.getByRole('button', { name: 'Delete 2 users' }).click();
    await p.locator('dialog.confirm').getByRole('button', { name: 'Delete' }).click();
    await p.getByText('No users found').waitFor();
    check('delete several', sql("select count(*) from auth.users where email like 'zz\\_ui\\_%'") === '0');
  });
  await step('read-only settings', async () => {
    for (const [path, title, variable] of [['providers', 'Providers', 'DISABLE_SIGNUP'], ['url-configuration', 'URL Configuration', 'SITE_URL'], ['templates', 'Email Templates', 'Reset your password'], ['rate-limits', 'Rate Limits', 'JWT_SECRET']]) {
      await p.goto(`${base}/#/auth/${path}`);
      await p.getByRole('heading', { name: title, level: 1 }).waitFor();
      await p.locator('.config-card').first().waitFor();
      check(`${title} shows ${variable}`, (await p.locator('.config').textContent()).includes(variable));
    }
  });
  await step('widths and themes', async () => {
    sql("insert into auth.users(id, aud, role, email, created_at) select gen_random_uuid(), 'authenticated', 'authenticated', 'zz_ui_' || i || '@example.com', now() - i * interval '1 minute' from generate_series(1,120) i");
    for (const [w, h, theme] of [[390, 800, 'light'], [1280, 800, 'dark'], [1920, 1000, 'light']]) {
      const s = await open(w, h, theme);
      await s.goto(`${base}/#/auth/users`);
      await s.waitForSelector('.users-table tbody tr');
      check(`no sideways scroll at ${w}`, await noSideways(s));
      await shot(s, `users-${w}-${theme}`);
      if (w === 1920) {
        await s.getByRole('button', { name: 'Next' }).click();
        await s.getByText('Page 2 of').waitFor();
        check('paging', /page=2/.test(s.url()));
      }
      for (const path of ['providers', 'templates', 'rate-limits']) {
        await s.goto(`${base}/#/auth/${path}`);
        await s.locator('.config-card').first().waitFor();
        check(`${path}: no sideways scroll at ${w}`, await noSideways(s));
      }
      await s.close();
    }
  });
} finally {
  clean();
  await b.close();
}
check('no script errors', errors.length === 0, errors.slice(0, 5).join(' | '));
console.log(`${ok}/${all} auth browser checks passed`);
process.exit(ok === all ? 0 : 1);
