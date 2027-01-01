// Compares the same create/read/change/delete sequence on the official postgres-meta
// (http://127.0.0.1:8134) and Bloodbase /pg (http://127.0.0.1:8146/pg).
// Usage: node tests/meta_compare.mjs [--show N] [--min 250]
import { execFileSync } from 'node:child_process'

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1] }
const show = +arg('show', 0)
const min = +arg('min', 250)
const pagA = arg('official', 'http://127.0.0.1:8134')
const pagB = arg('ours', 'http://127.0.0.1:8146/pg')
let key = process.env.SERVICE_KEY
if (!key) key = execFileSync('docker', ['exec', 'bloodbase-dev-storage', 'printenv', 'SERVICE_KEY']).toString().trim()

async function run(base, tag) {
  const steps = []
  async function call(family, label, method, path, body, opts = {}) {
    const headers = { apikey: key }
    if (body !== undefined) headers['content-type'] = 'application/json'
    // Steps with `oursStatus` check only our server: the official one would read it all.
    if (opts.oursStatus && base === pagA) { steps.push({ family, label, method, path, opts }); return null }
    const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    let parsed = null
    try { parsed = JSON.parse(text) } catch { parsed = null }
    const step = { family, label, method, path, status: r.status, ct: (r.headers.get('content-type') || '').split(';')[0], text, parsed, opts }
    steps.push(step)
    return parsed ?? text
  }
  const schema = `zz_meta_${tag}`
  const role = `zz_role_${tag}`
  const pub = `zz_pub_${tag}`
  const q = (sql) => call('query', 'query ' + sql.slice(0, 40), 'POST', '/query', { query: sql })

  // ---- schemas
  let s = await call('schemas', 'create schema', 'POST', '/schemas', { name: schema, owner: 'postgres' })
  const schemaId = s.id
  await call('schemas', 'get schema', 'GET', `/schemas/${schemaId}`)
  await call('schemas', 'patch schema name', 'PATCH', `/schemas/${schemaId}`, { name: schema + 'x' })
  await call('schemas', 'get renamed schema', 'GET', `/schemas/${schemaId}`)
  await call('schemas', 'patch schema back', 'PATCH', `/schemas/${schemaId}`, { name: schema })
  await call('schemas', 'list schemas', 'GET', '/schemas?include_system_schemas=true', undefined, { list: true, kind: 'schemas', keep: [schema, 'public'] })
  await call('schemas', 'list schemas no system', 'GET', '/schemas', undefined, { list: true, kind: 'schemas', keep: [schema, 'public'] })
  await call('schemas', 'create duplicate', 'POST', '/schemas', { name: schema })
  await call('schemas', 'create schema missing name', 'POST', '/schemas', {})
  await call('schemas', 'get missing schema', 'GET', '/schemas/999999')
  await call('schemas', 'get bad schema id', 'GET', '/schemas/notanid')
  await call('schemas', 'patch schema noop', 'PATCH', `/schemas/${schemaId}`, {})
  await call('schemas', 'delete missing schema', 'DELETE', '/schemas/999999')
  await call('schemas', 'get missing schema numeric', 'GET', '/schemas/999999')

  // ---- tables and columns
  const t = await call('tables', 'create table items', 'POST', '/tables', { name: 'items', schema, comment: 'hello table' })
  const itemsId = t.id
  await call('tables', 'get table empty', 'GET', `/tables/${itemsId}`)
  const c1 = await call('columns', 'column id', 'POST', '/columns', { table_id: itemsId, name: 'id', type: 'bigint', is_identity: true, is_nullable: false, is_primary_key: true, comment: 'pk' })
  const idCol = c1.id
  const c2 = await call('columns', 'column title', 'POST', '/columns', { table_id: itemsId, name: 'title', type: 'text', default_value: "a'b\\c", default_value_format: 'literal', is_nullable: false, is_unique: true, check: 'length(title) > 0' })
  const titleCol = c2.id
  const c3 = await call('columns', 'column amount', 'POST', '/columns', { table_id: itemsId, name: 'amount', type: 'numeric', default_value: '0', default_value_format: 'expression', is_nullable: true })
  const amountCol = c3.id
  const c4 = await call('columns', 'column tags', 'POST', '/columns', { table_id: itemsId, name: 'tags', type: 'text[]' })
  const tagsCol = c4.id
  for (const [label, id] of [['get column id', idCol], ['get column title', titleCol], ['get column amount', amountCol], ['get column tags', tagsCol]]) {
    await call('columns', label, 'GET', `/columns/${id}`)
  }
  await call('columns', 'get missing column', 'GET', '/columns/999999.1')
  await call('columns', 'get bad column id', 'GET', '/columns/abc')
  await call('columns', 'patch column default', 'PATCH', `/columns/${amountCol}`, { default_value: '42', default_value_format: 'expression' })
  await call('columns', 'patch column drop default', 'PATCH', `/columns/${amountCol}`, { drop_default: true })
  await call('columns', 'patch column nullable comment', 'PATCH', `/columns/${amountCol}`, { is_nullable: false, comment: 'amt' })
  await call('columns', 'patch column check', 'PATCH', `/columns/${amountCol}`, { check: 'amount >= 0' })
  await call('columns', 'patch column check null', 'PATCH', `/columns/${amountCol}`, { check: null })
  await call('columns', 'patch column unique', 'PATCH', `/columns/${amountCol}`, { is_unique: true })
  await call('columns', 'patch column not unique', 'PATCH', `/columns/${amountCol}`, { is_unique: false })
  await call('columns', 'get patched column', 'GET', `/columns/${amountCol}`)
  await call('columns', 'create duplicate column', 'POST', '/columns', { table_id: itemsId, name: 'title', type: 'text' })
  await call('columns', 'create column missing table', 'POST', '/columns', { table_id: 999999, name: 'x', type: 'int' })
  await call('columns', 'create column missing type', 'POST', '/columns', { table_id: itemsId, name: 'y' })
  await call('columns', 'list columns excluded', 'GET', `/columns?included_schemas=${schema}&excluded_schemas=auth`, undefined, { list: true, kind: 'columns' })
  await call('columns', 'list columns system flag', 'GET', `/columns?included_schemas=${schema}&include_system_schemas=true`, undefined, { list: true, kind: 'columns' })
  await call('columns', 'list columns', 'GET', `/columns?included_schemas=${schema}`, undefined, { list: true, kind: 'columns' })
  await call('columns', 'list columns limit', 'GET', `/columns?included_schemas=${schema}&limit=2`, undefined, { list: true, kind: 'columns', slice: 2 })
  await call('tables', 'get table columns', 'GET', `/tables/${itemsId}`)
  await call('tables', 'list tables with columns', 'GET', `/tables?included_schemas=${schema}&include_columns=true`, undefined, { list: true, kind: 'tables' })
  await call('tables', 'list tables no columns', 'GET', `/tables?included_schemas=${schema}&include_columns=false`, undefined, { list: true, kind: 'tables' })
  await call('tables', 'list tables excluded', 'GET', `/tables?included_schemas=${schema}&excluded_schemas=auth`, undefined, { list: true, kind: 'tables' })
  const extraT = await call('tables', 'create table extra', 'POST', '/tables', { name: 'extra', schema })
  const extraId = extraT.id
  const ec = await call('columns', 'extra column', 'POST', '/columns', { table_id: extraId, name: 'x', type: 'int' })
  await call('columns', 'delete extra column', 'DELETE', `/columns/${ec.id}`)
  await call('columns', 'get deleted column', 'GET', `/columns/${ec.id}`)
  await call('tables', 'delete extra table', 'DELETE', `/tables/${extraId}`)
  await call('tables', 'get deleted table', 'GET', `/tables/${extraId}`)
  await call('tables', 'create table missing name', 'POST', '/tables', { schema })
  // table patch operations
  await call('tables', 'patch table rls replica comment', 'PATCH', `/tables/${itemsId}`, { rls_enabled: true, rls_forced: true, replica_identity: 'FULL', comment: 'changed' })
  await call('tables', 'patch table replica default', 'PATCH', `/tables/${itemsId}`, { replica_identity: 'DEFAULT' })
  await call('tables', 'patch table rls off', 'PATCH', `/tables/${itemsId}`, { rls_enabled: false, rls_forced: false })
  await call('tables', 'get table patched', 'GET', `/tables/${itemsId}`)
  await call('tables', 'create duplicate table', 'POST', '/tables', { name: 'items', schema })
  await call('tables', 'get missing table', 'GET', '/tables/999999')
  await call('tables', 'get bad table id', 'GET', '/tables/abc')
  await call('tables', 'patch missing table', 'PATCH', '/tables/999999', { name: 'x' })
  await call('tables', 'delete missing table', 'DELETE', '/tables/999999')
  await call('tables', 'list tables empty schema', 'GET', '/tables?included_schemas=no_such_schema', undefined, { list: true, kind: 'tables' })

  // ---- more relations via query: parent/child, enum, composite, view, matview, index
  await call('tables', 'create parent', 'POST', '/tables', { name: 'parent', schema })
  const parentT = await call('tables', 'list parent', 'GET', `/tables?included_schemas=${schema}&include_columns=false`, undefined, { list: true, kind: 'tables' })
  const parentId = parentT.find(x => x.name === 'parent').id
  await call('columns', 'parent id col', 'POST', '/columns', { table_id: parentId, name: 'id', type: 'int', is_primary_key: true, is_nullable: false })
  await call('tables', 'create child', 'POST', '/tables', { name: 'child', schema })
  const childT = await call('tables', 'list child', 'GET', `/tables?included_schemas=${schema}&include_columns=false`, undefined, { list: true, kind: 'tables' })
  const childId = childT.find(x => x.name === 'child').id
  await call('columns', 'child id col', 'POST', '/columns', { table_id: childId, name: 'id', type: 'int', is_primary_key: true, is_nullable: false })
  await call('columns', 'child parent col', 'POST', '/columns', { table_id: childId, name: 'parent_id', type: 'int', is_nullable: true })
  await q(`alter table ${schema}.child add constraint child_parent_id_fkey foreign key (parent_id) references ${schema}.parent(id)`)
  await q(`create type ${schema}.mood as enum ('sad', 'ok', 'happy')`)
  await q(`create type ${schema}.comp as (a int, b text)`)
  await q(`create view ${schema}.v_items as select id, title from ${schema}.items`)
  await q(`create materialized view ${schema}.mv_items as select id from ${schema}.items`)
  await q(`create index items_title_idx on ${schema}.items (id, title)`)
  await q(`alter table ${schema}.items add column mood ${schema}.mood`)
  await q(`comment on view ${schema}.v_items is 'view comment'`)
  await call('tables', 'get child relationships', 'GET', `/tables/${childId}`)
  await call('tables', 'get parent relationships', 'GET', `/tables/${parentId}`)
  await call('tables', 'patch table rename child', 'PATCH', `/tables/${childId}`, { name: 'child2' })
  await call('tables', 'patch table name back', 'PATCH', `/tables/${childId}`, { name: 'child' })
  // views / matviews / types / indexes / foreign tables
  const views = await call('views', 'list views', 'GET', `/views?included_schemas=${schema}`, undefined, { list: true, kind: 'views' })
  const viewId = views.find(x => x.name === 'v_items').id
  await call('views', 'get view', 'GET', `/views/${viewId}`)
  await call('views', 'list views no columns', 'GET', `/views?included_schemas=${schema}&include_columns=false`, undefined, { list: true, kind: 'views' })
  await call('views', 'get missing view', 'GET', '/views/999999')
  await call('views', 'get bad view id', 'GET', '/views/abc')
  await call('views', 'list views excluded', 'GET', `/views?included_schemas=${schema}&excluded_schemas=auth`, undefined, { list: true, kind: 'views' })
  await call('views', 'list views limit', 'GET', `/views?included_schemas=${schema}&limit=1`, undefined, { list: true, kind: 'views', slice: 1 })
  const mvs = await call('materialized-views', 'list matviews', 'GET', `/materialized-views?included_schemas=${schema}`, undefined, { list: true, kind: 'matviews' })
  const mvId = mvs.find(x => x.name === 'mv_items').id
  await call('materialized-views', 'get matview', 'GET', `/materialized-views/${mvId}`)
  await call('materialized-views', 'list matviews with columns', 'GET', `/materialized-views?included_schemas=${schema}&include_columns=true`, undefined, { list: true, kind: 'matviews' })
  await call('materialized-views', 'get missing matview', 'GET', '/materialized-views/999999')
  await call('materialized-views', 'list matviews excluded', 'GET', `/materialized-views?included_schemas=${schema}&excluded_schemas=auth`, undefined, { list: true, kind: 'matviews' })
  await call('materialized-views', 'get bad matview id', 'GET', '/materialized-views/abc')
  await call('types', 'list types', 'GET', `/types?included_schemas=${schema}`, undefined, { list: true, kind: 'types' })
  await call('types', 'list types system', 'GET', `/types?included_schemas=${schema}&include_system_schemas=true`, undefined, { list: true, kind: 'types' })
  await call('types', 'list types excluded', 'GET', `/types?included_schemas=${schema}&excluded_schemas=auth`, undefined, { list: true, kind: 'types' })
  await call('foreign-tables', 'list foreign tables', 'GET', `/foreign-tables?included_schemas=${schema}`, undefined, { list: true, kind: 'foreign' })
  await call('foreign-tables', 'get missing foreign table', 'GET', '/foreign-tables/999999')
  await call('foreign-tables', 'list foreign tables limit', 'GET', '/foreign-tables?limit=1', undefined, { list: true, kind: 'foreign' })
  const idxs = await call('indexes', 'list indexes', 'GET', `/indexes?included_schemas=${schema}`, undefined, { list: true, kind: 'indexes' })
  const pkeyIdx = idxs.find(x => x.is_primary || x.index_definition.includes('pkey'))
  if (pkeyIdx) await call('indexes', 'get index', 'GET', `/indexes/${pkeyIdx.id}`)
  await call('indexes', 'list indexes limit', 'GET', `/indexes?included_schemas=${schema}&limit=2`, undefined, { list: true, kind: 'indexes', count: true })
  await call('indexes', 'get missing index', 'GET', '/indexes/999999')
  await call('indexes', 'list indexes excluded', 'GET', `/indexes?included_schemas=${schema}&excluded_schemas=auth`, undefined, { list: true, kind: 'indexes' })
  await call('indexes', 'get bad index id', 'GET', '/indexes/abc')

  // indexes over other columns and expressions; items is (id, title, amount, tags, mood)
  await q(`create index ix_title on ${schema}.items (title)`)
  await q(`create index ix_lower on ${schema}.items (lower(title))`)
  await q(`create index ix_amount_title on ${schema}.items (amount, title)`)
  await q(`create index ix_mixed on ${schema}.items (amount, lower(title), id) where amount > 0`)
  const hidden = ['ix_title', 'ix_lower', 'items_title_key']
  const idx2 = await call('indexes', 'list other indexes', 'GET', `/indexes?included_schemas=${schema}`, undefined, { list: true, kind: 'indexes' })
  for (const n of ['ix_amount_title', 'ix_mixed']) {
    const x = idx2.find(i => i.index_definition.includes(` ${n} `))
    await call('indexes', 'get index ' + n, 'GET', `/indexes/${x ? x.id : 0}`)
  }
  // postgres-meta leaves these two out; we list them (see relations.blood)
  await call('indexes', 'indexes postgres-meta drops', 'GET', `/indexes?included_schemas=${schema}`, undefined, { oursOnlyHas: hidden })

  // ---- functions
  const f = await call('functions', 'create function', 'POST', '/functions', { name: 'f_add', schema, definition: 'select $1 + $2', return_type: 'integer', language: 'sql', args: ['a integer', 'b integer'] })
  const fId = f.id
  await call('functions', 'get function', 'GET', `/functions/${fId}`)
  const tf = await call('functions', 'create trigger function', 'POST', '/functions', { name: 'trg_fn', schema, definition: 'begin return new; end;', return_type: 'trigger', language: 'plpgsql', behavior: 'VOLATILE' })
  const tfId = tf.id
  await call('functions', 'get trigger function', 'GET', `/functions/${tfId}`)
  await call('functions', 'patch function rename', 'PATCH', `/functions/${fId}`, { name: 'f_add2' })
  await call('functions', 'patch function definition', 'PATCH', `/functions/${fId}`, { definition: 'select $1 * $2' })
  await call('functions', 'get patched function', 'GET', `/functions/${fId}`)
  await call('functions', 'list functions', 'GET', `/functions?included_schemas=${schema}`, undefined, { list: true, kind: 'functions' })
  await call('functions', 'list functions limit', 'GET', `/functions?included_schemas=${schema}&limit=1&offset=1`, undefined, { list: true, kind: 'functions', slice: 1 })
  await call('functions', 'get missing function', 'GET', '/functions/999999')
  await call('functions', 'create function missing name', 'POST', '/functions', { schema })
  const f2 = await call('functions', 'create extra function', 'POST', '/functions', { name: 'f_extra', schema, definition: 'select 1', return_type: 'integer', language: 'sql' })
  await call('functions', 'delete extra function', 'DELETE', `/functions/${f2.id}`)
  await call('functions', 'get deleted function', 'GET', `/functions/${f2.id}`)
  await call('functions', 'get bad function id', 'GET', '/functions/abc')
  await call('functions', 'patch missing function', 'PATCH', '/functions/999999', { name: 'x' })
  await call('functions', 'delete missing function', 'DELETE', '/functions/999999')
  await call('functions', 'list functions excluded', 'GET', `/functions?included_schemas=${schema}&excluded_schemas=auth`, undefined, { list: true, kind: 'functions' })
  await call('functions', 'create config function', 'POST', '/functions', { name: 'f_cfg', schema, definition: 'select 42', return_type: 'integer', language: 'sql', behavior: 'IMMUTABLE', config_params: { search_path: 'public' } })
  await call('functions', 'list functions with config', 'GET', `/functions?included_schemas=${schema}`, undefined, { list: true, kind: 'functions' })

  // ---- policies
  const p1 = await call('policies', 'create policy all', 'POST', '/policies', { name: 'p_all', schema, table: 'items', definition: 'id > 0', check: 'id < 100', action: 'PERMISSIVE', command: 'ALL', roles: ['public'] })
  const p1Id = p1.id
  await call('policies', 'get policy', 'GET', `/policies/${p1Id}`)
  const p2 = await call('policies', 'create policy select', 'POST', '/policies', { name: 'p_sel', schema, table: 'items', definition: 'id > 1', command: 'SELECT', action: 'PERMISSIVE', roles: ['public'] })
  await call('policies', 'get select policy', 'GET', `/policies/${p2.id}`)
  const p3 = await call('policies', 'create policy insert', 'POST', '/policies', { name: 'p_ins', schema, table: 'items', check: 'id > 2', command: 'INSERT', action: 'RESTRICTIVE', roles: ['anon'] })
  await call('policies', 'create policy bad check on select', 'POST', '/policies', { name: 'p_bad', schema, table: 'items', command: 'SELECT', check: 'id > 0' })
  await call('policies', 'create policy bad using on insert', 'POST', '/policies', { name: 'p_bad2', schema, table: 'items', command: 'INSERT', definition: 'id > 0' })
  await call('policies', 'patch policy', 'PATCH', `/policies/${p1Id}`, { name: 'p_all2', definition: 'id > 1', check: 'id < 50', roles: ['anon'] })
  await call('policies', 'get patched policy', 'GET', `/policies/${p1Id}`)
  await call('policies', 'patch policy nulls', 'PATCH', `/policies/${p1Id}`, { definition: null, check: null })
  await call('policies', 'list policies', 'GET', `/policies?included_schemas=${schema}`, undefined, { list: true, kind: 'policies' })
  await call('policies', 'list policies limit', 'GET', `/policies?included_schemas=${schema}&limit=2&offset=1`, undefined, { list: true, kind: 'policies', count: true })
  await call('policies', 'delete policy', 'DELETE', `/policies/${p2.id}`)
  await call('policies', 'get deleted policy', 'GET', `/policies/${p2.id}`)
  await call('policies', 'get missing policy', 'GET', '/policies/999999')
  await call('policies', 'get bad policy id', 'GET', '/policies/abc')
  await call('policies', 'patch missing policy', 'PATCH', '/policies/999999', { name: 'x' })
  await call('policies', 'delete missing policy', 'DELETE', '/policies/999999')
  await call('policies', 'list policies excluded', 'GET', `/policies?included_schemas=${schema}&excluded_schemas=auth`, undefined, { list: true, kind: 'policies' })
  const p4 = await call('policies', 'create delete policy', 'POST', '/policies', { name: 'p_del', schema, table: 'items', definition: 'id > 3', command: 'DELETE', action: 'PERMISSIVE', roles: ['public'] })
  await call('policies', 'delete delete policy', 'DELETE', `/policies/${p4.id}`)

  // ---- triggers
  const tr = await call('triggers', 'create trigger', 'POST', '/triggers', { name: 't_items', schema, table: 'items', function_schema: schema, function_name: 'trg_fn', activation: 'AFTER', events: ['INSERT'], orientation: 'ROW', condition: 'new.id > 0', function_args: ['a', 'b'] })
  const trId = tr.id
  await call('triggers', 'get trigger', 'GET', `/triggers/${trId}`)
  await call('triggers', 'patch trigger', 'PATCH', `/triggers/${trId}`, { name: 't_items2', enabled_mode: 'DISABLED' })
  await call('triggers', 'get patched trigger', 'GET', `/triggers/${trId}`)
  await call('triggers', 'patch trigger enable', 'PATCH', `/triggers/${trId}`, { enabled_mode: 'ORIGIN' })
  const tr2 = await call('triggers', 'create multi event trigger', 'POST', '/triggers', { name: 't_multi', schema, table: 'parent', function_schema: schema, function_name: 'trg_fn', activation: 'BEFORE', events: ['insert', 'update of id', 'delete'], orientation: 'STATEMENT' })
  await call('triggers', 'get statement trigger', 'GET', `/triggers/${tr2.id}`)
  await call('triggers', 'list triggers', 'GET', `/triggers?included_schemas=${schema}`, undefined, { list: true, kind: 'triggers' })
  await call('triggers', 'list triggers limit', 'GET', `/triggers?included_schemas=${schema}&limit=1&offset=1`, undefined, { list: true, kind: 'triggers', slice: 1 })
  await call('triggers', 'delete trigger', 'DELETE', `/triggers/${tr2.id}`)
  await call('triggers', 'get deleted trigger', 'GET', `/triggers/${tr2.id}`)
  await call('triggers', 'get missing trigger', 'GET', '/triggers/999999')
  await call('triggers', 'get bad trigger id', 'GET', '/triggers/abc')
  await call('triggers', 'create trigger missing name', 'POST', '/triggers', { table: 'items', function_name: 'trg_fn', function_schema: schema, activation: 'AFTER', events: ['INSERT'] })
  await call('triggers', 'create trigger missing function', 'POST', '/triggers', { name: 't_bad', schema, table: 'items', function_schema: schema, function_name: 'nope', activation: 'AFTER', events: ['INSERT'] })
  await call('triggers', 'patch missing trigger', 'PATCH', '/triggers/999999', { name: 'x' })
  await call('triggers', 'delete missing trigger', 'DELETE', '/triggers/999999')
  await call('triggers', 'list triggers excluded', 'GET', `/triggers?included_schemas=${schema}&excluded_schemas=auth`, undefined, { list: true, kind: 'triggers' })

  // ---- roles
  const r = await call('roles', 'create role', 'POST', '/roles', { name: role, password: 'secret', can_login: true, inherit_role: false, connection_limit: 5, config: { statement_timeout: '5s', search_path: 'public' } })
  const roleId = r.id
  await call('roles', 'get role', 'GET', `/roles/${roleId}`)
  await call('roles', 'patch role name flags', 'PATCH', `/roles/${roleId}`, { name: role + 'x', connection_limit: 10, valid_until: '2030-01-01T00:00:00Z' })
  await call('roles', 'patch role config ops', 'PATCH', `/roles/${roleId}`, { config: [{ op: 'add', path: 'statement_timeout', value: '7s' }, { op: 'remove', path: 'search_path' }] })
  await call('roles', 'patch role config replace', 'PATCH', `/roles/${roleId}`, { config: [{ op: 'replace', path: 'search_path', value: 'auth' }] })
  await call('roles', 'get patched role', 'GET', `/roles/${roleId}`)
  await call('roles', 'list roles', 'GET', '/roles?limit=100', undefined, { list: true, kind: 'roles', keepRoles: [role + 'x', 'anon'] })
  await call('roles', 'get missing role', 'GET', '/roles/999999')
  await call('roles', 'get bad role id', 'GET', '/roles/abc')
  const r2 = await call('roles', 'create extra role', 'POST', '/roles', { name: role + '_x', can_login: false })
  await call('roles', 'delete extra role', 'DELETE', `/roles/${r2.id}`)
  await call('roles', 'get deleted role', 'GET', `/roles/${r2.id}`)
  await call('roles', 'create duplicate role', 'POST', '/roles', { name: role + 'x' })
  await call('roles', 'get bad role id', 'GET', '/roles/abc')
  await call('roles', 'patch missing role', 'PATCH', '/roles/999999', { name: 'x' })
  await call('roles', 'delete missing role', 'DELETE', '/roles/999999')
  const r3 = await call('roles', 'create empty role', 'POST', '/roles', { name: role + '_e' })
  await call('roles', 'get empty role', 'GET', `/roles/${r3.id}`)
  await call('roles', 'delete empty role', 'DELETE', `/roles/${r3.id}`)
  await call('roles', 'get deleted empty role', 'GET', `/roles/${r3.id}`)

  // ---- extensions
  await call('extensions', 'list extensions', 'GET', '/extensions', undefined, { list: true, kind: 'extensions' })
  await call('extensions', 'list extensions limit', 'GET', '/extensions?limit=3&offset=2', undefined, { list: true, kind: 'extensions', slice: 3 })
  await call('extensions', 'get pgcrypto', 'GET', '/extensions/pgcrypto')
  await call('extensions', 'get pg_stat_statements', 'GET', '/extensions/pg_stat_statements')
  await call('extensions', 'get uuid-ossp', 'GET', '/extensions/uuid-ossp')
  await call('extensions', 'patch extension noop', 'PATCH', '/extensions/pgcrypto', {})
  await call('extensions', 'get missing extension', 'GET', '/extensions/no_such_ext')
  await call('extensions', 'post extension missing name', 'POST', '/extensions', {})
  await call('extensions', 'get supabase_vault ext', 'GET', '/extensions/supabase_vault')
  await call('extensions', 'get plpgsql ext', 'GET', '/extensions/plpgsql')
  await call('extensions', 'get pgcrypto again', 'GET', '/extensions/pgcrypto')
  await call('extensions', 'patch missing extension', 'PATCH', '/extensions/no_such_ext', {})
  await call('extensions', 'delete missing extension', 'DELETE', '/extensions/no_such_ext')
  await call('extensions', 'list extensions limit offset 2', 'GET', '/extensions?limit=4&offset=5', undefined, { list: true, kind: 'extensions', slice: 4 })

  // percent-encoded path parts
  for (const path of ['/extensions/uuid%2Dossp', '/extensions/pg%63rypto', '/extensions/a+b', '/extensions/x%20y', '/extensions/%ff', '/schemas/%39%39%39%39%39%39']) {
    await call('extensions', 'encoded path ' + path, 'GET', path)
  }

  // ---- publications
  const pub1 = await call('publications', 'create publication', 'POST', '/publications', { name: pub, publish_insert: true, publish_update: true, publish_delete: false, publish_truncate: true, tables: [`${schema}.items`] })
  const pubId = pub1.id
  await call('publications', 'get publication', 'GET', `/publications/${pubId}`)
  await call('publications', 'list publications', 'GET', '/publications', undefined, { list: true, kind: 'publications' })
  await call('publications', 'patch publication flags', 'PATCH', `/publications/${pubId}`, { publish_delete: true })
  await call('publications', 'patch publication name', 'PATCH', `/publications/${pubId}`, { name: pub + 'x' })
  await call('publications', 'patch publication tables', 'PATCH', `/publications/${pubId}`, { tables: [`${schema}.items`, `${schema}.parent`] })
  await call('publications', 'get publication patched', 'GET', `/publications/${pubId}`)
  const pubNull = await call('publications', 'patch publication all tables', 'PATCH', `/publications/${pubId}`, { tables: null })
  const pubNewId = pubNull.id
  await call('publications', 'get publication recreated', 'GET', `/publications/${pubNewId}`)
  await call('publications', 'get missing publication', 'GET', '/publications/999999')
  await call('publications', 'delete publication', 'DELETE', `/publications/${pubNewId}`)
  await call('publications', 'get deleted publication', 'GET', `/publications/${pubNewId}`)
  await call('publications', 'create publication all tables', 'POST', '/publications', { name: pub + '_all' })
  await call('publications', 'list publications after', 'GET', '/publications', undefined, { list: true, kind: 'publications' })
  await call('publications', 'create duplicate publication', 'POST', '/publications', { name: pub + '_all' })
  await call('publications', 'get bad publication id', 'GET', '/publications/abc')
  await call('publications', 'patch missing publication', 'PATCH', '/publications/999999', { name: 'x' })
  await call('publications', 'delete missing publication', 'DELETE', '/publications/999999')

  // emptying the table list, and leaving FOR ALL TABLES
  const pubE = await call('publications', 'create publication to empty', 'POST', '/publications', { name: pub + 'e', publish_insert: true, tables: [`${schema}.items`, `${schema}.parent`] })
  await call('publications', 'patch publication no tables', 'PATCH', `/publications/${pubE.id}`, { tables: [] })
  await call('publications', 'patch publication no tables again', 'PATCH', `/publications/${pubE.id}`, { tables: [], name: pub + 'r', publish_update: true })
  const pubA = await call('publications', 'create all-tables publication', 'POST', '/publications', { name: pub + 'f', publish_insert: true, publish_truncate: true })
  const pubB = await call('publications', 'patch all tables to a list', 'PATCH', `/publications/${pubA.id}`, { tables: [`${schema}.items`], publish_update: true })
  const pubC = await call('publications', 'create all-tables publication 2', 'POST', '/publications', { name: pub + 'g', publish_delete: true })
  const pubD = await call('publications', 'patch all tables to none', 'PATCH', `/publications/${pubC.id}`, { tables: [] })
  for (const p of [pubE, pubB, pubD]) await call('publications', 'delete emptied publication', 'DELETE', `/publications/${p.id}`)

  // ---- table/column privileges
  await call('table-privileges', 'grant table select', 'POST', '/table-privileges', [{ relation_id: itemsId, grantee: 'anon', privilege_type: 'SELECT', is_grantable: false }])
  await call('table-privileges', 'grant table insert grant option', 'POST', '/table-privileges', [{ relation_id: itemsId, grantee: 'authenticated', privilege_type: 'INSERT', is_grantable: true }])
  await call('table-privileges', 'list table privileges', 'GET', `/table-privileges?included_schemas=${schema}`, undefined, { list: true, kind: 'tpriv' })
  await call('table-privileges', 'revoke table select', 'DELETE', '/table-privileges', [{ relation_id: itemsId, grantee: 'anon', privilege_type: 'SELECT' }])
  await call('table-privileges', 'list table privileges after', 'GET', `/table-privileges?included_schemas=${schema}`, undefined, { list: true, kind: 'tpriv' })
  await call('table-privileges', 'list table privileges limit', 'GET', `/table-privileges?included_schemas=${schema}&limit=2`, undefined, { list: true, kind: 'tpriv', slice: 2 })
  await call('column-privileges', 'grant column update', 'POST', '/column-privileges', [{ column_id: titleCol, grantee: 'anon', privilege_type: 'UPDATE', is_grantable: false }])
  await call('column-privileges', 'grant column select', 'POST', '/column-privileges', [{ column_id: idCol, grantee: 'authenticated', privilege_type: 'SELECT', is_grantable: true }])
  await call('column-privileges', 'list column privileges', 'GET', `/column-privileges?included_schemas=${schema}`, undefined, { list: true, kind: 'cpriv' })
  await call('column-privileges', 'revoke column update', 'DELETE', '/column-privileges', [{ column_id: titleCol, grantee: 'anon', privilege_type: 'UPDATE' }])
  await call('column-privileges', 'list column privileges after', 'GET', `/column-privileges?included_schemas=${schema}`, undefined, { list: true, kind: 'cpriv' })
  await call('column-privileges', 'list column privileges limit', 'GET', `/column-privileges?included_schemas=${schema}&limit=2`, undefined, { list: true, kind: 'cpriv', slice: 2 })
  await call('table-privileges', 'grant two table privs', 'POST', '/table-privileges', [{ relation_id: itemsId, grantee: 'authenticated', privilege_type: 'UPDATE', is_grantable: false }, { relation_id: itemsId, grantee: 'authenticated', privilege_type: 'DELETE', is_grantable: false }])
  await call('table-privileges', 'revoke table update', 'DELETE', '/table-privileges', [{ relation_id: itemsId, grantee: 'authenticated', privilege_type: 'UPDATE' }])
  await call('table-privileges', 'list table privileges second', 'GET', `/table-privileges?included_schemas=${schema}`, undefined, { list: true, kind: 'tpriv' })
  await call('column-privileges', 'grant two column privs', 'POST', '/column-privileges', [{ column_id: titleCol, grantee: 'anon', privilege_type: 'INSERT', is_grantable: false }, { column_id: amountCol, grantee: 'anon', privilege_type: 'SELECT', is_grantable: true }])
  await call('column-privileges', 'revoke column select', 'DELETE', '/column-privileges', [{ column_id: idCol, grantee: 'authenticated', privilege_type: 'SELECT' }])
  await call('column-privileges', 'list column privileges second', 'GET', `/column-privileges?included_schemas=${schema}`, undefined, { list: true, kind: 'cpriv' })

  // postgres-meta has no GET by id for these, even for ids that exist
  const moodTypes = await call('types', 'list types for id', 'GET', `/types?included_schemas=${schema}`, undefined, { list: true, kind: 'types' })
  await call('types', 'get type by id', 'GET', `/types/${moodTypes.find(x => x.name === 'mood').id}`)
  await call('table-privileges', 'get table privileges by id', 'GET', `/table-privileges/${itemsId}`)
  await call('column-privileges', 'get column privileges by id', 'GET', `/column-privileges/${titleCol}`)
  await call('config', 'get config by name', 'GET', '/config/work_mem')

  // ---- config
  await call('config', 'list config', 'GET', '/config')
  await call('config', 'list config limit offset', 'GET', '/config?limit=5&offset=10')
  await call('config', 'config version', 'GET', '/config/version')
  await call('config', 'get missing config', 'GET', '/config/autovacuum')

  // ---- query endpoint
  await call('query', 'select int', 'POST', '/query', { query: 'select 1 as a' })
  await call('query', 'select scalar types', 'POST', '/query', { query: "select 1::int2 as i2, 1::int4 as i4, 1::int8 as i8, 9007199254740993::int8 as big, 1.5::float4 as f4, 'NaN'::float8 as nan, 'Infinity'::float8 as inf, 1.5::numeric as num, 'NaN'::numeric as nnum, true as b, null::text as nul, 'hi'::text as t" })
  await call('query', 'select json bytea arrays', 'POST', '/query', { query: `select '{"a":1,"b":[1,2]}'::json as j, '{"a":1}'::jsonb as jb, array[1,2,3] as ia, array['a','b'] as ta, array['a',null]::text[] as tan, '\\x00ff10'::bytea as by, '2020-01-02'::date as d, '2020-01-02 03:04:05+00'::timestamptz as tstz, '00000000-0000-0000-0000-000000000000'::uuid as u, '1 day'::interval as iv, point(1,2) as pt` })
  await call('query', 'select arrays numeric bigint', 'POST', '/query', { query: 'select array[42::numeric, 1.5] as na, array[9007199254740993::int8] as ia, array[1::oid,2] as oa, array[true,false] as ba, array[1.5::float8,2.5] as fa' })
  await call('query', 'select duplicate columns', 'POST', '/query', { query: "select 1 as dup, 'x' as a, 2 as dup, null as n, false as f" })
  await call('query', 'select no rows', 'POST', '/query', { query: 'select 1 as a where false' })
  await call('query', 'multi statement last', 'POST', '/query', { query: 'select 1 as a; select 2 as b' })
  await call('query', 'ddl returns empty', 'POST', '/query', { query: `create table ${schema}.qtab(x int)` })
  await call('query', 'insert returning', 'POST', '/query', { query: `insert into ${schema}.qtab values (1),(2) returning x` })
  await call('query', 'select qtab', 'POST', '/query', { query: `select x from ${schema}.qtab order by x` })
  await call('query', 'drop qtab', 'POST', '/query', { query: `drop table ${schema}.qtab` })
  await call('query', 'error relation', 'POST', '/query', { query: 'select * from does_not_exist' })
  await call('query', 'error division', 'POST', '/query', { query: 'select 1/0' })
  await call('query', 'error syntax multiline', 'POST', '/query', { query: 'select 1\nfrom nope' })
  await call('query', 'error invalid input', 'POST', '/query', { query: "select 'abc'::int" })
  await call('query', 'error unique', 'POST', '/query', { query: `create temp table zz_e(x int primary key); insert into zz_e values (1),(1)` })
  await call('query', 'error multi statement last', 'POST', '/query', { query: 'select 1 as a from pg_class limit 1; select * from nope' })
  await call('query', 'error empty query', 'POST', '/query', { query: '' })
  await call('query', 'error missing query', 'POST', '/query', {})
  await call('query', 'query with expression', 'POST', '/query', { query: "select 'a''b' as q, E'\\\\x41' as e, 1.25::numeric(10,2) as n" })
  await call('query', 'select numeric and float bounds', 'POST', '/query', { query: 'select 42::numeric as n1, 42.0::numeric as n2, 1e3::numeric as n3, 9007199254740991::int8 as sm, 9223372036854775807::int8 as mx, (-9007199254740992)::int8 as un, 0.000001::float8 as small, 1e20::float8 as big, 1e-7::float8 as tiny, (-0.0)::float8 as nz' })
  await call('query', 'select more arrays', 'POST', '/query', { query: "select array[1::int2,2] as i2a, array[1::int8,2] as i8a, array[1::oid,2] as oa, array[true,false] as ba, array[1.5::float8,2.5] as fa, array['00000000-0000-0000-0000-000000000000'::uuid] as ua, '\\x0102'::bytea as by" })
  await call('query', 'select json edges', 'POST', '/query', { query: "select '{\"a\":1,\"b\":[1,2]}'::json as j, '{\"a\":1}'::jsonb as jb, '{}'::json as e, '[]'::json as ea" })
  await call('query', 'select strings and chars', 'POST', '/query', { query: "select 'hello'::text as t, 'v'::varchar as vc, 'c'::char as ch, '1'::name as nm, 'hello world'::text as sp, ''::text as empty, 'üñî'::text as uni" })
  await call('query', 'select temporal', 'POST', '/query', { query: "select '2024-02-29'::date as d, '2024-02-29 12:34:56'::timestamp as ts, '2024-02-29 12:34:56+02'::timestamptz as tstz, '12:34:56'::time as tm, '12:34:56+02'::timetz as tmtz, '1 year 2 mons 3 days'::interval as iv" })
  await call('query', 'select bytes and oid', 'POST', '/query', { query: "select '\\x'::bytea as b0, '\\x00ff'::bytea as b1, 2200::oid as o, true as t, false as f, null::int as n" })
  await call('query', 'multi three statements', 'POST', '/query', { query: 'select 1 as a; select 2 as b; select 3 as c' })
  await call('query', 'syntax error missing paren', 'POST', '/query', { query: 'select (1 + 2' })
  await call('query', 'error unknown column', 'POST', '/query', { query: 'select nope from pg_class' })
  await call('query', 'error duplicate column insert', 'POST', '/query', { query: 'create temp table zz_u(a int unique); insert into zz_u values (1),(1)' })
  await call('query', 'select values rows', 'POST', '/query', { query: 'select * from (values (1, \'a\'), (2, \'b\')) as t(n, s)' })
  await call('query', 'select current schema', 'POST', '/query', { query: 'select current_schema() as cs' })
  await call('query', 'query with trailing semicolon', 'POST', '/query', { query: 'select 7 as seven;' })
  await call('query', 'query comment', 'POST', '/query', { query: '-- a comment\nselect 8 as eight' })
  await call('query', 'select duplicate order', 'POST', '/query', { query: "select 1 as b, 2 as a, 3 as b, 4 as c" })

  // statements that are copied out instead of read whole
  const forms = [
    ['escapes in values', "select E'a\\tb\\nc\\\\d' as t, '\\N' as n, '' as e, null::text as nul, array[E'a\\\\b', 'c d', null] as arr, E'\\r\\b\\f\\x0b' as ctl"],
    ['trailing comment', 'select 1 as a -- done'],
    ['trailing comment after semicolon', 'select 1 as a; -- done\n'],
    ['empty statements', ';;select 1 as a;;'],
    ['parenthesised union', '(select 1 as a) union all (select 2) order by a desc'],
    ['table statement', `table ${schema}.parent`],
    ['values statement', "values (1,'a'),(2,null)"],
    ['for update', `select * from ${schema}.parent for update`],
    ['no columns', 'select from generate_series(1,3)'],
    ['select into', 'select 1 as a into temp zz_into'],
    ['with delete returning', `with d as (delete from ${schema}.parent where id = -1 returning id) select count(*)::int as n from d`],
    ['with insert', `create temp table zz_w(a int); with v as (select 5 as a) insert into zz_w select a from v; select a from zz_w`],
    ['select between writes', 'create temp table zz_m(a int); insert into zz_m values (1); select a from zz_m; insert into zz_m values (2); select a from zz_m order by a'],
    ['ten thousand rows', 'select count(*)::int as n, max(g) from generate_series(1,10000) g'],
    ['order kept', 'select g from generate_series(1,50) g order by g desc'],
    ['many duplicate names', 'select 1 as a, 2 as b, 3 as a, 4 as "c""d", 5 as b'],
    ['error in second statement', 'select 1 as a;\nselect * from nope_second'],
    ['error at run time', 'select 1/(g-3) from generate_series(1,5) g'],
    ['error after a write', 'create temp table zz_p(a int);\n  select nope from zz_p'],
  ]
  forms.push(
    ['multi-byte before the error', "select 'é€😀' as a, nope from pg_class"],
    ['multi-byte on an earlier line', "select 'éééééééé',\n nope from pg_class"],
    ['emoji on an earlier line', "select '😀😀😀😀😀😀',\n 1,\n 2, nope"],
    ['multi-byte at the end', "select '😀😀' || ("],
    ['multi-byte second statement', "select 'üü' as a;\nselect 'é', nope from pg_class"],
    ['multi-byte syntax error', "select 1 fro 'é'"],
  )
  for (const [label, sql] of forms) await call('query', label, 'POST', '/query', { query: sql })

  for (const [label, sql] of [
    ['huge row count refused', 'select g from generate_series(1,20000000) g'],
    ['huge value refused', "select repeat('x',100000000)"],
    ['many large rows refused', "select repeat('x',1000000) from generate_series(1,1000)"],
  ]) await call('query', label, 'POST', '/query', { query: sql }, { oursStatus: 413 })

  // raw expressions: valid ones keep working, ones that would end their place are refused
  const exprs = await call('tables', 'create table exprs', 'POST', '/tables', { name: 'exprs', schema })
  await call('columns', 'default with comment and quotes', 'POST', '/columns', { table_id: exprs.id, name: 'a', type: 'text', default_value_format: 'expression', default_value: "/* ); -- */ 'x),;' || $q$ ) , $q$ || E'\\')'" })
  await call('columns', 'default with bracketed comment', 'POST', '/columns', { table_id: exprs.id, name: 'b', type: 'int', default_value_format: 'expression', default_value: '(1 -- )\n + 2)', check: 'b > 0 /* , ) */ and (b in (1, 2, 3))' })
  await call('policies', 'policy with quotes and comments', 'POST', '/policies', { name: 'p_expr', schema, table: 'exprs', definition: "a <> ');' /* ) */", check: '"a" is not null and b = any(array[1,2])' })
  await call('triggers', 'trigger with quoted condition', 'POST', '/triggers', { name: 't_expr', schema, table: 'exprs', function_schema: schema, function_name: 'trg_fn', activation: 'AFTER', events: ['INSERT'], orientation: 'ROW', condition: "new.a <> ';)' /* ) */" })
  await call('functions', 'args with commas and quotes', 'POST', '/functions', { name: 'f_args', schema, definition: 'select 1', return_type: 'integer', language: 'sql', args: ['a int default 1, b int default 2', 'c numeric(10,2)'] })
  await call('query', 'expressions stored', 'POST', '/query', { query: `select column_name, column_default from information_schema.columns where table_schema = '${schema}' and table_name = 'exprs' order by ordinal_position` })
  const refused = [
    ['columns', '/columns', { table_id: exprs.id, name: 'z', type: 'int', default_value_format: 'expression', default_value: '1, add column injected int' }],
    ['columns', '/columns', { table_id: exprs.id, name: 'z', type: 'int', check: 'true), add column injected int check (true' }],
    ['columns', '/columns', { table_id: exprs.id, name: 'z', type: 'int', default_value_format: 'expression', default_value: '1 --' }],
    ['policies', '/policies', { name: 'p_no', schema, table: 'exprs', definition: 'true) with check (false' }],
    ['triggers', '/triggers', { name: 't_no', schema, table: 'exprs', function_schema: schema, function_name: 'trg_fn', activation: 'AFTER', events: ['INSERT'], orientation: 'ROW', condition: 'true) execute function pg_notify(' }],
    ['functions', '/functions', { name: 'f_no', schema, definition: 'select 1', return_type: 'integer', language: 'sql', args: ['a int) returns int --'] }],
  ]
  for (const [family, path, body] of refused) await call(family, 'refused expression', 'POST', path, body, { oursStatus: 400 })

  // every paged list: a page is a window of the whole list, in the same order
  for (const [family, path] of [['schemas', '/schemas?include_system_schemas=true'], ['extensions', '/extensions?'], ['types', '/types?include_system_schemas=true'],
    ['tables', '/tables?include_system_schemas=true&include_columns=false'], ['columns', `/columns?included_schemas=${schema}`], ['functions', `/functions?included_schemas=${schema}`],
    ['policies', `/policies?included_schemas=${schema}`], ['triggers', `/triggers?included_schemas=${schema}`], ['roles', '/roles?'], ['publications', '/publications?'],
    ['table-privileges', '/table-privileges?include_system_schemas=true'], ['column-privileges', `/column-privileges?included_schemas=${schema}`],
    ['views', '/views?include_system_schemas=true&include_columns=false'], ['indexes', `/indexes?included_schemas=${schema}`], ['config', '/config?']]) {
    const get = async (p) => (await fetch(base + p, { headers: { apikey: key } })).json()
    const all = await get(path)
    const pages = [await get(`${path}&limit=3`), await get(`${path}&limit=3&offset=3`)]
    const ids = (l) => JSON.stringify(l.map(x => x.id ?? x.name ?? x.relation_id ?? x.column_id))
    steps.push({ family, label: 'pages ' + family, path, opts: { oursOk: Array.isArray(all) && ids(pages.flat()) === ids(all.slice(0, 6)) } })
  }

  // names that would add code to the TypeScript if they were written as they are
  const odd = `zz odd_${tag}`
  await q(`create schema "${odd}"; create type "${odd}"."my-enum" as enum ('a"b', 'it''s', E'x\\ny', 'back\\slash');
    create type "${odd}"."comp}; x" as ("a 1" int, "b-2" text);
    create table "${odd}"."t: never } //" ("col name" int, "9lives" text, "a""b" text, "col$d" int, e "${odd}"."my-enum", arr "${odd}"."my-enum"[], c "${odd}"."comp}; x")`)
  await call('generators', 'typescript odd names', 'GET', `/generators/typescript?included_schemas=${encodeURIComponent(odd)}`, undefined, { raw: true })
  await q(`drop schema "${odd}" cascade`)

  // ---- generator typescript (after objects exist)
  await call('generators', 'typescript schema', 'GET', `/generators/typescript?included_schemas=${schema}`, undefined, { raw: true })
  await call('generators', 'typescript public', 'GET', '/generators/typescript?included_schemas=public', undefined, { raw: true })
  await call('generators', 'typescript pgbouncer', 'GET', '/generators/typescript?included_schemas=pgbouncer', undefined, { raw: true })
  await call('generators', 'typescript missing schema', 'GET', '/generators/typescript?included_schemas=no_such_schema', undefined, { raw: true })
  await call('generators', 'typescript missing param route', 'GET', '/generators/unknown', undefined, { raw: true, ownOnly: true })

  // ---- cleanup
  await call('triggers', 'delete trigger cleanup', 'DELETE', `/triggers/${trId}`)
  for (const p of [p1Id, p3.id]) await call('policies', 'delete policy cleanup', 'DELETE', `/policies/${p}`)
  await call('roles', 'delete role cleanup', 'DELETE', `/roles/${roleId}`)
  await call('publications', 'delete publication cleanup', 'DELETE', `/publications/${pubNull.id}`)
  const allPubs = await call('publications', 'list publications cleanup', 'GET', '/publications', undefined, { list: true, kind: 'publications' })
  const pubAll = allPubs.find(x => x.name === pub + '_all')
  if (pubAll) await call('publications', 'delete all pub cleanup', 'DELETE', `/publications/${pubAll.id}`)
  await call('functions', 'delete function cleanup', 'DELETE', `/functions/${fId}`)
  await call('functions', 'delete trigger function cleanup', 'DELETE', `/functions/${tfId}`)
  await call('schemas', 'delete schema cascade cleanup', 'DELETE', `/schemas/${schemaId}?cascade=true`)
  await call('schemas', 'get deleted schema cleanup', 'GET', `/schemas/${schemaId}`)
  return steps
}

