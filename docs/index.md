---
layout: home
title: The Supabase APIs in one small program
titleTemplate: Bloodbase
hero:
  name: Bloodbase
  text: The Supabase APIs in one small program
  tagline: REST, login, files, live updates and a dashboard on your own PostgreSQL. Your app keeps using supabase-js.
  image: { light: /dashboard-light.png, dark: /dashboard-dark.png, alt: The table editor of the dashboard }
  actions:
    - { theme: brand, text: Get started, link: /guides/quickstart }
    - { theme: alt, text: What works, link: /compat }
    - { theme: alt, text: GitHub, link: 'https://github.com/been-there-done-that/bloodbase' }
---

## Smaller and faster

Measured beside the official self-hosted services on one laptop.

<Benchmarks />

Where PostgreSQL does most of the work, as in the last two rows, the two are close. Small uploads are as slow as the disk, because every file is safely written before the answer; with one client at a time the official service is faster. [How it was measured, all numbers and their spread](/benchmarks).

## Running in three commands

You need Docker. In an empty folder:

```sh
curl -fsSLO https://raw.githubusercontent.com/been-there-done-that/bloodbase/main/deploy/compose.yml
docker run --rm ghcr.io/been-there-done-that/bloodbase init > .env
docker compose up -d
```

Open `http://localhost:8000` and sign in with the name and password in `.env`. The [quick start](/guides/quickstart) goes on from here.

## What is in it

| Part | What you get |
|---|---|
| **REST API** | The query language of PostgREST: filters, joined tables, paging, functions, row security |
| **Login** | Password, mail links and codes, Google, GitHub and others, phone, second factor, passkeys |
| **Files** | Buckets, signed links, resumable uploads, the S3 protocol; kept in a folder or an S3 bucket |
| **Live updates** | Table changes, messages between clients, who is online |
| **Dashboard** | Tables, SQL editor, policies, users, files, logs |
| **More** | GraphQL with the `pg_graphql` extension, Edge Functions with Supabase's runtime beside it, an MCP server for AI tools |

## Before you use it

::: warning Pre-alpha
Bloodbase is young. Its cryptography libraries have not been audited by an independent party. Put HTTPS in front of it, keep backups, and do not trust it with data you cannot lose.
:::

Missing today: single sign-on with SAML, signing tokens with RS256, and what Supabase offers only as a hosted service, such as branches or managed backups. Every known difference is in the [comparison](/compat).

For what works, partly works or is missing in each area, see the [feature parity guide](/guides/feature-parity).
