# Feature parity

What Bloodbase does today, compared with Supabase, area by area.

- ✅ **works**: behaves as Supabase users expect.
- 🟡 **partly**: there, with a condition or a known difference. The note says which.
- ❌ **missing**: not there.

The measurements behind these rows are in [Compatibility in detail](/compat).

## Database

| Feature | Status | Notes |
|---|---|---|
| Full PostgreSQL 17, roles, schemas, functions, triggers, views | ✅&nbsp;works | Your own PostgreSQL 17 with `wal_level=logical` |
| Row level security and policies | ✅&nbsp;works | Caller's role and `request.jwt.claims` |
| Migrations from `supabase/migrations` | ✅&nbsp;works | `bloodbase migrate` records history and checksums |
| Extensions (`pgvector`, `pg_cron`, `pg_graphql`, …) | 🟡&nbsp;partly | Only those in the PostgreSQL image you choose; `pg_graphql` is not installed automatically |
| Scheduled jobs (`cron.schedule`, `cron.unschedule`, `cron.alter_job`) | ✅&nbsp;works | Built in when `pg_cron` is not installed, and under Integrations > Cron for creating, editing, switching, runs and deleting jobs; only `postgres` or a superuser may manage jobs, in the current database only (`schedule_in_database` is refused); see [Scheduled jobs](/guides/scheduled-jobs) |
| `EXPLAIN` text and query plans | 🟡&nbsp;partly | 22 of 48 compared plan cases differ; `EXPLAIN ANALYZE` rolls back |
| SQLite support | ❌&nbsp;missing | Open issue; PostgreSQL only |
| Database branching | ❌&nbsp;missing | Hosted service |
| Managed backups and point-in-time recovery | ❌&nbsp;missing | Your own `pg_dump` and file copies; see [Production](/guides/production) |
| Read replicas | ❌&nbsp;missing | Hosted service |
| Supavisor dedicated pooler, PrivateLink, network restrictions, SSL enforcement | ❌&nbsp;missing | Configure PostgreSQL and your own network |
| Database webhooks | ✅&nbsp;works | Dashboard under Integrations > Database Webhooks; `supabase_functions.http_request()` triggers, POST and GET, queued after commit, at most 8 calls a server and 4 a receiver; existing Supabase `pg_net` triggers are left alone (their results stay in `net`) |
| Declarative schemas and diff engines | ❌&nbsp;missing | Supabase CLI / platform features |
| Queues (`pgmq` SQL API and `pgmq_public`) | ✅&nbsp;works | Plain-SQL `pgmq` installed when no extension or foreign `pgmq` schema exists; dashboard under Integrations > Queues for queues, messages, send, archive, delete, purge and drop; `BLOODBASE_QUEUES_API=true` exposes the six consumer functions to REST; `create_partitioned` is not supported |
| Vault (`supabase_vault`: `vault.secrets`, `vault.decrypted_secrets`, `vault.create_secret`, `vault.update_secret`) | ✅&nbsp;works | Uses the extension's own schema, functions and privileges; dashboard under Integrations > Vault for install, add, edit, delete, search, pages of 100, reveal with copy and 30-second hide; values are bound parameters only, never in the list, logs, errors, SQL history or `pg_stat_statements`; `anon` and `authenticated` get nothing through REST even when `PGRST_DB_SCHEMAS` exposes `vault`; see [Vault](/guides/vault) |
| OrioleDB, Supabase Pipelines | ❌&nbsp;missing | Not part of this program |

## REST

| Feature | Status | Notes |
|---|---|---|
| Auto-generated API for tables and views | ✅&nbsp;works | 1391 of 1391 PostgREST v14.18 base cases |
| Filters, embeds, ordering, limits, offsets, paging | ✅&nbsp;works | Includes joins across foreign keys |
| Writes, upsert, functions (`rpc`) | ✅&nbsp;works | Row security and `Prefer` handling |
| Generated TypeScript, Python, Swift and Go types | ✅&nbsp;works | `/pg/generators/<typescript\|python\|swift\|go>` and `bloodbase types` |
| Aggregates | ✅&nbsp;works | Off as in Supabase until `PGRST_DB_AGGREGATES_ENABLED=true`; 46/46 |
| Custom schemas and the API description (OpenAPI) | ✅&nbsp;works | 29/29 schema cases; the description has the same content |
| Most rows in one answer | ✅&nbsp;works | `PGRST_DB_MAX_ROWS`; `bloodbase init` writes 1000, as on hosted Supabase |
| `EXPLAIN` plans and `ANALYZE` text | 🟡&nbsp;partly | 26/48 plan cases; text cannot match across servers |