function maskIdString(v) {
  if (typeof v !== 'string') return v
  const m = v.match(/^(\d+)\.(\d+)$/)
  if (m) return `<id>.${m[2]}`
  if (/^\d+$/.test(v)) return '<id>'
  return v
}

function normPriv(p) {
  return { grantor: p.grantor === 'supabase_admin' ? 'postgres' : p.grantor, grantee: p.grantee, privilege_type: p.privilege_type, is_grantable: p.is_grantable }
}

function mask(v, key) {
  if (typeof v === 'string') return v.replace(/Cannot find (?:a |an )?(.*?) with ID \d+(?:\d*\.\d+)?$/, 'Cannot find $1 with ID <id>').replace(/pg_temp_\d+/g, 'pg_temp_N')
  if (Array.isArray(v)) return v.map(x => mask(x, key))
  if (v && typeof v === 'object') {
    const out = {}
    for (const [k, val] of Object.entries(v)) {
      if (k === 'length' && v.formattedError !== undefined) continue
      if (k === 'file' || k === 'line' || k === 'routine') { if (v.formattedError !== undefined) continue }
      if (k === 'id') {
        if (val === null) out[k] = null
        else if (typeof val === 'string' && val.includes('.')) out[k] = maskIdString(val)
        else out[k] = typeof val === 'string' ? '<id:string>' : '<id:number>'
      } else if (k.endsWith('_id')) {
        if (val === null) out[k] = null
        else if (typeof val === 'string') out[k] = maskIdString(val)
        else out[k] = typeof val === 'number' ? '<id:number>' : `<id:${typeof val}>`
      } else if (k === 'column_id' || k === 'relation_id') {
        if (val === null) out[k] = null
        else if (typeof val === 'string') out[k] = maskIdString(val)
        else out[k] = '<id:number>'
      } else if (k === 'owner' || k === 'grantor' || k === 'grantee') {
        out[k] = val === 'supabase_admin' ? 'postgres' : val
      } else if (k === 'active_connections') {
        out[k] = '<number>'
      } else if (k === 'privileges' && Array.isArray(val)) {
        out[k] = val.map(normPriv).map(x => mask(x)).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
      } else if (k === 'length' && v.formattedError === undefined) {
        out[k] = val
      } else {
        out[k] = mask(val, k)
      }
    }
    return out
  }
  return v
}

