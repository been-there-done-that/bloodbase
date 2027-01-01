// Integrations > Queues: pgmq queues, messages waiting or archived, send, archive, delete,
// purge and drop. All database text is shown with textContent, never as markup.
import { api, post, qs } from '../api.js';
import { el, button, field, textInput, select, sheet, dialog, toast, useStyle, emptyState, skeleton } from '../ui.js';
import { listPage, actions, failure } from './database/common.js';

const validName = (name) => /^[A-Za-z0-9_][A-Za-z0-9_-]{0,46}$/.test(name);
const timeText = (value) => {
  if (!value) return '–';
  const dt = new Date(value);
  return Number.isNaN(dt.getTime()) ? value : dt.toLocaleString();
};
const ageText = (seconds) => {
  if (seconds === null || seconds === undefined) return '–';
  if (seconds < 60) return `${seconds} seconds`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} minutes`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} hours`;
  return `${Math.floor(seconds / 86400)} days`;
};
const typeText = (unlogged) => (unlogged ? 'Unlogged' : 'Ordinary');
const kindText = (kind) => (kind === 'archived' ? 'archived' : 'waiting');

function createQueue(ctx, onSaved) {
  const name = textInput({ autocomplete: 'off', maxlength: '47', 'aria-label': 'Queue name' });
  const type = select([{ value: 'ordinary', label: 'Ordinary' }, { value: 'unlogged', label: 'Unlogged' }], { 'aria-label': 'Type' });
  const state = () => JSON.stringify([name.value, type.value]);
  const before = state();
  sheet({
    title: 'Create queue', width: 520, saveLabel: 'Create queue', dirty: () => state() !== before,
    body: el('div', { class: 'stack' },
      field('Name', name, '1 to 47 characters: ASCII letters, digits, hyphens and underscores, not starting with a hyphen. Upper case is saved in lower case.'),
      field('Type', type, 'An unlogged queue is faster but its table is emptied after a crash.')),
    onSave: async () => {
      const trimmed = name.value.trim();
      if (!validName(trimmed)) throw new Error('Queue names are 1 to 47 characters: ASCII letters, digits, hyphens and underscores, not starting with a hyphen.');
      const out = await post('/api/database/queues/create', { name: trimmed, unlogged: type.value === 'unlogged' });
      toast(`Created queue ${out.name || trimmed.toLowerCase()}`, 'ok');
      onSaved();
      return true;
    }
  });
}

function typedDialog({ title, text, confirmLabel, fieldLabel, inputLabel, typeValue, path, bodyName, onDone, resultText }) {
  const typed = textInput({ autocomplete: 'off', 'aria-label': inputLabel });
  const go = button(confirmLabel, async () => {
    go.disabled = true;
    try {
      const out = await post(path, { name: bodyName, typed: typed.value });
      toast(resultText(out), 'ok');
      d.close();
      onDone();
    } catch (err) { toast(err.message, 'error', 9000); go.disabled = false; }
  }, { class: 'danger-solid', disabled: true });
  typed.addEventListener('input', () => { go.disabled = typed.value !== typeValue; });
  typed.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !go.disabled) { e.preventDefault(); go.click(); } });
  const d = dialog({
    title, body: el('div', { class: 'stack' }, el('p', { text }), field(fieldLabel, typed)),
    actions: [button('Cancel', () => d.close()), go]
  });
  typed.focus();
}

function purgeQueue(queue, reload) {
  typedDialog({
    title: `Purge queue ${queue.name}`,
    text: `Every message in queue ${queue.name} is deleted. The queue and its archive stay. This cannot be undone.`,
    confirmLabel: 'Purge queue', fieldLabel: `Type ${queue.name} to confirm`, inputLabel: 'Queue name',
    typeValue: queue.name, path: '/api/database/queues/purge', bodyName: queue.name, onDone: reload,
    resultText: (out) => `Removed ${out.removed ?? 0} messages from queue ${queue.name}`
  });
}

function dropQueue(queue, done) {
  typedDialog({
    title: `Delete queue ${queue.name}`,
    text: `The queue, its messages and its archive are deleted. This cannot be undone.`,
    confirmLabel: 'Delete queue', fieldLabel: `Type ${queue.name} to confirm`, inputLabel: 'Queue name',
    typeValue: queue.name, path: '/api/database/queues/drop', bodyName: queue.name, onDone: done,
    resultText: () => `Deleted queue ${queue.name}`
  });
}

function apiNotice(ctx, d, queueName) {
  const parts = [];
  if (d.notice) parts.push(el('div', { class: 'info-box', role: 'status', text: d.notice }));
  if (d.api_enabled) {
    parts.push(el('div', { class: 'info-box', role: 'status', text: 'BLOODBASE_QUEUES_API is on: signed-in users can call the pgmq_public queue functions through the API.' }));
    const missing = queueName ? !d.has_policy : d.any_no_policy;
    if (missing && d.usable) {
      const where = queueName ? `Queue ${queueName} has no policy` : 'Some queues have no policy';
      parts.push(el('div', { class: 'info-box queues-no-policy', role: 'status' },
        el('span', { text: `${where}, so signed-in users get nothing from it until you add one. ` }),
        el('a', { href: ctx.href('database/policies', { schema: 'pgmq' }), text: 'Open Policies' })));
    }
  } else {
    parts.push(el('div', { class: 'info-box', role: 'status', text: 'BLOODBASE_QUEUES_API is off: the pgmq_public queue functions are not served through the API.' }));
  }
  return parts;
}

