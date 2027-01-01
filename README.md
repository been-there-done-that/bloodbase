<div align="center">

<img src="docs/public/logo.svg" width="64" alt="">

# Bloodbase

**The Supabase APIs in one small program, on your own PostgreSQL.**

REST, login, files, live updates and a dashboard. Your app keeps using `supabase-js`.

[![check](https://github.com/been-there-done-that/bloodbase/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/been-there-done-that/bloodbase/actions/workflows/check.yml)
[![image](https://github.com/been-there-done-that/bloodbase/actions/workflows/image.yml/badge.svg?branch=main)](https://github.com/been-there-done-that/bloodbase/pkgs/container/bloodbase)
[![licence](https://img.shields.io/badge/licence-Apache%202.0-8c1c2b)](LICENSE)

[Website](https://been-there-done-that.github.io/bloodbase/) ·
[Quick start](https://been-there-done-that.github.io/bloodbase/guides/quickstart) ·
[Benchmarks](docs/benchmarks.md) ·
[Compatibility](docs/compat.md) ·
[Issues](https://github.com/been-there-done-that/bloodbase/issues)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/dashboard-dark.png">
  <img src="docs/public/dashboard-light.png" width="860" alt="The table editor of the dashboard">
</picture>

</div>

> [!WARNING]
> Pre-alpha. The cryptography libraries have not been audited by an independent party. Put HTTPS in front, keep backups, and do not use it for data you cannot lose.

## Quick start

You need Docker on x86-64 or ARM. In an empty folder:

```sh
curl -fsSLO https://raw.githubusercontent.com/been-there-done-that/bloodbase/main/deploy/compose.yml
docker run --rm ghcr.io/been-there-done-that/bloodbase init > .env
docker compose up -d
```

Open <http://localhost:8000> and sign in with `DASHBOARD_USERNAME` and `DASHBOARD_PASSWORD` from `.env`. Then use any Supabase client:

```js
import { createClient } from '@supabase/supabase-js'

const supabase = createClient('http://localhost:8000', process.env.SUPABASE_PUBLISHABLE_KEY)
await supabase.auth.signUp({ email: 'ann@example.com', password: 'correct horse 1' })
const { data } = await supabase.from('notes').select()
```

The [quick start](docs/guides/quickstart.md) makes the table `notes` and its policy. Already on Supabase? [`bloodbase import`](docs/moving-from-supabase.md) copies database, users and files; it only reads the source.

## Small and fast

| | Bloodbase | Official, self-hosted |
|---|---:|---:|
| Memory when idle, without PostgreSQL | **10 MB**, one program | 562 MB, seven containers |
| Slowest 1% of reads with 200 clients | **17.5 ms** | 143 ms |
| Table change to 20 clients, slowest 1% | **111 ms** | 514 ms |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/benchmarks-dark.svg">
  <img src="docs/public/benchmarks-light.svg" width="860" alt="Requests per second, Bloodbase and the official services">
</picture>

Measured on one laptop on 2027-01-01, where single rounds vary a lot. Where PostgreSQL does most of the work the two are close, and for small uploads one at a time the official service is faster. [Method, all numbers and their spread](docs/benchmarks.md).

## What works

✅ works · 🟡 partly or with something extra · ❌ missing

| | Feature | |
|---|---|---|
| **Database** | PostgreSQL 17 with row security, functions, triggers | ✅ |
| | Extensions such as `pgvector`, `pg_cron`, `pg_graphql` | 🟡 those of the PostgreSQL image you choose |
| **REST API** | Filters, joined tables, paging, upsert, functions, aggregates | ✅ |
| | Text of query plans (`EXPLAIN`) | 🟡 small differences |
| **Login** | Password, mail links and codes, anonymous users, sessions | ✅ |
| | Google, GitHub, Azure, Keycloak and others, OpenID Connect | ✅ |
| | Second factor with an app, passkeys | ✅ |
| | SMS codes | 🟡 built, not yet tried with the real providers |
| | Refusing passwords known from leaks | ✅ |
| | SAML single sign-on | 🟡 new, not yet tried with a real provider; no signed requests or encrypted answers |
| | Signing with RS256 | ❌ |
| **Files** | Buckets, policies, signed links, resumable uploads, S3 protocol, files in an S3 bucket | ✅ |
| | Image resizing | 🟡 needs the `imgproxy` container |
| **Live updates** | Table changes, broadcast, presence, private channels | ✅ |
| **Edge Functions** | Calls, secrets, streaming | 🟡 needs Supabase's runtime as a second container |
| **Scheduled jobs** | `cron.schedule` and the rest, from seconds to yearly | 🟡 new; no dashboard page yet |
| **Queues** | The `pgmq` functions in plain SQL, from SQL or the client library | 🟡 new; no dashboard page yet |
| **Database webhooks** | A call to an HTTP address when a row changes, from the dashboard or SQL | ✅ |
| **GraphQL** | The `pg_graphql` schema | 🟡 needs the extension |
| **Dashboard** | Tables, SQL editor, policies, users, files, logs, advisors | ✅ |
| **AI tools** | MCP server | ✅ |
| **Hosted service** | Branches, managed backups, read replicas, log drains | ❌ |

Every answer is compared with the official servers, for example all 1,391 REST cases and 366 of 366 comparable examples of the JavaScript reference. All scores and every known difference: [compatibility](docs/compat.md).

## Documentation

| | |
|---|---|
| [Quick start](docs/guides/quickstart.md) | From an empty folder to an app with login |
| [Settings](docs/settings.md) | Every environment variable |
| [Command line](docs/cli.md) | `init`, `check`, `migrate`, `types`, `import` and more |
| [Moving from Supabase](docs/moving-from-supabase.md) | Step by step; not yet tried with a project hosted by Supabase |
| [Supabase's documentation](https://supabase.com/docs) | Applies to your app code |
| [Feature parity](docs/guides/feature-parity.md) | Every feature: works, partly, missing |

## Build it yourself

Bloodbase is written in [Blood](https://github.com/anomalyco/blood) 0.0.28. `BLOOD_CPU=generic` keeps the program usable on other computers:

```sh
BLOOD_CPU=generic blood build -o bloodbase
blood check && blood test --skip-tag db
```

It needs PostgreSQL 17 with `wal_level=logical`; `deploy/env.example` lists the usual settings. To run your own build with Docker, see `deploy/compose.build.yml`.

## Contributing

Issues and pull requests are welcome: [`CONTRIBUTING.md`](CONTRIBUTING.md). Report security holes privately: [`SECURITY.md`](SECURITY.md). Most of the code was written by AI models under human direction.

Apache License 2.0, see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE). An independent project, not affiliated with or endorsed by Supabase.
