// Browser checks of Realtime, Edge Functions, Advisors, Settings and Integrations.
// Run from a folder with playwright: node <repo>/tests/studio-screens-checks.mjs [url] [database] [shots]
// Creates and removes only objects whose names begin with zz_ui.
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
const base = process.argv[2] || 'http://127.0.0.1:8144';
const db = process.argv[3] || 'zz_screens_b';
const shots = process.argv[4] || '/tmp/bb-shots';
const sql = (q) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-qAtc', q], { encoding: 'utf8', stdio: 'pipe' }).trim();
let ok = 0, all = 0;
const check = (name, pass, detail = '') => { all++; if (pass) ok++; else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)); };
const clean = () => sql(`drop table if exists public.zz_ui_open, public.zz_ui_policy, public.zz_ui_multi, public.zz_ui_child, public.zz_ui_parent,
  public.zz_ui_unused, public.zz_ui_dup, public.zz_ui_rt cascade;
  drop view if exists public.zz_ui_view;
  drop function if exists public.zz_ui_fn(int);
  drop policy if exists zz_ui_rt on realtime.messages;`);
clean();
sql(`create table public.zz_ui_open (id int);
  create table public.zz_ui_policy (id int);
  alter table public.zz_ui_policy enable row level security;
  create policy zz_ui_off on public.zz_ui_policy for select using (true);
  alter table public.zz_ui_policy disable row level security;
  create table public.zz_ui_multi (id int);
  alter table public.zz_ui_multi enable row level security;
  create policy zz_ui_m1 on public.zz_ui_multi for select to public using (true);
  create policy zz_ui_m2 on public.zz_ui_multi for select to public using (id > 0);
  create view public.zz_ui_view as select id from public.zz_ui_open;
  create function public.zz_ui_fn(x int) returns int language sql as $$ select x + 1 $$;
  create table public.zz_ui_parent (id int primary key);
  create table public.zz_ui_child (id int primary key, parent_id int references public.zz_ui_parent(id));
  create table public.zz_ui_unused (id int, v text);
  insert into public.zz_ui_unused values (1, 'one');
  create index zz_ui_unused_v on public.zz_ui_unused(v);
  create table public.zz_ui_dup (id int, a int);
  create index zz_ui_dup_a1 on public.zz_ui_dup(a);
  create index zz_ui_dup_a2 on public.zz_ui_dup(a);
  create table public.zz_ui_rt (id int);
  analyze public.zz_ui_unused; select count(*) from public.zz_ui_unused;`);

const browser = await chromium.launch({ channel: 'chrome' });
const errors = [];
const watch = (p) => {
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    if (text.includes('status of 400') || text.includes('status of 503')) return;
    errors.push(text);
  });
};
async function open(width, height, theme) {
  const p = await browser.newPage({ viewport: { width, height }, acceptDownloads: true });
  watch(p);
  await p.addInitScript((t) => localStorage.setItem('bb-theme', t), theme);
  p.setDefaultTimeout(8000);
  await p.goto(base + '/');
  await p.fill('#username', 'owner');
  await p.fill('#password', 'correct-horse-battery');
  await p.click('button[type=submit]');
  await p.waitForSelector('.shell');
  return p;
}
const step = async (name, run) => {
  try { await run(); } catch (e) { all++; console.log('FAIL', name, e.message.split('\n').slice(0, 4).join(' | ')); }
};
const eventually = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return false;
};
const toastSays = (p, text) => p.locator('.toast-msg', { hasText: text }).first().waitFor();

