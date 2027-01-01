# App with JavaScript

Use `supabase-js` against Bloodbase the same way as against Supabase: your app code does not change. This page shows where the keys go in a plain script, React and Next.js, and how a server keeps a user's session.

## Plain JavaScript

The publishable key belongs in client code. Put the address and the value of `SUPABASE_PUBLISHABLE_KEY` from `.env` in `app.mjs`. This signs in the user made in [Quick start](/guides/quickstart) and reads their notes:

```js [app.mjs]
import { createClient } from '@supabase/supabase-js'

const supabase = createClient('http://localhost:8000', 'sb_publishable_...')

const { error } = await supabase.auth.signInWithPassword({
  email: 'ann@example.com',
  password: 'correct horse 1',
})
if (error) throw error

const { data: notes } = await supabase.from('notes').select('id, body')
console.log(notes)
```

`createClient` returns a client that sends the user's token with every query. Row security runs on the database, so the same code only ever sees rows that policy allows.

## React (browser only)

Vite and similar tools expose variables that start with `VITE_` to the browser. Put these in `.env.local`:

```sh [react-env.sh] skip local project settings
VITE_SUPABASE_URL=http://localhost:8000
VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
```

```jsx [App.jsx] skip part of a React app
import { useEffect, useState } from 'react'
import { createClient } from '@supabase/supabase-js'

const supabase = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY)

export default function App() {
  const [notes, setNotes] = useState([])
  useEffect(() => {
    supabase.from('notes').select('id, body').then(({ data }) => setNotes(data ?? []))
  }, [])
  return <ul>{notes.map(n => <li key={n.id}>{n.body}</li>)}</ul>
}
```

Never put `SUPABASE_SECRET_KEY` in a React bundle. It ignores row security and would expose every row of your database to anyone who opens the page.

## Next.js (sessions on the server)

In a server component or route handler, the publishable key is still safe, but the session must come from the request's cookies so each visitor acts as themselves. With `@supabase/ssr`:

```ts [server.ts] skip part of a Next.js app
import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'

export async function getSupabase() {
  const store = await cookies()
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll: () => store.getAll(),
        setAll: (list) => {
          // A server component may not set cookies; the middleware does it there.
          try { list.forEach((c) => store.set(c.name, c.value, c.options)) } catch {}
        },
      },
    },
  )
}
```

On the server, ask who the user is with `supabase.auth.getUser()`: it has the token checked. `getSession()` only reads the cookie, which a visitor can forge. Refresh the session in middleware on each navigation. Use `SUPABASE_SECRET_KEY` only in a server job that deliberately needs to bypass policies, such as a nightly cleanup.

::: tip Ports and addresses
Examples here use `http://localhost:8000`. In a browser on another machine, set `SUPABASE_PUBLIC_URL` to the real address and put the same address in your app's environment.
:::

## Different from Supabase

- New keys are opaque `sb_publishable_…` and `sb_secret_…` strings; legacy `ANON_KEY` and `SERVICE_ROLE_KEY` HS256 JWTs work too.
- Without `SMTP_HOST`, new accounts do not confirm their mail address. Set mail up before real sign-ups.
- OAuth flows do not bind `state` to a browser cookie; PKCE is the protection.
- Signing tokens with RS256 is not supported (RS256 keys only verify); SAML AuthnRequests are unsigned and encrypted assertions are refused.
- With the `.env` from `bloodbase init`, one REST request returns at most 1000 rows, as on hosted Supabase (`PGRST_DB_MAX_ROWS`). Use `.range()` to read more.

## More

- Supabase's docs: [JavaScript client](https://supabase.com/docs/reference/javascript/introduction), [React quick start](https://supabase.com/docs/guides/getting-started/quickstarts/reactjs), [Next.js quick start](https://supabase.com/docs/guides/getting-started/quickstarts/nextjs), [Server-side auth](https://supabase.com/docs/guides/auth/server-side), [API keys](https://supabase.com/docs/guides/getting-started/api-keys).
- Our reference: [Quick start](/guides/quickstart), [Auth](/guides/auth), [Row security](/guides/row-security), [Production](/guides/production), [Settings](/settings).
