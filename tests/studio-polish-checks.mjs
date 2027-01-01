// Polish checks: the custom select (keyboard and mouse), running queries with cancel, SQL chart,
// RLS trigger notice, and the shared visual finish in dark/light at 1280 and 1024.
// Usage: cd /tmp/bb-shots && node <repo>/tests/studio-polish-checks.mjs [url] [database] [shots]
import { createRequire } from 'node:module';
import { spawn, execFileSync } from 'node:child_process';

const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const base = process.argv[2] || 'http://127.0.0.1:8144';
const db = process.argv[3] || 'meta_b';
const shots = process.argv[4] || '/tmp/bb-shots';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-d', db, '-qAtc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 400) : JSON.stringify(detail).slice(0, 400)); };
const step = async (name, fn) => { try { await fn(); } catch (e) { check(name + ' threw', false, String(e)); } };

const TRIGGER = 'bloodbase_enable_rls_on_new_tables';
sql(`drop event trigger if exists ${TRIGGER}; drop function if exists public.${TRIGGER}(); drop table if exists public.zz_polish_rls;`);
const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) });
const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
check('dashboard login', login.status === 200 && !!cookie);

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const errors = [];
const context = await browser.newContext({ viewport: { width: 1280, height: 760 }, colorScheme: 'dark' });
const p = await context.newPage();
p.on('pageerror', (e) => errors.push(String(e)));
await p.goto(base + '/', { waitUntil: 'domcontentloaded' });
await p.evaluate(async () => { await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) }); });
await p.reload();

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

// ---- global finish --------------------------------------------------------
await step('shared finish', async () => {
  await p.goto(base + '/#/database/tables', { waitUntil: 'domcontentloaded' });
  await p.locator('.db-card').waitFor();
  const style = await p.evaluate(() => {
    const h1 = getComputedStyle(document.querySelector('.page-title'));
    const side = getComputedStyle(document.querySelector('.side-title'));
    const group = getComputedStyle(document.querySelector('.side-group'));
    const btn = getComputedStyle(document.querySelector('.btn'));
    const search = getComputedStyle(document.querySelector('input[type="search"]'));
    const card = document.querySelector('.db-card').getBoundingClientRect();
    const main = document.querySelector('.main').getBoundingClientRect();
    return {
      h1: [h1.fontSize, h1.fontWeight], side: [side.fontSize, side.fontWeight],
      group: [group.fontFamily.split(',')[0], group.textTransform, group.fontWeight],
      btnHeight: Math.round(document.querySelector('.btn').getBoundingClientRect().height),
      searchIcon: !!search.backgroundImage && search.backgroundImage.includes('svg'),
      cardLeft: Math.round(card.left - main.left), cardRight: Math.round(main.right - card.right),
      nativeSelects: document.querySelectorAll('select').length,
      magnifiers: [...document.querySelectorAll('input[type="search"]')].every((i) => getComputedStyle(i).backgroundImage.includes('svg'))
    };
  });
  check('page title is medium and 22px', style.h1[0] === '22px' && style.h1[1] === '500', style.h1);
  check('side heading is medium and 13px', style.side[0] === '13px' && style.side[1] === '500', style.side);
  check('side groups are light monospace capitals', /mono|Source Code/i.test(style.group[0]) && style.group[1] === 'uppercase' && Number(style.group[2]) <= 450, style.group);
  check('buttons are compact', style.btnHeight <= 28, style.btnHeight);
  check('search fields have a magnifier', style.searchIcon && style.magnifiers);
  check('limited content is centred', Math.abs(style.cardLeft - style.cardRight) <= 2 && style.cardLeft >= 35, [style.cardLeft, style.cardRight]);
  check('no native select boxes', style.nativeSelects === 0, style.nativeSelects);
  const widths = await p.evaluate(() => ({ select: Math.round(document.querySelector('.picker-btn').getBoundingClientRect().height) }));
  check('combobox matches control height', widths.select === 26, widths);
  await p.screenshot({ path: `${shots}/polish-tables-dark.png` });

  await p.goto(base + '/#/auth/users', { waitUntil: 'domcontentloaded' });
  await p.locator('.users-table thead th').first().waitFor();
  check('users header stays visible when empty', await p.locator('.users-table thead th').count() >= 5);
  check('users empty icon', await p.locator('.users-empty > svg.glyph').count() === 1);
  check('users refresh is an icon button', await p.getByRole('button', { name: 'Refresh' }).count() === 1);
  const row = await p.locator('.users-tools').boundingBox();
  check('users controls in one row at 1280', row && row.height <= 30, row);
  const full = await p.evaluate(() => Math.round(document.querySelector('.users').getBoundingClientRect().width));
  check('users edge to edge', full >= 920, full);

  await p.goto(base + '/#/overview', { waitUntil: 'domcontentloaded' });
  const home = await p.evaluate(() => {
    const box = document.querySelector('.page.home');
    const r = box.getBoundingClientRect();
    const s = getComputedStyle(box);
    return [Math.round(r.left + parseFloat(s.paddingLeft)), Math.round(box.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight))];
  });
  check('home starts at the left edge with full width', home[0] === 88 && home[1] === 1152, home);

  await p.goto(base + '/#/storage/files', { waitUntil: 'domcontentloaded' });
  check('storage has Buckets and Policies tabs', await p.getByRole('tab', { name: 'Buckets' }).count() === 1 && await p.getByRole('tab', { name: 'Policies' }).count() === 1);
  await p.getByRole('button', { name: /View running queries/ }).count();
});