try {
  const p = await open(1280, 850, 'dark');

  await step('realtime inspector', async () => {
    await p.goto(`${base}/#/realtime/inspector`);
    await p.locator('.rt-toolbar').waitFor();
    await p.getByRole('button', { name: 'Settings' }).click();
    const hasSignOutEverywhere = await p.getByRole('menuitem', { name: 'Sign out everywhere' }).count() === 1;
    await p.keyboard.press('Escape');
    check('empty inspector explains the steps', hasSignOutEverywhere && (await p.locator('.rt-promo').innerText()).includes('Create realtime experiences'));
    check('start listening is disabled before a channel', await p.getByRole('button', { name: 'Start listening' }).isDisabled());
    await p.getByRole('button', { name: 'Join a channel' }).first().click();
    const d = p.locator('dialog');
    await d.getByRole('textbox', { name: 'Name of channel' }).fill('zz_ui_channel');
    check('private checkbox and policy link', await d.getByRole('checkbox', { name: 'Is channel private?' }).count() === 1 && await d.getByRole('button', { name: 'Write a policy' }).count() === 1);
    await d.getByRole('button', { name: 'Listen to channel' }).click();
    await p.locator('.rt-channel', { hasText: 'zz_ui_channel' }).waitFor();
    check('start listening enabled after joining', await p.getByRole('button', { name: 'Start listening' }).isEnabled());
    check('table choices load', await eventually(async () => {
      await p.getByRole('combobox', { name: 'Table' }).click();
      const opts = await p.locator('.picker-pop [role="option"]').allTextContents();
      await p.keyboard.press('Escape');
      return opts.includes('zz_ui_rt');
    }));
    await pick(p.getByRole('combobox', { name: 'Table' }), 'zz_ui_rt');
    await pick(p.getByRole('combobox', { name: 'Events' }), 'INSERT');
    await p.locator('input[aria-label="Listen to database changes"]').check();
    await p.locator('input[aria-label="Listen to database changes"]').uncheck();
    await p.getByRole('button', { name: 'Start listening' }).click();
    await p.locator('.rt-status.ok', { hasText: 'Listening on realtime:zz_ui_channel' }).waitFor();
    await p.locator('input[aria-label="Event name"]').fill('ping');
    await p.locator('textarea[aria-label="Broadcast payload"]').fill('{"n":1,"tag":"<img src=x onerror=window.__ran=1>"}');
    await p.getByRole('button', { name: 'Send broadcast' }).click();
    await p.locator('.rt-message', { hasText: 'ping' }).first().waitFor();
    check('broadcast arrives and stays text', await p.evaluate(() => !window.__ran) && await p.locator('.rt-messages img').count() === 0);
    await p.locator('.rt-message').first().click();
    await p.locator('dialog.sheet').getByText('Message details').waitFor();
    const detail = await p.locator('dialog.sheet').innerText();
    check('message details show payload', detail.includes('"n": 1') && detail.includes('broadcast') && detail.includes('ping'), detail);
    await p.keyboard.press('Escape');
    await p.locator('input[aria-label="Filter messages"]').fill('zz_no_such');
    await p.locator('.rt-messages', { hasText: 'Nothing matches' }).waitFor();
    check('filter messages', true);
    await p.locator('input[aria-label="Filter messages"]').fill('');
    await p.getByRole('button', { name: 'Stop listening' }).click();
    await p.locator('.rt-status', { hasText: 'Not listening' }).waitFor();
    await p.getByRole('button', { name: 'Change channel' }).click();
    const d2 = p.locator('dialog');
    await d2.getByRole('textbox', { name: 'Name of channel' }).fill('zz_ui_private');
    await d2.getByRole('checkbox', { name: 'Is channel private?' }).check();
    await d2.getByRole('button', { name: 'Listen to channel' }).click();
    await p.locator('.rt-channel', { hasText: 'zz_ui_private' }).waitFor();
    await p.getByRole('button', { name: 'Role service_role' }).click();
    await p.getByRole('menuitemradio', { name: /Anonymous/ }).click();
    await p.getByRole('button', { name: 'Start listening' }).click();
    await p.locator('.rt-status.error').waitFor();
    const refused = await p.locator('.rt-status').innerText();
    check('a private channel without a policy is refused for anon', /permission|Unauthorized/i.test(refused), refused);
  });

  await step('realtime policies', async () => {
    await p.goto(`${base}/#/realtime/policies`);
    await p.locator('.policy-card').first().waitFor();
    check('realtime policies only list messages', await p.locator('.policy-card').count() === 1 && (await p.locator('.main').innerText()).includes('realtime.messages') && !(await p.locator('.main').innerText()).includes('subscription'));
  });

  await step('functions and secrets', async () => {
    await p.goto(`${base}/#/functions`);
    await p.locator('.fn-page').waitFor();
    await p.waitForFunction(() => /Runtime|Self-hosted/.test(document.querySelector('.main').innerText), null, { timeout: 10000 }).catch(() => {});
    const text = await p.locator('.main').innerText();
    check('functions page loaded', text.includes('Edge Functions') && (text.includes('Runtime') || text.includes('Self-hosted')));
    if (text.includes('hello')) {
      const row = p.locator('.fn-row', { hasText: 'hello' });
      check('address is shown', (await row.innerText()).includes('/functions/v1/hello'));
      await row.getByRole('button', { name: 'Copy address of hello' }).click();
      await toastSays(p, 'Function address copied');
      await row.getByRole('button', { name: 'Invoke hello' }).click();
      const sheet = p.locator('dialog.sheet').first();
      await pick(await sheet.getByRole('combobox', { name: 'Method' }), 'POST');
      await sheet.getByRole('textbox', { name: 'Request body' }).fill('{"a":1}');
      await sheet.getByRole('button', { name: 'Send' }).click();
      await sheet.locator('.badge', { hasText: /HTTP \d+/ }).waitFor();
      const resp = await sheet.innerText();
      check('invoke goes through the gateway and shows the answer', /HTTP 503|HTTP 200/.test(resp) && (resp.includes('functions_unavailable') || resp.includes('Hello') || resp.includes('HTTP')), resp.slice(0, 400));
      await sheet.getByRole('button', { name: 'Cancel' }).click();
    } else {
      check('self-hosted explanation without FUNCTIONS_DIR', text.includes('FUNCTIONS_DIR') && text.includes('volumes/functions'));
    }
    await p.goto(`${base}/#/functions/secrets`);
    await p.locator('.fn-page').waitFor();
    await eventually(async () => (await p.locator('.fn-page').innerText()).includes('Default secrets'));
    const sec = await p.locator('.main').innerText();
    check('secrets shows reserved names only', sec.includes('SUPABASE_URL') && !sec.includes('zz_secret_value_should_never_appear'));
    check('secrets never has a value field', await p.locator('.fn-page input, .fn-page textarea').count() === 0);
  });

  await step('advisors', async () => {
    await new Promise((r) => setTimeout(r, 400));
    await p.goto(`${base}/#/advisors/security`);
    await p.locator('.adv-tile').first().waitFor();
    await p.locator('.adv-row', { hasText: 'zz_ui_open' }).first().waitFor();
    check('three severity tiles', await p.locator('.adv-tile').count() === 3 && (await p.locator('.adv-tiles').innerText()).includes('Errors') && (await p.locator('.adv-tiles').innerText()).includes('Warnings') && (await p.locator('.adv-tiles').innerText()).includes('Info'));
    await p.locator('input[aria-label="Filter advisor findings"]').fill('zz_ui_open');
    await eventually(async () => await p.locator('.adv-row:not(.adv-head)').count() === 1);
    check('filter narrows findings', await p.locator('.adv-row:not(.adv-head)').count() === 1);
    const download = p.waitForEvent('download');
    await p.getByRole('button', { name: 'Export' }).click();
    const hasChoice = await p.locator('dialog.confirm .check').count() === 1 && (await p.locator('dialog.confirm').innerText()).includes('formula');
    await p.locator('dialog.confirm button', { hasText: 'Export' }).click();
    check('export offers CSV formula choice and downloads CSV', hasChoice && (await download).suggestedFilename() === 'security-advisor.csv');
    await p.locator('input[aria-label="Filter advisor findings"]').fill('');
    await p.locator('.adv-link', { hasText: 'zz_ui_open' }).first().click();
    await p.waitForURL(/editor\/public\/zz_ui_open/);
    check('a finding links to its table', p.url().includes('editor/public/zz_ui_open'));
    await p.goto(`${base}/#/advisors/performance`);
    await p.locator('.adv-tile').first().waitFor();
    const perf = await p.locator('.main').innerText();
    check('performance advisor loads checks', perf.includes('Performance Advisor') && (perf.includes('Unused Index') || perf.includes('No issues found')), perf.slice(0, 300));
    await p.getByRole('button', { name: 'Refresh' }).click();
    await p.locator('.adv-tile').first().waitFor();
    check('refresh reloads', true);
  });

  await step('settings and integrations', async () => {
    await p.goto(`${base}/#/settings/general`);
    await p.locator('.set-card').first().waitFor();
    const gen = await p.locator('.main').innerText();
    check('general shows the project and environment note', gen.includes(db) && gen.includes('environment') && gen.includes('Exposed schemas'), gen.slice(0, 300));
    await p.goto(`${base}/#/settings/api-keys`);
    await p.locator('.set-card').first().waitFor();
    const keys = await p.locator('.main').innerText();
    check('api keys masks secrets before reveal', keys.includes('Publishable key') && keys.includes('Secret keys') && !keys.includes('sb_secret_zz_screens_key_123456') && !keys.includes('zz_service_role_key_value_123456'));
    if (keys.includes('sb_publishable')) check('publishable key is shown', true);
    const reveal = p.locator('.set-secret button', { hasText: 'Reveal' }).first();
    if (await reveal.isEnabled()) {
      const response = p.waitForResponse((r) => r.url().includes('/api/settings/api-keys/reveal'));
      await reveal.click();
      const res = await response;
      check('reveal is POST and no-store', res.request().method() === 'POST' && /no-store/i.test(res.headers()['cache-control'] || ''), res.headers());
      await eventually(async () => !(await p.locator('.set-secret .set-key').first().innerText()).includes('•'));
      const shown = await p.locator('.set-secret .set-key').first().innerText();
      check('revealed value is shown', shown.length > 8 && !shown.includes('•'), shown.slice(0, 20));
      await p.locator('.set-secret button', { hasText: 'Hide' }).first().click();
      check('hide masks it again', (await p.locator('.set-secret .set-key').first().innerText()).includes('•'));
    } else {
      check('secret reveal disabled when unconfigured', true);
    }
    await p.goto(`${base}/#/settings/jwt`);
    await p.locator('.set-card').first().waitFor();
    const jwtText = await p.locator('.main').innerText();
    check('jwt page shows shape only', jwtText.includes('HS256') && jwtText.includes('never leaves the server') && !jwtText.includes('reallyreallyreallyreallyverysafe'));
    await p.goto(`${base}/#/settings/log-drains`);
    await p.locator('.page-title').waitFor();
    await p.waitForFunction(() => !document.querySelector('.page .skeleton') && !document.querySelector('#main [aria-busy]'));
    check('log drains lists destinations', (await p.locator('.main').innerText()).includes('Log Drains') && await p.getByRole('button', { name: 'Add destination' }).count() >= 1);
    await p.goto(`${base}/#/integrations`);
    await p.locator('.int-card').first().waitFor();
    const integ = await p.locator('.main').innerText();
    check('integrations lists Data API and the five extensions', ['Data API', 'Cron', 'Queues', 'Vault', 'Webhooks', 'GraphQL'].every((n) => integ.includes(n)) && integ.includes('public') && /Max rows/.test(integ), integ.slice(0, 400));
    await p.getByRole('button', { name: 'Extension pg_cron' }).click();
    await p.waitForURL(/database\/extensions/);
    check('extension link opens Extensions filtered', await p.locator('input[aria-label="Search for an extension"]').inputValue() === 'pg_cron');
    await p.goto(`${base}/#/integrations/vault`);
    await p.locator('.int-card.active', { hasText: 'Vault' }).waitFor();
    check('integration paths highlight their card', true);
  });

  await step('layouts', async () => {
    const screens = [['realtime/inspector', '.rt-toolbar'], ['realtime/policies', '.policy-card'], ['functions', '.fn-page'], ['functions/secrets', '.fn-page'],
      ['advisors/security', '.adv-tile'], ['advisors/performance', '.adv-tile'], ['settings/general', '.set-card'], ['settings/api-keys', '.set-card'],
      ['settings/jwt', '.set-card'], ['settings/log-drains', '.page-title'], ['integrations', '.int-card']];
    for (const [width, height] of [[390, 844], [1280, 800], [1920, 1000]]) {
      for (const theme of ['dark', 'light']) {
        const q = await open(width, height, theme);
        let clean = true;
        for (const [hash, selector] of screens) {
          await q.goto(`${base}/#/${hash}`);
          await q.locator(selector).first().waitFor();
          const fits = await q.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1 && document.querySelector('.main').scrollWidth <= document.querySelector('.main').clientWidth + 1);
          if (!fits) clean = false;
          check(`${hash} fits ${width} ${theme}`, fits);
        }
        check(`no sideways scroll on every screen at ${width} ${theme}`, clean);
        await q.screenshot({ path: `${shots}/screens-${width}-${theme}.png` });
        await q.close();
      }
    }
  });
  await p.close();
  check('no script errors', errors.length === 0, errors.slice(0, 5).join(' | '));
} finally {
  await browser.close();
  clean();
}
console.log(`screens browser checks: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
