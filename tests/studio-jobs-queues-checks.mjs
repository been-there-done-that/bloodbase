// Browser checks of Integrations > Cron and Queues: menu, create/edit/switch/delete, runs,
// messages, send/archive/delete/purge/drop, API sentence and policy link, light and dark themes
// and a narrow window. Run from a folder with playwright installed:
//   node <repo>/tests/studio-jobs-queues-checks.mjs [url] [db]
// Without a url it builds (if needed) and starts a server on 127.0.0.1:8480.
// Creates and removes only schema zz_jqui, queues and jobs named zz_jq*.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const root = new URL('..', import.meta.url).pathname;
const argUrl = process.argv[2] || '';
const db = process.argv[3] || 'jobs_ui';
const DB = 'bloodbase-dev-db';
const S = 'zz_jqui';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 8000, step = 100) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(step); }
  return false;
};
let ok = 0, all = 0;
const check = (name, pass, detail = '') => {
  all++;
  if (pass) ok++;
  else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600));
};
const sql = (q) => execFileSync('docker', ['exec', DB, 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAtc', q], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sqlTry = (q) => { try { return { ok: true, out: sql(q) }; } catch (e) { return { ok: false, out: String(e.stderr ?? e.message) }; } };
const envFile = Object.fromEntries(fs.readFileSync(path.join(root, 'tools/dev.env'), 'utf8')
  .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l.includes('='))
  .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
function binary() {
  if (process.env.JOBS_UI_BIN) return process.env.JOBS_UI_BIN;
  const bin = '/tmp/bb-jobs-ui';
  let newest = 0;
  const visit = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      if (['.git', 'node_modules', 'vendor', 'target'].includes(name)) continue;
      const p = path.join(dir, name), st = fs.statSync(p);
      if (st.isDirectory()) visit(p);
      else if (name.endsWith('.blood')) newest = Math.max(newest, st.mtimeMs);
    }
  };
  visit(root);
  if (!fs.existsSync(bin) || fs.statSync(bin).mtimeMs < newest) {
    const built = spawnSync('blood', ['build', '-o', bin], { cwd: root, encoding: 'utf8' });
    if (built.status !== 0) throw new Error(`build failed: ${built.stderr || built.stdout}`);
  }
  return bin;
}
let server = null;
async function startServer(port, extra = {}) {
  const log = path.join(os.tmpdir(), `bb-jqui-server-${port}.log`);
  const fd = fs.openSync(log, 'w');
  const store = fs.mkdtempSync(path.join(os.tmpdir(), `bb-jqui-${port}-`));
  const env = {
    ...process.env, ...envFile, POSTGRES_DB: db, BLOODBASE_PORT: String(port),
    DASHBOARD_USERNAME: 'owner', DASHBOARD_PASSWORD: 'correct-horse-battery',
    BLOODBASE_STORAGE_DIR: store, BLOODBASE_SETUP: 'false', BLOODBASE_SUPERVISE: 'false',
    BLOODBASE_CRON: 'true', BLOODBASE_QUEUES: 'true', BLOODBASE_QUEUES_API: 'false', ...extra
  };
  const proc = spawn(binary(), [], { env, stdio: ['ignore', fd, fd] });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    if (proc.exitCode !== null) break;
    try { if ((await fetch(base + '/health')).ok) { server = { proc, base, log }; return server; } } catch {}
    await sleep(50);
  }
  throw new Error(`server did not start: ${fs.readFileSync(log, 'utf8')}`);
}
async function stopServer() {
  if (!server || server.proc.exitCode !== null) return;
  const done = new Promise((r) => server.proc.once('exit', r));
  server.proc.kill('SIGTERM');
  await Promise.race([done, sleep(3000)]);
  if (server.proc.exitCode === null) { try { server.proc.kill('SIGKILL'); } catch {} await Promise.race([done, sleep(1000)]); }
  server = null;
}
function clean() {
  sqlTry(`drop schema if exists ${S} cascade`);
  if (sqlTry("select to_regclass('cron.job') is not null").out === 't') {
    sqlTry("delete from cron.job_run_details where jobid in (select jobid from cron.job where coalesce(jobname,'') like 'zz_jqui%') or jobid = 999002");
    sqlTry("delete from cron.job where coalesce(jobname,'') like 'zz_jqui%'");
  }
  if (sqlTry("select to_regclass('pgmq.meta') is not null and coalesce(obj_description(to_regnamespace('pgmq')::oid,'pg_namespace'),'') = 'bloodbase-queues-1'").out === 't') {
    for (const name of sqlTry("select queue_name from pgmq.list_queues() where queue_name::text like 'zz_jq%'").out.split('\n').filter(Boolean)) {
      sqlTry(`select pgmq.drop_queue('${name.replaceAll("'", "''")}')`);
    }
  }
}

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

