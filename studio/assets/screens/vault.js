// Integrations > Vault: the supabase_vault extension and its encrypted secrets. Values are
// never in the list answer: one POST for one secret on Reveal, hidden again after 30 seconds.
import { api, post } from '../api.js';
import { el, button, field, textInput, sheet, dialog, confirmDialog, toast, emptyState, skeleton, useStyle, copyText } from '../ui.js';
import { listPage, actions, failure } from './database/common.js';

const encoder = new TextEncoder();
const bytes = (text) => encoder.encode(text).length;
const MAX_NAME = 255;
const MAX_DESCRIPTION = 4096;
const MAX_VALUE = 1024 * 1024;
const REVEAL_SECONDS = 30;

const timeText = (value) => {
  if (!value) return '–';
  const dt = new Date(value);
  return Number.isNaN(dt.getTime()) ? value : dt.toLocaleString();
};

const card = (data, install) => el('section', {
  class: 'int-card active', id: 'integration-vault', 'aria-label': 'Vault'
},
el('div', { class: 'int-head' },
  el('h2', { class: 'int-name', text: 'Vault' }),
  data.installed ? el('span', { class: 'badge ok', text: 'INSTALLED' }) : null),
el('p', { class: 'muted', text: data.notice || 'Store encrypted secrets in Postgres.' }),
data.installed && data.version ? el('div', { class: 'set-row' },
  el('span', { class: 'field-label', text: 'Extension' }),
  el('span', { class: 'mono', text: `supabase_vault ${data.version}` })) : null,
data.available && !data.installed ? el('div', { class: 'int-actions' },
  button('Install Vault', install, { class: 'primary' })) : null);

function secretSheet(secret, onSaved) {
  const editing = !!secret;
  const name = textInput({ autocomplete: 'off', maxlength: String(MAX_NAME), 'aria-label': 'Name', value: secret?.name || '' });
  const description = el('textarea', { class: 'textarea', rows: '3', maxlength: String(MAX_DESCRIPTION), spellcheck: 'false', 'aria-label': 'Description' });
  description.value = secret?.description || '';
  const value = el('textarea', { class: 'textarea mono', rows: '6', spellcheck: 'false', 'aria-label': 'Secret value', placeholder: editing ? 'Leave empty to keep the current value' : 'The secret value' });
  const before = JSON.stringify([name.value, description.value, value.value]);
  sheet({
    title: editing ? `Edit secret ${secret.name || secret.id}` : 'New secret',
    width: 560,
    saveLabel: editing ? 'Save secret' : 'Create secret',
    dirty: () => JSON.stringify([name.value, description.value, value.value]) !== before,
    body: el('div', { class: 'stack' },
      field('Name', name, 'Up to 255 bytes. Names are unique. Leave blank in Vault SQL to make an unnamed secret.'),
      field('Description', description, 'Optional, up to 4096 bytes.'),
      field('Value', value, editing
        ? 'Leave empty to keep the current value, or type a new one. The value is shown only after Reveal.'
        : 'Required, up to 1 MB. Stored encrypted by supabase_vault; never shown in this list.')),
    onSave: async () => {
      const cleanName = name.value.trim();
      if (!cleanName) throw new Error('Enter a name for the secret');
      if (bytes(cleanName) > MAX_NAME) throw new Error(`A secret name can be at most ${MAX_NAME} bytes`);
      if (cleanName.includes('\0')) throw new Error('A secret name cannot contain a zero byte');
      if (bytes(description.value) > MAX_DESCRIPTION) throw new Error(`A description can be at most ${MAX_DESCRIPTION} bytes`);
      if (description.value.includes('\0')) throw new Error('A description cannot contain a zero byte');
      if (!editing && !value.value) throw new Error('The secret value cannot be empty');
      if (value.value && bytes(value.value) > MAX_VALUE) throw new Error('The secret value is larger than 1 MB');
      if (value.value.includes('\0')) throw new Error('The secret value cannot contain a zero byte');
      if (editing) {
        await post('/api/vault/update', {
          id: secret.id, name: cleanName, description: description.value,
          value: value.value ? value.value : null
        });
        toast(`Updated secret ${cleanName}`, 'ok');
      } else {
        await post('/api/vault/create', { name: cleanName, description: description.value, value: value.value });
        toast(`Created secret ${cleanName}`, 'ok');
      }
      onSaved();
      return true;
    }
  });
}

function deleteSecret(secret, onDone) {
  confirmDialog({
    title: `Delete secret ${secret.name}`,
    text: `The secret "${secret.name}" is deleted from Vault. Anything using it will stop receiving a value. This cannot be undone.`,
    confirmLabel: 'Delete secret', danger: true
  }).then(async (ok) => {
    if (!ok) return;
    try {
      await post('/api/vault/delete', { id: secret.id });
      toast(`Deleted secret ${secret.name}`, 'ok');
      onDone();
    } catch (err) { failure(err); }
  });
}

