// Browser checks of the Storage screens. Run from a folder where playwright is installed:
//   cd /tmp/bb-shots && node <repo>/tests/studio-storage-checks.mjs <url> <db>
// Makes and removes only buckets whose names begin with zz_ui.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const base = process.argv[2] || 'http://127.0.0.1:8148';
const db = process.argv[3] || 'zz_studio_d';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-Atc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, detail); };
const clean = () => { try { sql("set storage.allow_delete_query = 'true'; delete from storage.objects where bucket_id like 'zz\\_ui%'; delete from storage.buckets where id like 'zz\\_ui%'"); } catch (_) { /* no schema yet */ } };
const count = (where) => sql(`select count(*) from storage.objects where bucket_id like 'zz\\_ui%' and ${where}`);

const b = await chromium.launch({ channel: 'chrome' });
const errors = [];
let dialogs = 0;
async function open(width, height, theme) {
  const p = await (await b.newContext({ viewport: { width, height } })).newPage();
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('console', (m) => { if (m.type() === 'error' && !/status of 4\d\d|Blocked script execution/.test(m.text())) errors.push(m.text()); });
  p.on('dialog', (d) => { dialogs++; d.dismiss(); });
  p.context().on('page', (other) => other.on('dialog', (d) => { dialogs++; d.dismiss(); }));
  await p.addInitScript((t) => localStorage.setItem('bb-theme', t), theme);
  p.setDefaultTimeout(8000);
  await p.goto(base + '/');
  await p.fill('#username', 'owner');
  await p.fill('#password', 'correct-horse-battery');
  await p.click('button[type=submit]');
  await p.waitForSelector('.topbar');
  return p;
}
let page0;
const step = async (name, run) => { try { await run(); } catch (e) { await page0?.screenshot({ path: `${process.cwd()}/own-fail.png` }); all++; console.log('FAIL', name, e.message.split('\n').slice(0, 4).join(' | ')); } };
const shot = (p, name) => p.screenshot({ path: `${process.cwd()}/own-${name}.png` });
const noSideways = (p) => p.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.main, main, .files, .users')].every((m) => m.scrollWidth <= m.clientWidth + 1));
const entry = (p, name) => p.locator('.file-name', { hasText: name }).last();
const eventually = async (what, want) => { for (let i = 0; i < 60 && what() !== want; i++) await new Promise((r) => setTimeout(r, 100)); return what() === want; };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpBOQAAAABJRU5ErkJggg==', 'base64');
const evil = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" onload="alert(1)"><script>alert(2)</script><rect width="20" height="20" fill="red"/></svg>';

