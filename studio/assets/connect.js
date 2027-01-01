// The Connect sheet, the Help panel and the keyboard shortcut list.
import { el, button, sheet, copyText, textInput } from './ui.js';
import { SECTIONS } from './menu.js';

export function connectSheet(meta) {
  const url = meta.public_url || location.origin;
  const block = (title, code) => el('div', { class: 'code-block' },
    el('div', { class: 'row between' }, el('b', { text: title }), button('Copy', () => copyText(code), { class: 'sm' })),
    el('pre', { class: 'mono', text: code }));
  sheet({ title: 'Connect to your project', width: 640, body: el('div', { class: 'stack' },
    el('p', { class: 'muted', text: 'Keys and passwords are set in the server environment and are never shown here.' }),
    block('API URL', url),
    block('JavaScript client', `import { createClient } from '@supabase/supabase-js'\n\nconst supabase = createClient('${url}', '<your publishable key>')`),
    block('Server (curl)', `curl '${url}/rest/v1/<table>?select=*' \\\n  -H 'apikey: <your publishable key>'`),
    block('Direct connection', `postgresql://postgres:<password>@<database host>:5432/${meta.database}`)) });
}

export function helpPanel() {
  sheet({ title: 'Help & Support', width: 416, body: el('div', { class: 'stack' },
    el('p', { class: 'muted', text: 'Bloodbase answers the Supabase APIs, so their public documentation describes how to call it.' }),
    el('p', {}, el('a', { href: 'https://supabase.com/docs', target: '_blank', rel: 'noreferrer noopener', text: 'Client library documentation' })),
    el('p', {}, el('a', { href: 'https://www.postgresql.org/docs/', target: '_blank', rel: 'noreferrer noopener', text: 'PostgreSQL documentation' })),
    el('p', { class: 'muted', text: 'Press Shift + ? for the keyboard shortcuts.' })) });
}

export function shortcutSheet() {
  const rows = [
    ['Global', 'Search', 'Ctrl K'], ['Global', 'Connect', 'O then C'], ['Global', 'Keyboard shortcuts', 'Shift ?'],
    ...SECTIONS.map((s) => ['Navigation', `Go to ${s.name}`, `G then ${s.key.toUpperCase()}`]),
    ['Table Editor', 'Insert row', 'I then R'], ['Table Editor', 'Insert column', 'I then C'], ['Table Editor', 'Import data from CSV', 'I then U'],
    ['Table Editor', 'Move between cells', 'Arrow keys'], ['Table Editor', 'Edit cell', 'Enter'], ['Table Editor', 'Open row', 'Shift Enter'],
    ['Table Editor', 'Select row', 'Space'], ['Table Editor', 'Copy cell', 'Ctrl C'], ['Forms', 'Save', 'Ctrl Enter']
  ];
  const list = el('div');
  const input = textInput({ placeholder: 'Search shortcuts...', 'aria-label': 'Search shortcuts' });
  const render = () => {
    const q = input.value.toLowerCase();
    list.replaceChildren();
    let group = '';
    for (const [g, name, keys] of rows) {
      if (q && !`${g} ${name} ${keys}`.toLowerCase().includes(q)) continue;
      if (g !== group) { group = g; list.append(el('div', { class: 'search-group', text: g })); }
      list.append(el('div', { class: 'row between shortcut' }, el('span', { text: name }), el('span', { class: 'kbd', text: keys })));
    }
  };
  input.addEventListener('input', render);
  render();
  sheet({ title: 'Keyboard shortcuts', width: 480, body: el('div', { class: 'stack' }, input, list) });
}