## Auth

| Feature | Status | Notes |
|---|---|---|
| Password sign-up, sign-in, sessions, refresh rotation | ✅&nbsp;works | 118/123 GoTrue compare cases; 5 known differences |
| Admin user endpoints, identities, custom OAuth provider admin | ✅&nbsp;works | Pagination headers and factors included |
| Auth audit log (`auth.audit_log_entries`) | 🟡&nbsp;partly | Written in the same transaction for sign-up, sign-in, sign-out, invites, recovery, confirmation, password/profile changes, token refresh/revoke, MFA, identity unlink, passkeys and OAuth; `GOTRUE_AUDIT_LOG_DISABLE_POSTGRES=true` turns it off. The table has no retention of its own; the dashboard's Audit Logs page reads newest entries with search, action filter, pages of 100 and details |
| Anonymous users | ✅&nbsp;works | `ENABLE_ANONYMOUS_USERS=true` |
| TOTP MFA | ✅&nbsp;works | Database-backed code limit |
| Email confirmation, magic links, email OTP, recovery, invites | 🟡&nbsp;partly | Needs `SMTP_HOST`; without it mail is off and no confirmation is required; 50 wrong codes a day |
| Redirect URL patterns | ✅&nbsp;works | `*`, `**`, `?`, `[..]`, `{a,b}` and `\x` in host, port and path, plus app schemes (`com.example.app://callback`); see [Redirect addresses](/guides/auth#redirect-addresses); stricter than the official server on user info, spaces, control characters and host wildcards reaching into the path |
| OAuth2 / OIDC providers (Google, GitHub, Azure, Keycloak, custom) | 🟡&nbsp;partly | PKCE protects flows (`state` not cookie-bound); stricter custom-provider option validation; private provider addresses allowed |
| Phone login and SMS MFA | 🟡&nbsp;partly | Twilio, Twilio Verify, MessageBird, Vonage, Textlocal or `send_sms` hook; tested against local stand-ins, **not real providers** |
| Passkeys and WebAuthn MFA | 🟡&nbsp;partly | Off by default; user verification required; `aal2` needed to manage passkeys after MFA |
| Auth hooks | ✅&nbsp;works | PostgreSQL functions and signed HTTP endpoints for `before_user_created`, `custom_access_token`, `send_email`, `send_sms`, `mfa_verification_attempt` and `password_verification_attempt`; 5 s and 20 KB limits, `429`/`503` retry-after retries, no connection or transaction held during HTTP calls; tested with a local receiver, not a serverless hook runtime |
| JWT signing keys and asymmetric verification | 🟡&nbsp;partly | HS256 and ES256 sign; **RS256 only verifies** |
| Rate limits | ✅&nbsp;works | Supabase's documented defaults per address; they need `RATE_LIMIT_HEADER`, a header set by your proxy. Counted per server, or together with `BLOODBASE_SHARED_LIMITS=true` |
| SAML SSO | 🟡&nbsp;partly | SP- and IdP-initiated SAML 2.0, provider admin API, metadata and attribute mappings, PKCE; **AuthnRequests are not signed** (`GOTRUE_SAML_PRIVATE_KEY` ignored, `AuthnRequestsSigned="false"`), **encrypted assertions are refused**, no SLO |
| Refusing passwords known from leaks | ✅&nbsp;works | `GOTRUE_PASSWORD_HIBP_ENABLED=true`; off by default |
| Captcha protection (hCaptcha, Turnstile) | ✅&nbsp;works | `GOTRUE_SECURITY_CAPTCHA_ENABLED=true`; off by default; tested against a local siteverify stand-in, **not real providers** |
| OAuth 2.1 / OpenID Connect server | 🟡&nbsp;partly | Off by default; authorization code + PKCE (`S256` and `plain`), dynamic and admin registration, consent UI API, user grants, refresh rotation, discovery and JWKS; dashboard under Authentication > OAuth Apps (list, search, filters, pages of 100, create, edit, type change, regenerate secret, delete; secrets shown once) and OAuth Server (read-only state, issuer and discovery copy buttons, warnings); tokens carry `client_id` and `scope` and respect custom access token hooks; **ID tokens need asymmetric signing keys**; see [OAuth 2.1 server](/guides/oauth-server) |
| Web3 auth (Solana, Ethereum) | ✅&nbsp;works | Off by default; tested with `supabase-js` and generated wallets, **not a real wallet extension**; see [Web3 sign-in](/guides/web3) |
| SCIM | ❌&nbsp;missing | Not implemented |
| Editable email templates in the dashboard | ✅&nbsp;works | Six mails with subject and HTML body, placeholders and conditionals, saved in the database and shared by every server without a restart; environment templates can be an address or absolute file; sandboxed preview and test sending (5 a minute); fallback to built-in text when a template is broken; see [Email templates](/guides/email-templates) |

## Storage

| Feature | Status | Notes |
|---|---|---|
| Buckets (public and private), object CRUD, copy, move, list | ✅&nbsp;works | 212/218 compare cases; 6 deliberate safe refusals |
| Policies on `storage.objects` | ✅&nbsp;works | Owner, team and public patterns |
| Signed download and upload URLs | ✅&nbsp;works | Signed upload tokens live 7200 s by default |
| Byte ranges, conditional headers, object version ids | ✅&nbsp;works | Downloads of any size stream in pieces |
| S3 protocol endpoint | ✅&nbsp;works | SigV4 and multipart; AWS SDK and CLI checked |
| Bytes in AWS S3 or Cloudflare R2 | ✅&nbsp;works | `STORAGE_BACKEND=s3` |
| Resumable uploads (TUS), large uploads | ✅&nbsp;works | Also from the dashboard, for files over 6 MB. Every file is flushed to the disk before the answer, so small ones are as slow as the disk |
| Image resizing | 🟡&nbsp;partly | Needs a separate imgproxy server (`IMGPROXY_URL`) |
| Object lifecycles, CDN cache purge, CDN / Smart CDN | ❌&nbsp;missing | Not implemented |
| Vector buckets, analytics buckets (Iceberg) | ❌&nbsp;missing | Not implemented |

## Realtime

| Feature | Status | Notes |
|---|---|---|
| Broadcast and presence | ✅&nbsp;works | Public and private channels |
| Private channels with RLS | ✅&nbsp;works | Policies on `realtime.messages` |
| `postgres_changes` over WebSocket | 🟡&nbsp;partly | PostgreSQL built-in `pgoutput` and RLS; a `kill -9` or WAL lag can lose undelivered changes |
| Broadcast from SQL and REST (`httpSend`) | 🟡&nbsp;partly | Needs `bloodbase grant-realtime --yes` on an existing Supabase database |
| Several servers on one PostgreSQL | ✅&nbsp;works | Messages sent while a server has lost the database are lost |
| Replay of missed messages | ✅&nbsp;works | Private channels only; stored database broadcasts (`realtime.send` / triggers), RLS as the joining user, `meta.replayed`, `since` in ms and `limit` up to `BROADCAST_REPLAY_MAX_MESSAGES` (default 100); client broadcasts with `persist` are not stored by this server |
| pgoutput protocol v2+ | ❌&nbsp;missing | Temporary replication slots use protocol v1 |
| Realtime usage quotas and reports | ❌&nbsp;missing | Not implemented |

## Edge Functions

| Feature | Status | Notes |
|---|---|---|
| Calling `/functions/v1/<name>` | 🟡&nbsp;partly | Needs the optional `supabase/edge-runtime` container and `FUNCTIONS_URL`; 503 without it |
| Secrets | 🟡&nbsp;partly | Kept in the runtime container's `.env.functions`; names shown in the dashboard |
| Streaming replies, SSE, streamed request bodies | ✅&nbsp;works | Bounded memory, cancellation when the client leaves |
| JWT verification and `FUNCTIONS_NO_VERIFY_JWT` | ✅&nbsp;works | Anon and service keys pass by default |
| Limits (`FUNCTIONS_TIMEOUT_MS`, `FUNCTIONS_MAX_BODY`, `FUNCTIONS_MAX_IN_FLIGHT`) | 🟡&nbsp;partly | Upstream redirects not followed; 502/503/504 on failure |
| WebSocket proxying | 🟡&nbsp;partly | Plain `http://` runtimes only; `https://` runtimes do not proxy upgrades |
| Function logs | 🟡&nbsp;partly | Every call is in the request log; what a function prints is in the log of its container |
| Regional invocations, scheduled functions, persistent storage, Supabase Middleware | ❌&nbsp;missing | Hosted or runtime features |

## GraphQL

| Feature | Status | Notes |
|---|---|---|
| `/graphql/v1` with `pg_graphql` | 🟡&nbsp;partly | 23/23 checked cases once the extension is installed; setup does not install it |
| Row security through the caller's role | ✅&nbsp;works | Same `request.jwt.claims` settings as REST |
| Computed fields, views, generated mutations | 🟡&nbsp;partly | Provided by the `pg_graphql` version in your PostgreSQL image |

## Dashboard

| Feature | Status | Notes |
|---|---|---|
| Tables, SQL Editor, Policies, Database, Users, OAuth Apps, OAuth Server, Storage, Realtime, Logs, API, Settings, Advisors, Cron, Queues, Vault | 🟡&nbsp;partly | Own design and code; settings sign-in options are read only; some page tools are missing |
| Authentication pages: Sign In / Providers, Passkeys, Sessions, Multi-Factor, Attack Protection, Auth Hooks, Audit Logs | 🟡&nbsp;partly | Read-only pages show the values the running server really applies and the variable that sets each one; secrets are only Set or Not set. Sign In / Providers covers every supported method, configured OAuth providers, custom providers from `auth.custom_oauth_providers`, client ID, redirect copy and secret state; Auth Hooks sanitizes HTTP addresses (no user info or query values); Audit Logs reads `auth.audit_log_entries` with search, action filter, pages of 100 and details, and says the server does not write entries only when `GOTRUE_AUDIT_LOG_DISABLE_POSTGRES` is on |
| "Test as" policy check | ✅&nbsp;works | Read-only, rolled back |
| `EXPLAIN ANALYZE` in SQL Editor | 🟡&nbsp;partly | Always rolls back |
| Log search and `/metrics` | 🟡&nbsp;partly | Log search covers the newest 20,000 entries without `before`; client address unknown without `RATE_LIMIT_HEADER` |
| `/_kit` UI component gallery | ✅&nbsp;works | Our own component kit |
| Format SQL, paste rows from a spreadsheet, CHECK and enum editors | ✅&nbsp;works | |
| Minimap in the SQL editor | ❌&nbsp;missing | |
| Acting as a user in the SQL Editor and Table Editor | ✅&nbsp;works | Search up to 20 users by email, phone or id; `aal1`/`aal2`; optional extra claims the server merges without letting them replace `sub`, `role` or `aud`; claims built from `auth.users`, set with `set_config(..., true)` for one transaction; no token reaches the browser; one click back to `postgres`; Table Editor writes are off while viewing as a user |
| Visual Schema Designer, AI assistant | 🟡&nbsp;partly | Schema Visualizer is there (diagram, Copy as SQL, SVG and PNG export); only the AI assistant is missing |

## Platform

| Feature | Status | Notes |
|---|---|---|
| One small program serving every API and the dashboard | ✅&nbsp;works | ~10 MB idle without PostgreSQL |
| `init`, `check`, `keys`, `migrate`, `seed`, `types`, `import` CLI | 🟡&nbsp;partly | `import` has not yet been tried against a project hosted by Supabase |
| Health checks (`/health`, `/health/ready`) and Prometheus `/metrics` | ✅&nbsp;works | `/metrics` needs the service key or a dashboard session |
| HTTPS and a domain | 🟡&nbsp;partly | Put Caddy or nginx in front; no built-in TLS or hosted custom domains |
| Running several servers on one database | ✅&nbsp;works | Login limits count together with `BLOODBASE_SHARED_LIMITS=true`; limits on open uploads are per server |
| Log drains to HTTP endpoints, Grafana Loki and Datadog | ✅&nbsp;works | Up to 5 drains in the dashboard or one from the environment, each with its own cursor and retry pauses; 1,000-entry / 1 MB batches; at-least-once delivery; see [Log drains](/guides/log-drains) |
| Hosted backups, branching, read replicas, custom domains | ❌&nbsp;missing | Hosted services |
| Management API, Terraform provider, personal access tokens | ❌&nbsp;missing | Hosted services |
| SOC 2, ISO 27001, HIPAA compliance | ❌&nbsp;missing | Independent project, not certified |
| Audited cryptography and 1.0 back-compatibility | 🟡&nbsp;partly | Pre-alpha; Blood cryptography and TLS are **not audited**; no back-compat before 1.0 |

## Different from Supabase

Read the status column strictly: anything `partly` needs the condition in the Notes column, and anything `missing` has no equivalent here. The measured comparison scores and the exact request-level differences are in [Compatibility in detail](/compat); the open issues named above are tracked in the repository.

## More

- Supabase's docs: [Supabase features](https://supabase.com/docs/guides/getting-started/features), [Architecture](https://supabase.com/docs/guides/getting-started/architecture), [Self-hosting](https://supabase.com/docs/guides/local-development).
- Our reference: [Compatibility in detail](/compat), [Settings](/settings), [Production](/guides/production), [Benchmarks](/benchmarks), [Feature parity in the README](https://github.com/been-there-done-that/bloodbase#what-works).
