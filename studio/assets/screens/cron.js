// Integrations > Cron: jobs, their schedules in words, the next five runs from the server, and
// the last 100 runs of one job. Everything from the database is shown as text, never as HTML.
import { api, post, qs } from '../api.js';
import { el, button, field, textInput, select, sheet, dialog, toast, useStyle, emptyState, skeleton } from '../ui.js';
import { listPage, actions, toggle, failure } from './database/common.js';

const PRESETS = [
  { value: '* * * * *', label: 'Every minute' },
  { value: '*/5 * * * *', label: 'Every 5 minutes' },
  { value: '0 * * * *', label: 'Every hour' },
  { value: '0 3 * * *', label: 'Every day at 03:00' },
  { value: '0 9 * * 1', label: 'Every Monday at 09:00' },
  { value: '0 0 1 * *', label: 'Day 1 of every month at 00:00' },
  { value: '30 seconds', label: 'Every 30 seconds' }
];

const displayName = (job) => (job?.name || '').trim() || `job ${job?.id ?? ''}`;
const shortCommand = (text) => {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
};
const timeText = (value) => {
  if (!value) return '–';
  const dt = new Date(value);
  return Number.isNaN(dt.getTime()) ? value : dt.toLocaleString();
};
const durationText = (ms) => {
  if (ms === null || ms === undefined) return '–';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2)} s`;
  return `${(ms / 60000).toFixed(1)} min`;
};
const statusClass = (status) => status === 'succeeded' ? 'ok' : status === 'failed' ? 'danger' : status === 'running' ? 'accent' : '';
const statusBadge = (status) => el('span', { class: `badge ${statusClass(status)}`, text: status || 'unknown' });

async function jobSheet(ctx, row, data, onSaved) {
  const canCreate = data?.can_create !== false;
  const openedFor = row?.id || '';
  const current = row ? await api(`/api/database/cron/one${qs({ id: openedFor })}`) : null;
  if (current && !canCreate) {
    sheet({
      title: `Job ${displayName(current)}`, width: 520,
      body: el('div', { class: 'stack' },
        el('div', { class: 'info-box', text: data?.notice || 'Jobs cannot be changed here right now.' }),
        el('dl', { class: 'db-facts' },
          el('dt', { text: 'Schedule' }), el('dd', { class: 'mono', text: current.schedule }),
          el('dt', { text: 'Command' }), el('dd', { class: 'mono', text: current.command })))
    });
    return;
  }
  const functions = canCreate ? ((await api('/api/database/cron/functions'))?.functions || []) : [];
  const matched = current ? functions.find((f) => f.call === current.command) : null;
  const name = textInput({ value: current?.name || '', autocomplete: 'off', maxlength: '200', 'aria-label': 'Name' });
  if (current) name.disabled = true;
  const schedule = textInput({ value: current?.schedule || '*/5 * * * *', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Schedule expression', placeholder: '* * * * * or 30 seconds' });
  const preset = select([{ value: '', label: 'Custom' }, ...PRESETS.map((p) => ({ value: p.value, label: p.label }))], { 'aria-label': 'Schedule preset' });
  const nextBox = el('div', { class: 'cron-next', role: 'status' });
  const errorBox = el('div', { class: 'error-box', role: 'alert', hidden: 'true' });
  let previewOk = false;
  let previewError = 'Checking the schedule…';
  let previewSeq = 0;
  let previewTimer = 0;
  const syncPreset = () => {
    const value = schedule.value.trim();
    preset.value = PRESETS.some((p) => p.value === value) ? value : '';
  };
  const runPreview = async () => {
    const mine = ++previewSeq;
    const value = schedule.value.trim();
    errorBox.hidden = true;
    if (!value) {
      previewOk = false; previewError = 'Enter a cron schedule';
      nextBox.replaceChildren(el('span', { class: 'field-hint', text: previewError }));
      return;
    }
    try {
      const out = await api(`/api/database/cron/preview${qs({ schedule: value })}`);
      if (mine !== previewSeq) return;
      previewOk = true; previewError = '';
      const list = el('ol', { class: 'cron-next-list' }, ...(out.next || []).map((at) => el('li', { text: at })));
      nextBox.replaceChildren(list);
    } catch (err) {
      if (mine !== previewSeq) return;
      previewOk = false; previewError = err.message || 'This schedule is not valid';
      nextBox.replaceChildren();
      errorBox.textContent = previewError;
      errorBox.hidden = false;
    }
  };
  const scheduleQ = () => {
    syncPreset();
    clearTimeout(previewTimer);
    previewTimer = setTimeout(runPreview, 220);
  };
  schedule.addEventListener('input', scheduleQ);
  preset.addEventListener('change', () => {
    if (preset.value) schedule.value = preset.value;
    syncPreset();
    clearTimeout(previewTimer);
    runPreview();
  });
  syncPreset();
  runPreview();

  const kind = select([{ value: 'sql', label: 'SQL snippet' }, { value: 'function', label: 'Database function' }], { 'aria-label': 'Type of job' });
  kind.value = matched ? 'function' : 'sql';
  const sql = el('textarea', { class: 'textarea mono', rows: '8', spellcheck: 'false', 'aria-label': 'SQL snippet', placeholder: 'select 1' });
  sql.value = matched ? '' : (current?.command || '');
  const schemas = [...new Set(functions.map((f) => f.schema))];
  const schema = select(schemas.length ? schemas : [{ value: '', label: 'No functions' }], { 'aria-label': 'Schema' });
  const fn = select([], { 'aria-label': 'Function' });
  const syncFns = () => {
    const options = functions.filter((f) => f.schema === schema.value).map((f) => ({ value: f.name, label: f.kind === 'p' ? `${f.name} (procedure)` : f.name }));
    fn.setOptions(options.length ? options : [{ value: '', label: 'No functions in this schema' }]);
    if (matched && matched.schema === schema.value) fn.value = matched.name;
    else if (options.length) fn.value = options[0].value;
  };
  if (matched && functions.some((f) => f.schema === matched.schema)) schema.value = matched.schema;
  else if (schemas.includes('public')) schema.value = 'public';
  else if (schemas.length) schema.value = schemas[0];
  syncFns();
  schema.addEventListener('change', syncFns);
  const sqlGroup = field('SQL snippet', sql, 'SQL that runs when the job fires.');
  const functionGroup = el('div', { class: 'stack' }, field('Schema', schema), field('Function', fn, 'Functions without arguments.'));
  const syncKind = () => {
    sqlGroup.hidden = kind.value !== 'sql';
    functionGroup.hidden = kind.value !== 'function';
  };
  kind.addEventListener('change', syncKind);
  syncKind();
  const initial = {
    schedule: schedule.value.trim(), kind: kind.value,
    sql: sql.value, schema: schema.value, fn: fn.value
  };
  const state = () => JSON.stringify([name.value, schedule.value, kind.value, sql.value, schema.value, fn.value]);
  const before = state();
  sheet({
    title: current ? `Edit job ${displayName(current)}` : 'Create a cron job', width: 640,
    saveLabel: current ? 'Save job' : 'Create job', dirty: () => state() !== before,
    body: el('div', { class: 'stack' },
      field('Name', name, current ? 'Job names cannot be changed.' : 'Shown in this list and used to address the job.'),
      field('Schedule preset', preset),
      field('Schedule expression', schedule, 'Five UTC fields or an interval of 1 to 59 seconds.'),
      el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Next runs (UTC)' }), nextBox, errorBox),
      field('Type of job', kind, 'Run a SQL snippet or call a database function with no arguments.'),
      sqlGroup, functionGroup),
    onSave: async () => {
      if (current) {
        const ask = { id: openedFor || current.id };
        const nextSchedule = schedule.value.trim();
        if (nextSchedule !== initial.schedule) ask.schedule = nextSchedule;
        if (kind.value === 'sql') {
          if (kind.value !== initial.kind || sql.value !== initial.sql) {
            ask.kind = 'sql';
            ask.command = sql.value;
          }
        } else if (kind.value !== initial.kind || schema.value !== initial.schema || fn.value !== initial.fn) {
          ask.kind = 'function';
          ask.function_schema = schema.value;
          ask.function_name = fn.value;
        }
        if ('schedule' in ask && !ask.schedule) throw new Error('Enter a cron schedule');
        if ('schedule' in ask && !previewOk) throw new Error(previewError || 'Fix the schedule before saving');
        if (ask.kind === 'sql' && !ask.command.trim()) throw new Error('Write a SQL snippet for the job');
        if (ask.kind === 'function' && (!ask.function_schema || !ask.function_name)) throw new Error('Choose a database function');
        if (Object.keys(ask).length === 1) throw new Error('Change a field before saving');
        await post('/api/database/cron/save', ask);
        toast(`Updated job ${displayName(current)}`, 'ok');
        onSaved();
        return true;
      }
      const ask = {
        id: '', name: name.value.trim(), schedule: schedule.value.trim(), kind: kind.value,
        command: kind.value === 'sql' ? sql.value : '',
        function_schema: kind.value === 'function' ? schema.value : '',
        function_name: kind.value === 'function' ? fn.value : ''
      };
      if (!ask.name) throw new Error('Please provide a name for the job');
      if (!ask.schedule) throw new Error('Enter a cron schedule');
      if (!previewOk) throw new Error(previewError || 'Fix the schedule before saving');
      if (ask.kind === 'sql' && !ask.command.trim()) throw new Error('Write a SQL snippet for the job');
      if (ask.kind === 'function' && (!ask.function_schema || !ask.function_name)) throw new Error('Choose a database function');
      await post('/api/database/cron/save', ask);
      toast(`Created job ${ask.name}`, 'ok');
      onSaved();
      return true;
    }
  });
}

function deleteJob(job, reload) {
  const label = job.name || job.id;
  const typed = textInput({ autocomplete: 'off', 'aria-label': job.name ? 'Job name' : 'Job id' });
  const go = button('Delete job', async () => {
    go.disabled = true;
    try {
      await post('/api/database/cron/delete', { id: job.id, typed: typed.value });
      toast(`Deleted job ${displayName(job)}`, 'ok');
      d.close();
      reload();
    } catch (err) { toast(err.message, 'error', 9000); go.disabled = false; }
  }, { class: 'danger-solid', disabled: true });
  typed.addEventListener('input', () => { go.disabled = typed.value !== label; });
  typed.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !go.disabled) { e.preventDefault(); go.click(); } });
  const d = dialog({
    title: `Delete job ${displayName(job)}`,
    body: el('div', { class: 'stack' },
      el('p', { text: 'The job is removed from cron.job. Its run history stays in cron.job_run_details. This cannot be undone.' }),
      field(`Type ${label} to confirm`, typed)),
    actions: [button('Cancel', () => d.close()), go]
  });
  typed.focus();
}

function notesFor(d) {
  return d.notice ? [el('div', { class: 'info-box', role: 'status', text: d.notice })] : [];
}

function jobList(ctx) {
  let list;
  const create = () => jobSheet(ctx, null, list.data, () => list.reload()).catch(failure);
  const edit = (job) => jobSheet(ctx, job, list.data, () => list.reload()).catch(failure);
  const runs = (job) => ctx.go('integrations/cron/runs', { job: job.id });
  const remove = (job) => deleteJob(job, () => list.reload());
  const newButton = (d) => button('New job', create, {
    class: 'primary', icon: 'plus', disabled: d?.can_create === false || null,
    title: d?.can_create === false ? 'Jobs cannot be added here right now' : null
  });
  list = listPage(ctx, {
    path: 'integrations/cron', title: 'Cron', sub: 'Schedule recurring jobs in Postgres',
    endpoint: '/api/database/cron', placeholder: 'Search for a job', noun: 'jobs',
    local: {
      rows: (d) => d.jobs || [],
      match: (j, q) => [displayName(j), j.schedule, j.schedule_words, j.command, j.last_status].join(' ').toLowerCase().includes(q)
    },
    columns: [{ label: 'Name' }, { label: 'Schedule' }, { label: 'Command' }, { label: 'Last run' }, { label: 'Active', class: 'tight' }, { label: '', class: 'end' }],
    empty: (d) => d.can_create
      ? ['Add your first job', 'A scheduled job runs SQL inside PostgreSQL on a cron schedule.']
      : ['No jobs', ''],
    emptyActions: (d) => (d.can_create ? [newButton(d)] : []),
    tools: (d) => (d.can_create ? [newButton(d)] : []),
    notes: (d) => notesFor(d),
    row: (j) => [
      el('button', { type: 'button', class: 'db-link mono', text: displayName(j), title: 'Edit job', onClick: () => edit(j) }),
      el('div', { class: 'db-name' },
        el('span', { class: 'mono', text: j.schedule }),
        el('span', { class: 'field-hint', text: j.schedule_words || '' })),
      el('span', { class: 'mono cron-command', title: j.command || '', text: shortCommand(j.command) }),
      el('div', { class: 'db-name' },
        el('span', { class: 'row' }, j.last_status ? statusBadge(j.last_status) : el('span', { class: 'muted', text: 'Never run' }),
          j.last_start ? el('span', { class: 'field-hint', text: timeText(j.last_start) }) : null),
        el('button', { type: 'button', class: 'db-link field-hint', text: 'History', onClick: () => runs(j) })),
      toggle(`Job ${displayName(j)} active`, j.active, async (on) => {
        await post('/api/database/cron/switch', { id: j.id, active: on });
        j.active = on;
        toast(`Job ${displayName(j)} ${on ? 'enabled' : 'disabled'}`, 'ok');
      }, { disabled: list.data?.can_create === false || null }),
      actions(displayName(j), () => [
        { label: 'Edit job', run: () => edit(j), disabled: list.data?.can_create === false },
        { label: 'View runs', run: () => runs(j) },
        { label: 'Delete job', danger: true, run: () => remove(j), disabled: list.data?.can_create === false }
      ])
    ]
  });
  return list;
}

function runsPage(ctx) {
  const root = el('div', { class: 'page db-page cron-runs' });
  ctx.main.append(root);
  let alive = true;
  let jobId = ctx.query.get('job') || '';
  const draw = (d) => {
    const job = d.job;
    const title = job ? `Runs for ${displayName(job)}` : `Runs for job ${jobId}`;
    const children = [
      el('div', { class: 'row' }, button('All jobs', () => ctx.go('integrations/cron'), { class: 'sm' })),
      el('h1', { class: 'page-title', text: title })
    ];
    if (d.notice) children.push(el('div', { class: 'info-box', role: 'status', text: d.notice }));
    if (job) {
      children.push(el('div', { class: 'db-facts cron-job-facts' },
        el('dt', { text: 'Schedule' }), el('dd', {}, el('span', { class: 'mono', text: job.schedule }), ` — ${job.schedule_words}`),
        el('dt', { text: 'Command' }), el('dd', { class: 'mono cron-command', text: job.command })));
    } else if (d.tables_ready) {
      children.push(el('div', { class: 'info-box', text: 'This job is no longer in cron.job; its recorded runs are still listed.' }));
    }
    const runs = d.runs || [];
    if (!d.tables_ready) {
      // The notice above already says why the tables are not available.
    } else if (!runs.length) {
      children.push(el('div', { class: 'db-card' }, emptyState('No runs yet', 'A run appears here after the job fires and finishes.')));
    } else {
      children.push(el('div', { class: 'db-card' },
        el('table', { class: 'db-table cron-runs-table' },
          el('thead', {}, el('tr', {},
            el('th', { scope: 'col', text: 'Status' }),
            el('th', { scope: 'col', text: 'Start' }),
            el('th', { scope: 'col', text: 'Duration' }),
            el('th', { scope: 'col', text: 'Message' }))),
          el('tbody', {}, ...runs.map((r) => el('tr', {},
            el('td', { 'data-label': 'Status' }, statusBadge(r.status)),
            el('td', { 'data-label': 'Start', class: 'mono', text: timeText(r.start) }),
            el('td', { 'data-label': 'Duration', class: 'mono', text: durationText(r.duration_ms) }),
            el('td', { 'data-label': 'Message' }, el('span', { class: 'mono cron-message', text: r.message || '–' }))))))));
    }
    root.replaceChildren(...children);
  };
  const load = async () => {
    const mine = jobId;
    root.replaceChildren(skeleton(6));
    try {
      const d = await api(`/api/database/cron/runs${qs({ jobid: jobId })}`);
      if (!alive || mine !== jobId) return;
      draw(d);
    } catch (err) {
      if (!alive || mine !== jobId) return;
      root.replaceChildren(
        el('div', { class: 'row' }, button('All jobs', () => ctx.go('integrations/cron'), { class: 'sm' })),
        el('h1', { class: 'page-title', text: 'Runs' }),
        emptyState('Runs could not be loaded', err.message, button('Try again', load)));
    }
  };
  load();
  return {
    update(next) { jobId = next.query.get('job') || ''; load(); },
    destroy() { alive = false; }
  };
}

export default {
  id: 'integrations/cron',
  css: '/assets/screens/cron.css',
  mount(ctx) {
    useStyle('/assets/screens/database.css');
    let mode = ctx.rest[0] === 'runs' ? 'runs' : 'list';
    const build = (c) => (mode === 'runs' ? runsPage(c) : jobList(c));
    let view = build(ctx);
    return {
      update(next) {
        const now = next.rest[0] === 'runs' ? 'runs' : 'list';
        if (now === mode) { view.update(next); return; }
        view.destroy();
        next.main.replaceChildren();
        mode = now;
        view = build(next);
      },
      destroy() { view.destroy(); }
    };
  }
};
