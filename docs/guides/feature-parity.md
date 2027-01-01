# Feature parity

What Bloodbase does today, compared with Supabase, area by area.

- ✅ **works**: behaves as Supabase users expect.
- 🟡 **partly**: there, with a condition or a known difference. The note says which.
- ❌ **missing**: not there.

The measurements behind these rows are in [Compatibility in detail](/compat).

## Database

| Feature | Status | Notes |
|---|---|---|
| Full PostgreSQL 17, roles, schemas, functions, triggers, views | ✅ works | Your own PostgreSQL 17 with `wal_level=logical` |
| Row level security and policies | ✅ works | Caller's role and `request.jwt.claims` |
| Migrations from `supabase/migrations` | ✅ works | `bloodbase migrate` records history and checksums |
| Extensions (`pgvector`, `pg_cron`, `pg_graphql`, …) | 🟡 partly | Only those in the PostgreSQL image you choose; `pg_graphql` is not installed automatically |
| `EXPLAIN` text and query plans | 🟡 partly | 22 of 48 compared plan cases differ; `EXPLAIN ANALYZE` rolls back |
| SQLite support | ❌ missing | Open issue; PostgreSQL only |
| Database branching | ❌ missing | Hosted service |
| Managed backups and point-in-time recovery | ❌ missing | Your own `pg_dump` and file copies; see [Production](/guides/production) |
| Read replicas | ❌ missing | Hosted service |
| Supavisor dedicated pooler, PrivateLink, network restrictions, SSL enforcement | ❌ missing | Configure PostgreSQL and your own network |
| Database webhooks, declarative schemas and diff engines | ❌ missing | Supabase CLI / platform features |
| OrioleDB, Vault, Supabase Pipelines, Queues | ❌ missing | Not part of this program |

## REST

| Feature | Status | Notes |
|---|---|---|
| Auto-generated API for tables and views | ✅ works | 1391 of 1391 PostgREST v14.18 base cases |
| Filters, embeds, ordering, limits, offsets, paging | ✅ works | Includes joins across foreign keys |
| Writes, upsert, functions (`rpc`) | ✅ works | Row security and `Prefer` handling |
| Generated TypeScript types | ✅ works | `/pg/generators/typescript` and `bloodbase types` |
| Aggregates | ✅ works | Off as in Supabase until `PGRST_DB_AGGREGATES_ENABLED=true`; 46/46 |
| Custom schemas and the API description (OpenAPI) | ✅ works | 29/29 schema cases; the description has the same content |
| Most rows in one answer | ✅ works | `PGRST_DB_MAX_ROWS`; 1000 in the compose template, as on hosted Supabase |
| `EXPLAIN` plans and `ANALYZE` text | 🟡 partly | 26/48 plan cases; text cannot match across servers |
| Generated Python, C# or Swift types | ❌ missing | TypeScript generator only |

## Auth

| Feature | Status | Notes |
|---|---|---|
| Password sign-up, sign-in, sessions, refresh rotation | ✅ works | 118/123 GoTrue compare cases; 5 known differences |
| Admin user endpoints, identities, custom OAuth provider admin | ✅ works | Pagination headers and factors included |
| Anonymous users | ✅ works | `ENABLE_ANONYMOUS_USERS=true` |
| TOTP MFA | ✅ works | Database-backed code limit |
| Email confirmation, magic links, email OTP, recovery, invites | 🟡 partly | Needs `SMTP_HOST`; without it mail is off and no confirmation is required; 50 wrong codes a day |
| OAuth2 / OIDC providers (Google, GitHub, Azure, Keycloak, custom) | 🟡 partly | PKCE protects flows (`state` not cookie-bound); stricter custom-provider option validation; private provider addresses allowed |
| Phone login and SMS MFA | 🟡 partly | Twilio, Twilio Verify, MessageBird, Vonage, Textlocal or `send_sms` hook; tested against local stand-ins, **not real providers** |
| Passkeys and WebAuthn MFA | 🟡 partly | Off by default; user verification required; `aal2` needed to manage passkeys after MFA |
| Auth hooks | 🟡 partly | PostgreSQL functions and HTTP `send_sms`; no serverless hook runtime |
| JWT signing keys and asymmetric verification | 🟡 partly | HS256 and ES256 sign; **RS256 only verifies** |
| Rate limits | ✅ works | Supabase's documented defaults per address; they need `RATE_LIMIT_HEADER`, a header set by your proxy. Counted per server, or together with `BLOODBASE_SHARED_LIMITS=true` |
| SAML SSO | ❌ missing | Open issue |
| HIBP leaked-password check | ❌ missing | Open issue |
| Captcha protection, Web3 auth, OAuth 2.1 server, SCIM | ❌ missing | Not implemented |
| Editable email templates in the dashboard | ❌ missing | SMTP settings work; templates are not editable on a settings screen |

## Storage

| Feature | Status | Notes |
|---|---|---|
| Buckets (public and private), object CRUD, copy, move, list | ✅ works | 212/218 compare cases; 6 deliberate safe refusals |
| Policies on `storage.objects` | ✅ works | Owner, team and public patterns |
| Signed download and upload URLs | ✅ works | Signed upload tokens live 7200 s by default |
| Byte ranges, conditional headers, object version ids | ✅ works | Downloads of any size stream in pieces |
| S3 protocol endpoint | ✅ works | SigV4 and multipart; AWS SDK and CLI checked |
| Bytes in AWS S3 or Cloudflare R2 | ✅ works | `STORAGE_BACKEND=s3` |
| Resumable uploads (TUS), large uploads | ✅ works | Also from the dashboard, for files over 6 MB. Many small uploads at once are limited by the disk (open issue) |
| Image resizing | 🟡 partly | Needs a separate imgproxy server (`IMGPROXY_URL`) |
| Object lifecycles, CDN cache purge, CDN / Smart CDN | ❌ missing | Not implemented |
| Vector buckets, analytics buckets (Iceberg) | ❌ missing | Not implemented |

