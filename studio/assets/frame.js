// The page frame: top bar, icon rail, secondary menu, the routes and the shortcuts.
import { el, button, icon, iconButton, menu, closeFloat, setTheme, themeChoice, shortcutLabel, emptyState, copyText, useStyle } from './ui.js';
import { SECTIONS, sectionOf, pageAt } from './menu.js';
import { screenFor } from './screens/index.js';
import { openSearch } from './search.js';
import { connectSheet, helpPanel, shortcutSheet } from './connect.js';
import { qs } from './api.js';

const SIDEBAR_KEY = 'bb-sidebar';

/// Addresses people know from Supabase's dashboard, for pages that live elsewhere here.
const ALIASES = new Map([
  ['auth/policies', 'database/policies'],
  ['auth/sign-in', 'auth/providers'],
  ['auth/multi-factor', 'auth/mfa']
]);

export function parseRoute(hash) {
  const [path, query] = hash.replace(/^#\/?/, '').split('?');
  try { return { segments: path.split('/').filter(Boolean).map(decodeURIComponent), query: new URLSearchParams(query || '') }; }
  catch (_) { return null; }
}

export const href = (path, query) => `#/${path}${query ? qs(query) : ''}`;

export function renderFrame(root, meta, user, signOut, signOutEverywhere = signOut) {
  let current = null;
  let gKey = '';
  let gTimer = 0;

  const go = (path, query) => {
    const next = href(path, query);
    if (location.hash === next) route(); else location.hash = next;
  };
  const connect = () => connectSheet(meta);
  const actions = { go, connect, shortcuts: shortcutSheet, copyUrl: () => copyText(meta.public_url || location.origin, 'API URL copied') };
  const search = () => { closeNav(); openSearch(actions); };

  const rail = el('nav', { class: 'rail', 'aria-label': 'Sections' });
  const railList = el('div', { class: 'rail-list' });
  let group = 1;
  for (const s of SECTIONS) {
    if (s.group !== group) { group = s.group; railList.append(el('div', { class: 'rail-sep' })); }
    railList.append(el('a', { class: 'rail-item', href: href(s.home), dataset: { section: s.id }, 'aria-label': s.name, title: `Go to ${s.name} (G then ${s.key.toUpperCase()})`, onClick: () => { if (shell.classList.contains('nav-main')) closeNav(); } },
      icon(s.id), el('span', { class: 'rail-name', text: s.name })));
  }
  const control = iconButton('panel', 'Sidebar control', () => {
    const now = shell.dataset.sidebar;
    const choice = (value, label) => ({ label, checked: now === value, run: () => setSidebar(value) });
    menu(control, [{ heading: 'Sidebar control' }, choice('expanded', 'Expanded'), choice('collapsed', 'Collapsed'), choice('hover', 'Expand on hover')]);
  }, { class: 'rail-control' });
  rail.append(el('div', { class: 'rail-panel' }, railList, control));

  const sideTitle = el('h2', { class: 'side-title' });
  const sideBody = el('div', { class: 'side-body' });
  const side = el('aside', { class: 'side', 'aria-label': 'Section menu' },
    el('div', { class: 'side-head' },
      iconButton('left', 'Back to menu', () => { shell.classList.remove('nav-side'); shell.classList.add('nav-main'); }, { class: 'side-back' }),
      sideTitle, iconButton('x', 'Close menu', () => closeNav(), { class: 'side-close' })),
    sideBody);
  const main = el('main', { class: 'main', id: 'main' });

  const account = () => menu(avatar, [
    { heading: user },
    { heading: 'Theme' },
    ...['system', 'dark', 'light'].map((t) => ({ label: t[0].toUpperCase() + t.slice(1), checked: themeChoice() === t, run: () => setTheme(t) })),
    '-',
    { label: 'Sign out', run: signOut },
    { label: 'Sign out everywhere', run: signOutEverywhere }
  ], { label: 'Settings' });
  const avatar = iconButton('user', 'Settings', account, { class: 'round' });
  const burger = iconButton('menu', 'Open menu', () => {
    if (shell.classList.contains('nav-side') || shell.classList.contains('nav-main')) closeNav();
    else shell.classList.add(shell.classList.contains('has-side') ? 'nav-side' : 'nav-main');
  }, { class: 'round burger' });
  const searchPill = el('button', { type: 'button', class: 'pill search-pill', 'aria-label': `Search (${shortcutLabel()})`, onClick: search },
    icon('search'), el('span', { class: 'pill-text', text: 'Search...' }), el('span', { class: 'kbd', text: shortcutLabel() }));
  const connectPill = el('button', { type: 'button', class: 'pill connect-pill', 'aria-label': 'Connect', onClick: connect },
    icon('plug'), el('span', { class: 'pill-text', text: 'Connect' }));
  const topbar = el('header', { class: 'topbar' },
    el('a', { class: 'logo', href: href('overview'), 'aria-label': 'Back to project home', title: 'Bloodbase' }, icon('brand')),
    el('span', { class: 'project-name truncate', text: meta.database, title: meta.database }),
    connectPill,
    el('div', { class: 'topbar-spacer' }),
    searchPill,
    iconButton('help', 'Help', helpPanel, { class: 'round wide-only' }),
    iconButton('bell', 'Advisor Center', () => go('advisors/security'), { class: 'round wide-only' }),
    iconButton('sql', 'SQL Editor', () => go('sql'), { class: 'round wide-only' }),
    avatar, burger);

  const scrim = el('div', { class: 'nav-scrim', onClick: () => closeNav() });
  const shell = el('div', { class: 'shell' }, topbar, el('div', { class: 'workspace' }, rail, side, main, scrim));

  function setSidebar(value) {
    shell.dataset.sidebar = value;
    try { localStorage.setItem(SIDEBAR_KEY, value); } catch (_) { /* storage disabled */ }
  }
  function closeNav() { shell.classList.remove('nav-side', 'nav-main'); }
  let saved = 'hover';
  try { saved = localStorage.getItem(SIDEBAR_KEY) || 'hover'; } catch (_) { /* storage disabled */ }
  shell.dataset.sidebar = ['expanded', 'collapsed', 'hover'].includes(saved) ? saved : 'hover';

  function sectionMenu(section, path) {
    const box = el('div', { class: 'side-menu' });
    for (const g of section.menu) {
      const part = el('div', { class: 'side-section' });
      if (g.title) part.append(el('div', { class: 'side-group', text: g.title }));
      for (const item of g.items) {
        part.append(el('a', { class: 'side-item', href: href(item.path), 'aria-current': item.path === path ? 'page' : null, onClick: closeNav }, item.name));
      }
      box.append(part);
    }
    return box;
  }

  function route() {
    closeFloat();
    const parsed = parseRoute(location.hash);
    const segments = parsed && parsed.segments.length ? parsed.segments : parsed ? ['overview'] : [];
    const known = ALIASES.get(segments.join('/'));
    if (known) { location.replace(href(known, Object.fromEntries(parsed.query))); return; }
    const query = parsed ? parsed.query : new URLSearchParams();
    const match = segments.length ? screenFor(segments) : null;
    const path = segments.join('/');
    const info = pageAt(match ? match.screen.id : path);
    const section = info?.section || sectionOf(segments[0]);
    for (const a of railList.querySelectorAll('[data-section]')) {
      if (a.dataset.section === section?.id) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    }
    if (match && current && current.screen === match.screen && current.view.update) {
      current.ctx.rest = match.rest;
      current.ctx.query = query;
      current.view.update(current.ctx);
      return;
    }
    // Sheets and dialogs belong to the screen that opened them.
    for (const d of document.querySelectorAll('dialog[open]')) if (!d.classList.contains('search')) { d.close(); d.remove(); }
    current?.view.destroy?.();
    current = null;
    main.replaceChildren();
    sideBody.replaceChildren();
    closeNav();
    const ownSide = !!match?.screen.side;
    const hasSide = ownSide || !!section?.menu;
    shell.classList.toggle('has-side', hasSide);
    sideTitle.textContent = section ? section.title || section.name : '';
    document.title = `${info?.name || match?.screen.title || 'Not found'} | Bloodbase`;
    if (section?.menu && !ownSide) sideBody.append(sectionMenu(section, match ? match.screen.id : path));
    if (match) {
      if (match.screen.css) useStyle(match.screen.css);
      const ctx = {
        main, side: sideBody, meta, rest: match.rest, query, go, connect, href,
        closeNav,
        /// Change the address without building the screen again.
        replace(p, q) { history.replaceState(null, '', href(p, q)); }
      };
      current = { screen: match.screen, ctx, view: match.screen.mount(ctx) || {} };
      return;
    }
    const sentence = info?.missing || 'There is no page at this address; choose one from the menu.';
    main.append(el('div', { class: 'page' },
      el('h1', { class: 'page-title', text: info?.name || 'Not found' }),
      emptyState(info ? `${info.name} is not built yet` : 'Not found', sentence,
        button('Open Table Editor', () => go('editor')))));
  }

  const typing = (t) => t instanceof Element && (t.closest('input, textarea, select, .picker-btn, [contenteditable="true"]') !== null);
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'k') { e.preventDefault(); if (!document.querySelector('dialog[open]')) search(); return; }
    if (e.key === 'Escape') closeNav();
    if (e.ctrlKey || e.metaKey || e.altKey || typing(e.target) || document.querySelector('dialog[open]')) return;
    const key = e.key.toLowerCase();
    if (e.key === '?') { e.preventDefault(); shortcutSheet(); return; }
    if (gKey) {
      const first = gKey;
      gKey = '';
      clearTimeout(gTimer);
      if (first === 'g') {
        const s = SECTIONS.find((x) => x.key === key);
        if (s) { e.preventDefault(); go(s.home); }
      } else if (first === 'o' && key === 'c') { e.preventDefault(); connect(); }
      else if (first === 'i') { e.preventDefault(); window.dispatchEvent(new CustomEvent('bb:insert', { detail: key })); }
      return;
    }
    if (key === 'g' || key === 'o' || key === 'i') { gKey = key; gTimer = setTimeout(() => { gKey = ''; }, 900); }
  });
  window.addEventListener('hashchange', route);

  root.replaceChildren(shell);
  route();
}
