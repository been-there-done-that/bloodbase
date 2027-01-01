// Authentication > Email Templates: six editable mails, placeholder list, sandboxed preview,
// reset and one-address test sending when SMTP is configured.
import { api, post } from '../api.js';
import { el, button, textInput, toast, emptyState, skeleton } from '../ui.js';

const INITIAL = [
  ['confirmation', 'Confirm sign up', 'Confirm your email'],
  ['invite', 'Invite user', 'You are invited'],
  ['magic_link', 'Magic link', 'Your sign-in link'],
  ['email_change', 'Change email address', 'Confirm your new email'],
  ['recovery', 'Reset password', 'Reset your password'],
  ['reauthentication', 'Reauthentication', 'Confirm it is you']
];

const failure = (err) => {
  const msg = err?.message || 'The request failed.';
  toast(msg, 'error', 9000);
  return msg;
};

function hasContinuation(subject, body) {
  const text = `${subject}\n${body}`;
  return /\.(ConfirmationURL|TokenHash|Token)(?![A-Za-z0-9_])/.test(text);
}

function insertAtCursor(input, text) {
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.value = input.value.slice(0, start) + text + input.value.slice(end);
  input.focus();
  input.selectionStart = input.selectionEnd = start + text.length;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

export default {
  id: 'auth/templates',
  css: '/assets/screens/mail-templates.css',
  mount(ctx) {
    let alive = true;
    let data = null;
    let selected = 'confirmation';
    let seq = 0;
    let previewTimer = 0;
    let previewSeq = 0;
    let drafts = {};

    const notice = el('div', { class: 'mt-notice', hidden: 'true', role: 'status' });
    const list = el('aside', { class: 'mt-list', 'aria-label': 'Email templates' });
    const title = el('h2', { class: 'state-title mt-title', text: '' });
    const source = el('span', { class: 'badge', text: '' });
    const warning = el('div', { class: 'mt-warning', role: 'alert', hidden: 'true' },
      el('span', { class: 'badge warn', text: 'Check this template' }),
      el('span', { text: ' This template has no ConfirmationURL, Token or TokenHash placeholder, so recipients get no link or code.' }));
    const invalid = el('div', { class: 'mt-error', role: 'alert', hidden: 'true' });
    const subject = textInput({ id: 'mt-subject', class: 'input', maxlength: '255', autocomplete: 'off' });
    const body = el('textarea', { id: 'mt-body', class: 'textarea mono mt-body', rows: '14', spellcheck: 'false' });
    const chips = el('div', { class: 'mt-chips' });
    const previewTitle = el('div', { class: 'mt-preview-subject' });
    const frame = el('iframe', { class: 'mt-preview', sandbox: '', referrerpolicy: 'no-referrer', title: 'Email preview' });
    const previewNote = el('div', { class: 'field-hint mt-preview-note', role: 'status' });
    const testInput = textInput({ id: 'mt-test-to', type: 'email', placeholder: 'you@example.com', autocomplete: 'off' });
    const testButton = button('Send test', () => sendTest());
    const saveButton = button('Save', () => save(), { class: 'primary' });
    const resetButton = button('Reset to default', () => reset(), { class: 'ghost' });
    const testBox = el('div', { class: 'mt-test' });
    const editor = el('section', { class: 'config-card mt-editor', 'aria-label': 'Template editor' },
      el('div', { class: 'mt-editor-head' }, title, source),
      notice,
      invalid,
      warning,
      el('div', { class: 'field' }, el('label', { class: 'field-label', for: 'mt-subject', text: 'Subject' }), subject),
      el('div', { class: 'field' }, el('label', { class: 'field-label', for: 'mt-body', text: 'Message body' }), body),
      el('div', { class: 'mt-placeholders' },
        el('span', { class: 'field-label', text: 'Placeholders for this mail' }), chips),
      el('div', { class: 'mt-actions' }, saveButton, resetButton),
      testBox,
      el('div', { class: 'mt-preview-head' }, el('span', { class: 'field-label', text: 'Preview with example values' }), previewTitle),
      previewNote, frame);
    const workspace = el('div', { class: 'mt-layout' }, list, editor);
    for (const [kind, name, subj] of INITIAL) {
      list.append(el('button', { type: 'button', class: `mt-item${kind === selected ? ' on' : ''}`, 'aria-pressed': kind === selected ? 'true' : 'false', dataset: { kind } },
        el('span', { class: 'mt-item-name', text: name }), el('span', { class: 'mt-item-subject', text: subj })));
    }
    ctx.main.append(el('div', { class: 'page mt-page config' },
      el('h1', { class: 'page-title', text: 'Email Templates' }),
      el('p', { class: 'page-sub', text: 'Edit the subject and HTML body of the mails this server sends. Saved templates are used by every server without a restart.' }),
      workspace));

    const current = () => (data?.templates || []).find((t) => t.kind === selected) || null;
    const syncWarning = () => {
      warning.hidden = hasContinuation(subject.value, body.value);
    };

    subject.addEventListener('input', () => { syncWarning(); schedulePreview(); });
    body.addEventListener('input', () => { syncWarning(); schedulePreview(); });
    testInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendTest(); } });

    function showError(message) {
      invalid.textContent = message || '';
      invalid.hidden = !message;
    }

    function drawList() {
      list.replaceChildren();
      for (const t of data.templates) {
        const btn = el('button', { type: 'button', class: `mt-item${t.kind === selected ? ' on' : ''}`, 'aria-pressed': t.kind === selected ? 'true' : 'false', dataset: { kind: t.kind },
          onClick: () => select(t.kind) },
          el('span', { class: 'mt-item-name', text: t.name }),
          el('span', { class: 'mt-item-subject', text: t.subject }),
          t.warning ? el('span', { class: 'badge warn', text: 'No link' }) : null);
        list.append(btn);
      }
    }

    function drawTest() {
      if (data.smtp) {
        const label = el('label', { class: 'field-label', for: 'mt-test-to', text: 'Test email address' });
        testInput.disabled = false;
        testButton.disabled = false;
        testBox.replaceChildren(el('div', { class: 'mt-test-row' }, el('div', { class: 'field mt-test-field' }, label, testInput), testButton),
          el('span', { class: 'field-hint', text: 'Sends the current saved template to one address, at most 5 test mails a minute.' }));
      } else {
        testBox.replaceChildren(el('div', { class: 'mt-note warn' },
          el('span', { class: 'badge warn', text: 'SMTP not set' }),
          el('span', { text: ' SMTP is not set up on this server, so mail is not sent and test mails are unavailable. Set SMTP_HOST, SMTP_PORT and SMTP_ADMIN_EMAIL to turn mail on.' })));
        testInput.disabled = true;
        testButton.disabled = true;
      }
    }

    function drawNotice() {
      if (data.missing_table) {
        notice.hidden = false;
        notice.className = 'mt-notice warn';
        notice.replaceChildren(el('span', { class: 'badge warn', text: 'Missing table' }),
          el('span', { text: ' The table auth.bloodbase_mail_templates is missing on this database, so saved templates cannot be stored or used. Built-in mails are still sent. Ask a database owner to create the table or grant create permission on schema auth to the auth role.' }));
        return;
      }
      notice.hidden = data.smtp;
      notice.className = 'mt-notice warn';
      notice.replaceChildren(el('span', { class: 'badge warn', text: 'SMTP not set' }),
        el('span', { text: ' SMTP is not set up on this server, so mail is not sent and test mails are unavailable. You can still edit and preview templates here.' }));
    }

    function fillForm(t) {
      title.textContent = t.name;
      source.textContent = t.source === 'saved' ? 'Saved' : t.source === 'environment' ? 'From environment' : 'Default';
      source.className = `badge${t.source === 'saved' ? ' ok' : t.source === 'environment' ? ' accent' : ''}`;
      subject.value = t.subject;
      body.value = t.body;
      showError(t.invalid || '');
      syncWarning();
      chips.replaceChildren();
      for (const token of t.placeholders) {
        const value = token === '{{ .Data.<key> }}' ? '{{ .Data.name }}' : token;
        chips.append(el('button', { type: 'button', class: 'mt-chip mono', text: token, title: `Insert ${value}`,
          onClick: () => insertAtCursor(body, value) }));
      }
    }

    function schedulePreview() {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(runPreview, 250);
    }

    async function runPreview() {
      const t = current();
      if (!t) return;
      const mine = ++previewSeq;
      try {
        const out = await post('/api/mail-templates/preview', { kind: selected, subject: subject.value, body: body.value });
        if (!alive || mine !== previewSeq) return;
        previewTitle.textContent = out.subject;
        frame.srcdoc = out.document;
        previewNote.textContent = 'Preview only: scripts and outside resources are blocked.';
        warning.hidden = !out.warning;
      } catch (err) {
        if (!alive || mine !== previewSeq) return;
        previewTitle.textContent = '';
        previewNote.textContent = err.message || 'The preview could not be rendered.';
        frame.srcdoc = '';
      }
    }

    function select(kind) {
      if (kind === selected && subject.value === (current()?.subject || '') && body.value === (current()?.body || '')) return;
      if (selected && current()) drafts[selected] = { subject: subject.value, body: body.value };
      selected = kind;
      const t = current();
      if (!t) return;
      const draft = drafts[kind];
      drawList();
      fillForm(draft ? { ...t, subject: draft.subject, body: draft.body } : t);
      schedulePreview();
    }

    function applyLoaded() {
      const t = current();
      if (!t) return;
      drawPage();
      const draft = drafts[selected];
      drawList();
      fillForm(draft ? { ...t, subject: draft.subject, body: draft.body } : t);
      schedulePreview();
    }

    function drawPage() {
      drawNotice();
      drawTest();
    }

    async function load(keepDraft = false) {
      const mine = ++seq;
      if (!data) {
        list.replaceChildren(skeleton(6));
        editor.setAttribute('aria-busy', 'true');
      }
      try {
        const found = await api('/api/mail-templates');
        if (!alive || mine !== seq) return;
        data = found;
        editor.removeAttribute('aria-busy');
        if (!data.templates.some((t) => t.kind === selected)) selected = data.templates[0]?.kind || 'confirmation';
        if (!keepDraft) drafts = {};
        applyLoaded();
      } catch (err) {
        if (!alive || mine !== seq) return;
        editor.removeAttribute('aria-busy');
        list.replaceChildren();
        editor.replaceChildren(emptyState('Email templates not loaded', err.message, button('Try again', () => load())));
      }
    }

    async function save() {
      showError('');
      saveButton.disabled = true;
      try {
        await post('/api/mail-templates/save', { kind: selected, subject: subject.value, body: body.value });
        toast('Saved the email template.', 'ok');
        drafts = {};
        await load();
      } catch (err) {
        showError(failure(err));
      } finally {
        saveButton.disabled = false;
      }
    }

    async function reset() {
      showError('');
      resetButton.disabled = true;
      try {
        await post('/api/mail-templates/reset', { kind: selected });
        toast('Reset to the default template.', 'ok');
        delete drafts[selected];
        await load();
      } catch (err) {
        showError(failure(err));
      } finally {
        resetButton.disabled = false;
      }
    }

    async function sendTest() {
      if (!data?.smtp) return;
      const to = testInput.value.trim();
      if (!to) { toast('Enter the address to send the test mail to.', 'error'); testInput.focus(); return; }
      testButton.disabled = true;
      try {
        await post('/api/mail-templates/send-test', { kind: selected, to });
        toast(`Test mail sent to ${to}.`, 'ok');
      } catch (err) {
        failure(err);
      } finally {
        testButton.disabled = false;
      }
    }

    load();
    return { destroy() { alive = false; clearTimeout(previewTimer); } };
  }
};
