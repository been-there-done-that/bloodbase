# Functions

Bloodbase can point `/functions/v1/<name>` at Supabase's optional Edge Runtime container, so you can run TypeScript functions near your database. For smaller jobs, a PostgreSQL function called through `rpc` needs no extra container at all.

## Add the runtime container

Bloodbase itself does not run JavaScript functions. In the folder from the [quick start](/guides/quickstart), fetch the second compose file and the runtime's entry file:

```sh [runtime.sh] skip needs Docker
R=https://raw.githubusercontent.com/been-there-done-that/bloodbase/main/deploy
curl -fsSLO $R/compose.functions.yml
mkdir -p functions/main functions/hello
curl -fsSL -o functions/main/index.ts $R/functions/main/index.ts
```

Each function is a folder with an `index.ts`. Save this as `functions/hello/index.ts`:

```ts [functions/hello/index.ts] skip TypeScript for the edge runtime
Deno.serve(async (req) => {
  const { name } = await req.json()
  return Response.json({ hello: name })
})
```

Then start everything. The image of the runtime is about 1 GB.

```sh [functions-up.sh] skip needs Docker
docker compose -f compose.yml -f compose.functions.yml --profile functions up -d
```

The compose file tells Bloodbase where the runtime is (`FUNCTIONS_URL`) and gives the runtime your `functions` folder read only.

Without `FUNCTIONS_URL`, `/functions/v1/...` answers 503 JSON. `FUNCTIONS_DIR` lets the dashboard list the folders; `FUNCTIONS_SECRET_NAMES` lists secret names to show on its Secrets page (never their values).

## Secrets

Function code runs in the runtime container, so secrets belong in that container's environment, not in Bloodbase's `.env` and never in a request. The compose file reads `.env.functions` if it is there, and passes `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_DB_URL` and the publishable and secret keys.

::: warning Every function sees all of them
`SUPABASE_DB_URL` holds the password of the PostgreSQL administrator, and the secret key passes every policy. Run only functions you trust, and remove from `compose.functions.yml` what yours do not need.
:::

```sh [secrets.sh] skip write your own .env.functions (mode 600)
STRIPE_SECRET_KEY=your-stripe-key
OTHER_SECRET=another-value
```

## Call a function

`FUNCTIONS_VERIFY_JWT=true` (the default) requires a user token or an anon/secret key; `FUNCTIONS_NO_VERIFY_JWT` names functions that skip the check, separated by commas: `FUNCTIONS_NO_VERIFY_JWT=webhook` for the folder `functions/webhook`. Call it with `supabase-js`:

```js [invoke.mjs] skip needs the edge-runtime container
import { createClient } from '@supabase/supabase-js'

const supabase = createClient('http://localhost:8000', 'sb_publishable_...')
const { data, error } = await supabase.functions.invoke('hello', { body: { name: 'Ann' } })
if (error) throw error
console.log(data)
```

Requests stream to the runtime as they arrive, with bounded memory; replies and server-sent events stream back. `FUNCTIONS_TIMEOUT_MS` (150000 by default) bounds the answer and the longest gap in a streaming answer, `FUNCTIONS_MAX_BODY` bounds the request body (10 MiB), and `FUNCTIONS_MAX_IN_FLIGHT` (256) answers 503 with `Retry-After: 1` above the limit. Plain `http://` runtimes also proxy WebSocket upgrades, with `FUNCTIONS_WS_IDLE_MS` as the idle limit.

## Database functions: the simpler alternative

If the job only needs PostgreSQL, write a SQL or PL/pgSQL function instead. No extra container, no secrets file, and the function runs as the caller's role with the same row security:

```sql [db_func.sql]
create function public.greet(name text) returns text
  language sql immutable
  as $$ select 'Hello, ' || name || '!' $$;
```

```js [db_func.mjs]
import { createClient } from '@supabase/supabase-js'

const supabase = createClient('http://localhost:8000', 'sb_publishable_...')
const { data, error } = await supabase.rpc('greet', { name: 'Ann' })
if (error) throw error
console.log(data)
```

Use a database function for validation, derived columns, atomic writes and anything that belongs in one transaction. Use an Edge Function when you need a third-party HTTP API, custom authentication, WebSockets or code outside PostgreSQL.

## Different from Supabase

- Edge Functions need the optional `supabase/edge-runtime` container and `FUNCTIONS_URL`; the Bloodbase binary only proxies to it.
- Upstream redirects are not followed. An unreachable runtime answers 502, a timeout 504, an overloaded one 503, and no `FUNCTIONS_URL` answers 503 JSON.
- The dashboard's `bb_session` cookie is not passed to functions, and client-supplied `X-Real-IP`, `CF-Connecting-IP` and `X-Forwarded-*` headers are stripped.
- Function logs and invocations are missing from the request log; open WebSockets in the metric count the functions manager only.
- Runtimes on `https://` stay on the buffered upload path and do not proxy WebSocket upgrades.

## More

- Supabase's docs: [Edge Functions overview](https://supabase.com/docs/guides/functions), [Quick start](https://supabase.com/docs/guides/functions/quickstart), [Secrets](https://supabase.com/docs/guides/functions/secrets), [Calling functions](https://supabase.com/docs/reference/javascript/functions-invoke), [Database functions](https://supabase.com/docs/guides/database/functions), [RPC](https://supabase.com/docs/reference/javascript/rpc).
- Our reference: [Settings](/settings), [Tables and data](/guides/tables-and-data), [Production](/guides/production), [Compatibility in detail](/compat).