try {
  const p = await open(1280, 800, 'dark'); page0 = p;
  await p.goto(`${base}/#/storage/files`);
  await p.waitForSelector('.users-table table, .users-table .empty');
  clean();
  await p.reload();

  await step('new bucket', async () => {
    await p.getByRole('button', { name: 'New bucket' }).first().click();
    await p.getByLabel('Bucket name').fill('zz_ui files');
    await p.getByRole('button', { name: /^Create/ }).click();
    await p.locator('.bucket-name', { hasText: 'zz_ui files' }).click();
    await p.getByText('This folder is empty').first().waitFor();
    check('new bucket', true);
  });
  await step('upload', async () => {
    await p.getByLabel('Files to upload').setInputFiles([
      { name: 'dot.png', mimeType: 'image/png', buffer: png },
      { name: 'evil.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(evil) },
      { name: 'evil.html', mimeType: 'text/html', buffer: Buffer.from('<b id="boom">bold</b><script>alert(3)</script>') },
      { name: 'bad#name.txt', mimeType: 'text/plain', buffer: Buffer.from('x') }
    ]);
    await entry(p, 'dot.png').waitFor();
    await p.getByText('1 upload failed').waitFor();
    check('upload, a bad name is listed as failed', await eventually(() => count('true'), '3'));
    await p.locator('.uploads').getByRole('button', { name: 'Close' }).click();
  });
  await step('drop', async () => {
    const transfer = await p.evaluateHandle(() => { const t = new DataTransfer(); t.items.add(new File(['dropped'], 'dropped.txt', { type: 'text/plain' })); return t; });
    await p.locator('.files').dispatchEvent('drop', { dataTransfer: transfer });
    await entry(p, 'dropped.txt').waitFor();
    check('drop', true);
  });
  await step('cancel an upload', async () => {
    await p.route('**/slow.txt', () => { /* never answered */ });
    await p.getByLabel('Files to upload').setInputFiles({ name: 'slow.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
    await p.locator('.uploads').getByRole('button', { name: 'Cancel', exact: true }).click();
    await p.locator('.uploads', { hasText: 'Cancelled' }).waitFor();
    check('cancel', count("name = 'slow.txt'") === '0');
    await p.unroute('**/slow.txt');
    await p.locator('.uploads').getByRole('button', { name: 'Close' }).click();
  });
  await step('previews', async () => {
    await entry(p, 'evil.svg').click();
    await p.locator('.preview-box img').waitFor();
    await entry(p, 'evil.html').click();
    await p.waitForFunction(() => document.querySelector('.preview-box pre')?.textContent.includes('<script>'));
    check('html shows as text', await p.locator('#boom').count() === 0);
    await entry(p, 'dot.png').click();
    await p.waitForFunction(() => document.querySelector('.preview-box img')?.naturalWidth === 1);
    await shot(p, 'files-preview');
    for (const name of ['evil.svg', 'evil.html']) {
      const tab = await p.context().newPage();
      tab.on('dialog', (d) => { dialogs++; d.dismiss(); });
      await tab.goto(`${base}/api/storage/object/zz_ui%20files/${name}`);
      await tab.waitForTimeout(400);
      await tab.close();
    }
    check('an opened file runs nothing', dialogs === 0, String(dialogs));
  });
  await step('new folder, move, rename', async () => {
    await p.getByRole('button', { name: 'New folder' }).click();
    await p.getByLabel('Folder name').fill('../x');
    await p.getByRole('button', { name: /Create folder/ }).click();
    await p.locator('.field-error', { hasText: '/' }).waitFor();
    await p.getByLabel('Folder name').fill('sub');
    await p.getByRole('button', { name: /Create folder/ }).click();
    await entry(p, 'sub').waitFor();
    check('new folder', count("name = 'sub/.emptyFolderPlaceholder'") === '1');
    await p.getByRole('checkbox', { name: 'Choose dot.png' }).check();
    await p.getByRole('button', { name: 'Move', exact: true }).first().click();
    await p.getByLabel('To folder').fill('sub');
    await p.getByRole('button', { name: /^Move/ }).last().click();
    check('move', await eventually(() => count("name = 'sub/dot.png'"), '1'));
    await p.getByRole('button', { name: 'Actions for sub' }).click();
    await p.getByRole('menuitem', { name: 'Rename' }).click();
    await p.getByLabel('Name', { exact: true }).fill('renamed');
    await p.getByRole('button', { name: /^Rename/ }).click();
    check('rename a folder', await eventually(() => count("name like 'renamed/%'"), '2'));
  });
  await step('delete a folder', async () => {
    await p.getByRole('button', { name: 'Actions for renamed' }).click();
    await p.getByRole('menuitem', { name: 'Delete' }).click();
    await p.locator('dialog.confirm').getByRole('button', { name: 'Delete' }).click();
    check('delete a folder', await eventually(() => count("name like 'renamed/%'"), '0'));
  });
  await step('list view, search and 10,000 files', async () => {
    sql("insert into storage.objects(bucket_id, name, metadata, version) select 'zz_ui files', 'many/f' || lpad(i::text, 5, '0') || '.txt', '{\"size\": 1, \"mimetype\": \"text/plain\"}', gen_random_uuid()::text from generate_series(1,10000) i");
    await p.goto(`${base}/#/storage/files?bucket=zz_ui%20files&path=many`);
    await entry(p, 'f00001.txt').waitFor();
    const started = Date.now();
    await p.getByRole('button', { name: 'List', exact: true }).click();
    await p.locator('.users-table tbody tr').first().waitFor();
    check('a page of 100 of 10,000', await p.locator('.users-table tbody tr').count() === 100 && Date.now() - started < 3000, `${Date.now() - started} ms`);
    await p.getByRole('button', { name: 'Next' }).click();
    await entry(p, 'f00101.txt').waitFor();
    await p.getByLabel('Search in this folder').fill('f09999');
    await p.waitForFunction(() => document.querySelectorAll('.users-table tbody tr').length === 1);
    check('search in a folder', true);
    await p.getByLabel('Search in this folder').fill('');
    await p.getByRole('button', { name: 'Columns', exact: true }).click();
    await p.locator('.files-column').nth(1).getByRole('button', { name: 'Load more' }).click();
    await p.waitForFunction(() => document.querySelectorAll('.files-column')[1]?.querySelectorAll('.file-row').length === 200);
    check('columns load more', true);
  });
  await step('policies by bucket', async () => {
    await p.goto(`${base}/#/storage/policies`);
    const card = p.locator('.policy-card[aria-label="Bucket zz_ui files"]');
    await card.getByRole('button', { name: 'Create policy' }).click();
    await p.getByLabel('Policy name').fill('zz_ui read');
    check('a new policy starts with the bucket', (await p.getByLabel('SQL expression for the using clause').inputValue()) === "bucket_id = 'zz_ui files'");
    await p.getByRole('button', { name: /Save policy/ }).click();
    await card.getByText('zz_ui read').waitFor();
    check('policy listed under its bucket', sql("select count(*) from pg_policies where schemaname='storage' and policyname='zz_ui read'") === '1');
    await card.getByRole('button', { name: 'Actions for policy zz_ui read' }).click();
    await p.getByRole('menuitem', { name: 'Delete policy' }).click();
    await p.locator('dialog.confirm').getByRole('button', { name: 'Delete' }).click();
    check('policy deleted', await eventually(() => sql("select count(*) from pg_policies where policyname='zz_ui read'"), '0'));
  });
  await step('widths and themes', async () => {
    for (const [w, h, theme] of [[390, 800, 'light'], [1280, 800, 'dark'], [1920, 1000, 'light']]) {
      const s = await open(w, h, theme);
      await s.goto(`${base}/#/storage/files`);
      await s.locator('.bucket-name', { hasText: 'zz_ui files' }).waitFor();
      check(`buckets: no sideways scroll at ${w}`, await noSideways(s));
      await shot(s, `buckets-${w}-${theme}`);
      await s.locator('.bucket-name', { hasText: 'zz_ui files' }).click();
      await entry(s, 'evil.html').click();
      await s.locator('.preview-box pre').waitFor();
      check(`files: no sideways scroll at ${w}`, await noSideways(s));
      await shot(s, `files-${w}-${theme}`);
      await s.goto(`${base}/#/storage/policies`);
      await s.locator('.policy-card').first().waitFor();
      check(`policies: no sideways scroll at ${w}`, await noSideways(s));
      await s.context().close();
    }
  });
  await step('delete the bucket', async () => {
    await p.goto(`${base}/#/storage/files`);
    await p.getByRole('button', { name: 'Actions for bucket zz_ui files' }).click();
    await p.getByRole('menuitem', { name: 'Delete bucket' }).click();
    const go = p.locator('dialog.modal').getByRole('button', { name: 'Delete bucket' });
    check('delete needs the name', await go.isDisabled());
    await p.getByLabel('Bucket name').fill('zz_ui files');
    await go.click();
    check('delete the bucket', await eventually(() => sql("select count(*) from storage.buckets where id = 'zz_ui files'"), '0'));
  });
} finally {
  clean();
  await b.close();
}
check('no script errors', errors.length === 0, errors.slice(0, 5).join(' | '));
console.log(`${ok}/${all} storage browser checks passed`);
process.exit(ok === all ? 0 : 1);