// postgres-meta leaves out an index none of whose attribute numbers occur in its key columns.
// We list it; the comparison applies the same rule to both sides.
const officialLists = (x) => x.key_attributes.some(k => k >= 1 && k <= x.number_of_attributes)

function sortList(kind, arr, opts, tag) {
  if (!Array.isArray(arr)) return arr
  // The official server returns these in no fixed order: only the number on a page can be compared.
  if (opts.count) return arr.length
  if (kind === 'indexes') arr = arr.filter(officialLists)
  if (opts.keep) arr = arr.filter(x => opts.keep.includes(x && x.name))
  if (opts.keepRoles) arr = arr.filter(x => opts.keepRoles.includes(x && x.name))
  const s = [...arr]
  const keyOf = (x) => {
    if (!x || typeof x !== 'object') return JSON.stringify(x)
    switch (kind) {
      case 'columns': return `${x.schema}.${x.table}.${String(x.ordinal_position).padStart(5, '0')}`
      case 'views': case 'matviews': case 'types': case 'foreign': return `${x.schema || ''}.${x.name}`
      case 'indexes': return x.index_definition || x.name || JSON.stringify(x)
      case 'functions': return `${x.name}|${x.argument_types}`
      case 'policies': case 'triggers': case 'extensions': case 'publications': case 'roles': case 'schemas': return x.name || JSON.stringify(x)
      case 'tables': return `${x.schema}.${x.name}`
      case 'tpriv': return `${x.schema}.${x.name}`
      case 'cpriv': return `${x.relation_schema}.${x.relation_name}.${x.column_name}`
      default: return JSON.stringify(x)
    }
  }
  s.sort((a, b) => keyOf(a).localeCompare(keyOf(b)))
  return s
}