// ---- select component: keyboard and mouse ---------------------------------
await step('select component', async () => {
  await p.goto(base + '/#/database/tables', { waitUntil: 'domcontentloaded' });
  await p.locator('.db-tools .picker-btn').first().waitFor();
  const schema = p.getByRole('combobox', { name: 'Schema' });
  const parts = await schema.evaluate((n) => ({
    label: n.querySelector('.picker-label')?.textContent,
    labelColor: n.querySelector('.picker-label') ? getComputedStyle(n.querySelector('.picker-label')).color : '',
    value: n.querySelector('.picker-value')?.textContent,
    valueColor: n.querySelector('.picker-value') ? getComputedStyle(n.querySelector('.picker-value')).color : '',
    chevron: !!n.querySelector('.picker-chevron'),
    expanded: n.getAttribute('aria-expanded'),
    haspopup: n.getAttribute('aria-haspopup')
  }));
  check('schema select reads label dim and value bright with chevron', parts.label === 'schema' && parts.value === 'public' && parts.labelColor !== parts.valueColor && parts.chevron, parts);
  check('combobox roles', parts.haspopup === 'listbox' && parts.expanded === 'false');

  // Mouse: open, search (>8 schemas), check mark at chosen, outside click closes.
  await schema.click();
  await p.getByRole('listbox').waitFor();
  check('search field for more than 8 entries', await p.getByRole('searchbox', { name: 'Search options' }).count() === 1);
  check('check mark at chosen option', await p.locator('.picker-option.chosen .picker-check svg').count() === 1);
  await p.getByRole('searchbox', { name: 'Search options' }).fill('zz_no_such_schema');
  check('search filters options', await p.locator('.picker-option').count() === 0);
  await p.keyboard.press('Escape');
  check('Escape restores focus to the trigger', await schema.evaluate((n) => n === document.activeElement) && await schema.getAttribute('aria-expanded') === 'false');

  // Keyboard: arrows, Home/End, type to find, Enter, outside click.
  await schema.focus();
  await p.keyboard.press('ArrowDown');
  await p.getByRole('listbox').waitFor();
  await p.keyboard.press('Home');
  await p.keyboard.press('ArrowDown');
  await p.keyboard.press('Enter');
  const afterKeys = await schema.textContent();
  check('arrows, Home and Enter choose an option', afterKeys.includes('extensions') && !afterKeys.includes('public'), afterKeys);
  await schema.focus();
  await p.keyboard.type('pub');
  await p.keyboard.press('Enter');
  check('type to find picks matching option', (await schema.textContent()) === 'schemapublic', await schema.textContent());
  await schema.click();
  await p.getByRole('listbox').waitFor();
  await p.keyboard.press('End');
  await p.keyboard.press('Escape');
  check('End and Escape do not change the value', (await schema.textContent()) === 'schemapublic');
  await schema.click();
  const box = await p.getByRole('listbox').boundingBox();
  check('popup stays inside the viewport', box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 1280 && box.y + box.height <= 760, box);
  await p.mouse.click(700, 700);
  check('outside click closes the popup', await p.getByRole('listbox').count() === 0);
  const focus = await p.evaluate(() => { const n = document.querySelector('.picker-btn'); n.focus(); return getComputedStyle(n).outlineStyle; });
  check('keyboard focus is visible', focus !== 'none', focus);
});

// ---- chart ----------------------------------------------------------------
await step('chart', async () => {
  await p.goto(base + '/#/sql', { waitUntil: 'domcontentloaded' });
  await p.locator('.sqe-input').waitFor();
  await p.locator('.sqe-input').fill('select g as n, g * 2 as doubled from generate_series(1, 6) g');
  await p.locator('.sql-run').click();
  await p.locator('.data-row').first().waitFor();
  check('Results tab is active after a run', await p.getByRole('tab', { name: 'Results' }).getAttribute('aria-selected') === 'true');
  await p.getByRole('tab', { name: 'Chart' }).click();
  await p.locator('.sql-chart-svg').waitFor();
  check('chart draws bars from the chosen column', await p.locator('.chart-bar').count() === 6);
  const selects = p.locator('.sql-chart .picker-btn');
  check('chart has category and value pickers', await selects.count() === 2);
  await pick(selects.nth(1), 'doubled');
  check('chart follows the chosen value column', (await p.locator('.sql-chart-svg').getAttribute('aria-label')).includes('doubled'));
  await p.getByRole('button', { name: 'Line', exact: true }).click();
  check('chart switches to a line', await p.locator('.chart-line').count() === 1 && await p.locator('.chart-bar').count() === 0);
  await p.screenshot({ path: `${shots}/polish-chart.png` });
});

