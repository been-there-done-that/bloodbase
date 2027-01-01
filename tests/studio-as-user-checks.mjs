// Browser checks for "as user" in the SQL Editor and Table Editor: role picker, user search,
// aal and extra claims, one click back to postgres, writing switched off, empty RLS result,
// no browser token, light/dark and 390 px wide.
// Run from a folder with playwright installed: node <repo>/tests/studio-as-user-checks.mjs [url] [db] [shots]
// Creates and removes only zz_asuser_ui tables and its own auth users in the given database.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const base = (process.argv[2] || 'http://127.0.0.1:8620').replace(/\/$/, '');
const db = process.argv[3] || 'asuser_w';
const shots = process.argv[4] || process.cwd();
const psql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-qAtc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
const T = 'zz_asuser_ui';
const tag = Date.now().toString(36);
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)); };

const created = [];
const clean = () => {
  psql(`drop table if exists public.${T} cascade`);
  for (const id of created) psql(`delete from auth.users where id = '${id}'`);
  created.length = 0;
};
clean();

const signup = async (name) => {
  const r = await fetch(base + '/auth/v1/signup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: `${name}-${tag}@example.test`, password: 'password123456' })
  });
  const j = await r.json();
  if (!j.access_token) throw new Error(`signup failed: ${JSON.stringify(j)}`);
  const id = JSON.parse(Buffer.from(j.access_token.split('.')[1], 'base64url').toString('utf8')).sub;
  created.push(id);
  return { id, email: `${name}-${tag}@example.test` };
};
const alice = await signup('alice');
const bob = await signup('bob');
const carol = await signup('carol');
psql(`create table public.${T} (id int primary key, owner uuid not null, body text);
  alter table public.${T} enable row level security;
  create policy read_own on public.${T} for select to authenticated using (owner = auth.uid());
  grant select on public.${T} to authenticated, anon;
  insert into public.${T} values (1, '${alice.id}', 'alice ui'), (2, '${bob.id}', 'bob ui')`);

