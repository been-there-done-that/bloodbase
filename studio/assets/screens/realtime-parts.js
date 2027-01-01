// Small pieces of the Realtime inspector: message formatting, details, the join dialog and promo.
import { el, button, dialog, sheet, textInput, copyText } from '../ui.js';

export const fmt = (value) => {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch (_) { return String(value); }
};

export const oneLine = (value, max = 180) => {
  const text = typeof value === 'string' ? value : (() => { try { return JSON.stringify(value); } catch (_) { return String(value); } })();
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

export function openMessageSheet(item) {
  const rows = [
    ['Received', new Date(item.at).toLocaleTimeString()],
    ['Type', item.type],
    ['Event', item.event],
    ['Payload', fmt(item.payload)]
  ];
  const body = el('div', { class: 'stack' },
    ...rows.map(([label, value]) => el('div', { class: 'field' },
      el('span', { class: 'field-label', text: label }),
      label === 'Payload' ? el('pre', { class: 'rt-json mono', text: value }) : el('span', { class: 'mono', text: value }))),
    el('div', {}, button('Copy payload', () => copyText(fmt(item.payload), 'Payload copied'), { class: 'sm' })));
  return sheet({ title: 'Message details', width: 560, body });
}

export function joinDialog(current, onSubmit, onPolicy) {
  const nameInput = textInput({ placeholder: 'Enter a channel name', 'aria-label': 'Name of channel', value: current?.name || '', maxlength: '128' });
  const priv = el('input', { type: 'checkbox', 'aria-label': 'Is channel private?' });
  priv.checked = !!current?.private;
  const error = el('span', { class: 'field-error', role: 'alert' });
  let d;
  const submit = () => {
    const name = nameInput.value.trim();
    if (!name) { error.textContent = 'Enter a name for the channel.'; nameInput.focus(); return; }
    if (name.length > 128) { error.textContent = 'The channel name can have at most 128 characters.'; nameInput.focus(); return; }
    d.close();
    onSubmit({ name, private: priv.checked });
  };
  const body = el('div', { class: 'stack' },
    el('label', { class: 'field' }, el('span', { class: 'field-label', text: 'Name of channel' }), nameInput, error),
    el('label', { class: 'check' }, priv,
      el('span', {}, el('span', { text: 'Is channel private?' }), el('span', { class: 'field-hint', text: 'Private channels use Row Level Security policies on realtime.messages.' }))),
    el('div', {}, button('Write a policy', () => { d.close(); onPolicy(); }, { class: 'sm' })));
  d = dialog({ title: 'Join a channel', body, actions: [button('Cancel', () => d.close()), button('Listen to channel', submit, { class: 'primary' })] });
  nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
  nameInput.focus();
}

export function buildPromo(onJoin, onPolicy) {
  const card = (number, title, text, action) => el('div', { class: 'rt-promo-card' },
    el('span', { class: 'rt-num', text: String(number) }),
    el('div', { class: 'stack' }, el('b', { text: title }), el('span', { class: 'muted', text }), action));
  return [
    el('div', { class: 'rt-promo-head' }, el('h2', { class: 'page-title', text: 'Create realtime experiences' }),
      el('p', { class: 'muted', text: 'Send a message, write a policy, and listen on a channel.' }),
      button('Join a channel', onJoin, { class: 'primary' })),
    card(1, 'Broadcast messages', 'Join a channel and send a message from this inspector or your database.', button('Join a channel', onJoin, { class: 'sm' })),
    card(2, 'Write policies', 'Control who may read and write private channels with policies on realtime.messages.', button('Write a policy', onPolicy, { class: 'sm' })),
    card(3, 'Subscribe to a channel', 'Listen to broadcasts and to inserts, updates and deletes of a table.', button('Join a channel', onJoin, { class: 'sm' }))
  ];
}