function sendMessage(queueName, onSaved) {
  const message = el('textarea', { class: 'textarea mono', rows: '8', spellcheck: 'false', 'aria-label': 'Message (JSON)', placeholder: '{"hello": "world"}' });
  message.value = '{}';
  const before = message.value;
  sheet({
    title: `Send a message to ${queueName}`, width: 560, saveLabel: 'Send message', dirty: () => message.value !== before,
    body: el('div', { class: 'stack' },
      field('Message (JSON)', message, 'Any JSON value is accepted and stored as jsonb.')),
    onSave: async () => {
      const text = message.value;
      if (!text.trim()) throw new Error('Enter a JSON message to send');
      try { JSON.parse(text); } catch (_) { throw new Error('Enter valid JSON for the message'); }
      await post('/api/database/queues/send', { name: queueName, message: text });
      toast(`Message sent to ${queueName}`, 'ok');
      onSaved();
      return true;
    }
  });
}

function queuesList(ctx) {
  let list;
  const create = () => { createQueue(ctx, () => list.reload()); };
  const openMessages = (name, kind) => ctx.go('integrations/queues/messages', { name, ...(kind ? { kind } : {}) });
  const newButton = (d) => button('New queue', create, {
    class: 'primary', icon: 'plus', disabled: d?.can_create === false || null,
    title: d?.can_create === false ? 'Queues cannot be added here right now' : null
  });
  list = listPage(ctx, {
    path: 'integrations/queues', title: 'Queues', sub: 'Lightweight message queues in Postgres',
    endpoint: '/api/database/queues', placeholder: 'Search for a queue', noun: 'queues',
    local: {
      rows: (d) => d.queues || [],
      match: (q, want) => [q.name, typeText(q.unlogged)].join(' ').toLowerCase().includes(want)
    },
    columns: [{ label: 'Name' }, { label: 'Type', class: 'tight' }, { label: 'Messages', class: 'num' },
      { label: 'Visible messages', class: 'num' }, { label: 'Age of oldest' }, { label: 'Created' }, { label: '', class: 'end' }],
    empty: (d) => d.can_create
      ? ['Create your first queue', 'A queue holds messages until a worker reads and deletes them.']
      : ['No queues', ''],
    emptyActions: (d) => (d.can_create ? [newButton(d)] : []),
    tools: (d) => (d.can_create ? [newButton(d)] : []),
    notes: (d) => apiNotice(ctx, d, ''),
    row: (q) => [
      el('div', { class: 'db-name' },
        el('button', { type: 'button', class: 'db-link mono', text: q.name, title: 'View messages', onClick: () => openMessages(q.name) }),
        list.data?.api_enabled && !q.has_policy ? el('span', { class: 'badge warn', text: 'No policy' }) : null),
      el('span', { class: 'badge', text: typeText(q.unlogged) }),
      el('span', { text: q.messages_estimated ? `about ${Number(q.messages).toLocaleString('en-US')}` : Number(q.messages).toLocaleString('en-US') }),
      el('span', { text: q.visible === null || q.visible === undefined ? '–' : Number(q.visible).toLocaleString('en-US') }),
      el('span', { text: ageText(q.oldest_age_sec) }),
      el('span', { class: 'mono', text: timeText(q.created) }),
      actions(q.name, () => [
        { label: 'View messages', run: () => openMessages(q.name) },
        { label: 'Purge queue', danger: true, run: () => purgeQueue(q, () => list.reload()), disabled: list.data?.can_create === false },
        { label: 'Delete queue', danger: true, run: () => dropQueue(q, () => list.reload()), disabled: list.data?.can_create === false }
      ])
    ]
  });
  return list;
}

