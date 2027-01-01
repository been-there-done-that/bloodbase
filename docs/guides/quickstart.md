# Quick start

From an empty folder to a small app with login, in a few minutes. You need Docker on an x86-64 or ARM machine.

## 1. Start it

```sh
mkdir my-backend && cd my-backend
curl -fsSLO https://raw.githubusercontent.com/been-there-done-that/bloodbase/main/deploy/compose.yml
docker run --rm ghcr.io/been-there-done-that/bloodbase init > .env
docker compose up -d
```

The second line gets the description of the two containers, Bloodbase and PostgreSQL. The third writes `.env` with new passwords and keys. Keep that file secret, and keep it: without it the database cannot be opened.

The first start takes some seconds, because the database is prepared. Then this prints `ok`:

```sh
curl http://localhost:8000/health
```

## 2. Open the dashboard

Go to `http://localhost:8000`. The name is `owner`; the password is in `.env`:

```sh
grep DASHBOARD_PASSWORD .env
```

## 3. Make a table

In the dashboard, open **SQL Editor**, paste this and run it:

```sql
create table public.notes (
  id bigint generated always as identity primary key,
  owner uuid not null default auth.uid() references auth.users (id),
  body text not null
);

alter table public.notes enable row level security;

create policy "people see and change their own notes"
  on public.notes for all to authenticated
  using (auth.uid() = owner)
  with check (auth.uid() = owner);
```

The policy is what protects the data. The key in your app is public, so PostgreSQL itself decides which rows each person gets.

## 4. Use it in an app

Any Supabase client library works. With JavaScript:

```sh
npm install @supabase/supabase-js
```

Put the value of `SUPABASE_PUBLISHABLE_KEY` from `.env` into this file, `notes.mjs`:

```js
import { createClient } from '@supabase/supabase-js'

const supabase = createClient('http://localhost:8000', 'sb_publishable_...')

const { error } = await supabase.auth.signUp({
  email: 'ann@example.com',
  password: 'correct horse 1',
})
if (error) throw error

await supabase.from('notes').insert({ body: 'my first note' })

const { data } = await supabase.from('notes').select('id, body')
console.log(data)
```

Run it with `node notes.mjs`. It prints the note. Another user would get an empty list.

::: tip
Without a mail server, new users need no confirmation. Set `SMTP_HOST` and the other mail settings before real people sign up.
:::

## Good to know

- `docker compose down` stops everything and keeps the data. `docker compose down -v` also deletes it.
- Another port: add `BLOODBASE_PUBLISH=127.0.0.1:8210` to `.env` and change `SUPABASE_PUBLIC_URL` to match.
- Updates: `docker compose pull && docker compose up -d`. Back up the database first.
- The secret key in `.env` ignores all policies. It belongs on servers only, never in an app.

## More

- [Every setting](/settings) and [the command line](/cli)
- [Bring an existing Supabase project](/moving-from-supabase)
- Supabase's documentation applies to your app code: [JavaScript client](https://supabase.com/docs/reference/javascript/introduction), [row security](https://supabase.com/docs/guides/database/postgres/row-level-security). What differs is in the [comparison](/compat).
