// Browser checks of the SQL Editor and Policies. Run from a folder that has playwright:
//   node <this file> [url] [database] [screenshot folder]
// Makes and drops only tables whose names begin with zz_sqled_ui, and only its own saved queries.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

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
const { chromium } = createRequire(process.cwd() + '/')('playwright');
const base = process.argv[2] || 'http://127.0.0.1:8148';
const db = process.argv[3] || 'meta_b';
const shots = process.argv[4] || '/tmp/bb-shots';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-Atc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail : JSON.stringify(detail)); };
const T = 'zz_sqled_ui';
const clean = () => sql(`drop table if exists public.${T}`);
clean();
sql(`create table public.${T} (id int primary key, user_id uuid, body text); alter table public.${T} owner to postgres;
  insert into public.${T} values (1, '11111111-1111-1111-1111-111111111111', '<img src=x onerror=alert(1)>'), (2, '22222222-2222-2222-2222-222222222222', 'two');
  grant select on public.${T} to anon, authenticated`);
const started = sql('select now()');

const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark', acceptDownloads: true });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('dialog', (d) => { errors.push('a script dialog opened: ' + d.message()); d.dismiss(); });
  await page.goto(base);
  await page.fill('#username', 'owner');
  await page.fill('#password', 'correct-horse-battery');
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  await page.evaluate(() => localStorage.removeItem('bb-sql-tabs'));
  const shot = (name) => page.screenshot({ path: `${shots}/sql-${name}.png` });
  const editor = page.locator('.sql-editorpane textarea');
  const results = page.locator('.sql-resultpane');
  const text = (l) => l.textContent();
  const run = async (query) => { await editor.fill(query); await editor.press('Control+Enter'); };
  const settled = () => page.waitForFunction(() => !document.querySelector('.sql-run').disabled);
  const answer = async (query) => { await run(query); await page.waitForTimeout(150); await settled(); await page.waitForTimeout(100); return text(results); };

  await page.goto(`${base}/#/sql/new`);
  await editor.waitFor();
  check('new query starts empty', await editor.inputValue() === '');
  let out = await answer(`select * from public.${T} order by id`);
  check('rows shown', out.includes('2 rows') && out.includes('two'), out);
  check('database text stays text', out.includes('<img src=x') && await page.locator('.sql-resultpane img').count() === 0);
  await page.waitForFunction(() => /#\/sql\/[0-9a-f-]{36}$/.test(location.hash));
  const id = (await page.evaluate(() => location.hash)).split('/').pop();
  await page.waitForTimeout(1000);
  check('saved automatically', sql(`select body from bloodbase.sql_snippets where id = '${id}'`).includes(T));
  check('listed in the side', await page.locator('.sql-list .sql-item').count() >= 1);
  await shot('run-1280-dark');

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export' }).click();
  await page.getByRole('menuitem', { name: 'Download CSV' }).click();
  const choice = await page.locator('dialog.confirm').innerText().catch(() => '');
  const hasChoice = await page.locator('dialog.confirm .check').count() === 1 && !(await page.locator('dialog.confirm .check input').isChecked());
  await page.locator('dialog.confirm button', { hasText: 'Export' }).click();
  const file = await (await download).path();
  const csv = execFileSync('cat', [file], { encoding: 'utf8' });
  check('CSV export offers formula prefix', hasChoice && choice.includes('formula') && csv.startsWith('id,user_id,body\r\n1,') && csv.includes('<img src=x onerror=alert(1)>'), csv);

  await editor.fill('select 111 as first;\nselect 222 as second;');
  await editor.evaluate((t) => { t.focus(); t.setSelectionRange(0, 19); });
  await editor.press('Control+Enter');
  await page.waitForTimeout(150); await settled(); await page.waitForTimeout(100);
  out = await text(results);
  check('the selection runs alone', out.includes('first') && !out.includes('222'), out);
  out = await answer('select 111 as first;\nselect 222 as second;');
  check('several statements have a chip each', await page.locator('.sql-chip').count() === 2 && out.includes('222'), out);

  out = await answer('select 1;\n\nselect é_missing\nfrom nowhere_at_all;');
  check('error with its line', out.includes('42P01') && out.includes('LINE 4: from nowhere_at_all;'), out);
  check('error line marked', await page.locator('.sqe-no.bad').textContent() === '4');
  await shot('error-1280-dark');

  await editor.fill('');
  await editor.click();
  await page.keyboard.type('select 1');
  await page.keyboard.press('Home');
  await page.keyboard.press('Tab');
  check('Tab indents', await editor.inputValue() === '  select 1', await editor.inputValue());
  await page.keyboard.press('Control+z');
  check('undo takes the indent back', await editor.inputValue() === 'select 1', await editor.inputValue());
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  check('Escape then Tab leaves the editor', await editor.evaluate((t) => document.activeElement !== t));

  await run(`delete from public.${T}`);
  const warning = page.locator('dialog.confirm');
  await warning.waitFor();
  check('destructive statement warns', (await warning.textContent()).includes('DELETE without WHERE'));
  await shot('warning-1280-dark');
  await warning.getByRole('button', { name: 'Cancel' }).click();
  check('nothing deleted on cancel', sql(`select count(*) from public.${T}`) === '2');

  out = await answer('select g from generate_series(1, 5000) g');
  check('row limit notice', out.includes('100 rows (Limited to only 100 rows)'), out.slice(0, 200));
  await pick(await page.getByRole('combobox', { name: 'Row limit' }), '0');
  out = await answer('select g from generate_series(1, 20000) g');
  check('no limit stops at 10,000 and says so', out.includes('10000 rows (stopped at 10,000 rows'), out.slice(0, 200));
  await pick(await page.getByRole('combobox', { name: 'Row limit' }), '100');

  await run('select pg_sleep(30)');
  const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
  await cancel.waitFor();
  await page.waitForTimeout(800);
  await cancel.click();
  await settled();
  check('a running query is cancelled', (await text(results)).includes('canceling statement'), await text(results));

  await editor.fill(`select * from public.${T} where id = 1`);
  await page.getByRole('button', { name: 'Explain', exact: true }).click();
  await page.getByRole('menuitem', { name: /analyze/ }).click();
  await page.locator('.plan-tree').waitFor();
  out = await text(results);
  check('plan is readable', /Scan/.test(out) && out.includes('actual 1 rows') && out.includes('rolled back'), out);
  await shot('plan-1280-dark');

  await page.getByRole('button', { name: /^Viewing as postgres/ }).click();
  await page.locator('.role-option', { hasText: 'anon' }).click();
  out = await answer('select current_user, session_user');
  check('runs as anon over authenticator', out.includes('anon') && out.includes('authenticator'), out);
  out = await answer('reset role');
  check('the role cannot be left', out.includes('within security-definer function'), out);
  sql(`insert into auth.users (instance_id, id, aud, role, email) values ('00000000-0000-0000-0000-000000000000', '11111111-1111-1111-1111-111111111111', 'authenticated', 'authenticated', 'zz_sqled@example.com') on conflict (id) do nothing`);
  await page.getByRole('button', { name: /^Viewing as anon/ }).click();
  await page.locator('.role-pop-box').getByRole('menuitemradio', { name: /Authenticated - Logged-in user/ }).click();
  await page.locator('.role-pop-box').getByLabel('Find a user').fill('zz_sqled@example.com');
  await page.locator('.role-pop-box .menu-list .menu-item', { hasText: 'zz_sqled@example.com' }).first().click();
  await page.keyboard.press('Escape');
  out = await answer("select auth.uid() as me, current_user as who");
  check('runs as a user', out.includes('11111111-1111') && out.includes('authenticated'), out);
  await page.locator('.sql-toolbar .role-back').click();
  sql(`delete from auth.users where email = 'zz_sqled@example.com'`);

  await page.locator('.sql-item.on .sql-kebab').click();
  await page.getByRole('menuitem', { name: 'Rename query' }).click();
  await page.locator('dialog.modal input').fill('zz_sqled_ui renamed');
  await page.getByRole('button', { name: 'Rename query' }).click();
  await page.locator('.sql-list', { hasText: 'zz_sqled_ui renamed' }).waitFor();
  check('renamed', sql(`select name from bloodbase.sql_snippets where id = '${id}'`) === 'zz_sqled_ui renamed');
  await page.locator('.sql-item.on .sql-kebab').click();
  await page.getByRole('menuitem', { name: 'Add to favorites' }).click();
  await page.locator('.sql-list .side-group', { hasText: 'Favorites' }).waitFor();
  check('favorite group', true);
  await page.locator('.sql-item.on .sql-kebab').first().click();
  await page.getByRole('menuitem', { name: 'Move query' }).click();
  await page.locator('dialog.modal input').fill('reports');
  await page.getByRole('button', { name: 'Move query' }).click();
  await page.locator('.sql-folder', { hasText: 'reports' }).waitFor();
  check('folder', true);

  await page.goto(`${base}/#/sql/templates`);
  await page.locator('.sql-template').first().waitFor();
  check('twelve templates', await page.locator('.sql-template').count() === 12);
  await shot('templates-1280-dark');
  await page.locator('.sql-template', { hasText: 'Table sizes' }).click();
  await editor.waitFor();
  check('template opens in a tab', (await editor.inputValue()).includes('pg_total_relation_size') && await page.locator('.sql-tab').count() >= 2);
  await page.goto(`${base}/#/sql/history`);
  await page.locator('.sql-past').first().waitFor();
  check('history lists runs', (await page.locator('.sql-page').textContent()).includes('pg_sleep'));
  await shot('history-1280-dark');
  await page.reload();
  await page.locator('.sql-past').first().waitFor();
  await page.goto(`${base}/#/sql/${id}`);
  await editor.waitFor();
  await page.waitForFunction(() => document.querySelector('.sql-editorpane textarea').value.length > 0);
  check('a saved query opens by address after a reload', (await editor.inputValue()) === sql(`select body from bloodbase.sql_snippets where id = '${id}'`));

  // ---- policies -----------------------------------------------------------
  await page.goto(`${base}/#/database/policies?search=${T}`);
  const card = page.locator('.policy-card', { hasText: T });
  await card.waitFor();
  check('table without row security is marked', (await card.textContent()).includes('RLS DISABLED'));
  await card.getByRole('button', { name: 'Enable RLS' }).click();
  await page.locator('dialog.confirm').getByRole('button', { name: 'Enable RLS' }).click();
  await card.getByRole('button', { name: 'Disable RLS' }).waitFor();
  check('row security enabled', sql(`select relrowsecurity from pg_class where oid = 'public.${T}'::regclass`) === 't');

  await card.getByRole('button', { name: 'Create policy' }).click();
  const form = page.locator('dialog.sheet');
  await form.getByRole('button', { name: 'Save policy' }).click();
  check('a name is required', (await form.textContent()).includes('Please provide a name'));
  await form.locator('.policy-template', { hasText: 'Users read their own rows' }).click();
  await page.waitForTimeout(600);
  const shown = await form.locator('.policy-sql').textContent();
  check('the SQL is shown', shown.includes('create policy "Users read their own rows"') && shown.includes('auth.uid()'), shown);
  await shot('policy-form-1280-dark');
  await form.getByRole('button', { name: 'Save policy' }).click();
  await card.locator('.policy-open').waitFor();
  check('policy created', sql(`select count(*) from pg_policy where polrelid = 'public.${T}'::regclass`) === '1');

  await card.getByRole('button', { name: 'Test as' }).click();
  await form.getByRole('button', { name: 'Run test' }).click();
  await form.locator('.sql-resultbar').waitFor();
  check('anon sees nothing', (await form.locator('.test-result').textContent()).includes('0 rows'));
  await pick(form.getByRole('combobox', { name: 'Role' }), 'user');
  await form.locator('input[aria-label="User id"]').fill('22222222-2222-2222-2222-222222222222');
  await form.getByRole('button', { name: 'Run test' }).click();
  await form.locator('.data-row').first().waitFor();
  const seen = await form.locator('.test-result').textContent();
  check('a user sees their row', seen.includes('1 row') && seen.includes('two') && !seen.includes('onerror'), seen);
  await shot('test-as-1280-dark');
  await form.getByRole('button', { name: 'Close', exact: true }).click();

  await card.locator('.policy-open').click();
  await form.locator('textarea[aria-label="SQL expression for the using clause"]').fill('id = 1');
  await form.getByRole('button', { name: 'Save policy' }).click();
  await form.waitFor({ state: 'detached' });
  check('policy changed', sql(`select pg_get_expr(polqual, polrelid) from pg_policy where polrelid = 'public.${T}'::regclass`) === '(id = 1)');
  await page.waitForTimeout(400);
  await shot('policies-1280-dark');

  // ---- widths and themes ---------------------------------------------------
  for (const [width, scheme] of [[390, 'dark'], [390, 'light'], [1280, 'light'], [1920, 'dark'], [1920, 'light']]) {
    await page.setViewportSize({ width, height: width < 800 ? 800 : 1000 });
    await page.emulateMedia({ colorScheme: scheme });
    await page.evaluate((s) => { localStorage.setItem('bb-theme', s); document.documentElement.dataset.theme = s; }, scheme);
    const wide = () => page.evaluate(() => Math.max(document.documentElement.scrollWidth, ...[...document.querySelectorAll('.main, .sql-body')].map((m) => m.scrollWidth - m.clientWidth + innerWidth)) - innerWidth);
    await page.goto(`${base}/#/sql/${id}`);
    await editor.waitFor();
    await answer(`select *, repeat('long ', 20) as filler from public.${T}`);
    check(`SQL editor fits ${width} ${scheme}`, await wide() <= 0, String(await wide()));
    await shot(`run-${width}-${scheme}`);
    await page.goto(`${base}/#/database/policies?search=${T}`);
    await card.waitFor();
    check(`policies fit ${width} ${scheme}`, await wide() <= 0, String(await wide()));
    await shot(`policies-${width}-${scheme}`);
    await card.getByRole('button', { name: 'Create policy' }).click();
    await form.locator('.policy-sql').waitFor();
    await page.waitForTimeout(400);
    check(`policy form fits ${width} ${scheme}`, await form.locator('.sheet-body').evaluate((b) => b.scrollWidth - b.clientWidth) <= 0);
    if (width !== 1920) await shot(`policy-form-${width}-${scheme}`);
    await form.getByRole('button', { name: 'Close', exact: true }).click();
    if (width === 390) {
      await page.goto(`${base}/#/sql`);
      await page.getByRole('button', { name: 'Open menu' }).click();
      await page.locator('.sql-side').waitFor();
      await shot(`menu-390-${scheme}`);
      await page.getByRole('button', { name: 'Close menu' }).click();
    }
  }

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${base}/#/database/policies?search=${T}`);
  await card.getByRole('button', { name: /Actions for policy/ }).click();
  await page.getByRole('menuitem', { name: 'Delete policy' }).click();
  await page.locator('dialog.confirm').getByRole('button', { name: 'Delete' }).click();
  await card.locator('.policy-none').waitFor();
  check('policy dropped', sql(`select count(*) from pg_policy where polrelid = 'public.${T}'::regclass`) === '0');

  // A failed statement is a 200 with a reason; only the expected refusals may reach the console.
  check('no script errors', errors.length === 0, errors);
} finally {
  await browser.close();
  clean();
  sql(`delete from bloodbase.sql_snippets where owner = 'owner' and updated_at >= '${started}';
       delete from bloodbase.sql_history where owner = 'owner' and ran_at >= '${started}'`);
}
console.log(`${ok}/${all} browser checks passed`);
process.exit(ok === all ? 0 : 1);
