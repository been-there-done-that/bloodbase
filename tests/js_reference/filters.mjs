// Filter method pages: each method once and each documented example.
const db = { reset: 'db' }
const CH = 'zz_jsref_characters'
const CO = 'zz_jsref_countries'
function method(m, fn) { return { method: m, kind: 'method', name: `${m} method`, ...db, run: fn } }
function ex(m, name, fn) { return { method: m, kind: 'example', name, ...db, run: fn } }

export const checks = [
  method('containedBy', async ({ mk }) => mk().from('zz_jsref_classes').select('name').containedBy('days', ['monday', 'tuesday', 'wednesday', 'friday'])),
  method('contains', async ({ mk }) => mk().from('zz_jsref_issues').select().contains('tags', ['is:open', 'priority:low'])),
  method('eq', async ({ mk }) => mk().from(CH).select().eq('name', 'Leia')),
  method('filter', async ({ mk }) => mk().from(CH).select().filter('name', 'in', '("Leia","Han")')),
  method('gt', async ({ mk }) => mk().from(CH).select().gt('id', 2)),
  method('gte', async ({ mk }) => mk().from(CH).select().gte('id', 2)),
  method('ilike', async ({ mk }) => mk().from(CH).select().ilike('name', '%lu%')),
  method('ilikeAllOf', async ({ mk }) => mk().from(CH).select('name').ilikeAllOf('name', ['%a%', '%e%'])),
  method('ilikeAnyOf', async ({ mk }) => mk().from(CH).select('name').ilikeAnyOf('name', ['%lu%', '%yo%'])),
  method('in', async ({ mk }) => mk().from(CH).select().in('name', ['Leia', 'Han'])),
  method('is', async ({ mk }) => mk().from(CO).select().is('name', null)),
  method('like', async ({ mk }) => mk().from(CH).select().like('name', '%Lu%')),
  method('likeAllOf', async ({ mk }) => mk().from(CH).select('name').likeAllOf('name', ['%a%', '%e%'])),
  method('likeAnyOf', async ({ mk }) => mk().from(CH).select('name').likeAnyOf('name', ['%Lu%', '%Yo%'])),
  method('lt', async ({ mk }) => mk().from(CH).select().lt('id', 2)),
  method('lte', async ({ mk }) => mk().from(CH).select().lte('id', 2)),
  method('match', async ({ mk }) => mk().from(CH).select('name').match({ id: 2, name: 'Leia' })),
  method('neq', async ({ mk }) => mk().from(CH).select().neq('name', 'Leia')),
  method('not', async ({ mk }) => mk().from(CO).select().not('name', 'is', null)),
  method('or', async ({ mk }) => mk().from(CH).select('name').or('id.eq.2,name.eq.Han')),
  method('overlaps', async ({ mk }) => mk().from('zz_jsref_issues').select('title').overlaps('tags', ['is:closed', 'severity:high'])),
  method('rangeAdjacent', async ({ mk }) => mk().from('zz_jsref_reservations').select().rangeAdjacent('during', '[2000-01-01 12:00, 2000-01-01 13:00)')),
  method('rangeGt', async ({ mk }) => mk().from('zz_jsref_reservations').select().rangeGt('during', '[2000-01-02 08:00, 2000-01-02 09:00)')),
  method('rangeGte', async ({ mk }) => mk().from('zz_jsref_reservations').select().rangeGte('during', '[2000-01-02 08:30, 2000-01-02 09:30)')),
  method('rangeLt', async ({ mk }) => mk().from('zz_jsref_reservations').select().rangeLt('during', '[2000-01-01 15:00, 2000-01-01 16:00)')),
  method('rangeLte', async ({ mk }) => mk().from('zz_jsref_reservations').select().rangeLte('during', '[2000-01-01 14:00, 2000-01-01 16:00)')),
  method('textSearch', async ({ mk }) => mk().from('zz_jsref_texts').select('content').textSearch('content', `'eggs' & 'ham'`, { config: 'english' })),

  ex('containedBy', 'On array columns', async ({ mk }) =>
    mk().from('zz_jsref_classes').select('name').containedBy('days', ['monday', 'tuesday', 'wednesday', 'friday'])),
  ex('containedBy', 'On range columns', async ({ mk }) =>
    mk().from('zz_jsref_reservations').select().containedBy('during', '[2000-01-01 00:00, 2000-01-01 23:59)')),
  ex('containedBy', 'On `jsonb` columns', async ({ mk }) =>
    mk().from('zz_jsref_users').select('name').containedBy('address', {})),
  ex('contains', 'On array columns', async ({ mk }) =>
    mk().from('zz_jsref_issues').select().contains('tags', ['is:open', 'priority:low'])),
  ex('contains', 'On range columns', async ({ mk }) =>
    mk().from('zz_jsref_reservations').select().contains('during', '[2000-01-01 13:00, 2000-01-01 13:30)')),
  ex('contains', 'On `jsonb` columns', async ({ mk }) =>
    mk().from('zz_jsref_users').select('name').contains('address', { postcode: 90210 })),
  ex('eq', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select().eq('name', 'Leia')),
  ex('filter', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select().filter('name', 'in', '("Han","Yoda")')),
  ex('filter', 'On a referenced table', async ({ mk }) =>
    mk().from('zz_jsref_sections').select('name, zz_jsref_instruments!inner(name)')
      .filter('zz_jsref_instruments.name', 'eq', 'flute')),
  ex('gt', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select().gt('id', 2)),
  ex('gte', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select().gte('id', 2)),
  ex('ilike', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select().ilike('name', '%lu%')),
  ex('in', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select().in('name', ['Leia', 'Han'])),
  ex('is', 'Checking for nullness, true or false', async ({ mk }) =>
    mk().from(CO).select().is('name', null)),
  ex('like', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select().like('name', '%Lu%')),
  ex('lt', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select().lt('id', 2)),
  ex('lte', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select().lte('id', 2)),
  ex('match', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select('name').match({ id: 2, name: 'Leia' })),
  ex('neq', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select().neq('name', 'Leia')),
  ex('not', 'With `select()`', async ({ mk }) =>
    mk().from(CO).select().not('name', 'is', null)),
  ex('or', 'With `select()`', async ({ mk }) =>
    mk().from(CH).select('name').or('id.eq.2,name.eq.Han')),
  ex('or', 'Use `or` with `and`', async ({ mk }) =>
    mk().from(CH).select('name').or('id.gt.3,and(id.eq.1,name.eq.Luke)')),
  ex('or', 'Use `or` on referenced tables', async ({ mk }) =>
    mk().from('zz_jsref_sections').select('name, zz_jsref_instruments!inner(name)')
      .or('section_id.eq.1,name.eq.guzheng', { referencedTable: 'zz_jsref_instruments' })),
  ex('overlaps', 'On array columns', async ({ mk }) =>
    mk().from('zz_jsref_issues').select('title').overlaps('tags', ['is:closed', 'severity:high'])),
  ex('overlaps', 'On range columns', async ({ mk }) =>
    mk().from('zz_jsref_reservations').select().overlaps('during', '[2000-01-01 12:45, 2000-01-01 13:15)')),
  ex('rangeAdjacent', 'With `select()`', async ({ mk }) =>
    mk().from('zz_jsref_reservations').select().rangeAdjacent('during', '[2000-01-01 12:00, 2000-01-01 13:00)')),
  ex('rangeGt', 'With `select()`', async ({ mk }) =>
    mk().from('zz_jsref_reservations').select().rangeGt('during', '[2000-01-02 08:00, 2000-01-02 09:00)')),
  ex('rangeGte', 'With `select()`', async ({ mk }) =>
    mk().from('zz_jsref_reservations').select().rangeGte('during', '[2000-01-02 08:30, 2000-01-02 09:30)')),
  ex('rangeLt', 'With `select()`', async ({ mk }) =>
    mk().from('zz_jsref_reservations').select().rangeLt('during', '[2000-01-01 15:00, 2000-01-01 16:00)')),
  ex('rangeLte', 'With `select()`', async ({ mk }) =>
    mk().from('zz_jsref_reservations').select().rangeLte('during', '[2000-01-01 14:00, 2000-01-01 16:00)')),
  ex('textSearch', 'Text search', async ({ mk }) =>
    mk().from('zz_jsref_texts').select('content').textSearch('content', `'eggs' & 'ham'`, { config: 'english' })),
  ex('textSearch', 'Basic normalization', async ({ mk }) =>
    mk().from('zz_jsref_quotes').select('catchphrase').textSearch('catchphrase', `'fat' & 'cat'`, { type: 'plain', config: 'english' })),
  ex('textSearch', 'Full normalization', async ({ mk }) =>
    mk().from('zz_jsref_quotes').select('catchphrase').textSearch('catchphrase', `'fat' & 'cat'`, { type: 'phrase', config: 'english' })),
  ex('textSearch', 'Websearch', async ({ mk }) =>
    mk().from('zz_jsref_quotes').select('catchphrase').textSearch('catchphrase', `'fat or cat'`, { type: 'websearch', config: 'english' })),
]
