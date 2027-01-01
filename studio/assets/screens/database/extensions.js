// Database > Extensions: every extension the server offers, with a switch, its version and schema.
import { api, post, qs } from '../../api.js';
import { el, button, field, select, sheet, confirmDialog, toast, useStyle } from '../../ui.js';
import { listPage, toggle } from './common.js';

function enableSheet({ ext, data, onDone }) {
  const schema = select(data.schemas, { 'aria-label': 'Schema' });
  schema.value = data.schemas.includes('extensions') ? 'extensions' : 'public';
  const version = select(data.versions[ext.name] || [ext.default_version], { 'aria-label': 'Version' });
  version.value = ext.default_version;
  return new Promise((resolve) => {
    let done = false;
    sheet({
      title: `Enable ${ext.name}`, width: 480, saveLabel: 'Enable', onClose: () => resolve(done),
      body: el('div', { class: 'stack' }, el('p', { class: 'muted', text: ext.comment || '' }),
        field('Schema', schema, 'The extension is installed in this schema. Some extensions choose their own and refuse another.'), field('Version', version)),
      onSave: async () => {
        // The default version is not named, so an extension with a single script still installs.
        await post('/api/database/extensions/create', { name: ext.name, schema: schema.value, ...(version.value === ext.default_version ? {} : { version: version.value }) });
        done = true;
        toast(`Extension ${ext.name} is on`, 'ok');
        onDone();
        return true;
      }
    });
  });
}

export default {
  id: 'database/extensions',
  css: '/assets/screens/database.css',
  mount(ctx) {
    useStyle('/assets/screens/editor.css');
    let list;
    let installed = ctx.query.get('show') === 'on';
    const only = select([{ value: '', label: 'All extensions' }, { value: 'on', label: 'Enabled' }], { 'aria-label': 'Show' });
    only.value = installed ? 'on' : '';
    const change = async (ext, on) => {
      if (on) return enableSheet({ ext, data: list.data, onDone: () => list.reload() });
      let dependents = [];
      try { dependents = await api(`/api/database/extensions/dependents${qs({ name: ext.name })}`); }
      catch (err) { toast(`Could not check dependent objects: ${err.message}`, 'error'); return false; }
      const text = !dependents.length
        ? `Are you sure you want to turn off the "${ext.name}" extension?`
        : `Turning off "${ext.name}" affects ${dependents.length} dependent ${dependents.length === 1 ? 'object' : 'objects'} that may stop working:\n\n${dependents.slice(0, 12).map((d) => `• ${d.object}`).join('\n')}${dependents.length > 12 ? `\n… and ${dependents.length - 12} more` : ''}\n\nDisable anyway?`;
      const ok = await confirmDialog({ title: 'Confirm to disable extension', text, confirmLabel: 'Disable', danger: true });
      if (!ok) return false;
      await post(`/api/database/extensions/delete${qs({ id: ext.name })}`, {});
      toast(`Extension ${ext.name} is off`, 'ok');
      list.reload();
      return true;
    };
    const update = async (ext) => {
      try {
        await post(`/api/database/extensions/update${qs({ id: ext.name })}`, { version: ext.default_version });
        toast(`Updated ${ext.name} to ${ext.default_version}`, 'ok');
        list.reload();
      } catch (err) { toast(err.message, 'error', 9000); }
    };
    list = listPage(ctx, {
      path: 'database/extensions', title: 'Database Extensions', sub: 'Manage which extensions are installed in your database', endpoint: '/api/database/extensions',
      placeholder: 'Search for an extension', noun: 'extensions', filters: [only], params: () => (installed ? { show: 'on' } : {}),
      // Installed ones first, then by name.
      local: {
        rows: (d) => d.extensions.filter((e) => !installed || e.installed_version).sort((a, b) => !a.installed_version - !b.installed_version || a.name.localeCompare(b.name)),
        match: (e, q) => e.name.toLowerCase().includes(q) || (e.comment || '').toLowerCase().includes(q)
      },
      columns: [{ label: 'Name' }, { label: 'Version', class: 'tight' }, { label: 'Schema', class: 'tight' }, { label: 'Description' }, { label: 'Enabled', class: 'tight' }],
      empty: ['No extensions', 'The server offers no extensions.'],
      row: (e) => [
        el('span', { class: 'mono', text: e.name }),
        el('div', { class: 'row nowrap' }, el('span', { text: e.installed_version || e.default_version }),
          e.installed_version && e.installed_version !== e.default_version ? button(`Update to ${e.default_version}`, () => update(e), { class: 'sm' }) : null),
        el('span', { text: e.installed_version ? e.schema : '–' }),
        el('span', { text: e.comment || '' }),
        toggle(`Extension ${e.name}`, !!e.installed_version, (on) => change(e, on), e.name === 'plpgsql' ? { disabled: true, title: 'This extension is needed and stays on' } : {})
      ]
    });
    only.addEventListener('change', () => { installed = only.value === 'on'; ctx.replace('database/extensions', installed ? { show: 'on' } : {}); list.reload(); });
    return list;
  }
};
