// Modifier method pages: each modifier once and each documented example.
const db = { reset: 'db' }
const CH = 'zz_jsref_characters'
function method(m, fn) { return { method: m, kind: 'method', name: `${m} method`, ...db, run: fn } }
function ex(m, name, fn) { return { method: m, kind: 'example', name, ...db, run: fn } }

export const checks = [
  method('abortSignal', async ({ mk }) =>
    mk().from(CH).select('name').abortSignal(AbortSignal.timeout(2000))),
  method('csv', async ({ mk }) =>
    mk().from(CH).select('id, name').csv()),
  method('explain', async ({ mk }) =>
    mk().from(CH).select().explain()),
  method('geojson', async ({ mk }) =>
    mk().from('zz_jsref_places').select('id, name, geom').geojson()),
  method('limit', async ({ mk }) =>
    mk().from(CH).select('name').limit(2)),
  method('maxAffected', async ({ mk }) =>
    mk().from('zz_jsref_instruments').update({ name: 'changed' }).eq('id', 1).maxAffected(1)),
  method('maybeSingle', async ({ mk }) =>
    mk().from(CH).select().eq('name', 'Leia').maybeSingle()),
  method('order', async ({ mk }) =>
    mk().from(CH).select('id, name').order('id', { ascending: true })),
  method('overrideTypes', async ({ mk }) =>
    mk().from(CH).select('id, name').limit(1).overrideTypes()),
  method('range', async ({ mk }) =>
    mk().from(CH).select('id, name').order('id').range(1, 2)),
  method('retry', async ({ mk }) =>
    mk().from(CH).select('name').limit(1).retry(false)),
  method('returns', async ({ mk }) =>
    mk().from(CH).select('name').limit(1).returns()),
  method('rollback', async ({ mk }) =>
    mk().from('zz_jsref_instruments').update({ name: 'dry' }).eq('id', 1).select().rollback()),
  method('select', async ({ mk }) =>
    mk().from('zz_jsref_users').upsert({ id: 101, username: 'jsref_method' }).select()),
  method('setHeader', async ({ mk }) =>
    mk().from(CH).select('id, name').limit(1).setHeader('x-zz-jsref', 'one')),
  method('single', async ({ mk }) =>
    mk().from(CH).select('name').eq('name', 'Leia').single()),
  method('stripNulls', async ({ mk }) =>
    mk().from('zz_jsref_countries').select().stripNulls()),
  method('throwOnError', async ({ mk }) =>
    mk().from('zz_jsref_no_such_table').select().throwOnError()),

  ex('abortSignal', 'Aborting requests in-flight', async ({ mk }) => {
    const ac = new AbortController()
    ac.abort()
    return mk().from(CH).select().abortSignal(ac.signal)
  }),
  ex('abortSignal', 'Set a timeout', async ({ mk }) =>
    mk().from(CH).select().abortSignal(AbortSignal.timeout(1000))),
  ex('csv', 'Return data as CSV', async ({ mk }) =>
    mk().from(CH).select().csv()),
  ex('explain', 'Get the execution plan', async ({ mk }) =>
    mk().from(CH).select().explain()),
  ex('explain', 'Get the execution plan with analyze and verbose', async ({ mk }) =>
    mk().from(CH).select().explain({ analyze: true, verbose: true })),
  ex('limit', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select('name').limit(1)),
  ex('limit', 'On a referenced table', async ({ mk }) =>
    mk().from('zz_jsref_sections').select('name, zz_jsref_instruments(name)')
      .limit(1, { referencedTable: 'zz_jsref_instruments' })),
  ex('maybeSingle', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select().eq('name', 'Katniss').maybeSingle()),
  ex('order', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select('id, name').order('id', { ascending: false })),
  ex('order', 'On a referenced table', async ({ mk }) =>
    mk().from('zz_jsref_sections').select('name, zz_jsref_instruments(name)')
      .order('name', { referencedTable: 'zz_jsref_instruments', ascending: false })),
  ex('order', 'Order parent table by a referenced table', async ({ mk }) =>
    mk().from('zz_jsref_instruments').select('name, section:zz_jsref_sections(name)')
      .order('section(name)', { ascending: true })),
  ex('overrideTypes', 'Example 1', async ({ mk }) => {
    const s = mk()
    const a = await s.from('zz_jsref_users').select().limit(1).overrideTypes()
    const b = await s.from('zz_jsref_users').select().limit(1).overrideTypes()
    return { a, b }
  }),
  ex('overrideTypes', 'Complete Override type of successful response', async ({ mk }) =>
    mk().from('zz_jsref_countries').select().limit(1).overrideTypes()),
  ex('overrideTypes', 'Complete Override type of object response', async ({ mk }) =>
    mk().from('zz_jsref_countries').select().eq('id', 1).maybeSingle().overrideTypes()),
  ex('overrideTypes', 'Partial Override type of successful response', async ({ mk }) =>
    mk().from('zz_jsref_countries').select().limit(1).overrideTypes()),
  ex('overrideTypes', 'Partial Override type of object response', async ({ mk }) =>
    mk().from('zz_jsref_countries').select().eq('id', 1).maybeSingle().overrideTypes()),
  ex('overrideTypes', 'Merge vs replace existing types', async ({ mk }) => {
    const s = mk()
    const a = await s.from('zz_jsref_users').select().limit(1).overrideTypes()
    const b = await s.from('zz_jsref_users').select().limit(1).overrideTypes()
    return { a, b }
  }),
  ex('range', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select('name').order('id').range(0, 1)),
  ex('retry', 'Example 1', async ({ mk }) =>
    mk().from('zz_jsref_users').select().limit(1).retry(false)),
  ex('rollback', 'Validate an insert without persisting', async ({ mk }) =>
    mk().from('zz_jsref_countries').insert({ name: 'France' }).select().rollback()),
  ex('select', 'With `upsert()`', async ({ mk }) =>
    mk().from(CH).upsert({ id: 1, name: 'Han Solo' }).select()),
  ex('single', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select('name').limit(1).single()),
  ex('stripNulls', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select().stripNulls()),
]