## Realtime

| Feature | Status | Notes |
|---|---|---|
| Broadcast and presence | ✅ works | Public and private channels |
| Private channels with RLS | ✅ works | Policies on `realtime.messages` |
| `postgres_changes` over WebSocket | 🟡 partly | PostgreSQL built-in `pgoutput` and RLS; a `kill -9` or WAL lag can lose undelivered changes |
| Broadcast from SQL and REST (`httpSend`) | 🟡 partly | Needs `bloodbase grant-realtime --yes` on an existing Supabase database |
| Several servers on one PostgreSQL | ✅ works | Messages sent while a server has lost the database are lost |
| Replay of missed messages, pgoutput protocol v2+ | ❌ missing | No replay; replication slots are temporary |
| Realtime usage quotas and reports | ❌ missing | Not implemented |

## Edge Functions

| Feature | Status | Notes |
|---|---|---|
| Calling `/functions/v1/<name>` | 🟡 partly | Needs the optional `supabase/edge-runtime` container and `FUNCTIONS_URL`; 503 without it |
| Secrets | 🟡 partly | Kept in the runtime container's `.env.functions`; names shown in the dashboard |
| Streaming replies, SSE, streamed request bodies | ✅ works | Bounded memory, cancellation when the client leaves |
| JWT verification and `FUNCTIONS_NO_VERIFY_JWT` | ✅ works | Anon and service keys pass by default |
| Limits (`FUNCTIONS_TIMEOUT_MS`, `FUNCTIONS_MAX_BODY`, `FUNCTIONS_MAX_IN_FLIGHT`) | 🟡 partly | Upstream redirects not followed; 502/503/504 on failure |
| WebSocket proxying | 🟡 partly | Plain `http://` runtimes only; `https://` runtimes do not proxy upgrades |
| Function logs | 🟡 partly | Every call is in the request log; what a function prints is in the log of its container |
| Regional invocations, scheduled functions, persistent storage, Supabase Middleware | ❌ missing | Hosted or runtime features |

## GraphQL

| Feature | Status | Notes |
|---|---|---|
| `/graphql/v1` with `pg_graphql` | 🟡 partly | 23/23 checked cases once the extension is installed; setup does not install it |
| Row security through the caller's role | ✅ works | Same `request.jwt.claims` settings as REST |
| Computed fields, views, generated mutations | 🟡 partly | Provided by the `pg_graphql` version in your PostgreSQL image |

## Dashboard

| Feature | Status | Notes |
|---|---|---|
| Tables, SQL Editor, Policies, Database, Users, Storage, Realtime, Logs, API, Settings, Advisors | 🟡 partly | Own design and code; settings sign-in options are read only; some page tools are missing |
| "Test as" policy check | ✅ works | Read-only, rolled back |
| `EXPLAIN ANALYZE` in SQL Editor | 🟡 partly | Always rolls back |
| Log search and `/metrics` | 🟡 partly | Log search covers the newest 20,000 entries without `before`; client address unknown without `RATE_LIMIT_HEADER` |
| `/_kit` UI component gallery | ✅ works | Our own component kit |
| Format SQL, paste rows from a spreadsheet, CHECK and enum editors | ✅ works | |
| Minimap in the SQL editor | ❌ missing | |
| Visual Schema Designer, user impersonation, AI assistant | ❌ missing | Not implemented |

## Platform

| Feature | Status | Notes |
|---|---|---|
| One small program serving every API and the dashboard | ✅ works | ~10 MB idle without PostgreSQL |
| `init`, `check`, `keys`, `migrate`, `seed`, `types`, `import` CLI | 🟡 partly | `import` has not yet been tried against a project hosted by Supabase |
| Health checks (`/health`, `/health/ready`) and Prometheus `/metrics` | ✅ works | `/metrics` needs the service key or a dashboard session |
| HTTPS and a domain | 🟡 partly | Put Caddy or nginx in front; no built-in TLS or hosted custom domains |
| Running several servers on one database | ✅ works | Login limits count together with `BLOODBASE_SHARED_LIMITS=true`; limits on open uploads are per server |
| Hosted backups, branching, read replicas, log drains, custom domains | ❌ missing | Hosted services |
| Management API, Terraform provider, personal access tokens, audit logs | ❌ missing | Hosted services |
| SOC 2, ISO 27001, HIPAA compliance | ❌ missing | Independent project, not certified |
| Audited cryptography and 1.0 back-compatibility | 🟡 partly | Pre-alpha; Blood cryptography and TLS are **not audited**; no back-compat before 1.0 |

## Different from Supabase

Read the status column strictly: anything `partly` needs the condition in the Notes column, and anything `missing` has no equivalent here. The measured comparison scores and the exact request-level differences are in [Compatibility in detail](/compat); the open issues named above are tracked in the repository.

## More

- Supabase's docs: [Supabase features](https://supabase.com/docs/guides/getting-started/features), [Architecture](https://supabase.com/docs/guides/getting-started/architecture), [Self-hosting](https://supabase.com/docs/guides/local-development).
- Our reference: [Compatibility in detail](/compat), [Settings](/settings), [Production](/guides/production), [Benchmarks](/benchmarks), [Feature parity in the README](https://github.com/been-there-done-that/bloodbase#what-works).
