// Browser checks of Authentication > Email Templates: editing, warning, strict preview sandbox,
// reset, no-SMTP notice, light and dark themes and a narrow window.
// Run from a folder with playwright installed: node <repo>/tests/mail-templates-checks.mjs <url>
import { createRequire } from 'node:module';
const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const base = process.argv[2] || 'http://127.0.0.1:8616';
let ok = 0, all = 0;
const check = (name, pass, detail = '') => {
  all++;
  if (pass) ok++;
  else console.log('FAIL', name, typeof detail === 'string' ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500));
};

const browser = await chromium.launch({ channel: 'chrome' });
const errors = [];
let dialogs = 0;
async function open(width, height, theme) {
  const p = await browser.newPage({ viewport: { width, height } });
  p.setDefaultTimeout(8000);
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('dialog', (d) => { dialogs++; d.dismiss(); });
  await p.addInitScript((t) => { try { localStorage.setItem('bb-theme', t); } catch (_) {} }, theme);
  await p.goto(base + '/');
  await p.fill('#username', 'owner');
  await p.fill('#password', 'correct-horse-battery');
  await p.click('button[type=submit]');
  await p.waitForSelector('.shell');
  return p;
}
const go = async (p, path) => {
  await p.goto(`${base}/#/${path}`);
  await p.waitForSelector('.page');
  await p.waitForFunction(() => !document.querySelector('.page .skeleton') && !document.querySelector('#main [aria-busy]'));
};
const toast = (p, text) => p.locator('.toast-msg', { hasText: text }).first().waitFor();