function normalizeStep(step, tag) {
  if (step.raw) {
    let t = step.text
    if (step.ct === 'text/plain') return { status: step.status, ct: step.ct, body: t }
    let p = step.parsed
    return { status: step.status, ct: step.ct, body: p === null ? t : mask(p) }
  }
  let p = step.parsed
  if (p === null) return { status: step.status, ct: step.ct, body: step.text }
  let norm = mask(p)
  if (step.family === 'config' && Array.isArray(norm)) {
    const volatile = new Set(['statement_timeout', 'idle_in_transaction_session_timeout', 'search_path', 'application_name', 'log_statement', 'session_authorization'])
    norm = norm.map(item => {
      if (!item || typeof item !== 'object') return item
      const out = { ...item }
      if (volatile.has(item.name)) {
        for (const k of ['setting', 'reset_val', 'source', 'sourcefile', 'sourceline']) if (k in out) out[k] = '<session>'
      }
      if (['pgsodium.getkey_script', 'vault.getkey_script'].includes(item.name) && 'boot_val' in out) out.boot_val = '<cluster>'
      return out
    })
  }
  if (step.opts && step.opts.list) {
    norm = sortList(step.opts.kind, norm, step.opts, tag)
    if (step.opts.slice !== undefined) norm = norm.slice(0, step.opts.slice)
  }
  return { status: step.status, ct: step.ct, body: norm }
}

