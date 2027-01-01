// Table Editor in a real browser: column order, layout kept per table, editing and copying after
// columns were moved, long values, referenced rows.
// Usage: cd /tmp/bb-shots && node <repo>/tests/studio-grid-checks.mjs [url] [database]
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const base = process.argv[2] || 'http://127.0.0.1:8144', db = process.argv[3] || 'meta_b';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-d', db, '-qAtc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 400)); };
const step = async (name, fn) => { try { await fn(); } catch (e) { check(name + ' threw', false, String(e)); } };
const drop = 'drop table if exists public.zz_grid, public.zz_grid_parent;';
const LONG = 'long '.repeat(40).trim();
sql(`${drop} create table public.zz_grid_parent(id int primary key, label text); insert into public.zz_grid_parent values (7, 'the parent');
create table public.zz_grid(id int primary key, a text, b text, c text, d text, doc jsonb, parent int references public.zz_grid_parent(id));
insert into public.zz_grid select i, 'a'||i, 'b'||i, 'c'||i, case when i = 2 then '${LONG}' else 'd'||i end, '{"n": 12345678901234567890}', 7 from generate_series(1, 3) i;`);
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1500, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
const p = await context.newPage(), errors = [];
p.on('pageerror', (e) => errors.push(String(e)));
await p.goto(base + '/', { waitUntil: 'domcontentloaded' });
await p.evaluate(() => fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) }));
const open = async () => { await p.goto('about:blank'); await p.goto(base + '/#/editor/public/zz_grid', { waitUntil: 'domcontentloaded' }); await p.locator('.grid-col[data-name="id"]').waitFor({ timeout: 8000 }); await p.locator('.grid-cell[data-r="0"]').first().waitFor(); await p.waitForTimeout(150); };
const heads = () => p.locator('.grid-col[data-name]').evaluateAll((n) => n.map((x) => x.dataset.name).join(','));
const line = (r) => p.locator(`.grid-cell[data-r="${r}"]`).evaluateAll((n) => n.map((x) => x.textContent.trim().slice(0, 4)).join(','));
const item = async (label) => { await p.getByRole('menuitem', { name: label, exact: true }).click(); await p.waitForTimeout(120); };
const column = async (name, label) => { await p.locator(`.grid-col[data-name="${name}"]`).getByRole('button').first().click(); await item(label); };
const cell = (name, r) => p.evaluate(({ name, r }) => { const at = [...document.querySelectorAll('.grid-col[data-name]')].findIndex((x) => x.dataset.name === name); return document.querySelectorAll(`.grid-cell[data-r="${r}"]`)[at].dataset.c; }, { name, r }).then((c) => p.locator(`.grid-cell[data-r="${r}"][data-c="${c}"]`));
const clip = () => p.evaluate(() => navigator.clipboard.readText());
const closeAll = async () => { await p.keyboard.press('Escape'); await p.keyboard.press('Escape'); const x = p.getByRole('button', { name: 'Close side panel' }); if (await x.count()) await x.first().click(); await p.waitForTimeout(80); };