const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: 'dark' });
  page.setDefaultTimeout(9000);
  const errors = [];
  const apiCalls = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('dialog', (d) => { errors.push(`browser dialog: ${d.message()}`); d.dismiss(); });
  page.on('request', (r) => { if (r.url().includes('/api/')) apiCalls.push(r.url()); });
  const step = async (name, run) => {
    try { await run(); check(name, true); }
    catch (err) { check(name, false, err.message.split('\n')[0]); await page.screenshot({ path: `${shots}/asuser-fail-${name.replace(/\W+/g, '-')}.png` }); }
  };
  const shot = (name) => page.screenshot({ path: `${shots}/asuser-${name}.png` });
  const openPopover = async (scope) => {
    await (scope || page.locator('#main')).getByRole('button', { name: /^Viewing as / }).first().click();
    return page.locator('.role-pop-box');
  };
  const chooseUser = async (scope, email) => {
    const pop = await openPopover(scope);
    await pop.getByRole('menuitemradio', { name: /Authenticated - Logged-in user/ }).click();
    await pop.getByLabel('Find a user').fill(email);
    await pop.locator('.menu-list .menu-item', { hasText: email }).first().waitFor();
    await pop.locator('.menu-list .menu-item', { hasText: email }).first().click();
    return pop;
  };

  await page.goto(base + '/');
  await page.fill('#username', 'owner');
  await page.fill('#password', 'correct-horse-battery');
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  await page.evaluate(() => { localStorage.removeItem('bb-sql-tabs'); localStorage.removeItem('bb-sql-limit'); });

  await step('SQL editor role picker searches users, aal and extra claims', async () => {
    await page.goto(`${base}/#/sql/new`);
    const editor = page.locator('.sql-editorpane textarea');
    await editor.waitFor();
    await editor.fill(`select id, body, auth.uid()::text, auth.jwt() ->> 'aal', auth.jwt() ->> 'team' from public.${T} order by id`);
    const pop = await openPopover();
    const labels = await pop.locator('.role-option').allTextContents();
    check('picker offers postgres, anon and authenticated', labels.length === 3 && labels.join(' ').includes('postgres') && labels.join(' ').includes('anon') && labels.join(' ').includes('Authenticated'), labels);
    await pop.getByRole('menuitemradio', { name: /Authenticated - Logged-in user/ }).click();
    await pop.getByLabel('Find a user').fill(alice.email);
    const item = pop.locator('.menu-list .menu-item', { hasText: alice.email });
    await item.waitFor();
    check('search finds Alice by email', await item.count() === 1);
    await item.click();
    check('picker shows whose eyes and back to postgres', (await page.locator('.sql-toolbar .role-btn').innerText()).includes(alice.email) &&
      await page.locator('.sql-toolbar .role-back').isVisible());
    const pop2 = await openPopover();
    await pop2.getByLabel('Assurance level').selectOption('aal2');
    await pop2.getByLabel('Extra claims (JSON)').fill('{"sub":"evil"}');
    check('browser refuses reserved extra claims', (await pop2.locator('.field-error', { hasText: 'may not replace sub' }).innerText()).includes('may not replace sub'));
    await pop2.getByLabel('Extra claims (JSON)').fill('{"team":"alpha"}');
    await page.keyboard.press('Escape');
    await page.locator('.sql-run').click();
    await page.waitForFunction(() => !document.querySelector('.sql-run').disabled);
    const out = await page.locator('.sql-resultpane').innerText();
    check('SQL editor answer is Alice with aal2 and extra claim', out.includes('alice ui') && !out.includes('bob ui') && out.includes('aal2') && out.includes('alpha') && out.includes(alice.id), out);
    check('no token endpoint was used for the SQL run', !apiCalls.some((u) => u.includes('/token')), apiCalls.filter((u) => u.includes('/token')));
    await shot('1280-dark-sql-as-user');
  });

  await step('one click back to postgres', async () => {
    await page.locator('.sql-toolbar .role-back').click();
    check('back button resets to postgres', (await page.locator('.sql-toolbar .role-btn').innerText()).includes('Viewing as postgres') &&
      !(await page.locator('.sql-toolbar .role-back').isVisible()));
    await page.locator('.sql-run').click();
    await page.waitForFunction(() => !document.querySelector('.sql-run').disabled);
    const out = await page.locator('.sql-resultpane').innerText();
    check('postgres sees both rows', out.includes('alice ui') && out.includes('bob ui'), out);
  });

  await step('Table editor reads as the chosen user and switches writing off', async () => {
    await page.goto(`${base}/#/editor/public/${T}`);
    await page.waitForFunction(() => document.querySelector('.grid') || document.querySelector('.ed-notice'));
    await chooseUser(page.locator('.ed-toolbar'), bob.email);
    await page.waitForFunction(() => {
      const t = document.querySelector('.grid')?.textContent || '';
      return t.includes('bob ui') && !t.includes('alice ui');
    });
    const grid = await page.locator('.grid').innerText();
    const notice = await page.locator('.ed-notice').innerText();
    check('table shows only Bob row', grid.includes('bob ui') && !grid.includes('alice ui'), grid);
    check('notice says whose eyes and writing is switched off', notice.includes(bob.email) && notice.includes('writing is switched off'), notice);
    check('write actions are absent', await page.locator('.ed-toolbar').getByRole('button', { name: 'Insert' }).count() === 0);
    await shot('1280-dark-table-as-user');
  });

  await step('empty result under row security names policies', async () => {
    await chooseUser(page.locator('.ed-toolbar'), carol.email);
    await page.locator('.grid-empty').waitFor();
    const msg = await page.locator('.grid-empty').innerText();
    check('empty state says policies may hide rows', msg.includes('policies') && msg.includes(carol.email), msg);
    await shot('1280-dark-table-empty-rls');
  });

  await step('light and dark, 390 px wide', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.reload();
      await page.waitForSelector('.shell');
      await page.goto(`${base}/#/editor/public/${T}`);
      await page.waitForFunction(() => document.querySelector('.grid') || document.querySelector('.ed-notice'));
      const theme = await page.evaluate(() => document.documentElement.dataset.theme);
      check(`${scheme} theme applied`, theme === scheme, theme);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      check(`${scheme} 390 px has no horizontal overflow`, overflow <= 1, overflow);
      await shot(`390-${scheme}-table`);
      const pop = await openPopover(page.locator('.ed-toolbar'));
      const box = await pop.boundingBox();
      check(`${scheme} 390 px role popover fits`, box && box.x >= 0 && box.x + box.width <= 391, box);
      await page.keyboard.press('Escape');
      await page.goto(`${base}/#/sql/new`);
      await page.locator('.sql-toolbar .role-btn').waitFor();
      const sqlOverflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      check(`${scheme} 390 px SQL editor has no horizontal overflow`, sqlOverflow <= 1, sqlOverflow);
      await shot(`390-${scheme}-sql`);
    }
  });

  await step('choice is kept in this tab only', async () => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(`${base}/#/editor/public/${T}`);
    await chooseUser(page.locator('.ed-toolbar'), alice.email);
    await page.waitForFunction(() => document.querySelector('.ed-notice')?.textContent?.includes('alice'));
    const kept = await page.evaluate(() => ({ local: Object.keys(localStorage), session: Object.keys(sessionStorage) }));
    check('identity is not stored in localStorage or sessionStorage',
      !kept.local.some((k) => /role|user|identity|asuser/i.test(k)) && !kept.session.some((k) => /role|user|identity|asuser/i.test(k)), kept);
    const tab = await browser.newPage();
    await tab.goto(base + '/');
    await tab.fill('#username', 'owner');
    await tab.fill('#password', 'correct-horse-battery');
    await tab.click('button[type=submit]');
    await tab.waitForSelector('.shell');
    await tab.goto(`${base}/#/editor/public/${T}`);
    await tab.waitForSelector('.ed-toolbar .role-btn');
    check('a fresh tab starts as postgres', (await tab.locator('.ed-toolbar .role-btn').innerText()).includes('postgres'));
    await tab.close();
  });

  check('no browser errors', errors.length === 0, errors);
  console.log(`${ok}/${all} (${db}, ${base})`);
  await browser.close();
  process.exit(ok === all ? 0 : 1);
} catch (err) {
  console.log('FATAL', err.stack || err);
  await browser.close();
  process.exit(1);
} finally {
  clean();
}
