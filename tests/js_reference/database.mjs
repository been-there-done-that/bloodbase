// Database reference checks: queries, mutations, rpc, schema, OpenAPI.
const db = { reset: 'db' }
const C = 'zz_jsref_characters'

function method(m, fn) { return { method: m, kind: 'method', name: `${m} method`, ...db, run: fn } }
function ex(m, name, fn) { return { method: m, kind: 'example', name, ...db, run: fn } }

export const checks = [
  method('delete', async ({ mk }) => mk().from('zz_jsref_countries').delete().eq('id', 999)),
  method('from', async ({ mk }) => mk().from(C).select('id, name').limit(1)),
  method('getOpenApiSpec', async ({ mk }) => mk().getOpenApiSpec()),
  method('insert', async ({ mk }) => mk().from('zz_jsref_countries').insert({ id: 101, name: 'Method' }).select()),
  method('rpc', async ({ mk }) => mk().rpc('zz_jsref_hello_world')),
  method('schema', async ({ mk }) => mk().schema('test').from(C).select('id, name').limit(1)),
  method('select', async ({ mk }) => mk().from(C).select('id, name').limit(2)),
  method('update', async ({ mk }) => mk().from('zz_jsref_instruments').update({ name: 'changed' }).eq('id', 1).select()),
  method('upsert', async ({ mk }) => mk().from('zz_jsref_instruments').upsert({ id: 101, name: 'upserted' }).select()),

  ex('delete', 'Delete a single record', async ({ mk }) =>
    mk().from('zz_jsref_countries').delete().eq('id', 1)),
  ex('delete', 'Handling errors', async ({ mk }) =>
    mk().from('zz_jsref_countries').delete().eq('id', 1)),
  ex('delete', 'Delete a record and return it', async ({ mk }) =>
    mk().from('zz_jsref_countries').delete().eq('id', 1).select()),
  ex('delete', 'Delete multiple records', async ({ mk }) =>
    mk().from('zz_jsref_countries').delete().in('id', [1, 2, 3])),

  ex('getOpenApiSpec', 'Example 1', async ({ mk }) => mk().getOpenApiSpec()),
  ex('getOpenApiSpec', 'Describe a schema other than the client default', async ({ mk }) =>
    mk().schema('billing').getOpenApiSpec()),

  ex('insert', 'Create a record', async ({ mk }) =>
    mk().from('zz_jsref_countries').insert({ id: 1, name: 'Mordor' })),
  ex('insert', 'Handling errors', async ({ mk }) =>
    mk().from('zz_jsref_countries').insert({ id: 1, name: 'Mordor' })),
  ex('insert', 'Create a record and return it', async ({ mk }) =>
    mk().from('zz_jsref_countries').insert({ id: 1, name: 'Mordor' }).select()),
  ex('insert', 'Bulk create', async ({ mk }) =>
    mk().from('zz_jsref_countries').insert([{ id: 1, name: 'Mordor' }, { id: 1, name: 'The Shire' }])),

  ex('rpc', 'Example 1', async ({ mk }) =>
    mk().schema('test').rpc('zz_jsref_hello_world').overrideTypes()),
  ex('rpc', 'Call a Postgres function without arguments', async ({ mk }) =>
    mk().rpc('zz_jsref_hello_world')),
  ex('rpc', 'Call a Postgres function with arguments', async ({ mk }) =>
    mk().rpc('zz_jsref_echo', { say: '👋' })),
  ex('rpc', 'Bulk processing', async ({ mk }) =>
    mk().rpc('zz_jsref_add_one_each', { arr: [1, 2, 3] })),
  ex('rpc', 'Call a Postgres function with filters', async ({ mk }) =>
    mk().rpc('zz_jsref_list_stored_countries').eq('id', 1).single()),
  ex('rpc', 'Call a read-only Postgres function', async ({ mk }) =>
    mk().rpc('zz_jsref_hello_world', undefined, { get: true })),

  ex('select', 'Getting your data', async ({ mk }) =>
    mk().from(C).select()),
  ex('select', 'Handling errors', async ({ mk }) =>
    mk().from(C).select()),
  ex('select', 'Selecting specific columns', async ({ mk }) =>
    mk().from(C).select('name')),
  ex('select', 'Query referenced tables', async ({ mk }) =>
    mk().from('zz_jsref_sections').select('name, zz_jsref_instruments(name)')),
  ex('select', 'Query referenced tables with spaces in their names', async ({ mk }) =>
    mk().from('zz_jsref_orchestral sections').select('name, "zz_jsref_musical instruments"(name)')),
  ex('select', 'Query referenced tables through a join table', async ({ mk }) =>
    mk().from('zz_jsref_users').select('name, zz_jsref_teams(name)')),
  ex('select', 'Query the same referenced table multiple times', async ({ mk }) => {
    const s = mk()
    const a = await s.from('zz_jsref_messages').select('content, from:sender_id(name), to:receiver_id(name)')
    const b = await s.from('zz_jsref_messages').select('content, from:zz_jsref_users!zz_jsref_messages_sender_id_fkey(name), to:zz_jsref_users!zz_jsref_messages_receiver_id_fkey(name)')
    return { a, b }
  }),
  ex('select', 'Filtering through referenced tables', async ({ mk }) =>
    mk().from('zz_jsref_instruments').select('name, zz_jsref_sections(*)').eq('zz_jsref_sections.name', 'percussion')),
  ex('select', 'Querying referenced table with count', async ({ mk }) =>
    mk().from('zz_jsref_sections').select('*, zz_jsref_instruments(count)')),
  ex('select', 'Querying with count option', async ({ mk }) =>
    mk().from(C).select('*', { count: 'exact', head: true })),
  ex('select', 'Querying JSON data', async ({ mk }) =>
    mk().from('zz_jsref_users').select('id, name, address->city')),
  ex('select', 'Querying referenced table with inner join', async ({ mk }) =>
    mk().from('zz_jsref_instruments').select('name, zz_jsref_sections!inner(name)')
      .eq('zz_jsref_sections.name', 'woodwinds').limit(1)),
  ex('select', 'Switching schemas per query', async ({ mk }) =>
    mk().schema('myschema').from('mytable').select()),

  ex('update', 'Updating your data', async ({ mk }) =>
    mk().from('zz_jsref_instruments').update({ name: 'piano' }).eq('id', 1)),
  ex('update', 'Handling errors', async ({ mk }) =>
    mk().from('zz_jsref_instruments').update({ name: 'piano' }).eq('id', 1)),
  ex('update', 'Update a record and return it', async ({ mk }) =>
    mk().from('zz_jsref_instruments').update({ name: 'piano' }).eq('id', 1).select()),
  ex('update', 'Updating JSON data', async ({ mk }) =>
    mk().from('zz_jsref_users').update({ address: { street: 'Melrose Place', postcode: 90210 } })
      .eq('address->postcode', 90210).select()),

  ex('upsert', 'Upsert a single row using a unique key', async ({ mk }) =>
    mk().from('zz_jsref_users').upsert({ username: 'supabot' }, { onConflict: 'username' })),
  ex('upsert', 'Upsert with conflict resolution and exact row counting', async ({ mk }) =>
    mk().from('zz_jsref_users').upsert({ id: 3, message: 'foo', username: 'supabot' },
      { onConflict: 'username', count: 'exact' })),
  ex('upsert', 'Upsert your data', async ({ mk }) =>
    mk().from('zz_jsref_instruments').upsert({ id: 1, name: 'piano' }).select()),
  ex('upsert', 'Handling errors', async ({ mk }) =>
    mk().from('zz_jsref_instruments').upsert({ id: 1, name: 'piano' }).select()),
  ex('upsert', 'Bulk Upsert your data', async ({ mk }) =>
    mk().from('zz_jsref_instruments').upsert([{ id: 1, name: 'piano' }, { id: 2, name: 'harp' }]).select()),
  ex('upsert', 'Upserting into tables with constraints', async ({ mk }) =>
    mk().from('zz_jsref_users').upsert({ id: 42, handle: 'saoirse', display_name: 'Saoirse' }).select()),
]