await step('moving columns', async () => {
  await open();
  check('columns start in table order', await heads() === 'id,a,b,c,d,doc,parent', await heads());
  await column('a', 'Move column right'); check('one move', await heads() === 'id,b,a,c,d,doc,parent', await heads());
  await column('a', 'Move column right'); check('a second move', await heads() === 'id,b,c,a,d,doc,parent', await heads());
  await column('d', 'Move column left'); await column('d', 'Move column left');
  check('moves of another column', await heads() === 'id,b,d,c,a,doc,parent', await heads());
  check('values follow their columns', (await line(0)).startsWith('1,b1,d1,c1,a1,'), await line(0));
  const order = await heads(); await open(); check('the order is there after a reload', await heads() === order, await heads());
});
await step('editing after a move', async () => {
  await (await cell('c', 0)).dblclick(); await p.locator('.cell-editor textarea, .cell-editor input').fill('changed'); await p.locator('.cell-editor').getByRole('button', { name: 'Save' }).click(); await p.waitForTimeout(500);
  check('the edit went to the right column and row', sql('select a,b,c,d from public.zz_grid where id = 1') === 'a1|b1|changed|d1' && sql(`select count(*) from public.zz_grid where 'changed' in (a,b,c,d)`) === '1', sql('select * from public.zz_grid where id = 1'));
});
await step('freezing', async () => {
  await column('c', 'Freeze column'); check('a frozen column goes first', (await heads()).startsWith('c,id,'), await heads());
  await column('id', 'Move column right'); check('a column beside frozen ones moves', await heads() === 'c,b,id,d,a,doc,parent', await heads());
  await column('c', 'Unfreeze column'); check('no column is lost or doubled', (await heads()).split(',').sort().join() === 'a,b,c,d,doc,id,parent', await heads());
  await column('b', 'Reset column layout'); check('reset brings the table order back', await heads() === 'id,a,b,c,d,doc,parent', await heads());
  await open(); check('reset is kept', await heads() === 'id,a,b,c,d,doc,parent', await heads());
});
await step('a changed table', async () => {
  await column('a', 'Move column right'); sql('alter table public.zz_grid drop column b; alter table public.zz_grid add column extra text');
  await open(); check('dropped and new columns fit the remembered order', (await heads()).split(',').sort().join() === 'a,c,d,doc,extra,id,parent' && (await heads()).startsWith('id,'), await heads());
  await p.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('bb-grid:')) localStorage.setItem(k, '{"order":5,"frozen":{"x":1},"widths":[null]}'); });
  await open(); check('a spoiled memory does not break the table', (await heads()).split(',').length === 7, await heads());
  await p.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('bb-grid:')) localStorage.removeItem(k); }); await open();
});
await step('long values', async () => {
  await (await cell('d', 1)).dblclick(); const panel = p.locator('.side-panel'); await panel.waitFor();
  check('a long value opens whole beside the table', (await panel.locator('pre').textContent()) === LONG);
  await panel.getByRole('button', { name: 'Edit cell' }).click(); const box = p.locator('.cell-editor textarea'); await box.waitFor({ timeout: 3000 });
  await box.fill('short now'); await p.locator('.cell-editor').getByRole('button', { name: 'Save' }).click(); await p.waitForTimeout(500);
  check('and can be edited from there', sql('select d from public.zz_grid where id = 2') === 'short now', sql('select d from public.zz_grid where id = 2')); await closeAll();
  await (await cell('doc', 0)).dblclick(); await panel.waitFor(); check('numbers in JSON keep all their digits', (await panel.locator('pre').textContent()).includes('12345678901234567890'), await panel.locator('pre').textContent());
  await panel.getByRole('button', { name: 'Edit cell' }).click(); await p.locator('.cell-editor textarea').fill('{"x": 1}'); await p.locator('.cell-editor').getByRole('button', { name: 'Save' }).click(); await p.waitForTimeout(500);
  check('JSON can be edited', sql('select doc from public.zz_grid where id = 1') === '{"x": 1}', sql('select doc from public.zz_grid where id = 1')); await closeAll();
});
await step('cell menu', async () => {
  const menuOn = async (name, r, label) => { await (await cell(name, r)).click({ button: 'right' }); await item(label); };
  await menuOn('parent', 0, 'View referenced row'); await p.getByText('the parent').first().waitFor({ timeout: 3000 }); check('the referenced row is shown', true); await closeAll();
  await menuOn('a', 2, 'Copy cell as…'); await item('As SQL'); check('copy a cell as SQL', await clip() === "'a3'", await clip());
  await menuOn('a', 2, 'Copy row as…'); await item('As SQL'); const text = await clip();
  check('copy a row as SQL names the table', /^insert into "?public"?\."?zz_grid"?/i.test(text) && text.includes("'a3'"), text);
  sql('delete from public.zz_grid where id = 3'); sql(text); check('and that SQL runs', sql('select a from public.zz_grid where id = 3') === 'a3');
  await menuOn('a', 2, 'Copy row as…'); await item('As JSON'); const row = JSON.parse(await clip()); check('copy a row as JSON', (Array.isArray(row) ? row[0] : row).a === 'a3', await clip());
});
await step('csv formula guard', async () => {
  sql("update public.zz_grid set a = '=1+1', c = '+2+2', d = '-3', extra = '@at' where id = 1");
  await open();
  await (await cell('a', 0)).click({ button: 'right' });
  await p.getByRole('menuitem', { name: /^Copy cell Ctrl C$/ }).click(); await p.waitForTimeout(120);
  check('copying stays exact', await clip() === '=1+1', await clip());
  const exportCsv = async (guard) => {
    await p.locator('button[aria-label="More table actions"]').click();
    const download = p.waitForEvent('download');
    await p.getByRole('menuitem', { name: 'Export as CSV' }).click();
    const box = p.locator('dialog.confirm .check input');
    check('the formula guard is off by default', !(await box.isChecked()));
    if (guard) await box.check();
    await p.locator('dialog.confirm button', { hasText: 'Export' }).click();
    return readFileSync(await (await download).path(), 'utf8');
  };
  const plain = await exportCsv(false);
  check('default CSV keeps the cell exact', plain.includes(',=1+1,+2+2,-3,') && plain.includes(',7,@at\n'), plain.slice(0, 200));
  const guarded = await exportCsv(true);
  check("the setting prefixes = + - @ cells with '", guarded.includes(",'=1+1,'+2+2,'-3,") && guarded.includes(",'@at\n"), guarded.slice(0, 200));
});
check('no browser script errors', errors.length === 0, errors.slice(0, 4).join(' | '));
await browser.close(); sql(drop);
console.log(`grid browser checks: ${ok}/${all}`); process.exit(ok === all ? 0 : 1);