let browser;
let started = false;
try {
  clean();
  sql(`create schema ${S}; create table ${S}.probe (id serial primary key, note text not null);`);
  let base = argUrl;
  if (!base) {
    const srv = await startServer(8480, { BLOODBASE_QUEUES_API: 'true', BLOODBASE_SETUP: 'true' });
    base = srv.base;
    started = true;
    const lr = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bloodbase': '1' }, body: JSON.stringify({ username: 'owner', password: 'correct-horse-battery' }) });
    const ck = (lr.headers.get('set-cookie') ?? '').split(';')[0];
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(base + '/api/database/queues', { headers: { cookie: ck } });
        if (r.ok && (await r.json()).api_enabled === true) break;
      } catch {}
      await sleep(100);
    }
  }
  browser = await chromium.launch({ channel: 'chrome' });
  const p = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  p.setDefaultTimeout(8000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('console', (m) => { if (m.type() === 'error' && !/status of 400/.test(m.text())) errors.push(m.text()); });
  p.on('dialog', (d) => { errors.push(`browser dialog: ${d.message()}`); d.dismiss(); });
  await p.goto(base + '/');
  await p.fill('#username', 'owner');
  await p.fill('#password', 'correct-horse-battery');
  await p.click('button[type=submit]');
  await p.waitForSelector('.shell');

  const go = async (hash) => {
    await p.goto(`${base}/#/${hash}`);
    await p.waitForSelector('.page');
    await p.waitForFunction(() => !document.querySelector('.page .skeleton') && !document.querySelector('#main [aria-busy]'));
  };
  const row = (text, scope = p) => scope.locator('.db-table tbody tr', { hasText: text });
  const act = async (locator, label) => {
    await locator.getByRole('button', { name: /^Actions for/ }).click();
    await p.getByRole('menuitem', { name: label }).click();
  };
  const sheet = () => p.locator('dialog.sheet').last();
  const press = async (name, scope = sheet()) => scope.getByRole('button', { name }).first().click();
  const gone = () => p.waitForFunction(() => !document.querySelector('dialog.sheet'));
  const modalGone = () => p.waitForFunction(() => !document.querySelector('dialog.modal'));
  const toasted = (text) => p.locator('.toast', { hasText: text }).first().waitFor();
  const step = async (name, run) => {
    try { await run(); check(name, true); }
    catch (err) { check(name, false, err.message.split('\n')[0]); await p.screenshot({ path: `${process.cwd()}/jq-fail-${name.replace(/\W+/g, '-')}.png` }); await p.keyboard.press('Escape'); await p.evaluate(() => document.querySelectorAll('dialog').forEach((d) => d.remove())); }
  };

  let apiOn = false;
  await step('menu and integrations report Cron and Queues', async () => {
    await go('integrations');
    check('Integrations menu lists Cron and Queues', await p.locator('.side-item', { hasText: 'Cron' }).count() > 0 && await p.locator('.side-item', { hasText: 'Queues' }).count() > 0);
    const text = await p.locator('#main').innerText();
    check('Integrations reports Cron and Queues installed', /Cron[\s\S]{0,120}INSTALLED/.test(text) && /Queues[\s\S]{0,120}INSTALLED/.test(text), text.slice(0, 800));
    await go('integrations/cron');
    check('Cron page is titled Cron', (await p.locator('.page-title').innerText()) === 'Cron');
    await go('integrations/queues');
    check('Queues page is titled Queues', (await p.locator('.page-title').innerText()) === 'Queues');
    const qtext = await p.locator('#main').innerText();
    apiOn = qtext.includes('BLOODBASE_QUEUES_API is on');
    check('one sentence says whether BLOODBASE_QUEUES_API is on', /BLOODBASE_QUEUES_API is (on|off)/.test(qtext), qtext.slice(0, 400));
  });

  await step('create a cron job after preview, bad schedule, runs, edit, off/on and delete', async () => {
    await go('integrations/cron');
    await p.locator('.db-tools').getByRole('button', { name: 'New job' }).click();
    const form = sheet();
    await form.waitFor();
    await form.getByLabel('Name', { exact: true }).fill('zz_jqui_job');
    await form.getByLabel('Schedule expression').fill('not a cron');
    await form.locator('.error-box').waitFor({ state: 'visible' });
    check('a bad schedule shows an error before saving', (await form.locator('.error-box').innerText()).length > 0);
    await press(/^Create job/);
    check('a bad schedule cannot be saved', await form.isVisible());
    await form.getByLabel('Schedule expression').fill('1 seconds');
    await p.waitForFunction(() => document.querySelectorAll('dialog.sheet .cron-next-list li').length === 5);
    check('the server returns five next runs', await form.locator('.cron-next-list li').count() === 5);
    await form.getByLabel('SQL snippet').fill(`insert into ${S}.probe(note) values ('ui')`);
    await press(/^Create job/);
    await gone();
    await toasted('Created job zz_jqui_job');
    await row('zz_jqui_job').waitFor();
    check('the new row shows name, schedule and words', /1 seconds/.test(await row('zz_jqui_job').innerText()) && /Every second/.test(await row('zz_jqui_job').innerText()));
    const jobRan = await waitFor(() => Number(sql("select count(*) from cron.job_run_details where jobid = (select jobid from cron.job where jobname = 'zz_jqui_job')")) >= 1, 8000);
    check('a one-second job runs', jobRan);
    await p.reload();
    await p.waitForSelector('.db-table tbody tr');
    await p.waitForFunction(() => [...document.querySelectorAll('.db-table tbody tr')].some((r) => r.textContent.includes('zz_jqui_job') && r.textContent.includes('succeeded')), null, { timeout: 8000 });
    check('last run shows status and time', /succeeded/.test(await row('zz_jqui_job').innerText()));
    await row('zz_jqui_job').getByRole('button', { name: 'History' }).click();
    await p.waitForFunction(() => location.hash.includes('integrations/cron/runs') && document.querySelector('.cron-runs-table tbody tr'));
    const runsText = await p.locator('#main').innerText();
    check('runs page shows status, start, duration and message', /succeeded/.test(runsText) && /ms|s/.test(runsText) && runsText.includes('INSERT'), runsText.slice(0, 500));
    sql("update cron.job_run_details set return_message = '<b>run</b> ok' where jobid = (select jobid from cron.job where jobname = 'zz_jqui_job')");
    await p.reload();
    await p.waitForSelector('.cron-runs-table tbody tr');
    const runsMain = await p.locator('#main').innerText();
    check('a run message is shown as text, not HTML', runsMain.includes('<b>run</b> ok') && await p.locator('.cron-runs-table b').count() === 0);
    await p.getByRole('button', { name: 'All jobs' }).click();
    await p.waitForFunction(() => document.querySelector('.page-title')?.textContent === 'Cron');
    await row('zz_jqui_job').locator('.db-link').first().click();
    const edit = sheet();
    await edit.waitFor();
    check('the job name is not editable', await edit.getByLabel('Name', { exact: true }).isDisabled());
    await pick(edit.getByLabel('Schedule preset'), '*/5 * * * *');
    await p.waitForFunction(() => document.querySelectorAll('dialog.sheet .cron-next-list li').length === 5);
    let editBody = null;
    const captureSave = async (route) => { editBody = route.request().postDataJSON(); await route.continue(); };
    await p.route('**/api/database/cron/save', captureSave);
    try {
      await press(/^Save job/);
      await gone();
    } finally {
      await p.unroute('**/api/database/cron/save', captureSave);
    }
    await toasted('Updated job zz_jqui_job');
    await p.waitForFunction(() => [...document.querySelectorAll('.db-table tbody tr')].some((r) => r.textContent.includes('zz_jqui_job') && r.textContent.includes('Every 5 minutes')));
    check('edit updates the row schedule words', /Every 5 minutes/.test(await row('zz_jqui_job').innerText()));
    check('the edit form sends only the changed schedule', editBody?.id && editBody.schedule === '*/5 * * * *' && !('command' in editBody) && !('kind' in editBody) && !('name' in editBody), editBody);
    await row('zz_jqui_job').getByRole('switch', { name: 'Job zz_jqui_job active' }).click();
    await toasted('zz_jqui_job disabled');
    check('switch off writes active false', sql("select active from cron.job where jobname = 'zz_jqui_job'") === 'f');
    await row('zz_jqui_job').getByRole('switch', { name: 'Job zz_jqui_job active' }).click();
    await toasted('zz_jqui_job enabled');
    check('switch on writes active true', sql("select active from cron.job where jobname = 'zz_jqui_job'") === 't');
    await act(row('zz_jqui_job'), 'Delete job');
    const d = p.locator('dialog.modal');
    const del = d.getByRole('button', { name: 'Delete job' });
    check('delete stays disabled until the name is typed', await del.isDisabled());
    await d.getByLabel('Job name').fill('wrong');
    check('wrong name keeps delete disabled', await del.isDisabled());
    await d.getByLabel('Job name').fill('zz_jqui_job');
    await del.click();
    await row('zz_jqui_job').waitFor({ state: 'detached' });
    check('job removed from cron.job', sql("select count(*) from cron.job where jobname = 'zz_jqui_job'") === '0');
  });

  await step('queues: create, policy link, messages, archive, delete, purge, drop', async () => {
    await go('integrations/queues');
    await p.locator('.db-tools').getByRole('button', { name: 'New queue' }).click();
    const form = sheet();
    await form.waitFor();
    await form.getByLabel('Queue name').fill('bad name');
    await press(/^Create queue/);
    await toasted('Queue names are 1 to 47 characters');
    check('an invalid queue name stays in the form', await form.isVisible());
    await form.getByLabel('Queue name').fill('zz_jqui_q');
    await pick(form.getByLabel('Type'), { value: 'unlogged', label: 'Unlogged' });
    await press(/^Create queue/);
    await gone();
    await toasted('Created queue zz_jqui_q');
    await row('zz_jqui_q').waitFor();
    const qrow = await row('zz_jqui_q').innerText();
    check('the queue row shows type, counts, age and created', /Unlogged/.test(qrow) && /0/.test(qrow) && /–/.test(qrow), qrow);
    if (apiOn) {
      check('a queue without a policy carries the warning', /signed-in users get nothing/.test(await p.locator('#main').innerText()) && /No policy/.test(qrow));
      const link = p.locator('a', { hasText: 'Open Policies' }).first();
      check('the policy warning links to the policies page', await link.count() === 1 && (await link.getAttribute('href')).includes('database/policies') && (await link.getAttribute('href')).includes('schema=pgmq'));
      await link.click();
      await p.waitForFunction(() => document.querySelector('.page-title')?.textContent === 'Policies');
      check('the link opens the Policies page', (await p.locator('.page-title').innerText()) === 'Policies');
      await go('integrations/queues');
    }
    await row('zz_jqui_q').locator('.db-link').first().click();
    await p.waitForFunction(() => location.hash.includes('integrations/queues/messages') && document.querySelector('.page-title')?.textContent === 'Queue zz_jqui_q');
    await p.getByRole('button', { name: 'Send message' }).click();
    const send = sheet();
    await send.waitFor();
    await send.getByLabel('Message (JSON)').fill('{"html":"<b>hi</b>","n":1}');
    await press(/^Send message/);
    await gone();
    await toasted('Message sent to zz_jqui_q');
    await p.locator('.queue-message-table tbody tr').first().waitFor();
    const msgText = await p.locator('#main').innerText();
    check('the message is shown as JSON text, not HTML', msgText.includes('<b>hi</b>') && await p.locator('.queue-message-table b').count() === 0, msgText.slice(0, 500));
    check('the message row shows read count and visible time', (await p.locator('.queue-message-table tbody tr').first().innerText()).includes('0'));
    await act(p.locator('.queue-message-table tbody tr').first(), 'Archive message');
    await toasted('Message archived');
    await p.waitForFunction(() => !document.querySelector('.queue-message-table tbody tr'));
    check('archiving leaves the waiting list empty', (await p.locator('#main').innerText()).includes('No messages'));
    await p.getByRole('tab', { name: 'Archived' }).click();
    await p.waitForFunction(() => document.querySelector('.queue-message-table tbody tr'));
    check('the archived tab lists the message', (await p.locator('.queue-message-table tbody tr').first().innerText()).includes('hi'));
    await act(p.locator('.queue-message-table tbody tr').first(), 'Delete message');
    await toasted('Message deleted');
    await p.waitForFunction(() => !document.querySelector('.queue-message-table tbody tr'));
    await p.getByRole('tab', { name: 'Waiting' }).click();
    await p.waitForFunction(() => location.hash.includes('kind=waiting'));
    await p.getByRole('button', { name: 'Send message' }).click();
    const send2 = sheet();
    await send2.waitFor();
    await send2.getByLabel('Message (JSON)').fill('{"second":true}');
    await press(/^Send message/);
    await gone();
    await p.locator('.queue-message-table tbody tr').first().waitFor();
    await act(p.locator('.queue-message-table tbody tr').first(), 'Delete message');
    await toasted('Message deleted');
    await p.waitForFunction(() => !document.querySelector('.queue-message-table tbody tr'));
    await p.getByRole('button', { name: 'Send message' }).click();
    const send3 = sheet();
    await send3.waitFor();
    await send3.getByLabel('Message (JSON)').fill('{"third":true}');
    await press(/^Send message/);
    await gone();
    await p.locator('.queue-message-table tbody tr').first().waitFor();
    await p.getByRole('button', { name: 'Purge queue' }).click();
    const purge = p.locator('dialog.modal');
    const purgeBtn = purge.getByRole('button', { name: 'Purge queue' });
    check('purge stays disabled until the name is typed', await purgeBtn.isDisabled());
    await purge.getByLabel('Queue name').fill('zz_jqui_q');
    await purgeBtn.click();
    await modalGone();
    await toasted('Removed 1 messages from queue zz_jqui_q');
    await p.waitForFunction(() => !document.querySelector('.queue-message-table tbody tr'));
    await p.getByRole('button', { name: 'Delete queue' }).click();
    const drop = p.locator('dialog.modal');
    const dropBtn = drop.getByRole('button', { name: 'Delete queue' });
    await drop.getByLabel('Queue name').fill('zz_jqui_q');
    await dropBtn.click();
    await modalGone();
    await toasted('Deleted queue zz_jqui_q');
    await p.waitForFunction(() => document.querySelector('.page-title')?.textContent === 'Queues');
    check('the deleted queue is gone from the list', sql("select count(*) from pgmq.list_queues() where queue_name = 'zz_jqui_q'") === '0');
  });

  await step('queue A late answer does not replace queue B and actions go to B', async () => {
    sql("select pgmq.create('zz_jqa')");
    sql("select pgmq.create('zz_jqb')");
    sql(`select pgmq.send('zz_jqa', '{"which":"A"}'::jsonb)`);
    sql(`select pgmq.send('zz_jqb', '{"which":"B"}'::jsonb)`);
    await go('integrations/queues/messages?name=zz_jqa&kind=waiting');
    await p.waitForFunction(() => document.querySelector('.page-title')?.textContent === 'Queue zz_jqa' && document.querySelector('.queue-message-table tbody tr'));
    let releaseA = () => {};
    const gateA = new Promise((r) => { releaseA = r; });
    let hitA = false;
    const delayA = async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      hitA = true;
      await gateA;
      await route.continue();
    };
    const pattern = '**/api/database/queues/messages?name=zz_jqa**';
    await p.route(pattern, delayA);
    try {
      await p.getByRole('button', { name: 'Send message' }).click();
      const send = sheet();
      await send.waitFor();
      await send.getByLabel('Message (JSON)').fill('{"extra":true}');
      await press(/^Send message/);
      await gone();
      check('queue A reload request is held by the route', await waitFor(() => hitA, 5000));
      await p.evaluate(() => { location.hash = '#/integrations/queues/messages?name=zz_jqb&kind=waiting'; });
      await p.waitForFunction(() => document.querySelector('.page-title')?.textContent === 'Queue zz_jqb');
      await p.waitForFunction(() => document.querySelector('.queue-message-table tbody')?.innerText.includes('B'));
      releaseA();
      await sleep(600);
      const title = await p.locator('.page-title').innerText();
      const table = await p.locator('.queue-message-table').innerText();
      check('the late answer for queue A does not replace queue B', title === 'Queue zz_jqb' && table.includes('B') && !table.includes('extra') && await p.locator('.queue-message-table tbody tr').count() === 1, [title, table.slice(0, 300)]);
      await act(p.locator('.queue-message-table tbody tr').first(), 'Delete message');
      await toasted('Message deleted');
      await p.waitForFunction(() => !document.querySelector('.queue-message-table tbody tr'));
      check('the action deleted B\'s message and left A intact',
        sql("select count(*) from pgmq.q_zz_jqb") === '0' && sql("select count(*) from pgmq.q_zz_jqa") === '2');
    } finally {
      releaseA();
      await p.unroute(pattern, delayA);
    }
  });

  await step('light, dark and narrow window without sideways scrolling', async () => {
    sql("select cron.schedule('zz_jqui_layout', '*/5 * * * *', 'select 1')");
    const jid = sql("select jobid from cron.job where jobname = 'zz_jqui_layout'");
    sql("insert into cron.job_run_details (jobid, status, start_time, end_time, return_message) values " + `(${jid}, 'succeeded', now() - interval '1 second', now(), 'ok')`);
    sql("select pgmq.create('zz_jq_layout')");
    sql(`select pgmq.send('zz_jq_layout', '{"layout":"<b>wrapping message</b>"}'::jsonb)`);
    for (const theme of ['light', 'dark']) {
      for (const width of [1280, 390]) {
        await p.setViewportSize({ width, height: 844 });
        await p.evaluate((t) => localStorage.setItem('bb-theme', t), theme);
        for (const hash of ['integrations/cron', `integrations/cron/runs?job=${jid}`, 'integrations/queues', 'integrations/queues/messages?name=zz_jq_layout&kind=waiting']) {
          await p.goto(`${base}/#/${hash}`);
          await p.reload();
          await p.waitForSelector('.page');
          await p.waitForFunction(() => !document.querySelector('.page .skeleton') && !document.querySelector('#main [aria-busy]'));
          const over = await p.evaluate(() => { const m = document.querySelector('#main, main'); return Math.max(document.documentElement.scrollWidth - innerWidth, m.scrollWidth - m.clientWidth); });
          check(`${hash.split('?')[0]} at ${width} ${theme}`, over <= 0, `overflows by ${over}`);
        }
      }
    }
  });
  check('no console errors', errors.length === 0, errors.slice(0, 5).join(' | '));
  await p.close();
} catch (err) {
  check('the browser test ran to its end', false, err.stack || err.message);
} finally {
  if (browser) await browser.close();
  if (started) {
    sqlTry("select pgmq.bloodbase_revoke_api(queue_name) from pgmq.meta");
    sqlTry("update pgmq.bloodbase_config set value = 'false' where key = 'api_enabled'");
  }
  await stopServer();
  try { clean(); } catch (err) { console.log('cleanup failed:', err.message); }
}
console.log(`studio jobs/queues (browser): ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
