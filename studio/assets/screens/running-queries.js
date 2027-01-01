// The "View running queries" panel: backends of this database read from /api/sql/running,
// each cancellable by pid through /api/sql/cancel. Bloodbase's own connections never appear.
import { api, post } from '../api.js';
import { el, button, iconButton, confirmDialog, sidePanel, toast, emptyState, skeleton } from '../ui.js';

export function openRunningQueries() {
  let alive = true;
  let timer = 0;
  const list = el('div', { class: 'rq-list' }, skeleton(4));
  const refresh = iconButton('refresh', 'Refresh running queries', () => load());
  const panel = sidePanel({
    title: 'Running queries',
    onClose() { alive = false; clearInterval(timer); },
    body: el('div', { class: 'rq-body' },
      el('p', { class: 'muted', text: 'Active statements in this database. Bloodbase’s own connections are never shown or cancelled.' }),
      el('div', { class: 'row rq-head' }, el('span', { class: 'spacer' }), refresh), list)
  });
  const close = () => panel.querySelector('.panel-head button')?.click();

  function cancel(row) {
    const pid = String(row.pid);
    if (!/^[1-9][0-9]*$/.test(pid)) return;
    confirmDialog({
      title: 'Cancel query',
      text: `Stop statement ${pid} owned by ${row.role || 'another role'}? Only backends of this database can be cancelled.`,
      confirmLabel: 'Cancel query', danger: true
    }).then(async (ok) => {
      if (!ok || !alive) return;
      try {
        const answer = await post('/api/sql/cancel', { pid });
        toast(answer.cancelled ? `Cancel request sent for PID ${pid}` : `PID ${pid} finished before it could be cancelled`, answer.cancelled ? 'ok' : 'info');
        load();
      } catch (err) { toast(err.message || 'Could not cancel the query.', 'error', 8000); }
    });
  }

  async function load() {
    if (!alive) return;
    try {
      const answer = await api('/api/sql/running');
      if (!alive) return;
      const rows = (answer.rows || []).filter((r) => !r.run_id && r.app !== 'bloodbase' && !r.app.startsWith('bb-'));
      if (!rows.length) {
        list.replaceChildren(emptyState('No running queries', 'Nothing outside Bloodbase is currently active in this database.'));
        return;
      }
      list.replaceChildren(...rows.map((r) => el('div', { class: 'rq-row' },
        el('div', { class: 'row nowrap rq-meta' },
          el('span', { class: 'badge mono', text: `PID ${r.pid}` }),
          el('span', { class: 'muted', text: r.role }),
          el('span', { class: 'muted', text: r.state }),
          r.seconds !== null ? el('span', { class: 'muted', text: `${r.seconds} s` }) : null,
          el('span', { class: 'spacer' }),
          button('Cancel', () => cancel(r), { class: 'danger sm' })),
        el('pre', { class: 'rq-sql mono', text: r.query }))));
    } catch (err) {
      if (alive) list.replaceChildren(emptyState('Running queries not loaded', err.message, button('Try again', load, { class: 'sm' })));
    }
  }
  load();
  timer = setInterval(load, 3000);
  return { element: panel, refresh: load, close };
}
