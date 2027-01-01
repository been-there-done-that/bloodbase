// /_kit: every component in every state, for visual and keyboard inspection.
import { el, button, field, textInput, select, toast, dialog, sidePanel, jumpTo, themeToggle, shortcutLabel } from './ui.js';
import { createDataTable } from './table.js';

const SECTIONS = ['Tables', 'SQL', 'Policies', 'Users', 'Files', 'Realtime', 'Logs', 'API', 'Settings'];

export function kitPage(onNavigate) {
  const wrap = el('div', { class: 'page' });
  wrap.append(
    el('div', { class: 'breadcrumbs' },
      el('span', { text: 'Bloodbase' }), el('span', { text: '/' }), el('span', { text: 'Component kit' })
    ),
    el('div', { class: 'page-head' },
      el('div', {},
        el('h1', { class: 'page-title', text: 'Component kit' }),
        el('p', { class: 'page-sub', text: 'Every component in every state. Keyboard: Tab, Enter, Escape, Ctrl+K.' })
      ),
      el('div', { class: 'page-actions' },
        themeToggle(),
        button('Open dialog', () => showSampleDialog()),
        button('Open side panel', () => showSamplePanel()),
        button('Open jump-to', () => jumpTo(jumpItems(), onNavigate)),
        button('Show toast', () => toast('Saved changes to the local view. Nothing was written to the database.', 'ok'))
      )
    )
  );

  wrap.append(section('Colour and type', 'Warm paper ground, ink text, one oxblood accent, hairline rules, tabular numerals.',
    el('div', { class: 'kit-grid' },
      el('div', { class: 'rule-list' },
        swatch('Ground', 'var(--ground)', 'var(--ink)'),
        swatch('Ink', 'var(--ink)', 'var(--ground)'),
        swatch('Muted', 'var(--muted)', 'var(--ground)'),
        swatch('Faint', 'var(--faint)', 'var(--ground)'),
        swatch('Hairline rule', 'var(--rule)', 'var(--ink)'),
        swatch('Oxblood accent', 'var(--accent)', 'var(--ground)'),
        swatch('Primary action', 'var(--accent-solid)', 'var(--accent-ink)')
      ),
      el('div', {},
        el('div', { class: 'state-title', text: 'Type scale' }),
        el('p', { style: { fontSize: '20px', fontWeight: '620', margin: '10px 0' }, text: '20px Page title' }),
        el('p', { style: { fontSize: '14px', fontWeight: '620', margin: '10px 0' }, text: '14px Section title' }),
        el('p', { text: '13px body copy with tabular numerals: 100,000 rows · 12 h session · 30 failures/min' }),
        el('p', { class: 'mono', text: 'ui-monospace: select "id", "created_at" from "public"."orders";' }),
        el('p', {}, el('span', { class: 'kbd', text: shortcutLabel() }), el('span', { class: 'faint', text: '  jump-to box' }))
      )
    )
  ));

  wrap.append(section('Buttons and controls', 'Primary action is oxblood. Every control has a visible focus ring and a keyboard path.',
    el('div', { class: 'form-row' },
      button('Primary action', () => toast('Primary action triggered.')),
      button('Secondary action', () => toast('Secondary action triggered.')),
      button('Quiet action', () => toast('Quiet action triggered.'), { class: 'ghost' }),
      button('Destructive', () => toast('This control is shown in the kit only.', 'error'), { class: 'danger' }),
      button('Disabled', () => {}, { disabled: 'true' }),
      themeToggle()
    ),
    el('div', { class: 'form-row', style: { marginTop: '14px' } },
      field('User name', textInput({ placeholder: 'ada', value: 'ada' }), 'Environment: DASHBOARD_USERNAME'),
      field('Password', textInput({ type: 'password', placeholder: '••••••••' }), 'Environment: DASHBOARD_PASSWORD'),
      field('Schema', select(['public', 'test', 'private', 'SPECIAL "@/\\#~_-"'])),
      field('RLS', select([{ value: 'on', label: 'RLS enabled' }, { value: 'off', label: 'RLS disabled' }])),
      el('label', { class: 'checkbox-row' }, el('input', { type: 'checkbox', checked: 'true' }), el('span', { text: 'Show estimates' }))
    )
  ));

  wrap.append(section('Badges, states and long text', 'Every state says what happened and what to do next.',
    el('div', { class: 'form-row', style: { marginBottom: '14px' } },
      el('span', { class: 'badge ok', text: 'RLS on' }),
      el('span', { class: 'badge warn', text: 'RLS off' }),
      el('span', { class: 'badge accent', text: 'Primary key' }),
      el('span', { class: 'badge danger', text: '429 rate limited' }),
      el('span', { class: 'badge', text: '12 h expiry' })
    ),
    el('div', { class: 'kit-grid' },
      el('div', { class: 'state-block' },
        el('div', { class: 'state-title', text: 'Empty' }),
        el('div', { class: 'state-body', text: 'This schema has no tables. Create one with New table.' }),
        button('Refresh table list', () => toast('Refreshed.'))
      ),
      el('div', { class: 'state-block' },
        el('div', { class: 'state-title', text: 'Error' }),
        el('div', { class: 'error-box', text: 'PostgreSQL: relation does not exist. Check the schema and try again.' }),
        button('Try again', () => toast('Retrying…'))
      ),
      el('div', { class: 'state-block' },
        el('div', { class: 'state-title', text: 'Long text' }),
        el('div', { class: 'state-body truncate', title: 'A very long identifier or value that must never break the row height or wrap the layout, even at 390px wide.', text: 'A very long identifier or value that must never break the row height or wrap the layout, even at 390px wide.' }),
        el('div', { class: 'state-body', style: { overflowWrap: 'anywhere' }, text: 'https://example.invalid/path?token=a1b2c3d4e5f6g7h8i9j0&another=long-value-with-no-spaces-at-all-1234567890' })
      )
    )
  ));

  const cleanups = [];

  // Data table states
  const small = createDataTable({ onSort: (name, dir) => toast(`Sort: ${name} ${dir || 'none'}`), onSelectRow: (row) => showRowPanel('Sample row', row) });
  small.setData({
    sort: 'id', dir: 'asc',
    columns: [
      { name: 'id', type: 'integer', pk: 1, unique: false, fk: '' },
      { name: 'name', type: 'text', pk: 0, unique: false, fk: '' },
      { name: 'note', type: 'text', pk: 0, unique: false, fk: '' }
    ],
    rows: [
      [1, 'Ada', 'Short note'],
      [2, 'Grace', null],
      [3, 'A very long cell that stays on one 30px row and can be inspected in the side panel', 'Another long value to demonstrate text overflow handling without changing row height']
    ]
  });
  cleanups.push(small.destroy);
  wrap.append(section('Data table — populated, resize and sort', '13px monospace cells, 30px rows. Drag a column edge or focus it and press ArrowLeft / ArrowRight.', small.element));

  const loading = createDataTable();
  loading.setLoading(6);
  cleanups.push(loading.destroy);
  wrap.append(section('Data table — loading', 'Stable row geometry while the database answers.', loading.element));

  const empty = createDataTable();
  empty.setEmpty('0 rows', 'This table has no rows yet. Insert one with psql or an SQL client; the dashboard is read only.', button('Refresh', () => toast('Refreshed.')));
  cleanups.push(empty.destroy);
  wrap.append(section('Data table — 0 rows', 'Says what is missing and what to do next.', empty.element));

  const failed = createDataTable();
  failed.setError('PostgreSQL: permission denied for table "orders". Ask the database owner to check SELECT privileges for the dashboard database role.', () => toast('Retrying…'));
  cleanups.push(failed.destroy);
  wrap.append(section('Data table — error', 'Names the failure and the fix, with a retry action.', failed.element));

  const bigRows = [];
  for (let i = 0; i < 100000; i++) bigRows.push([i + 1, `row-${i + 1}`, (i % 7 === 0 ? null : `${(i * 37) % 10000}`)]);
  const big = createDataTable({ onSort: (name, dir) => toast(`Sort 100,000 rows by ${name} ${dir || 'none'}`), onSelectRow: (row) => showRowPanel('Row detail', row) });
  big.setData({
    sort: 'id', dir: 'asc',
    columns: [
      { name: 'id', type: 'integer', pk: 1, unique: false, fk: '' },
      { name: 'label', type: 'text', pk: 0, unique: false, fk: '' },
      { name: 'amount', type: 'integer', pk: 0, unique: false, fk: '' }
    ],
    rows: bigRows
  });
  cleanups.push(big.destroy);
  wrap.append(section('Data table — 100,000 rows', 'Only the visible rows plus overscan exist in the DOM. Scroll to verify.', big.element));

  wrap.append(section('Navigation, overlays and toasts', 'Current place uses the oxblood accent. Try Escape on dialogs and the side panel.',
    el('div', { class: 'rule-list', style: { maxWidth: '360px' } },
      ...SECTIONS.map((name, i) => el('div', {
        class: 'side-item', 'aria-current': i === 0 ? 'page' : null,
        onClick: () => toast(`${name} is ${i === 0 ? 'the current place' : 'not built yet'}.`)
      }, el('span', { text: name }), el('span', { class: 'nav-tag', text: i === 0 ? 'current' : 'soon' })))
    ),
    el('div', { class: 'form-row', style: { marginTop: '14px' } },
      button('Success toast', () => toast('Connection healthy. Queries run as postgres on the server through the dashboard session.', 'ok')),
      button('Error toast', () => toast('Could not reach the database. Check POSTGRES_HOST.', 'error')),
      button('Dialog', () => showSampleDialog()),
      button('Side panel', () => showSamplePanel()),
      button(`Jump-to (${shortcutLabel()})`, () => jumpTo(jumpItems(), onNavigate))
    )
  ));
  wrap.destroy = () => { for (const fn of cleanups) fn(); };
  return wrap;
}

