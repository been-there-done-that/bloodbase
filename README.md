# Bloodbase

Bloodbase is one program, written in Blood, that answers the Supabase APIs. It needs PostgreSQL. Stored files go to a local folder, or to an S3-compatible bucket when `STORAGE_BACKEND=s3`. Edge Functions need one optional extra process, Supabase's edge-runtime.

It is an independent project, not affiliated with or endorsed by Supabase.

The dashboard is at `/` on the same port as the API. Sign in with `DASHBOARD_USERNAME` and `DASHBOARD_PASSWORD`.

**Security:** the cryptography of the Blood libraries used here has not been audited by an independent party. Put HTTPS in front of Bloodbase; do not expose its plain HTTP port to the internet. This is pre-alpha software, not for production.

Measured beside the official services: one idle program with 10 MB of private memory instead of 562 MB in seven containers, and about 34,000 instead of 9,000 single-row reads a second on one laptop. Method, all numbers and the cases where it makes no difference: [`docs/benchmarks.md`](docs/benchmarks.md).

## Start in five minutes with Docker Compose

You need [Blood](https://github.com/anomalyco/blood) 0.0.28 and Docker. Build the program into `deploy/`, write the settings, start:

```sh
BLOOD_CPU=generic blood build -o deploy/bloodbase
cd deploy
sed -e "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 24)/" \
    -e "s/^JWT_SECRET=.*/JWT_SECRET=$(openssl rand -hex 32)/" \
    -e "s/^SUPABASE_PUBLISHABLE_KEY=.*/SUPABASE_PUBLISHABLE_KEY=sb_publishable_$(openssl rand -hex 12)/" \
    -e "s/^SUPABASE_SECRET_KEY=.*/SUPABASE_SECRET_KEY=sb_secret_$(openssl rand -hex 12)/" \
    -e "s/^DASHBOARD_USERNAME=.*/DASHBOARD_USERNAME=owner/" \
    -e "s/^DASHBOARD_PASSWORD=.*/DASHBOARD_PASSWORD=$(openssl rand -hex 24)/" \
    env.example > .env
docker compose up -d --build
curl http://127.0.0.1:8000/health
```

The last command prints `ok`. Open `http://127.0.0.1:8000/` and sign in with the name and password in `deploy/.env`. To use another port, add `BLOODBASE_PUBLISH=127.0.0.1:8210` to `.env` and change `SUPABASE_PUBLIC_URL` to match.

The first start creates the database roles, schemas and login tables. `docker compose down` stops everything; `docker compose down -v` also deletes the data.

For image resizing, put two values of `openssl rand -hex 32` into `IMGPROXY_KEY` and `IMGPROXY_SALT` in `.env` and start with `docker compose --profile images up -d`. For Edge Functions, see the comments in `deploy/compose.functions.yml`.

## Start without Docker Compose

Any PostgreSQL 17 with `wal_level=logical` will do. Put the same settings in a file `.env`, add `POSTGRES_HOST`, `POSTGRES_PORT` and `BLOODBASE_PORT`, and run the program in that folder:

```sh
blood build -o bloodbase
./bloodbase
```

`deploy/env.example` lists the usual settings and `docs/settings.md` every one. The environment wins over the file.

## First table with a policy

In the dashboard's SQL Editor, create a table whose owner defaults to `auth.uid()` and one row-security policy:

```sql
create table public.notes(
  id bigint generated always as identity primary key,
  owner uuid not null default auth.uid() references auth.users(id),
  body text not null
);
alter table public.notes enable row level security;
create policy own on public.notes for all to authenticated
  using (auth.uid() = owner) with check (auth.uid() = owner);
```

If you also want live updates on that table:

```sql
alter publication supabase_realtime add table public.notes;
```

## First call with supabase-js

Sign up a user with the publishable key from `deploy/.env`, then insert and read a row:

```js
import { createClient } from '@supabase/supabase-js'
const supabase = createClient('http://127.0.0.1:8000', publishableKey, { auth: { persistSession: false } })

await supabase.auth.signUp({ email: 'ann@example.com', password: 'correct horse 1' })
const inserted = await supabase.from('notes').insert({ body: 'hello' }).select().single()
const selected = await supabase.from('notes').select()
```

The insert works because `owner` defaults to `auth.uid()` and the policy allows it; another user's session gets an empty list.

## What works and what does not

`docs/compat.md` has one comparison table per part (REST, Auth, Storage, Realtime, GraphQL, Edge Functions, MCP, dashboard) with the measured scores and every known difference. In short:

- Works: REST reads and writes with PostgREST query grammar, RLS, aggregates and RPC; auth with password, OTP, OAuth/OIDC, TOTP MFA and SMTP; storage buckets, objects, byte ranges, signed URLs, resumable uploads, image resizing and the S3 protocol; realtime broadcast, presence and `postgres_changes`; `/pg` admin API and type generators; `/graphql/v1` through `pg_graphql`; the Edge Functions proxy; `/mcp`; the dashboard.
- Does not work here: SAML; RS256 signing (RS256 keys verify only); EXPLAIN text that matches PostgREST's tree.
- On an existing Supabase database, `realtime.messages` and its partitions are owned by `supabase_realtime_admin`, so Bloodbase cannot add partitions and SQL/REST broadcasts stop after the last one until that role is granted or owns the partitions. See `docs/compat.md`.

`docs/scores.json` records the last measured scores from the work log, their dates and the command that produces each.

## Moving from Supabase

`bloodbase import` copies the database, users and files of an existing Supabase project. It only reads the source. It has been tested against the official containers, not yet with a project hosted by Supabase: try it with a copy first. Step by step: `docs/moving-from-supabase.md`; all commands: `docs/cli.md`.

## Tests

`blood test` runs the Blood unit tests beside the code. `node tests/settings_doc.mjs` checks that `docs/settings.md` and the code agree on every environment variable:

```sh
blood check
blood test --skip-tag db    # all of them after `sh tools/stack.sh up`
node tests/settings_doc.mjs
```

The HTTP comparison suites under `tests/` need the official dev containers (`sh tools/stack.sh`); their last scores are listed in `docs/scores.json`.

## How the program is built

Blood compiles the `.blood` files in this repository into one native binary. `main.blood` starts the reactor, worker pool, PostgreSQL pools, the file store, the realtime hub and all service routes. The build command used above is:

```sh
BLOOD_CPU=generic blood build -o deploy/bloodbase
```

`BLOOD_CPU=generic` avoids CPU-specific instructions so the binary runs on ordinary x86-64 hosts. `deploy/Dockerfile` copies that binary and an empty `data` folder into `gcr.io/distroless/base-debian12:nonroot`. Browser assets live in `studio/assets/` and are embedded into `studio/assets_blood.blood` by `node studio/embed.mjs` when the dashboard changes; see `docs/dashboard.md`.

## Contributing and licence

`CONTRIBUTING.md` explains branches and pull requests. Known gaps are in the issues; report security holes privately (`SECURITY.md`). Most of the code was written by AI models under human direction.

Apache License 2.0, see `LICENSE`. Work of others in this repository is listed in `NOTICE`.
