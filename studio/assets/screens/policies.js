// Policies: each table with its row level security switch and policies, the policy form with its
// SQL, and "test as".
import { api, post, qs } from '../api.js';
import { el, button, iconButton, icon, menu, sheet, confirmDialog, select, textInput, field, toast, emptyState, skeleton, copyText, useStyle } from '../ui.js';
import { createResults } from '../sql-results.js';
import { POLICY_TEMPLATES } from '../policy-templates.js';

const COMMANDS = ['select', 'insert', 'update', 'delete', 'all'];
const failure = (err) => toast(err.message || 'The request failed.', 'error', 9000);
const chip = (command) => el('span', { class: `badge cmd cmd-${command.toLowerCase()}`, text: command.toUpperCase() });

/// The same screen serves Database > Policies, grouped by bucket Storage > Policies, and the
/// policies of realtime.messages for Realtime > Policies.
const policiesScreen = (id, storage, fixedSchema = '') => ({
  id,
  css: '/assets/screens/policies.css',
  mount(ctx) {
    useStyle('/assets/screens/sql.css');
    let alive = true;
    let data = null;
    let seq = 0;
    let schema = fixedSchema || (storage ? 'storage' : ctx.query.get('schema') || 'public');
    let buckets = { list: [], more: false };
    const schemaSelect = select([schema], { 'aria-label': 'Schema' });
    const search = textInput({ type: 'search', placeholder: 'Filter tables and policies', 'aria-label': 'Filter tables and policies', value: ctx.query.get('search') || '' });
    const list = el('div', { class: 'stack policy-list' });
    ctx.main.append(el('div', { class: 'page' },
      el('h1', { class: 'page-title', text: 'Policies' }),
      el('p', { class: 'page-sub', text: storage ? 'Who may read and change the files of each bucket' : fixedSchema === 'realtime' ? 'Control access to your realtime channels' : 'Manage Row Level Security policies for your tables' }),
      el('div', { class: 'row policy-tools' }, fixedSchema ? el('span', { class: 'muted mono', text: 'realtime.messages' }) : storage ? button('Buckets', () => ctx.go('storage/files')) : schemaSelect, search),
      list));
    schemaSelect.addEventListener('change', () => { schema = schemaSelect.value; ctx.replace(id, { schema }); load(); });
    search.addEventListener('input', () => draw());

    async function load() {
      const mine = ++seq;
      if (!data || data.schema !== schema) list.replaceChildren(skeleton(6));
      try {
        // The bucket list comes first: it also makes the storage tables on a new database.
        if (storage) {
          const some = await api('/api/storage/bucket?limit=101&sortColumn=name');
          buckets = { list: some.slice(0, 100), more: some.length > 100 };
        }
        const found = await api(`/api/policies/list${qs({ schema })}`);
        if (!alive || mine !== seq) return;
        data = { ...found, schema };
        schemaSelect.replaceChildren(...found.schemas.map((s) => el('option', { value: s, text: `schema ${s}` })));
        schemaSelect.value = schema;
        draw();
      } catch (err) {
        if (alive && mine === seq) list.replaceChildren(emptyState('Policies not loaded', err.message, button('Try again', load)));
      }
    }

    function draw() {
      if (!data) return;
      const want = search.value.trim().toLowerCase();
      if (storage) { list.replaceChildren(...byBucket(want)); return; }
      const source = fixedSchema === 'realtime' ? data.tables.filter((t) => t.name === 'messages') : data.tables;
      const tables = source.filter((t) => !want || t.name.toLowerCase().includes(want) || t.policies.some((p) => p.name.toLowerCase().includes(want)));
      if (!tables.length) {
        list.replaceChildren(want ? emptyState('Nothing matches', `No table or policy of schema ${data.schema} has "${want}" in its name.`)
          : emptyState('No tables', `Schema ${data.schema} has no tables.`, button('Open Table Editor', () => ctx.go('editor'))));
        return;
      }
      list.replaceChildren(...tables.map((t) => card(t)));
    }

    // A policy on storage.objects belongs to a bucket when it names it in its condition.
    const names = (p, bucket) => `${p.using || ''} ${p.check || ''}`.includes(`bucket_id = '${bucket.replace(/'/g, "''")}'`);

    function byBucket(want) {
      const objects = data.tables.find((t) => t.name === 'objects');
      const tables = data.tables.find((t) => t.name === 'buckets');
      if (!objects || !tables) return [emptyState('No storage tables', 'The storage schema has no objects and buckets tables yet.', button('Try again', load))];
      const hit = (title, policies) => !want || title.toLowerCase().includes(want) || policies.some((p) => p.name.toLowerCase().includes(want));
      const groups = buckets.list.map((b) => ({ title: b.name, policies: objects.policies.filter((p) => names(p, b.id)), bucket: b.id }));
      const other = objects.policies.filter((p) => !buckets.list.some((b) => names(p, b.id)));
      const cards = groups.filter((g) => hit(g.title, g.policies)).map((g) => card(objects, g));
      if (!buckets.list.length) cards.push(emptyState('No buckets', 'Create a bucket to write policies for its files.', button('Open Files', () => ctx.go('storage/files'))));
      if (buckets.more) cards.push(el('p', { class: 'muted', text: 'Only the first 100 buckets are listed; policies of the others are under storage.objects below.' }));
      cards.push(el('h2', { class: 'state-title', text: 'Other policies under storage.objects' }), card(objects, { title: 'objects', policies: other }),
        el('h2', { class: 'state-title', text: 'Policies under storage.buckets' }), card(tables, { title: 'buckets', policies: tables.policies }));
      return cards;
    }

    function card(t, group) {
      const title = group ? group.title : t.name;
      const policies = group ? group.policies : t.policies;
      const toggle = storage ? null : button(t.rls ? 'Disable RLS' : 'Enable RLS', () => switchRls(t), { class: 'sm' });
      const head = el('div', { class: 'policy-head' },
        el('div', { class: 'row nowrap policy-name' }, icon(group?.bucket ? 'storage' : 'editor'), el('h2', { class: 'truncate', text: title, title }),
          t.rls ? null : el('span', { class: 'badge warn', text: 'RLS DISABLED' })),
        el('div', { class: 'row' }, group?.bucket ? null : button('Test as', () => testAs(t), { class: 'sm' }), toggle, button('Create policy', () => edit(t, null, group?.bucket), { class: 'sm' })));
      const rows = policies.map((p) => {
        const kebab = iconButton('dots', `Actions for policy ${p.name}`, () => menu(kebab, [
          { label: 'Edit policy', run: () => edit(t, p) },
          { label: 'Delete policy', danger: true, run: () => drop(t, p) }
        ]));
        return el('div', { class: 'policy-row', role: 'row' },
          el('button', { type: 'button', role: 'cell', class: 'policy-open', title: 'Edit policy', onClick: () => edit(t, p) }, el('span', { text: p.name }), p.permissive ? null : el('span', { class: 'badge', text: 'restrictive' })),
          el('span', { role: 'cell' }, chip(p.command)),
          el('span', { role: 'cell', class: 'row' }, ...p.roles.map((r) => el('span', { class: 'badge', text: r }))),
          el('span', { role: 'cell' }, kebab));
      });
      const none = group?.bucket ? 'No policies: through the API only the service role can read or change these files.' : t.rls ? 'No policies: with row security on, the API can read and change nothing here.' : 'No policies created yet';
      return el('section', { class: `policy-card${t.rls ? '' : ' open'}`, 'aria-label': group?.bucket ? `Bucket ${title}` : `Table ${t.name}` }, head,
        t.rls ? null : el('div', { class: 'policy-warning', text: 'Anyone who may use the Data API can reach every row of this table, because row security is disabled.' }),
        rows.length ? el('div', { role: 'table' },
          el('div', { class: 'policy-row policy-columns', role: 'row' }, ...['Name', 'Command', 'Applied to', ''].map((c) => el('span', { role: 'columnheader', text: c, 'aria-label': c || 'Actions' }))), ...rows)
          : el('div', { class: 'policy-none muted', text: none }));
    }

    async function switchRls(t) {
      const enable = !t.rls;
      const ok = await confirmDialog(enable
        ? { title: 'Enable Row Level Security', text: 'Row security restricts access to the table until policies allow a request. Existing queries may stop returning rows until you add policies.', confirmLabel: 'Enable RLS' }
        : { title: 'Disable Row Level Security', text: 'This table becomes publicly readable and writable: anyone can view, add, update or delete its data, and its policies no longer apply.', confirmLabel: 'Disable RLS', danger: true });
      if (!ok) return;
      try {
        await post('/api/policies/rls', { schema: data.schema, table: t.name, enable });
        toast(`Row security ${enable ? 'enabled' : 'disabled'} for ${t.name}`, 'ok');
        load();
      } catch (err) { failure(err); }
    }

    async function drop(t, p) {
      const ok = await confirmDialog({ title: 'Delete policy', text: `Are you sure you want to delete the policy "${p.name}"? This action cannot be undone.`, confirmLabel: 'Delete', danger: true });
      if (!ok) return;
      try {
        await post('/api/policies/drop', { schema: data.schema, table: t.name, name: p.name });
        toast('Policy deleted', 'ok');
        load();
      } catch (err) { failure(err); }
    }

    // ---- the form ----------------------------------------------------------
    function edit(table, policy, bucket) {
      // A new policy of a bucket starts with the condition that ties it to the bucket.
      const inBucket = bucket ? `bucket_id = '${bucket.replace(/'/g, "''")}'` : '';
      const scoped = (sql) => (!inBucket ? sql : sql && sql !== 'true' ? `${inBucket} and (${sql})` : inBucket);
      const sch = data.schema;
      const tables = data.tables;
      const name = textInput({ value: policy?.name || '', placeholder: 'Provide a name for your policy', maxlength: '63' });
      const nameError = el('span', { class: 'field-error', role: 'alert' });
      const tableSelect = select(tables.map((t) => t.name), { disabled: policy ? true : null });
      tableSelect.value = table.name;
      const behavior = select([{ value: 'permissive', label: 'Permissive (default)' }, { value: 'restrictive', label: 'Restrictive' }]);
      behavior.value = policy && !policy.permissive ? 'restrictive' : 'permissive';
      let command = policy ? policy.command.toLowerCase() : 'select';
      const commandBox = el('div', { class: 'pills', role: 'radiogroup', 'aria-label': 'Policy command' });
      const radios = COMMANDS.map((c) => {
        const input = el('input', { type: 'radio', name: 'policy-command', value: c, onChange: () => { command = c; update(); } });
        commandBox.append(el('label', { class: 'pill-radio' }, input, el('span', { text: c.toUpperCase() })));
        return input;
      });
      const roleNames = ['anon', 'authenticated', 'service_role'].filter((r) => data.roles.includes(r));
      const chosen = new Set((policy?.roles || []).filter((r) => r !== 'public'));
      const allRoles = [...new Set([...roleNames, ...chosen, ...data.roles])];
      const roleBox = el('div', { class: 'role-checks', role: 'group', 'aria-label': 'Target roles' }, ...allRoles.map((r) => {
        const box = el('input', { type: 'checkbox', checked: chosen.has(r) ? true : null, dataset: { role: r }, onChange: () => { if (box.checked) chosen.add(r); else chosen.delete(r); update(); } });
        return el('label', { class: 'check' }, box, el('span', { class: 'mono', text: r }));
      }));
      const code = (label, value) => el('textarea', { class: 'textarea mono', rows: '4', spellcheck: 'false', 'aria-label': label, placeholder: label });
      const using = code('SQL expression for the using clause');
      using.value = policy?.using || inBucket;
      const check = code('SQL expression for the with check clause');
      check.value = policy?.check || inBucket;
      const usingField = field('using (which existing rows)', using);
      const checkField = field('with check (which new rows are allowed)', check);
      const preview = el('pre', { class: 'policy-sql mono', 'aria-label': 'SQL to be run' });
      let timer = 0;
      let wanted = 0;

      const request = (dry) => ({
        schema: sch, table: tableSelect.value, name: name.value.trim(), original: policy?.name || '',
        permissive: behavior.value === 'permissive', command, roles: [...chosen],
        using_expr: command === 'insert' ? '' : using.value,
        check_expr: ['insert', 'update', 'all'].includes(command) ? check.value : '', preview: dry
      });
      function update() {
        for (const r of radios) r.checked = r.value === command;
        usingField.hidden = command === 'insert';
        checkField.hidden = !['insert', 'update', 'all'].includes(command);
        nameError.textContent = '';
        clearTimeout(timer);
        timer = setTimeout(async () => {
          const mine = ++wanted;
          const ask = request(true);
          if (!ask.name) ask.name = 'policy_name';
          try {
            const got = await post('/api/policies/save', ask);
            if (mine === wanted) preview.textContent = got.sql;
          } catch (err) { if (mine === wanted) preview.textContent = `-- ${err.message}`; }
        }, 200);
      }
      for (const control of [name, tableSelect, behavior, using, check]) control.addEventListener('input', update);

      const templates = el('div', { class: 'policy-templates' }, el('h3', { class: 'state-title', text: 'Templates' }), ...POLICY_TEMPLATES.map((tpl) => {
        const t = () => tables.find((x) => x.name === tableSelect.value) || table;
        return el('button', {
          type: 'button', class: 'policy-template', onClick: () => {
            command = tpl.command;
            behavior.value = tpl.permissive === false ? 'restrictive' : 'permissive';
            if (!name.value.trim() || POLICY_TEMPLATES.some((x) => x.title === name.value)) name.value = tpl.title;
            chosen.clear();
            for (const r of tpl.roles) if (r !== 'public' && data.roles.includes(r)) chosen.add(r);
            for (const box of roleBox.querySelectorAll('input')) box.checked = chosen.has(box.dataset.role);
            using.value = scoped(tpl.using ? tpl.using(t()) : '');
            check.value = scoped(tpl.check ? tpl.check(t()) : '');
            update();
          }
        }, el('span', { class: 'row nowrap' }, chip(tpl.command), el('span', { text: tpl.title })));
      }));

      const form = el('div', { class: 'stack' },
        el('label', { class: 'field' }, el('span', { class: 'field-label', text: 'Policy name' }), name, nameError),
        el('div', { class: 'form-row' }, field('Table (on clause)', tableSelect), field('Policy behavior (as clause)', behavior)),
        el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Policy command (for clause)' }), commandBox),
        el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Target roles (to clause)' }), roleBox, el('span', { class: 'field-hint', text: 'Applies to all (public) roles if none is selected.' })),
        usingField, checkField,
        el('div', { class: 'field' }, el('div', { class: 'row between' }, el('span', { class: 'field-label', text: 'SQL that runs when you save' }), button('Copy', () => copyText(preview.textContent, 'SQL copied'), { class: 'sm' })), preview,
          policy ? el('span', { class: 'field-hint', text: 'A changed policy is dropped and created again in one transaction.' }) : null));
      const state = () => JSON.stringify(request(false));
      const before = state();
      sheet({
        title: policy ? `Update policy: ${policy.name}` : 'Create a new Row Level Security policy',
        width: 1000, saveLabel: 'Save policy', dirty: () => state() !== before,
        body: el('div', { class: 'policy-form' }, form, templates),
        onSave: async () => {
          if (!name.value.trim()) { nameError.textContent = 'Please provide a name'; name.focus(); return false; }
          await post('/api/policies/save', request(false));
          toast(policy ? 'Policy updated' : 'Policy created', 'ok');
          load();
          return true;
        }
      });
      update();
    }

    // ---- test as -----------------------------------------------------------
    function testAs(table) {
      const sch = data.schema;
      const results = createResults();
      let role = 'anon';
      const userBox = el('div', { class: 'stack', hidden: true });
      const idInput = textInput({ placeholder: 'User id (UUID)', 'aria-label': 'User id' });
      const find = textInput({ type: 'search', placeholder: 'Search users by email or id', 'aria-label': 'Search users' });
      const users = el('div', { class: 'role-users' });
      userBox.append(find, users, idInput);
      let timer = 0;
      const searchUsers = async () => {
        try {
          const found = await api(`/api/editor/users${qs({ q: find.value })}`);
          users.replaceChildren(...(found.users.length ? found.users.map((u) => el('button', { type: 'button', class: 'role-option', onClick: () => { idInput.value = u.id; run(); } },
            el('span', { text: u.email || u.phone || u.id }), el('span', { class: 'field-hint', text: u.id }))) : [el('div', { class: 'field-hint', text: 'No users found.' })]));
        } catch (_) { users.replaceChildren(el('div', { class: 'field-hint', text: 'This database has no list of users. Give an id below.' })); }
      };
      find.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(searchUsers, 250); });
      const roleSelect = select([{ value: 'anon', label: 'anon (not signed in)' }, { value: 'user', label: 'A signed-in user' }], { 'aria-label': 'Role' });
      roleSelect.addEventListener('change', () => { role = roleSelect.value; userBox.hidden = role !== 'user'; if (role === 'user') searchUsers(); });
      const out = el('div', { class: 'test-result' }, results.element);
      async function run() {
        results.running();
        try {
          const answer = await post('/api/policies/test', { schema: sch, table: table.name, role, user_id: role === 'user' ? idInput.value.trim() : '' });
          if (answer.failed) { results.error(answer.failed, null); return; }
          const r = answer.result;
          results.results({ ms: 0, limit: 100, results: [{ command: 'select', columns: r.columns.map((n) => ({ name: n, type: '' })), rows: r.rows, cut: r.more ? 'rows' : '' }] });
          out.querySelector('.sql-resultbar .muted')?.remove();
        } catch (err) { results.error({ message: err.message }, null); }
      }
      idInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
      sheet({
        title: `Test as: ${sch}.${table.name}`, width: 820, onClose: () => results.destroy(),
        body: el('div', { class: 'stack test-as' },
          el('p', { class: 'muted', text: 'Reads up to 100 rows of this table as the chosen role would through the API. The transaction is read-only and rolled back.' }),
          table.rls ? null : el('div', { class: 'policy-warning', text: 'Row security is disabled here, so every role that may read the table sees every row.' }),
          el('div', { class: 'row' }, roleSelect, button('Run test', run, { class: 'primary' })), userBox, out)
      });
    }

    load();
    return {
      update(next) {
        schema = fixedSchema || (storage ? 'storage' : next.query.get('schema') || 'public');
        search.value = next.query.get('search') || '';
        load();
      },
      destroy() { alive = false; }
    };
  }
});

export default policiesScreen('database/policies', false);
export const storagePolicies = policiesScreen('storage/policies', true);
export const realtimePolicies = policiesScreen('realtime/policies', false, 'realtime');
