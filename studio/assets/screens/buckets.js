// The forms and questions about one bucket: create, edit, empty, delete.
import { svc } from '../svc.js';
import { el, button, sheet, dialog, confirmDialog, select, textInput, field, toast } from '../ui.js';

const UNITS = [['bytes', 1], ['KB', 1024], ['MB', 1048576], ['GB', 1073741824]];
const at = (name) => `/api/storage/bucket/${encodeURIComponent(name)}`;

export function editBucket(bucket, done) {
  const name = textInput({ value: bucket?.name || '', maxlength: '100', autocomplete: 'off', disabled: bucket ? true : null });
  const isPublic = el('input', { type: 'checkbox', checked: bucket?.public ? true : null });
  const limited = el('input', { type: 'checkbox', checked: bucket?.file_size_limit ? true : null });
  const bytes = bucket?.file_size_limit || 50 * 1048576;
  const unit = [...UNITS].reverse().find(([, n]) => bytes % n === 0) || UNITS[0];
  const amount = textInput({ type: 'number', min: '0', step: 'any', value: String(bytes / unit[1]) });
  const unitSelect = select(UNITS.map(([u]) => u), { 'aria-label': 'Unit' });
  unitSelect.value = unit[0];
  const restrict = el('input', { type: 'checkbox', checked: bucket?.allowed_mime_types?.length ? true : null });
  const types = textInput({ value: (bucket?.allowed_mime_types || []).join(', '), placeholder: 'image/*, application/pdf' });
  const limitRow = el('div', { class: 'form-row' }, field('File size limit', amount), field('Unit', unitSelect));
  const typesRow = field('Allowed MIME types', types, 'Separated by commas. Wildcards such as image/* work.');
  const show = () => { limitRow.hidden = !limited.checked; typesRow.hidden = !restrict.checked; };
  limited.addEventListener('change', show);
  restrict.addEventListener('change', show);
  show();
  const toggle = (box, title, hint) => el('label', { class: 'check' }, box, el('span', {}, el('b', { text: title }), el('span', { class: 'field-hint', text: hint })));
  const state = () => JSON.stringify([name.value, isPublic.checked, limited.checked, amount.value, unitSelect.value, restrict.checked, types.value]);
  const before = state();
  sheet({
    title: bucket ? `Edit bucket ${bucket.name}` : 'Create a new bucket', width: 480, saveLabel: bucket ? 'Save' : 'Create', dirty: () => state() !== before,
    body: el('div', { class: 'stack' },
      field('Bucket name', name, bucket ? 'A bucket cannot be renamed.' : null),
      toggle(isPublic, 'Public bucket', 'Anyone who knows the address of a file can read it, without signing in.'),
      toggle(limited, 'Restrict file size', 'Uploads larger than this are refused.'), limitRow,
      toggle(restrict, 'Restrict MIME types', 'Uploads of other types are refused.'), typesRow),
    onSave: async () => {
      const limit = Math.floor(Number(amount.value) * UNITS.find(([u]) => u === unitSelect.value)[1]);
      if (limited.checked && !(limit > 0 && Number.isSafeInteger(limit))) { toast('The size limit must be a positive number.', 'error'); return false; }
      const mimes = types.value.split(',').map((t) => t.trim()).filter(Boolean);
      const body = { public: isPublic.checked, file_size_limit: limited.checked ? limit : null, allowed_mime_types: restrict.checked && mimes.length ? mimes : null };
      if (bucket) await svc('PUT', at(bucket.id), body);
      else {
        const id = name.value.trim();
        if (!id || id === '.' || id === '..') { toast('Give the bucket a name.', 'error'); return false; }
        await svc('POST', '/api/storage/bucket', { id, name: id, ...body });
      }
      toast(bucket ? 'Bucket saved' : 'Bucket created', 'ok');
      done();
      return true;
    }
  });
}

export async function emptyBucket(bucket, done) {
  const ok = await confirmDialog({ title: `Empty bucket ${bucket.name}`, text: 'Every file in this bucket is deleted. This cannot be undone.', confirmLabel: 'Empty bucket', danger: true });
  if (!ok) return;
  try { await svc('POST', `${at(bucket.id)}/empty`, {}); toast('Bucket emptied', 'ok'); done(); }
  catch (err) { toast(err.message, 'error', 9000); }
}

export function deleteBucket(bucket, done) {
  const typed = textInput({ autocomplete: 'off', 'aria-label': 'Bucket name' });
  const go = button('Delete bucket', async () => {
    go.disabled = true;
    try {
      await svc('POST', `${at(bucket.id)}/empty`, {});
      await svc('DELETE', at(bucket.id));
      toast('Bucket deleted', 'ok');
      d.close();
      done();
    } catch (err) { toast(err.message, 'error', 9000); go.disabled = false; }
  }, { class: 'danger-solid', disabled: true });
  typed.addEventListener('input', () => { go.disabled = typed.value !== bucket.name; });
  typed.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !go.disabled) { e.preventDefault(); go.click(); } });
  const d = dialog({
    title: `Delete bucket ${bucket.name}`,
    body: el('div', { class: 'stack' }, el('p', { text: 'The bucket and every file in it are deleted. This cannot be undone.' }),
      field(`Type ${bucket.name} to confirm`, typed)),
    actions: [button('Cancel', () => d.close()), go]
  });
  typed.focus();
}
