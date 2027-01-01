// Browser checks of SQL formatting, pasting rows and resumable uploads.
// Run from a folder with playwright: cd /tmp/bb-shots && node <repo>/tests/studio-ui2-checks.mjs <url> <db> [shots]
// Creates and removes only zz_ui2 objects and a bucket named zz_ui2.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const base = process.argv[2] || 'http://127.0.0.1:8260';
const db = process.argv[3] || 'zz_ui2';
const shots = process.argv[4] || process.cwd();
const psql = (q) => execFileSync('psql', ['-U', 'supabase_admin', '-h', '127.0.0.1', '-p', '5455', '-d', db, '-qAtc', q],
  { encoding: 'utf8', env: { ...process.env, PGPASSWORD: 'spec' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)); };

const S = 'zz_ui2';
const B = 'zz_ui2';
const clean = () => {
  try { psql(`set storage.allow_delete_query = 'true'; delete from storage.objects where bucket_id = '${B}'; delete from storage.buckets where id = '${B}';`); } catch (_) { /* schema absent */ }
  psql(`drop schema if exists ${S} cascade`);
};
clean();
psql(`create schema ${S} authorization postgres; set role postgres;
  create table ${S}.items (id serial primary key, name text, age int, note text);`);

const browser = await chromium.launch({ channel: 'chrome' });
const errors = [];
const expectedNoise = /status of 4\d\d|ERR_FAILED|Failed to load resource/;
try {
  const p = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  p.setDefaultTimeout(10000);
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('console', (m) => { if (m.type() === 'error' && !expectedNoise.test(m.text())) errors.push(m.text()); });
  p.on('dialog', (d) => { errors.push(`browser dialog: ${d.message()}`); d.dismiss(); });
  await p.goto(base + '/');
  await p.fill('#username', 'owner');
  await p.fill('#password', 'correct-horse-battery');
  await p.click('button[type=submit]');
  await p.waitForSelector('.shell');

  const login = await p.request.post(base + '/api/login', { headers: { 'x-bloodbase': '1' }, data: { username: 'owner', password: 'correct-horse-battery' } });
  const cookie = (login.headers()['set-cookie'] ?? '').split(';')[0];
  const shot = (name) => p.screenshot({ path: `${shots}/ui2-${name}.png` });
  const noOverflow = () => p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  const step = async (name, run) => {
    try { await run(); check(name, true); }
    catch (err) { check(name, false, err.message.split('\n').slice(0, 3).join(' | ')); await shot(`fail-${name.replace(/\W+/g, '-')}`); }
  };
  const pasteText = (text, selector = '.grid') => p.evaluate(({ text, selector }) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    const target = document.querySelector(selector);
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    target.dispatchEvent(ev);
  }, { text, selector });
  const sheet = () => p.locator('dialog.sheet').last();

  // ---- 1. SQL format and one-step undo ------------------------------------
  await step('format and undo', async () => {
    await p.goto(`${base}/#/sql/new`);
    const editor = p.locator('.sql-editorpane textarea');
    await editor.waitFor();
    const messy = 'SELECT id, (SELECT max(age) FROM zz_ui2.items) AS m FROM zz_ui2.items WHERE id IN (1,2,3) ORDER BY id DESC;\n\nSELECT 2;';
    await editor.fill(messy);
    await editor.evaluate((t) => { t.focus(); t.setSelectionRange(10, 10); });
    await p.getByRole('button', { name: 'Format', exact: true }).click();
    const once = await editor.inputValue();
    check('keywords lower case and clauses on lines', once.includes('select\n') && once.includes('\nfrom ') && once.includes('\nwhere ') && !once.includes('SELECT'), once);
    check('sub-select and list indented', once.includes('    select max(age)') && once.includes('  1,\n  2,\n  3'), once);
    check('blank-separated statements stay apart', once.includes('\n\nselect\n  2;'), once);
    check('cursor did not jump to the end', await editor.evaluate((t) => t.selectionStart < t.value.length));
    await shot('format-1280');

    await editor.evaluate((t) => { t.focus(); t.setSelectionRange(4, 4); });
    await editor.press('Control+Shift+F');
    check('keyboard shortcut formats', await editor.inputValue() === once, await editor.inputValue());
    await editor.press('Control+z');
    check('one undo restores the old text', await editor.inputValue() === messy, await editor.inputValue());

    await editor.fill('SELECT \'unfinished');
    await p.getByRole('button', { name: 'Format', exact: true }).click();
    check('unfinished quote is left alone with a message',
      await editor.inputValue() === 'SELECT \'unfinished' && await p.locator('.toast', { hasText: 'unfinished string' }).count() >= 1);

    await editor.fill(messy);
    await p.getByRole('button', { name: 'Format', exact: true }).click();
    await p.locator('.toast button').first().click().catch(() => {});
    await p.setViewportSize({ width: 390, height: 844 });
    check('SQL editor fits 390 px', await noOverflow());
    await shot('format-390');
    await p.setViewportSize({ width: 1280, height: 800 });
  });

  // ---- 2. Paste into the grid ---------------------------------------------
  await step('paste rows', async () => {
    await p.goto(`${base}/#/editor/${S}/items`);
    await p.waitForSelector('.grid');
    await p.locator('.grid').focus();
    const tsv = 'id\tname\tage\tnote\n10\t"Ann\nB"\t30\t"tab\there"\n11\tBob\t\t';
    await pasteText(tsv);
    await sheet().waitFor();
    check('preview opens with header mapping', (await sheet().getByRole('combobox', { name: 'Column 1 target' }).innerText()).trim() === 'id');
    check('preview names row count and first rows', (await sheet().innerText()).includes('2 rows') && (await sheet().innerText()).includes('Ann'), await sheet().innerText());
    check('empty text cell is "", empty age is NULL', (await sheet().innerText()).includes('NULL'));
    await shot('paste-1280');
    await sheet().getByRole('button', { name: 'Insert rows' }).click();
    await p.waitForFunction(() => !document.querySelector('dialog.sheet'));
    const first = psql(`select id, name, age is null, note from ${S}.items where id = 10`);
    check('header paste inserted quoted line breaks and tabs', first.includes('Ann\nB') && first.includes('tab\there'), JSON.stringify(first));
    check('empty integer cell became NULL', psql(`select age is null, note = '' from ${S}.items where id = 11`) === 't|t');

    // Positional paste from the selected cell.
    await p.locator('.grid-cell[data-r="0"][data-c="1"]').click();
    await pasteText('Cara\t40\tx\nDan\t50\ty');
    await sheet().waitFor();
    const chosen = await sheet().locator('.paste-map button[role="combobox"]').allInnerTexts();
    check('positional paste starts at the selected column', chosen[0].includes('name') && chosen[1].includes('age') && chosen[2].includes('note'), chosen);
    await sheet().getByRole('button', { name: 'Insert rows' }).click();
    await p.waitForFunction(() => !document.querySelector('dialog.sheet'));
    check('positional rows inserted', psql(`select count(*) from ${S}.items where name in ('Cara','Dan') and age in (40,50)`) === '2');

    // One bad row: PostgreSQL message and row number, all or none.
    await p.locator('.grid').focus();
    await pasteText('id\tname\tage\n12\tOk\t1\n10\tDup\t2');
    await sheet().waitFor();
    await sheet().getByRole('button', { name: 'Insert rows' }).click();
    await sheet().locator('.error-box', { hasText: 'Row 2' }).waitFor();
    check('bad row shows its number and PostgreSQL message', (await sheet().locator('.error-box').innerText()).includes('duplicate key'), await sheet().locator('.error-box').innerText());
    check('nothing inserted on failure', psql(`select count(*) from ${S}.items where name = 'Dup'`) === '0');
    await shot('paste-error-1280');

    await p.setViewportSize({ width: 390, height: 844 });
    check('paste sheet fits 390 px', await noOverflow());
    await shot('paste-390');
    await p.keyboard.press('Escape');
    await p.evaluate(() => document.querySelectorAll('dialog').forEach((d) => d.remove()));
    await p.setViewportSize({ width: 1280, height: 800 });
  });

  // ---- 3. Storage: resumable upload, pause, resume, cut, cancel ------------
  await p.request.post(base + '/api/storage/bucket', { headers: { cookie, 'x-bloodbase': '1' }, data: { id: B, name: B, public: false } });
  await p.goto(`${base}/#/storage/files`);
  await p.locator('.bucket-name', { hasText: B }).click();
  await p.waitForSelector('input[aria-label="Files to upload"]', { state: 'attached' });
  const upload = p.locator('input[aria-label="Files to upload"]');
  const bufs = (mb, fill) => Buffer.alloc(mb * 1024 * 1024, fill);
  const entry = (name) => p.locator('.file-name', { hasText: name }).last();

  await step('20 MB upload paused and resumed', async () => {
    await upload.setInputFiles({ name: 'big-20.bin', mimeType: 'application/octet-stream', buffer: bufs(20, 65) });
    const row = p.locator('.upload', { hasText: 'big-20.bin' });
    await row.getByRole('button', { name: 'Pause' }).waitFor();
    check('percent shown while sending', /\d+% of 20 MB/.test(await row.innerText()), await row.innerText());
    await row.getByRole('button', { name: 'Pause' }).click();
    await row.getByText('Paused').waitFor();
    await shot('tus-paused-1280');
    await row.getByRole('button', { name: 'Resume' }).click();
    await row.getByText('Uploaded').waitFor();
    check('20 MB object stored', psql(`select (metadata->>'size')::bigint from storage.objects where bucket_id = '${B}' and name = 'big-20.bin'`) === String(20 * 1024 * 1024));
  });

  await step('upload cut off by a broken connection, then resumed', async () => {
    let patches = 0, attempts = 0, cut = false;
    p.on('request', (r) => { if (r.method() === 'PATCH' && r.url().includes('/api/storage/upload/resumable/')) patches++; });
    await p.route('**/api/storage/upload/resumable/**', async (route) => {
      if (route.request().method() === 'PATCH' && ++attempts === 2 && !cut) { cut = true; await route.abort('failed'); }
      else await route.continue();
    });
    await upload.setInputFiles({ name: 'cut-8.bin', mimeType: 'application/octet-stream', buffer: bufs(8, 66) });
    const row = p.locator('.upload', { hasText: 'cut-8.bin' });
    await row.getByRole('button', { name: 'Resume' }).waitFor();
    check('broken connection offers resume', cut && (await row.innerText()).includes('The connection was lost'), await row.innerText());
    await p.unroute('**/api/storage/upload/resumable/**');
    await row.getByRole('button', { name: 'Resume' }).click();
    await row.getByText('Uploaded').waitFor();
    check('cut upload finished from the server offset', patches >= 3 && psql(`select (metadata->>'size')::bigint from storage.objects where bucket_id = '${B}' and name = 'cut-8.bin'`) === String(8 * 1024 * 1024), String(patches));
  });

  await step('cancel removes the unfinished upload', async () => {
    let id = '';
    p.on('response', (r) => {
      if (r.request().method() === 'POST' && r.url().includes('/api/storage/upload/resumable') && r.status() === 201) {
        id = (r.headers()['location'] || '').split('/').pop() || '';
      }
    });
    await p.route('**/api/storage/upload/resumable/*', async (route) => {
      if (route.request().method() === 'PATCH') return; // never answer, so the upload stays open
      await route.continue();
    });
    await upload.setInputFiles({ name: 'cancel-20.bin', mimeType: 'application/octet-stream', buffer: bufs(20, 67) });
    const row = p.locator('.upload', { hasText: 'cancel-20.bin' });
    await row.getByRole('button', { name: 'Cancel' }).waitFor();
    for (let i = 0; i < 50 && !id; i++) await p.waitForTimeout(100);
    await row.getByRole('button', { name: 'Cancel' }).click();
    await row.getByText('Cancelled').waitFor();
    await p.unroute('**/api/storage/upload/resumable/*');
    await p.waitForTimeout(200);
    const head = await p.request.head(`${base}/api/storage/upload/resumable/${id}`, { headers: { cookie, 'x-bloodbase': '1', 'Tus-Resumable': '1.0.0' } });
    check('cancel removed the unfinished upload on the server', head.status() === 404, `${id} -> ${head.status()}`);
    check('cancelled file was not stored', psql(`select count(*) from storage.objects where bucket_id = '${B}' and name = 'cancel-20.bin'`) === '0');
    await shot('tus-cancel-1280');
    await p.setViewportSize({ width: 390, height: 844 });
    check('Storage fits 390 px', await noOverflow());
    await shot('tus-390');
    await p.setViewportSize({ width: 1280, height: 800 });
  });

  check('no console errors', errors.length === 0, errors.join(' | '));
} finally {
  await browser.close();
  clean();
}
console.log(`UI2 browser checks: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
