// Browser checks of the added Database page parts: functions and procedures, publications,
// enumerated types and CHECK constraints. Run from a folder with playwright:
// Run from a folder with playwright installed: node <repo>/tests/studio-database2-checks.mjs <url> <db>
// Creates and removes only objects whose names begin with zz_d2ui.
import { createRequire } from 'node:module';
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
const base = process.argv[2] || 'http://127.0.0.1:8260';
const db = process.argv[3] || 'zz_dash14';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-qAtc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
const S = 'zz_d2ui';
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)); };
const clean = () => sql(`drop schema if exists ${S} cascade; drop publication if exists zz_d2ui_pub;`);
clean();
sql(`create schema ${S} authorization postgres; set role postgres;
  create table ${S}.people (id int primary key, name text not null, age int);
  insert into ${S}.people values (1, 'a', 10), (2, 'b', -5);`);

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
    await p.waitForSelector(path.startsWith('editor/') ? '.ed-body' : '.db-page');
    if (path.startsWith('editor/')) await p.waitForSelector('.grid');
    await p.waitForFunction(() => !document.querySelector('.db-page .skeleton') && !document.querySelector('#main [aria-busy]'));
  };
  const row = (text) => p.locator('.db-table tbody tr', { hasText: text });
  const act = async (text, label) => { await row(text).first().getByRole('button', { name: /^Actions for/ }).click(); await p.getByRole('menuitem', { name: label }).click(); };
  const sheet = () => p.locator('dialog.sheet').last();
  const confirm = async (label) => p.locator('dialog.confirm').getByRole('button', { name: label, exact: true }).click();
  const press = async (name, scope = sheet()) => scope.getByRole('button', { name }).first().click();
  const gone = () => p.waitForFunction(() => !document.querySelector('dialog.sheet'));
  const toasted = (text) => p.locator('.toast', { hasText: text }).first().waitFor();
  const focused = async (locator) => p.evaluate((node) => document.activeElement === node, await locator.elementHandle());
  const step = async (name, run) => {
    try { await run(); check(name, true); }
    catch (err) { check(name, false, err.message.split('\n')[0]); await p.screenshot({ path: `${process.cwd()}/db2-fail-${name.replace(/\W+/g, '-')}.png` }); await p.keyboard.press('Escape'); await p.evaluate(() => document.querySelectorAll('dialog').forEach((d) => d.remove())); }
  };

  await step('functions and procedures: create, change, filter, focus, delete', async () => {
    await go(`database/functions?schema=${S}`);
    const newFn = p.locator('.db-tools').getByRole('button', { name: 'New function' });
    await newFn.click();
    await sheet().waitFor();
    await p.keyboard.press('Escape');
    await gone();
    check('focus returns when a sheet closes', await focused(newFn));
    await newFn.click();
    await pick(sheet().getByLabel('Kind'), 'procedure');
    check('procedure has no return type', await sheet().getByLabel('Return type').isHidden());
    await sheet().getByRole('textbox', { name: /^Name of/ }).fill('zz_bump');
    await sheet().getByLabel('Definition').fill('begin\n  perform 1;\nend;');
    await press(/^Create procedure/);
    await gone();
    await row('zz_bump').waitFor();
    check('procedure in the Type column', (await row('zz_bump').innerText()).includes('Procedure'));
    check('procedure created', sql(`select prokind from pg_proc where proname = 'zz_bump' and pronamespace = '${S}'::regnamespace`) === 'p');
    await p.getByRole('button', { name: 'Type', exact: true }).click();
    await p.getByRole('menuitemradio', { name: 'Procedure', exact: true }).click();
    check('Type filter shows only procedures', (await p.locator('.db-table tbody tr').count()) === 1);
    await p.getByRole('button', { name: 'Type Procedure', exact: true }).click();
    await p.getByRole('menuitemradio', { name: 'All' }).click();
    await act('zz_bump', 'Duplicate');
    check('a duplicate keeps its kind', await sheet().getByLabel('Kind').isDisabled() && /procedure/i.test(await sheet().getByLabel('Kind').innerText()));
    await p.keyboard.press('Escape');
    await gone();
    await act('zz_bump', 'Edit procedure');
    await sheet().getByLabel('Definition').fill('begin\n  perform 2;\nend;');
    await press(/^Save procedure/);
    await gone();
    check('procedure changed', sql(`select prosrc from pg_proc where proname = 'zz_bump' and pronamespace = '${S}'::regnamespace`).includes('perform 2'));
    await newFn.click();
    await sheet().getByRole('textbox', { name: /^Name of/ }).fill('zz_add');
    await pick(await sheet().getByLabel('Return type'), { label: 'int4' });
    await press('Add a new argument');
    await sheet().getByLabel('Argument name').fill('a');
    await pick(await sheet().getByLabel('Argument type'), { label: 'int4' });
    await pick(sheet().getByRole('combobox', { name: 'Argument default' }), { label: 'Value…' });
    await sheet().getByLabel('Argument default value').fill('7');
    await sheet().getByLabel('Definition').fill('begin\n  return a + 1;\nend;');
    await press(/^Create function/);
    await gone();
    check('argument default and function work', sql(`select ${S}.zz_add()`) === '8' && sql(`select pg_get_function_arguments(p.oid) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.proname = 'zz_add' and n.nspname = '${S}'`).includes('DEFAULT 7'));
    const bumpActions = row('zz_bump').getByRole('button', { name: /^Actions for/ });
    await act('zz_bump', 'Delete procedure');
    await p.getByRole('button', { name: 'Cancel', exact: true }).click();
    check('focus returns when confirmation is cancelled', await focused(bumpActions));
    await act('zz_bump', 'Delete procedure');
    await confirm('Delete');
    await row('zz_bump').waitFor({ state: 'detached' });
    check('procedure dropped', sql(`select count(*) from pg_proc where proname = 'zz_bump' and pronamespace = '${S}'::regnamespace`) === '0');
    await act('zz_add', 'Delete function');
    await confirm('Delete');
    await row('zz_add').waitFor({ state: 'detached' });
  });

  await step('publications: create, switches, tables, warning and typed delete', async () => {
    await go('database/publications');
    await press('Create publication', p.locator('.db-tools'));
    const form = sheet();
    await form.getByRole('textbox', { name: 'Name' }).fill('zz_d2ui_pub');
    await pick(form.getByRole('combobox', { name: 'Tables' }), { label: 'Tables in schemas' });
    await form.getByRole('checkbox', { name: S }).check();
    for (const flag of ['Insert', 'Update', 'Delete', 'Truncate']) await form.getByRole('checkbox', { name: flag }).check();
    await press(/^Create publication/);
    await gone();
    await row('zz_d2ui_pub').waitFor();
    check('publication shows its schema and switches', (await row('zz_d2ui_pub').innerText()).includes(S) && await row('zz_d2ui_pub').getByRole('switch').evaluateAll((xs) => xs.every((x) => x.checked)));
    check('created for schema', sql(`select count(*) from pg_publication_namespace where pnpubid = (select oid from pg_publication where pubname = 'zz_d2ui_pub')`) === '1');
    await row('zz_d2ui_pub').getByRole('switch', { name: 'Insert of zz_d2ui_pub' }).click();
    await toasted('insert is not sent');
    check('switch off', sql(`select pubinsert from pg_publication where pubname = 'zz_d2ui_pub'`) === 'f');
    await row('zz_d2ui_pub').locator('.db-link').first().click();
    await p.getByRole('heading', { name: 'zz_d2ui_pub' }).waitFor();
    await pick(await p.getByRole('combobox', { name: 'Schema' }), S);
    check('a schema publication disables single table switches', await row('people').getByRole('switch').isDisabled());
    await p.getByRole('button', { name: 'All publications' }).click();
    await row('zz_d2ui_pub').waitFor();
    await press('Create publication', p.locator('.db-tools'));
    await sheet().getByRole('textbox', { name: 'Name' }).fill('zz_d2ui_tables');
    await press(/^Create publication/);
    await gone();
    await row('zz_d2ui_tables').waitFor();
    await row('zz_d2ui_tables').locator('.db-link').first().click();
    await p.getByRole('heading', { name: 'zz_d2ui_tables' }).waitFor();
    await pick(await p.getByRole('combobox', { name: 'Schema' }), S);
    await row('people').getByRole('switch').click();
    await toasted('added to');
    check('table published', sql(`select count(*) from pg_publication_tables where pubname = 'zz_d2ui_tables' and tablename = 'people'`) === '1');
    await p.getByRole('button', { name: 'All publications' }).click();
    await row('zz_d2ui_tables').waitFor();
    await row('zz_d2ui_tables').getByRole('button', { name: 'Delete publication zz_d2ui_tables' }).click();
    const d = p.locator('dialog.modal');
    const del = d.getByRole('button', { name: 'Delete publication' });
    check('delete stays disabled until the name is typed', await del.isDisabled());
    await d.getByRole('textbox', { name: 'Publication name' }).fill('wrong');
    check('wrong text does not enable delete', await del.isDisabled());
    await d.getByRole('textbox', { name: 'Publication name' }).fill('zz_d2ui_tables');
    await del.click();
    await row('zz_d2ui_tables').waitFor({ state: 'detached' });
    check('publication dropped', sql(`select count(*) from pg_publication where pubname = 'zz_d2ui_tables'`) === '0');
    if (await row('supabase_realtime').count()) {
      await p.getByRole('button', { name: 'Delete publication supabase_realtime', exact: true }).click();
      const warning = await p.locator('dialog.modal').innerText();
      check('warns that live updates stop before dropping supabase_realtime', warning.includes('Live updates stop'));
      await p.locator('dialog.modal').getByRole('button', { name: 'Cancel', exact: true }).click();
    }
  });

  await step('enumerated types: create, add before/after, rename, drop and panel message', async () => {
    await go(`database/types?schema=${S}`);
    await press('Create type', p.locator('.db-tools'));
    await sheet().getByRole('textbox', { name: 'Name' }).fill('zz_size');
    await sheet().getByRole('textbox', { name: 'Value 1' }).fill('small');
    await press('Add value');
    await sheet().getByRole('textbox', { name: 'Value 2' }).fill('large');
    await press(/^Create type/);
    await gone();
    await row('small, large').waitFor();
    await act('zz_size', 'Update type');
    check('panel says PostgreSQL cannot remove a value', (await sheet().innerText()).includes('PostgreSQL cannot remove a value'));
    await sheet().getByRole('textbox', { name: 'Value 2' }).fill('huge');
    await press('Add a value after this one');
    await sheet().getByRole('textbox', { name: 'Value 3' }).fill('medium');
    await press('Add value at the start');
    await sheet().getByRole('textbox', { name: 'Value 4' }).fill('tiny');
    await press(/^Update type/);
    await gone();
    await row('tiny, small, medium, huge').waitFor();
    check('enum order in the catalogue', sql(`select string_agg(enumlabel, ',' order by enumsortorder) from pg_enum where enumtypid = '${S}.zz_size'::regtype`) === 'tiny,small,medium,huge');
    await act('zz_size', 'Delete type');
    await p.locator('dialog.confirm input[type=checkbox]').check();
    await confirm('Delete');
    await row('zz_size').waitFor({ state: 'detached' });
    check('type dropped', sql(`select count(*) from pg_type t join pg_namespace n on n.oid = t.typnamespace where t.typname = 'zz_size' and n.nspname = '${S}'`) === '0');
  });

  await step('CHECK constraints in the table and column panels', async () => {
    await go(`editor/${S}/people`);
    await p.getByRole('button', { name: 'More options for people' }).click();
    await p.getByRole('menuitem', { name: 'Edit table' }).click();
    await sheet().getByRole('heading', { name: 'Check constraints' }).waitFor();
    check('empty check list', (await sheet().innerText()).includes('No check constraints.'));
    await press('Add check constraint');
    const addForm = sheet();
    await addForm.getByRole('textbox', { name: 'Check name' }).fill('zz_age_pos');
    const expr = addForm.getByRole('textbox', { name: 'Check expression' });
    await expr.fill('age > 0');
    await press('Add constraint');
    const err = addForm.locator('.error-box');
    await err.waitFor({ state: 'visible' });
    check('violated check shows PostgreSQL message in the panel', (await err.innerText()).includes('violated by some row'));
    await expr.fill('age > -10');
    await press('Add constraint');
    await p.waitForFunction(() => document.querySelectorAll('dialog.sheet').length === 1);
    check('focus returns to the add button after an addition', await focused(sheet().getByRole('button', { name: 'Add check constraint' })));
    check('check listed in the table panel', (await sheet().innerText()).includes('zz_age_pos'));
    await press('Add check constraint');
    await sheet().getByRole('textbox', { name: 'Check name' }).fill('zz_never');
    await sheet().getByRole('textbox', { name: 'Check expression' }).fill('true');
    await p.keyboard.press('Escape');
    await p.waitForFunction(() => document.querySelectorAll('dialog.sheet').length === 1);
    check('focus returns to the add check button', await focused(sheet().getByRole('button', { name: 'Add check constraint' })));
    await p.keyboard.press('Escape');
    await p.waitForFunction(() => !document.querySelector('dialog.sheet'));
    await p.getByRole('button', { name: 'Column age actions' }).click();
    await p.getByRole('menuitem', { name: 'Edit column' }).click();
    await sheet().getByRole('heading', { name: 'Check constraints' }).waitFor();
    check('check listed in the column panel', (await sheet().innerText()).includes('zz_age_pos'));
    await sheet().getByRole('button', { name: 'Remove check zz_age_pos' }).click();
    await confirm('Remove');
    await sheet().getByText('No check constraints.').waitFor();
    check('check dropped', sql(`select count(*) from pg_constraint where conname = 'zz_age_pos' and conrelid = '${S}.people'::regclass`) === '0');
    await p.keyboard.press('Escape');
    await p.waitForFunction(() => !document.querySelector('dialog.sheet'));
  });

  await step('narrow window 390 px without sideways scrolling', async () => {
    for (const theme of ['light', 'dark']) {
      await p.setViewportSize({ width: 390, height: 844 });
      await p.evaluate((t) => localStorage.setItem('bb-theme', t), theme);
      for (const path of [`database/functions?schema=${S}`, 'database/publications', `database/types?schema=${S}`, `editor/${S}/people`]) {
        await go(path);
        const over = await p.evaluate(() => { const m = document.querySelector('#main, main'); return Math.max(document.documentElement.scrollWidth - innerWidth, m.scrollWidth - m.clientWidth); });
        check(`${path} at 390 ${theme}`, over <= 0, `overflows by ${over}`);
      }
    }
  });
  check('no console errors', errors.length === 0, errors.slice(0, 5).join(' | '));
  await p.close();
} finally {
  await browser.close();
  clean();
}
console.log(`studio database part 2 (browser): ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