function section(title, desc, ...content) {
  return el('section', { class: 'kit-section' },
    el('h2', { class: 'kit-title', text: title }),
    el('p', { class: 'kit-desc', text: desc }),
    ...content
  );
}

function swatch(name, bg, fg) {
  return el('div', { class: 'kit-swatch', style: { background: bg, color: fg, borderBottom: '1px solid var(--rule)' } },
    el('span', { text: name }),
    el('span', { class: 'mono', text: bg })
  );
}

function jumpItems() {
  return SECTIONS.map(name => ({ label: name, kind: 'section', go: `#/${name.toLowerCase()}` }));
}

function showSampleDialog() {
  dialog({
    title: 'Confirm action',
    body: el('div', {},
      el('p', { text: 'Dialogs trap focus, close on Escape and never use inline scripts or styles from data.' }),
      field('Reason', textInput({ placeholder: 'Optional note' }))
    ),
    actions: [
      button('Cancel', () => document.querySelector('dialog.modal')?.close()),
      button('Confirm', () => { document.querySelector('dialog.modal')?.close(); toast('Confirmed.'); }, { class: 'primary' })
    ]
  });
}

function showSamplePanel() {
  sidePanel({ title: 'Detail panel', body: el('div', {},
    el('p', { class: 'muted', text: 'Side panels show full values without truncating table rows.' }),
    el('div', { class: 'kv-list' },
      kv('id', '42'), kv('name', 'Ada Lovelace'),
      kv('long_value', 'A long value can wrap here and remain readable without breaking the table layout.')
    )
  ) });
}

function showRowPanel(title, row) {
  sidePanel({ title, body: el('div', { class: 'kv-list' }, ...row.map((v, i) => kv(`column ${i + 1}`, v === null ? 'NULL' : String(v)))) });
}

function kv(key, value) {
  return el('div', { class: 'kv-row' },
    el('div', { class: 'kv-key', text: key, title: key }),
    el('div', { class: 'kv-val', text: value })
  );
}