let p;
try {
  p = await open(1280, 900, 'dark');
  await go(p, 'auth/templates');
  check('page is titled Email Templates', await p.locator('.page-title').innerText() === 'Email Templates');
  check('Authentication menu has Email Templates', await p.locator('.side-item', { hasText: 'Email Templates' }).count() > 0);
  check('all six templates are listed', await p.locator('.mt-item').count() === 6);
  check('sidebar shows all subjects including reset', (await p.locator('.mt-list').innerText()).includes('Reset your password'));

  await p.locator('.mt-item[data-kind="confirmation"]').click();
  check('default subject shown', await p.locator('#mt-subject').inputValue() === 'Confirm your email');
  check('default body uses the placeholder', (await p.locator('#mt-body').inputValue()).includes('{{ .ConfirmationURL }}'));
  const chips = await p.locator('.mt-chip').allInnerTexts();
  check('placeholder list has link, token and data', chips.includes('{{ .ConfirmationURL }}') && chips.includes('{{ .Token }}') && chips.includes('{{ .Data.<key> }}'), JSON.stringify(chips));
  await p.locator('.mt-item[data-kind="email_change"]').click();
  check('email change lists NewEmail placeholder', (await p.locator('.mt-chip').allInnerTexts()).includes('{{ .NewEmail }}'));
  await p.locator('.mt-item[data-kind="confirmation"]').click();

  // Invalid template shows the line number and is refused.
  await p.fill('#mt-body', 'line one\n{{ .Bad }}');
  await p.getByRole('button', { name: 'Save', exact: true }).click();
  await p.locator('.mt-error').waitFor();
  check('invalid placeholder error names the line', (await p.locator('.mt-error').innerText()).includes('line 2'), await p.locator('.mt-error').innerText());

  // Warning when no link/code placeholder is present.
  await p.fill('#mt-subject', 'Hello');
  await p.fill('#mt-body', '<p>No link or code here</p>');
  check('warning appears without ConfirmationURL, Token or TokenHash', await p.locator('.mt-warning').isVisible());

  // Preview is sandboxed, CSP-protected, and its script cannot run or load outside content.
  let external = 0;
  await p.route('http://127.0.0.1:9/**', (route) => { external++; route.abort(); });
  const payload = '<p>Hi {{ .Email }} {{ if .Data.nested.team }}TEAM{{ else }}NO{{ end }}</p>'
    + '<script>parent.__mtPwned = 1; parent.document.title = "pwned";</script>'
    + '<img src="http://127.0.0.1:9/pixel.png" onerror="parent.__mtPwned = 2">'
    + '<a href="{{ .ConfirmationURL }}">go</a>';
  await p.fill('#mt-subject', 'Preview {{ .Email }}');
  await p.fill('#mt-body', payload);
  await p.waitForFunction(() => document.querySelector('.mt-preview-subject')?.textContent.includes('user@example.test'));
  await p.waitForFunction(() => (document.querySelector('.mt-preview')?.getAttribute('srcdoc') || '').includes('Content-Security-Policy'));
  const iframe = p.locator('.mt-preview');
  check('preview iframe has sandbox=""', await iframe.getAttribute('sandbox') === '');
  const srcdoc = await iframe.getAttribute('srcdoc');
  check('preview document has a strict content policy', srcdoc.includes("default-src 'none'") && srcdoc.includes("script-src 'none'") && srcdoc.includes("connect-src 'none'"), srcdoc.slice(0, 300));
  check('preview subject uses example values', (await p.locator('.mt-preview-subject').innerText()) === 'Preview user@example.test');
  await p.waitForTimeout(500);
  check('preview script did not run in the dashboard', await p.evaluate(() => window.__mtPwned === undefined && document.title !== 'pwned'));
  check('preview loaded nothing from outside', external === 0, `${external} external requests`);

  await p.getByRole('button', { name: 'Save', exact: true }).click();
  await toast(p, 'Saved the email template');
  await p.waitForFunction(() => document.querySelector('.mt-editor-head .badge')?.textContent === 'Saved');
  check('saved template is marked Saved', (await p.locator('.mt-editor-head .badge').innerText()) === 'Saved');
  check('saved subject appears in the list', (await p.locator('.mt-item[data-kind="confirmation"]').innerText()).includes('Preview {{ .Email }}'));

  await p.getByRole('button', { name: 'Reset to default', exact: true }).click();
  await toast(p, 'Reset to the default template');
  await p.waitForFunction(() => document.querySelector('#mt-subject')?.value === 'Confirm your email');
  check('reset restores the default template', (await p.locator('.mt-editor-head .badge').innerText()) === 'Default');

  const smtp = await p.locator('.mt-notice').isVisible() === false;
  if (!smtp) {
    const text = await p.locator('.mt-notice').innerText();
    check('no-SMTP page says so', /SMTP is not set up/.test(text), text);
    check('send test is unavailable without SMTP', await p.locator('#mt-test-to').count() === 0 || await p.locator('#mt-test-to').isDisabled());
  } else {
    check('send test field is offered when SMTP is set', await p.locator('#mt-test-to').isVisible() && await p.locator('#mt-test-to').isEnabled());
    check('SMTP page does not show the no-SMTP notice', !(await p.locator('.mt-notice').isVisible()));
  }
  await p.close();

  // Light/dark and 390 px: no sideways scroll.
  for (const [theme, width, height] of [['light', 1280, 900], ['dark', 1280, 900], ['light', 390, 844], ['dark', 390, 844]]) {
    const q = await open(width, height, theme);
    await go(q, 'auth/templates');
    await q.locator('.mt-editor').waitFor();
    const over = await q.evaluate(() => Math.max(document.documentElement.scrollWidth - innerWidth, document.querySelector('#main')?.scrollWidth - document.querySelector('#main')?.clientWidth || 0));
    check(`auth/templates no sideways scroll at ${width} ${theme}`, over <= 0, `overflows by ${over}`);
    check(`editor visible at ${width} ${theme}`, await q.locator('#mt-body').isVisible() && await q.locator('.mt-preview').isVisible());
    await q.screenshot({ path: `${process.cwd()}/mt-${width}-${theme}.png` });
    await q.close();
  }
} catch (e) {
  all++;
  console.log('FAIL unexpected', (e.stack || e.message).split('\n').slice(0, 6).join(' | '));
} finally {
  try { await p?.close(); } catch {}
  await browser.close();
}
check('no browser dialogs', dialogs === 0, `${dialogs} dialogs`);
check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
console.log(`mail template browser checks: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