export default {
  id: 'integrations/vault',
  css: '/assets/screens/vault.css',
  mount(ctx) {
    useStyle('/assets/screens/database.css');
    useStyle('/assets/screens/integrations.css');
    let alive = true;
    let list = null;
    let reveal = null;

    const hideReveal = () => {
      if (reveal) {
        clearTimeout(reveal.timeout);
        clearInterval(reveal.tick);
        reveal.dialog?.close();
        reveal.value = '';
        reveal = null;
      }
    };

    const revealSecret = async (secret) => {
      hideReveal();
      const out = await post('/api/vault/reveal', { id: secret.id });
      const value = String(out.value ?? '');
      if (!alive) return;
      const countdown = el('span', { class: 'field-hint', text: `Hidden in ${REVEAL_SECONDS} seconds` });
      const pre = el('pre', { class: 'vault-value mono', text: value });
      let state = null;
      const hide = () => { hideReveal(); };
      const d = dialog({
        title: `Secret value: ${secret.name}`,
        body: el('div', { class: 'stack' },
          el('p', { class: 'muted', text: 'Copy it now. The value is hidden again after 30 seconds or when you leave this page.' }),
          pre, countdown),
        actions: [
          button('Hide', hide, { class: 'sm' }),
          button('Copy value', () => copyText(value, 'Secret value copied'), { class: 'primary' })
        ],
        onClose: hide
      });
      let remaining = REVEAL_SECONDS;
      state = { dialog: d, value, timeout: null, tick: null };
      state.timeout = setTimeout(hide, REVEAL_SECONDS * 1000);
      state.tick = setInterval(() => {
        remaining -= 1;
        countdown.textContent = `Hidden in ${Math.max(0, remaining)} seconds`;
      }, 1000);
      reveal = state;
      if (!alive) hideReveal();
    };

    const build = (data) => {
      ctx.main.replaceChildren();
      const install = async () => {
        try {
          await post('/api/vault/install', {});
          toast('Vault installed', 'ok');
          boot();
        } catch (err) { failure(err); }
      };
      if (data.state !== 'installed' || !data.usable) {
        const root = el('div', { class: 'page db-page vault-page' },
          el('div', { class: 'page-head' },
            el('div', {}, el('h1', { class: 'page-title', text: 'Vault' }),
              el('p', { class: 'page-sub', text: 'Encrypted secrets in Postgres' }))),
          card(data, install));
        ctx.main.append(root);
        return;
      }
      list = listPage(ctx, {
        path: 'integrations/vault', title: 'Vault', sub: 'Encrypted secrets in Postgres',
        endpoint: '/api/vault', placeholder: 'Search secrets', noun: 'secrets',
        head: card(data, install),
        columns: [{ label: 'Name' }, { label: 'Description' }, { label: 'ID', class: 'vault-id-col' },
          { label: 'Created' }, { label: 'Updated' }, { label: '', class: 'end' }],
        empty: ['No secrets yet', 'Store an API key, token or password encrypted in Postgres.'],
        emptyActions: () => [button('New secret', () => secretSheet(null, () => list.reload()), { class: 'primary', icon: 'plus' })],
        tools: () => [button('New secret', () => secretSheet(null, () => list.reload()), { class: 'primary', icon: 'plus' })],
        row: (s) => [
          el('div', { class: 'db-name' }, el('span', { class: 'mono', text: s.name || '(unnamed)' })),
          el('span', { class: 'vault-desc', text: s.description || '–' }),
          el('span', { class: 'mono vault-id', text: s.id }),
          el('span', { class: 'mono', text: timeText(s.created) }),
          el('span', { class: 'mono', text: timeText(s.updated) }),
          el('div', { class: 'row' },
            button('Reveal', () => revealSecret(s).catch(failure), { class: 'sm' }),
            actions(s.name || s.id, () => [
              { label: 'Edit secret', run: () => secretSheet(s, () => list.reload()) },
              { label: 'Delete secret', danger: true, run: () => deleteSecret(s, () => list.reload()) }
            ]))
        ]
      });
      list.root.classList.add('vault-page');
    };

    const boot = async () => {
      hideReveal();
      list?.destroy();
      list = null;
      ctx.main.replaceChildren(skeleton(6));
      try {
        const data = await api('/api/vault');
        if (alive) build(data);
      } catch (err) {
        if (!alive) return;
        ctx.main.replaceChildren(el('div', { class: 'page' },
          emptyState('Vault could not be loaded', err.message, button('Try again', boot))));
      }
    };
    boot();

    return {
      update(next) {
        hideReveal();
        list?.update(next);
      },
      destroy() {
        alive = false;
        hideReveal();
        list?.destroy();
      }
    };
  }
};