function diffLines(a, b, prefix = '') {
  const sa = JSON.stringify(a, null, 1), sb = JSON.stringify(b, null, 1)
  if (sa === sb) return []
  const la = sa.split('\n'), lb = sb.split('\n')
  const out = []
  for (let i = 0; i < Math.max(la.length, lb.length); i++) {
    if (la[i] !== lb[i]) {
      out.push(`${prefix}line ${i + 1}:\n  official ${la[i]}\n  ours     ${lb[i]}`)
      if (out.length >= 6) break
    }
  }
  return out
}

const tag = (process.env.META_TAG || Date.now().toString(36)).slice(0, 12)
const [stepsA, stepsB] = [await run(pagA, tag), await run(pagB, tag)]
if (stepsA.length !== stepsB.length) {
  console.error(`step count mismatch: official ${stepsA.length}, ours ${stepsB.length}`)
  process.exit(2)
}
const tally = {}
let eq = 0, shown = 0
for (let i = 0; i < stepsA.length; i++) {
  const a = stepsA[i], b = stepsB[i]
  if (a.opts && a.opts.ownOnly) continue
  const t = tally[a.family] ??= [0, 0]
  t[1]++
  const own = a.opts.oursStatus || a.opts.oursOk !== undefined
  const na = own ? null : normalizeStep(a, tag)
  const nb = own ? null : normalizeStep(b, tag)
  const has = (step, n) => Array.isArray(step.parsed) && step.parsed.some(x => x.index_definition.includes(` ${n} `))
  // A 400 for an expression must be our refusal, not an error PostgreSQL happened to raise.
  const equal = a.opts.oursOk !== undefined ? b.opts.oursOk
    : a.opts.oursStatus ? b.status === a.opts.oursStatus && (b.status !== 400 || b.text.includes('Invalid expression'))
    : a.opts.oursOnlyHas
    ? a.opts.oursOnlyHas.every(n => !has(a, n) && has(b, n))
    : JSON.stringify(na) === JSON.stringify(nb)
  if (equal) { t[0]++; eq++ }
  else if (shown < show) {
    shown++
    console.log(`\n[${i + 1}] ${a.family}: ${a.label} (${a.method} ${a.path})`)
    console.log(`  official status ${a.status} ct ${a.ct}`)
    console.log(`  ours     status ${b.status} ct ${b.ct}`)
    for (const l of diffLines(na, nb, '  ')) console.log(l)
    if (shown >= show) console.log('  (further differences hidden)')
  }
}
let total = 0
for (const [k, [e, n]] of Object.entries(tally).sort()) {
  console.log(`${k.padEnd(20)} ${e}/${n}`)
  total += n
}
console.log(`total ${eq}/${total} comparisons (${stepsA.length} requests, tag ${tag})`)
if (total < min) { console.error(`below required ${min} comparisons`); process.exit(1) }
process.exit(eq < total ? 1 : 0)
