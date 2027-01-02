// Browser checks of the Schema Visualizer's "Copy as SQL", SVG and PNG export.
// Run from a folder with playwright: node <repo>/tests/graph-checks.mjs [url] [database] [shots]
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const base = process.argv[2] || 'http://127.0.0.1:8731';
const db = process.argv[3] || 'graph_w';
const shots = process.argv[4] || '/tmp/bb-shots';
const psql = (sql) => execFileSync('docker', ['exec', 'bloodbase-dev-db', 'psql',
  '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAtc', sql],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const ONE = 'zz_graph_img';
const ESC = 'zz "Graph" Esc';
const MANY = 'zz_graph_many';
const SOLO = 'z "<img src=x onerror=window.__ran=1>"';
const TITLES = [SOLO];
const ESC_TITLES = ['Mixed "Case"', 'select', 'z <script>alert(1)</script> & "q"'];
const MANY_TITLES = Array.from({ length: 300 }, (_, i) => `t${String(i + 1).padStart(3, '0')}${i === 299 ? ' "last" & <x>' : ''}`);
const q = (s) => `'${s.replace(/'/g, "''")}'`;
const ident = (s) => `"${s.replace(/"/g, '""')}"`;
const clean = () => psql(`drop schema if exists ${ident(ONE)} cascade; drop schema if exists ${ident(ESC)} cascade; drop schema if exists ${ident(MANY)} cascade;`);

let ok = 0, all = 0;
const check = (name, pass, detail = '') => {
  all++;
  if (pass) ok++;
  else console.log('FAIL', name, String(detail).slice(0, 400));
};
const step = async (name, run) => {
  try { await run(); } catch (e) { all++; console.log('FAIL', name, e.message.split('\n').slice(0, 4).join(' | ')); }
};

clean();
psql(`create schema ${ident(ONE)};
create table ${ident(ONE)}.${ident(SOLO)} (
  ${ident('id')} int primary key,
  ${ident('a & <b> "c"')} text not null default 'x',
  ${ident('arr')} int[]);`);
psql(`create schema ${ident(ESC)};
create table ${ident(ESC)}.${ident(ESC_TITLES[0])} (${ident('ID"Col')} int primary key, ${ident('select')} text);
create table ${ident(ESC)}.${ident(ESC_TITLES[1])} (${ident('from')} int primary key,
  ${ident('ref')} int references ${ident(ESC)}.${ident(ESC_TITLES[0])}(${ident('ID"Col')}));
create table ${ident(ESC)}.${ident(ESC_TITLES[2])} (${ident('col <script>')} text, ${ident('v')} numeric(8,2));`);
psql(`create schema ${ident(MANY)};
${Array.from({ length: 300 }, (_, i) => `create table ${ident(MANY)}.${ident(MANY_TITLES[i])} (${ident('id')} int primary key, ${ident('name')} text);`).join('\n')}`);

const browser = await chromium.launch({ channel: 'chrome' });
const errors = [];
async function open(theme) {
  const p = await browser.newPage({ viewport: { width: 1280, height: 850 }, acceptDownloads: true });
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('console', (m) => {
    if (m.type() === 'error' && !m.text().includes('status of 400') && !m.text().includes('status of 503')) errors.push(m.text());
  });
  await p.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await p.addInitScript((t) => localStorage.setItem('bb-theme', t), theme);
  p.setDefaultTimeout(15000);
  await p.goto(base + '/');
  await p.fill('#username', 'owner');
  await p.fill('#password', 'correct-horse-battery');
  await p.click('button[type=submit]');
  await p.waitForSelector('.shell');
  return p;
}
const openMenu = async (p) => {
  const btn = p.getByRole('button', { name: 'Export', exact: true });
  await btn.focus();
  await p.keyboard.press('Enter');
  await p.locator('[role=menu]').waitFor();
};
const readSvg = async (p, schema, title) => {
  const dl = p.waitForEvent('download');
  await p.getByRole('menuitem', { name: title }).click();
  const file = await dl;
  return { name: file.suggestedFilename(), text: readFileSync(await file.path(), 'utf8') };
};
const readPng = async (p, schema, title) => {
  const dl = p.waitForEvent('download');
  await p.getByRole('menuitem', { name: title }).click();
  const file = await dl;
  return { name: file.suggestedFilename(), buf: readFileSync(await file.path()) };
};
const svgInfo = (p, text, titles) => p.evaluate(({ text, titles }) => {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const err = doc.querySelector('parsererror');
  const root = doc.documentElement;
  const texts = [...doc.querySelectorAll('text')].map((t) => t.textContent);
  const bg = doc.querySelector('rect')?.getAttribute('fill');
  return {
    parsed: !err && root.tagName.toLowerCase() === 'svg',
    width: Number(root.getAttribute('width')), height: Number(root.getAttribute('height')),
    count: texts.length, missing: titles.filter((t) => !texts.includes(t)),
    scripts: doc.querySelectorAll('script, [onload], [onerror]').length,
    bg
  };
}, { text, titles });
const pngInfo = (p, buf) => p.evaluate(async (url) => {
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  const colors = new Set();
  for (let i = 0; i < d.length; i += 4 * 97) colors.add(`${d[i]},${d[i + 1]},${d[i + 2]}`);
  return { width: img.width, height: img.height, colors: colors.size };
}, 'data:image/png;base64,' + buf.toString('base64'));

let darkBg = '';
try {
  const p = await open('dark');

  await step('one table: keyboard menu and Copy as SQL', async () => {
    await p.goto(`${base}/#/database/schemas?schema=${encodeURIComponent(ONE)}`);
    await p.locator('.graph-box').first().waitFor();
    check('one table drawn', await p.locator('.graph-box').count() === 1);
    // The boxes are sized by graph-layout.js and the rows by the stylesheet: both must agree.
    const rows = await p.evaluate(() => [...document.querySelectorAll('.graph-box')].map((b) => {
      const last = [...b.querySelectorAll('.graph-col')].pop();
      const inner = b.getBoundingClientRect();
      return last ? Math.round(inner.bottom - last.getBoundingClientRect().bottom) : 0;
    }));
    check('every column lies inside its box', rows.every((gap) => gap >= 0 && gap <= 8), JSON.stringify(rows));
    await openMenu(p);
    check('menu is keyboard reachable', await p.evaluate(() => document.activeElement?.getAttribute('role')) === 'menuitem');
    await p.keyboard.press('ArrowDown');
    check('arrow keys move in menu', (await p.evaluate(() => document.activeElement?.textContent || '')).includes('Save as SVG'));
    await p.keyboard.press('Escape');
    check('escape closes the menu', await p.locator('[role=menu]').count() === 0);

    await openMenu(p);
    await p.keyboard.press('Enter');
    await p.locator('.toast-msg', { hasText: 'SQL copied to clipboard' }).waitFor();
    const clip = await p.evaluate(() => navigator.clipboard.readText());
    check('Copy as SQL works from the keyboard', clip.includes('create table') && clip.includes(ident(SOLO)), clip.slice(0, 300));
  });

  await step('one table: SVG parses and contains the table', async () => {
    await openMenu(p);
    const svg = await readSvg(p, ONE, 'Save as SVG');
    const info = await svgInfo(p, svg.text, TITLES);
    check('file name is <schema>.svg', svg.name === `${ONE}.svg`, svg.name);
    check('SVG parses', info.parsed && info.width > 200 && info.height > 100, info);
    check('SVG has every table as text', info.missing.length === 0 && info.count >= TITLES.length, info);
    check('SVG has no scripts or event handlers', info.scripts === 0, info);
    darkBg = info.bg;
    await p.screenshot({ path: `${shots}/graph-one-dark.png` });
  });

  await step('one table: PNG has the right size and is not empty', async () => {
    await openMenu(p);
    const png = await readPng(p, ONE, 'Save as PNG');
    check('file name is <schema>.png', png.name === `${ONE}.png`, png.name);
    check('PNG signature', png.buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
    const w = png.buf.readUInt32BE(16), h = png.buf.readUInt32BE(20);
    const info = await pngInfo(p, png.buf);
    check('PNG dimensions match SVG and stay within 8000', w === info.width && h === info.height && w <= 8000 && h <= 8000, { w, h });
    check('PNG is not empty', png.buf.length > 1000 && info.colors > 2, { bytes: png.buf.length, colors: info.colors });
  });

  await step('hostile names and light theme', async () => {
    await p.goto(`${base}/#/database/schemas?schema=${encodeURIComponent(ESC)}`);
    await p.locator('.graph-box').first().waitFor();
    check('no script execution from table names', await p.evaluate(() => !window.__ran));
    await openMenu(p);
    const svg = await readSvg(p, ESC, 'Save as SVG');
    const info = await svgInfo(p, svg.text, ESC_TITLES);
    check('escaped SVG parses and has every hostile title', info.parsed && info.missing.length === 0 && info.scripts === 0, info);
    check('column names are drawn as text, not markup', svg.text.includes('&lt;script&gt;') && svg.text.includes('&amp;') && !svg.text.includes('<script>'), svg.text.slice(0, 300));
    await p.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await openMenu(p);
    const light = await readSvg(p, ESC, 'Save as SVG');
    const lightInfo = await svgInfo(p, light.text, ESC_TITLES);
    check('SVG uses the current theme background', lightInfo.bg !== darkBg && lightInfo.parsed, { darkBg, lightBg: lightInfo.bg });
    await p.screenshot({ path: `${shots}/graph-esc-light.png` });
  });

  await step('PNG scales down when the drawing exceeds 8000 px', async () => {
    await p.goto(`${base}/#/database/schemas?schema=${encodeURIComponent(ESC)}`);
    await p.locator('.graph-box').first().waitFor();
    await p.evaluate(({ key, titles, schema }) => {
      const saved = {};
      saved[`${schema}.${titles[0]}`] = [0, 0];
      saved[`${schema}.${titles[1]}`] = [9000, 0];
      localStorage.setItem(key, JSON.stringify(saved));
    }, { key: `bb-graph:${db}:${ESC}`, titles: ESC_TITLES, schema: ESC });
    await p.reload();
    await p.locator('.graph-box').first().waitFor();
    await openMenu(p);
    const svg = await readSvg(p, ESC, 'Save as SVG');
    const info = await svgInfo(p, svg.text, ESC_TITLES);
    check('SVG covers the dragged-out drawing', info.parsed && info.width > 8000, JSON.stringify(info));
    await openMenu(p);
    const png = await readPng(p, ESC, 'Save as PNG');
    const w = png.buf.readUInt32BE(16), h = png.buf.readUInt32BE(20);
    check('PNG scaled down to 8000 on the long side', w === 8000 && h <= 8000 && h > 0, { w, h });
  });

  await step('300 tables: whole drawing in SVG and PNG', async () => {
    await p.goto(`${base}/#/database/schemas?schema=${encodeURIComponent(MANY)}`);
    await p.waitForFunction(() => document.querySelectorAll('.graph-box').length === 300, null, { timeout: 15000 });
    await openMenu(p);
    const svg = await readSvg(p, MANY, 'Save as SVG');
    const info = await svgInfo(p, svg.text, MANY_TITLES);
    check('300-table SVG parses and contains all tables', info.parsed && info.missing.length === 0, { parsed: info.parsed, missing: info.missing.slice(0, 5), count: info.count });
    check('300-table SVG extends beyond the viewport', info.width > 1280, info);
    await openMenu(p);
    const png = await readPng(p, MANY, 'Save as PNG');
    const w = png.buf.readUInt32BE(16), h = png.buf.readUInt32BE(20);
    const pi = await pngInfo(p, png.buf);
    check('300-table PNG is scaled within 8000 and not empty', w <= 8000 && h <= 8000 && w === pi.width && h === pi.height && pi.colors > 2 && png.buf.length > 5000, { w, h, colors: pi.colors, bytes: png.buf.length });
    await p.screenshot({ path: `${shots}/graph-many.png` });
  });

  await p.close();
  check('no script errors', errors.length === 0, errors.slice(0, 4).join(' | '));
} finally {
  await browser.close();
  clean();
}
console.log(`graph browser checks: ${ok}/${all}`);
process.exit(ok === all ? 0 : 1);
