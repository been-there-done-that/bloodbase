# GraphQL

Bloodbase serves `/graphql/v1` using PostgreSQL's `pg_graphql` extension, so your tables become a GraphQL schema automatically. The server does not install the extension for you; one SQL statement turns it on, and row security still applies to every query.

## Turn it on

Connect as a database superuser (for example `supabase_admin` in the Supabase image) and run:

```sql [graphql.sql] admin
create extension if not exists pg_graphql;
grant usage on schema graphql to anon, authenticated, service_role;
```

Until that is done, `/graphql/v1` answers HTTP 200 with a GraphQL error that names the same SQL. `pg_graphql` must exist in the PostgreSQL image you use; Supabase's PostgreSQL 17 image includes it.

## Query and mutate

Send a GraphQL document with the API key and, for protected rows, the user's token. This reads `documents` from [Row security](/guides/row-security) as Ann:

```js [graphql.mjs]
import { createClient } from '@supabase/supabase-js'

const key = 'sb_publishable_...'
const supabase = createClient('http://localhost:8000', key)
await supabase.auth.signInWithPassword({ email: 'rls-ann@example.com', password: 'correct horse 1' })
const { data: { session } } = await supabase.auth.getSession()

const query = `{ documentsCollection(first: 10) { edges { node { id title } } } }`
const r = await fetch('http://localhost:8000/graphql/v1', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    apikey: key,
    authorization: `Bearer ${session.access_token}`,
  },
  body: JSON.stringify({ query }),
})
const json = await r.json()
if (json.errors) throw new Error(json.errors[0].message)
console.log('documents:', json.data.documentsCollection.edges.map(e => e.node.title))
```

POST takes `query`, `variables`, `operationName` and `extensions` as JSON (body limit 1 MiB). GET takes the query in URL parameters and runs in a read-only transaction. One `app.pool.tx` runs each request as the caller's PostgreSQL role with REST's `request.jwt.claims` settings, so policies decide which rows appear.

```js [graphql-get.mjs]
const r = await fetch('http://localhost:8000/graphql/v1?query=' +
  encodeURIComponent('{ announcementsCollection(first: 5) { edges { node { id text } } } }'), {
  headers: { apikey: 'sb_publishable_...' },
})
const json = await r.json()
if (json.errors) throw new Error(json.errors[0].message)
console.log('announcements:', json.data.announcementsCollection.edges.length)
```

Mutations use the `insertInto*`, `update*` and `deleteFrom*` fields that `pg_graphql` generates from your tables. Query fields for computed columns, views and relationships come from the same extension; see its documentation and GraphQL introspection for the exact names of every collection and mutation.

## Different from Supabase

- `pg_graphql` is not installed by Bloodbase's database setup; without it, `/graphql/v1` returns a GraphQL error naming the `CREATE EXTENSION` and `GRANT USAGE` SQL.
- Execution errors answer HTTP 200 as GraphQL JSON, malformed requests 400 and bodies over 1 MiB 413, as on Supabase.
- Row security is enforced by PostgreSQL through the caller's role, the same as REST; no known GraphQL differences once the extension is installed.
- The Blood libraries' cryptography is not independently audited; put HTTPS in front.
- Nothing else known for `pg_graphql`.

## More

- Supabase's docs: [GraphQL overview](https://supabase.com/docs/guides/graphql), [GraphQL API](https://supabase.com/docs/guides/graphql/api), [Security](https://supabase.com/docs/guides/graphql/security), [Computed fields](https://supabase.com/docs/guides/graphql/computed-fields), [Views](https://supabase.com/docs/guides/graphql/views), [pg_graphql extension](https://supabase.com/docs/guides/database/extensions/pg_graphql).
- Our reference: [REST API](/guides/rest-api), [Row security](/guides/row-security), [Compatibility in detail](/compat).