function messagesPage(ctx) {
  const root = el('div', { class: 'page db-page queue-messages' });
  ctx.main.append(root);
  let alive = true;
  let name = ctx.query.get('name') || '';
  let kind = kindText(ctx.query.get('kind'));
  let data = null;
  const load = async () => {
    const mine = `${name}:${kind}`;
    root.replaceChildren(skeleton(6));
    try {
      const d = await api(`/api/database/queues/messages${qs({ name, kind })}`);
      if (!alive || mine !== `${name}:${kind}`) return;
      data = d;
      draw();
    } catch (err) {
      if (!alive || mine !== `${name}:${kind}`) return;
      root.replaceChildren(
        el('div', { class: 'row' }, button('All queues', () => ctx.go('integrations/queues'), { class: 'sm' })),
        el('h1', { class: 'page-title', text: 'Queue messages' }),
        emptyState('Messages could not be loaded', err.message, button('Try again', load)));
    }
  };
  const reload = async () => {
    const mine = `${name}:${kind}`;
    try {
      const d = await api(`/api/database/queues/messages${qs({ name, kind })}`);
      if (!alive || mine !== `${name}:${kind}`) return;
      data = d;
      draw();
    } catch (err) {
      if (!alive || mine !== `${name}:${kind}`) return;
      failure(err);
    }
  };
  const act = async (queueName, kindName, path, id, doneLabel) => {
    try {
      await post(path, { name: queueName, id });
      toast(doneLabel, 'ok');
      if (queueName === name && kindName === kind) reload();
    } catch (err) { failure(err); }
  };
  const messageCell = (queueName, kindName, m) => {
    const pre = el('pre', { class: 'mono queue-message', text: m.message || '' });
    const box = el('div', { class: 'queue-message-cell' }, pre);
    if (m.message_truncated) {
      const note = el('div', { class: 'field-hint queue-cut-note', text: `Showing the first 10,000 of ${Number(m.message_length || 0).toLocaleString('en-US')} characters.` });
      const load = button('Load full message', async () => {
        load.disabled = true;
        try {
          const full = await api(`/api/database/queues/message${qs({ name: queueName, id: m.id, kind: kindName })}`);
          pre.textContent = full.message || '';
          note.remove();
          load.remove();
        } catch (err) { failure(err); load.disabled = false; }
      }, { class: 'sm' });
      box.append(note, load);
    }
    return box;
  };
  const draw = () => {
    if (!data) return;
    const queue = { name: data.name || name };
    const kindName = kind;
    const locked = data.can_create === false;
    const children = [
      el('div', { class: 'row' }, button('All queues', () => ctx.go('integrations/queues'), { class: 'sm' })),
      el('h1', { class: 'page-title', text: `Queue ${queue.name}` })
    ];
    children.push(...apiNotice(ctx, data, queue.name));
    if (data.usable) {
      children.push(el('div', { class: 'row queue-actions' },
        button('Send message', () => sendMessage(queue.name, reload), { class: 'primary', icon: 'plus', disabled: locked || null }),
        button('Purge queue', () => purgeQueue(queue, reload), { class: 'sm', disabled: locked || null }),
        button('Delete queue', () => dropQueue(queue, () => ctx.go('integrations/queues')), { class: 'sm danger', disabled: locked || null })));
      children.push(el('div', { class: 'db-tabs', role: 'tablist', 'aria-label': 'Message state' },
        ...[['waiting', 'Waiting'], ['archived', 'Archived']].map(([id, label]) =>
          el('button', {
            type: 'button', role: 'tab', 'aria-selected': String(kind === id), text: label,
            onClick: () => {
              if (kind === id) return;
              kind = id;
              ctx.replace('integrations/queues/messages', { name, kind });
              load();
            }
          }))));
      const rows = data.messages || [];
      if (!rows.length) {
        children.push(el('div', { class: 'db-card' }, emptyState('No messages', kind === 'archived'
          ? 'No messages have been archived from this queue.'
          : 'This queue has no waiting messages. Send one to see it here.')));
      } else {
        children.push(el('div', { class: 'db-card' },
          el('table', { class: 'db-table queue-message-table' },
            el('thead', {}, el('tr', {},
              el('th', { scope: 'col', text: 'ID' }),
              el('th', { scope: 'col', text: 'Message' }),
              el('th', { scope: 'col', text: 'Read count', class: 'tight' }),
              el('th', { scope: 'col', text: 'Visible again at' }),
              el('th', { scope: 'col', text: '', 'aria-label': 'Actions', class: 'end' }))),
            el('tbody', {}, ...rows.map((m) => el('tr', {},
              el('td', { 'data-label': 'ID', class: 'mono', text: m.id }),
              el('td', { 'data-label': 'Message' }, messageCell(queue.name, kindName, m)),
              el('td', { 'data-label': 'Read count', class: 'mono', text: String(m.read_ct) }),
              el('td', { 'data-label': 'Visible again at', class: 'mono', text: timeText(m.visible_at) }),
              el('td', { class: 'end' }, actions(`message ${m.id}`, () => [
                ...(kindName === 'waiting' ? [{ label: 'Archive message', run: () => act(queue.name, kindName, '/api/database/queues/archive', m.id, 'Message archived'), disabled: locked }] : []),
                { label: 'Delete message', danger: true, run: () => act(queue.name, kindName, '/api/database/queues/delete', m.id, 'Message deleted'), disabled: locked }
              ]))))))));
      }
    }
    root.replaceChildren(...children);
  };
  load();
  return {
    update(next) {
      const nextName = next.query.get('name') || '';
      const nextKind = kindText(next.query.get('kind'));
      if (nextName !== name || nextKind !== kind) {
        name = nextName; kind = nextKind; data = null;
        load();
      }
    },
    destroy() { alive = false; }
  };
}

export default {
  id: 'integrations/queues',
  css: '/assets/screens/queues.css',
  mount(ctx) {
    useStyle('/assets/screens/database.css');
    let mode = ctx.rest[0] === 'messages' ? 'messages' : 'list';
    const build = (c) => (mode === 'messages' ? messagesPage(c) : queuesList(c));
    let view = build(ctx);
    return {
      update(next) {
        const now = next.rest[0] === 'messages' ? 'messages' : 'list';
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
