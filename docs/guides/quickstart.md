# Quick start

This gets one backend and one small app running on your computer. You need Docker on an x86-64 or ARM machine; the whole thing takes a few minutes.

## 1. Start the two containers

```sh [compose.sh] skip needs Docker
mkdir my-backend && cd my-backend
curl -fsSLO https://raw.githubusercontent.com/been-there-done-that/bloodbase/main/deploy/compose.yml
docker run --rm ghcr.io/been-there-done-that/bloodbase init > .env
docker compose up -d
```

`init` writes `.env`: database password, signing secret, API keys and the dashboard password. Keep that file secret and keep a copy; the database and the tokens depend on it. The first start prepares PostgreSQL, so wait a few seconds before checking the health address:

```sh [health.sh]
curl http://localhost:8000/health
```

It answers `ok`.

## 2. Sign in to the dashboard

Open `http://localhost:8000` in a browser. The user name is `owner`; read the password from `.env`:

```sh [password.sh] skip local .env from step 1
grep DASHBOARD_PASSWORD .env
```

## 3. Make a table and a policy

In the dashboard, open **SQL Editor**, paste this and run it:

```sql [notes.sql]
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

Row level security is what keeps one person's notes away from another. The key in an app is public, so PostgreSQL decides which rows each signed-in user may see.

## 4. Call it from JavaScript

Install the official client:

```sh [install.sh] skip installs a package into your app
npm install @supabase/supabase-js
```

Put the value of `SUPABASE_PUBLISHABLE_KEY` from `.env` in `notes.mjs`:

```js [notes.mjs]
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

Run `node notes.mjs`. It prints the note you just wrote. A second user with their own account gets an empty list.

::: tip Mail
Without `SMTP_HOST` mail is off, so new accounts sign in at once with no confirmation step. Set the [mail settings](/settings#auth-and-mail) before real people sign up.
:::

## Good to know

- `docker compose down` stops everything and keeps the data; `docker compose down -v` deletes it too.
- To use another port, add `BLOODBASE_PUBLISH=127.0.0.1:8210` to `.env` and change `SUPABASE_PUBLIC_URL` to match.
- Updates: back up the database, then `docker compose pull && docker compose up -d`.
- `SUPABASE_SECRET_KEY` bypasses all policies. Keep it on a server, never in a browser or phone app.

## Different from Supabase

- With no `SMTP_HOST` set, mail is off and sign-up needs no address confirmation. That is different from hosted Supabase, where new accounts confirm by mail.
- `PGRST_DB_MAX_ROWS` is `1000` here as on hosted Supabase; self-hosted PostgREST defaults to no limit.
- The dashboard has its own look and code, not Supabase Studio's. Its settings screen shows sign-in options read only.
- Query plans from `EXPLAIN` and the OpenAPI document at `GET /` have small differences; see [compatibility in detail](/compat).
- The Blood libraries' cryptography is not independently audited. Put HTTPS in front before exposing this to the internet.
- Nothing else known for the steps on this page.

## More

- Supabase's guides: [Quick start](https://supabase.com/docs/guides/getting-started/quickstarts/reactjs), [JavaScript client](https://supabase.com/docs/reference/javascript/introduction), [Row level security](https://supabase.com/docs/guides/database/postgres/row-level-security).
- Our reference: [Settings](/settings), [Command line](/cli), [Compatibility in detail](/compat), [Moving from Supabase](/moving-from-supabase), [Tables and data](/guides/tables-and-data).