// ---- running queries and cancel -------------------------------------------
await step('running queries', async () => {
  const child = spawn('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-d', db, '-Atc', 'select pg_sleep(25)'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => { output += d.toString(); });
  child.stderr.on('data', (d) => { output += d.toString(); });
  try {
    await p.getByRole('button', { name: 'View running queries' }).click();
    await p.locator('.side-panel').waitFor();
    await p.locator('.rq-row').first().waitFor({ timeout: 10000 });
    const rows = await p.locator('.rq-row').allTextContents();
    check('only the external query is listed', rows.length >= 1 && rows.every((t) => !t.includes('bloodbase') && !t.includes('bb-run-')), rows);
    await p.locator('.rq-row').first().getByRole('button', { name: 'Cancel' }).click();
    await p.locator('dialog.confirm').waitFor();
    await p.locator('dialog.confirm').getByRole('button', { name: 'Cancel query' }).click();
    await p.waitForFunction(() => !document.querySelector('.rq-row'), null, { timeout: 10000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    check('cancel calls pg_cancel_backend', output.includes('canceling statement due to user request'), output);
    await p.locator('.side-panel .panel-head button').click();
  } finally {
    if (!child.killed) child.kill();
  }
});

// ---- RLS notice -----------------------------------------------------------
await step('RLS notice', async () => {
  await p.evaluate(() => localStorage.removeItem('bb-rls-notice'));
  await p.goto(base + '/#/database/tables', { waitUntil: 'domcontentloaded' });
  await p.locator('.db-notice').waitFor();
  check('notice offers to set up the RLS trigger', await p.getByRole('button', { name: 'Set up trigger' }).count() === 1);
  await p.getByRole('button', { name: 'Set up trigger' }).click();
  await p.locator('dialog.confirm input[type="checkbox"]').check();
  await p.getByRole('button', { name: 'Run SQL' }).click();
  const pre = await p.locator('dialog.modal pre').textContent();
  check('notice shows the SQL', pre.includes('create event trigger') && pre.includes('enable row level security') && pre.includes(TRIGGER));
  await p.getByRole('button', { name: 'Install trigger' }).click();
  await p.waitForFunction(() => !document.querySelector('dialog.modal'), null, { timeout: 10000 });
  check('owner confirmed and installed the trigger', sql(`select count(*) from pg_event_trigger where evtname = '${TRIGGER}'`) === '1');
  sql('create table public.zz_polish_rls (id int)');
  check('new table gets row level security', ['t', 'true'].includes(sql("select relrowsecurity::text from pg_class where relname = 'zz_polish_rls'")));
  sql(`drop table if exists public.zz_polish_rls; drop event trigger if exists ${TRIGGER}; drop function if exists public.${TRIGGER}();`);
});

// ---- themes and narrow width ----------------------------------------------
await step('themes and 1024', async () => {
  await p.goto(base + '/#/database/tables', { waitUntil: 'domcontentloaded' });
  await p.evaluate(() => document.documentElement.dataset.theme = 'light');
  await p.waitForTimeout(150);
  const light = await p.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check('light theme renders', light === 'rgb(253, 253, 253)', light);
  await p.screenshot({ path: `${shots}/polish-tables-light.png` });
  await p.evaluate(() => document.documentElement.dataset.theme = 'dark');
  await p.setViewportSize({ width: 1024, height: 760 });
  for (const route of ['database/tables', 'auth/users', 'storage/files', 'sql', 'editor', 'logs/explorer']) {
    await p.goto(base + `/#/${route}`, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(200);
    const fit = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: innerWidth, msw: document.querySelector('.main').scrollWidth, mcw: document.querySelector('.main').clientWidth }));
    check(`1024 ${route}: no sideways scroll`, fit.sw <= fit.iw && fit.msw <= fit.mcw + 2, fit);
  }
  await p.screenshot({ path: `${shots}/polish-1024.png` });
});

await p.goto(base + '/#/auth/policies?schema=public', { waitUntil: 'domcontentloaded' });
await p.waitForTimeout(400);
check('the address of Policies known from Supabase works', (await p.locator('h1').first().textContent()).trim() === 'Policies' && p.url().endsWith('#/database/policies?schema=public'), p.url());
await p.goto(base + '/#/constructor', { waitUntil: 'domcontentloaded' });
await p.waitForTimeout(200);
check('an unknown address says so', (await p.locator('h1').first().textContent()).trim() === 'Not found', p.url());

check('no browser script errors', errors.length === 0, errors.slice(0, 5).join(' | '));
await browser.close();
console.log(`polish browser checks: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
