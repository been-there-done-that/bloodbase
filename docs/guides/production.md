# Production

Bloodbase is pre-alpha: its cryptography libraries have not been independently audited. Put HTTPS in front, keep tested backups, and do not trust it with data you cannot lose. This page covers the settings and proxy configuration that make a deployment usable.

## Put HTTPS in front

The program listens on plain HTTP (`BLOODBASE_LISTEN_ALL=false` by default, so bind it to loopback behind a proxy). With [Caddy](https://caddyserver.com/), the proxy handles certificates automatically:

```text [Caddyfile] skip Caddy configuration for your domain
api.example.com {
  @admin path /pg /pg/* /mcp /mcp/* /metrics
  respond @admin 404
  reverse_proxy 127.0.0.1:8000
}
```

With nginx, pass WebSocket upgrades and allow large uploads. Overwrite `X-Forwarded-For` rather than appending to it, so a client cannot forge its address:

```nginx [nginx.conf] skip nginx configuration for your domain
server {
  listen 443 ssl http2;
  server_name api.example.com;
  ssl_certificate /etc/letsencrypt/live/api.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/api.example.com/privkey.pem;

  # Administration: needs the secret key, and nobody outside has to reach it.
  location ~ ^/(pg|mcp|metrics)(/|$) { return 404; }

  location / {
    proxy_pass http://127.0.0.1:8000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
    client_max_body_size 0;
  }
}
```

Both examples keep `/pg` (SQL for administrators), `/mcp` and `/metrics` away from the internet. They need the secret key anyway; this way a leaked key does less harm. Inside your network they answer on port 8000.

Set `RATE_LIMIT_HEADER=X-Forwarded-For` in Bloodbase's `.env` to use that address for login limits, SMS send limits and the request log. Only name a header your proxy overwrites; without it, per-address limits are unavailable and login limits are keyed by account alone.

## Point a domain at it

`BLOODBASE_PUBLISH` belongs to `compose.yml`: the address and port Docker opens on the host. Create an A or AAAA record for `api.example.com` to the proxy, then set these in `.env`:

```sh [domain.sh] skip your own domain settings
BLOODBASE_PUBLISH=127.0.0.1:8000
SUPABASE_PUBLIC_URL=https://api.example.com
SITE_URL=https://app.example.com
ADDITIONAL_REDIRECT_URLS=https://app.example.com/**,https://example.com/**
```

`SUPABASE_PUBLIC_URL` is used for auth action links and origin checks; `SITE_URL` and `ADDITIONAL_REDIRECT_URLS` allow auth redirects. Use the same public address in your apps' environment.

## Back up and restore

Keep three things: a consistent PostgreSQL dump (`auth`, `storage`, `realtime`, `public` and your own schemas), the files under `BLOODBASE_STORAGE_DIR` (or the S3 bucket when `STORAGE_BACKEND=s3`), and the secret `.env`. Without `JWT_SECRET`, everybody has to sign in again. The dump holds password hashes and `.env` all secrets: keep both encrypted, and away from the server.

With the containers from the quick start:

```sh [backup.sh] skip needs Docker
docker compose exec -T db pg_dump -U postgres -Fc postgres > bloodbase.dump
docker compose cp bloodbase:/data ./files-backup
```

To restore into an empty installation, put your old `.env` beside `compose.yml`, then:

```sh [restore.sh] skip needs Docker
docker compose up -d          # the first start makes the roles; wait for /health
docker compose stop bloodbase
docker compose exec -T db pg_restore -U postgres --clean --if-exists --create -d template1 < bloodbase.dump
docker compose cp ./files-backup/. bloodbase:/data
docker compose start bloodbase
```

`pg_restore --create` **replaces** the database `postgres` with the one in the dump. Practise this once before you need it.

Without Docker it is the same: `pg_dump` and `pg_restore` against your server, and a copy of `BLOODBASE_STORAGE_DIR` (`data/storage` if you have not set it). `bloodbase check` tells you whether settings, roles and files are in order; while the server runs it also says that the port is in use.

## Updates

Back up first, then replace the program and restart it. With Docker, set the version in `.env` (`BLOODBASE_VERSION=0.1.8`) and use `docker compose pull && docker compose up -d`; without Docker, replace the binary and restart the systemd service. Check `/health` and `/health/ready` and run `bloodbase check` afterwards. Before 1.0 there are no compatibility guarantees, so read the release notes for each upgrade.

## Several servers

You can run several Bloodbase processes on different machines against one PostgreSQL 17. Give every server the same `JWT_SECRET`, `POSTGRES_*` settings and program version, and either share `BLOODBASE_STORAGE_DIR` or use `STORAGE_BACKEND=s3` with `GLOBAL_S3_BUCKET`. Point your proxy at all of them.

Realtime servers share broadcasts and presence over PostgreSQL `LISTEN/NOTIFY` on channel `bloodbase_realtime`, and each reads table changes from the WAL, so all servers see committed changes. Set `BLOODBASE_SHARED_LIMITS=true` on all of them, so that they count wrong passwords and the other login limits together. Limits on open uploads count per server. On an existing Supabase database, run `bloodbase grant-realtime --yes` once as a superuser so `POSTGRES_USER` can maintain `realtime.messages` partitions.

## Keep the audit log bounded

Auth writes every sign-in, sign-out, account change, token refresh and second-factor event to `auth.audit_log_entries`. That table grows without limit here and on Supabase, so schedule a delete of entries older than 90 days with `pg_cron` or Bloodbase's built-in scheduler (see [Scheduled jobs](/guides/scheduled-jobs)):

```sql [purge-audit.sql]
select cron.schedule(
  'purge-auth-audit-log',
  '0 3 * * *',
  'delete from auth.audit_log_entries where created_at < now() - interval ''90 days'''
);
```

`GOTRUE_AUDIT_LOG_DISABLE_POSTGRES=true` stops the writes altogether when another system keeps the audit trail.

## Watch it

- `GET /health` is 200 while the process runs; `GET /health/ready` is 200 when a database pool has answered PostgreSQL in the last 5 seconds.
- `GET /metrics` serves Prometheus text counters (`bloodbase_http_requests_total`, `bloodbase_http_errors_total`, `bloodbase_realtime_relay_dropped_total`, `bloodbase_websocket_connections_open`, `bloodbase_streamed_downloads_open`). It needs `sb_secret_...` as `apikey` or a dashboard session:

```sh [metrics.sh]
curl -s -H "apikey: sb_secret_..." http://localhost:8000/metrics | head -5
```

- The dashboard's **Logs** page searches the bounded in-memory request log (`LOGS_KEEP=10000`, `LOGS_MAX_BYTES=8388608`); server output carries crash details. `BLOODBASE_SUPERVISE=true` (the default) restarts a crashed child automatically.

## Limits to plan for

`PGRST_DB_MAX_ROWS` caps the rows of a REST response (no cap by default; `bloodbase init` writes `1000`); `BLOODBASE_STATEMENT_TIMEOUT=60000` (ms) caps a SQL statement; `BLOODBASE_WORKERS=16` sets database worker threads; `FILE_SIZE_LIMIT=52428800` caps an object (50 MiB); `BLOODBASE_MAX_OPEN_UPLOADS=100` and `BLOODBASE_MAX_OPEN_UPLOAD_BYTES=1073741824` bound unfinished uploads; `FUNCTIONS_MAX_BODY=10485760`, `FUNCTIONS_MAX_IN_FLIGHT=256` and `FUNCTIONS_TIMEOUT_MS=150000` bound Edge Function calls; `GOTRUE_RATE_LIMIT_SMS_SENT=30` caps outgoing SMS per hour. All names and defaults are in [Settings](/settings).

## Not ready yet

Bloodbase is **pre-alpha** and its Blood cryptography and TLS libraries are **not audited by an independent party**. Known gaps: RS256 token signing (keys only verify), SAML AuthnRequests are not signed and encrypted SAML assertions are refused, SMS with real providers (only local stand-ins were tested), SQLite support and exact `EXPLAIN` text. Hosted Supabase services such as database branching, managed backups, read replicas, log drains, CDN, custom domains and a management API are not part of this program. Every known difference is listed in [Compatibility in detail](/compat).

## Different from Supabase

- Supabase's hosted platform provides the network, certificates, backups, branching, replicas and management API; here you run and watch those pieces yourself.
- HTTPS is not built into Bloodbase; the proxy terminates TLS.
- Limits on open uploads are per server; login limits too, unless `BLOODBASE_SHARED_LIMITS=true`.
- The Blood libraries' cryptography is not independently audited; put HTTPS in front.

## More

- Supabase's docs: [Deployment overview](https://supabase.com/docs/guides/deployment), [Going into production](https://supabase.com/docs/guides/deployment/going-into-prod), [Backups](https://supabase.com/docs/guides/platform/backups), [Custom domains](https://supabase.com/docs/guides/platform/custom-domains), [Metrics](https://supabase.com/docs/guides/observability/metrics), [Log drains](https://supabase.com/docs/guides/observability/log-drains).
- Our reference: [Without Docker](/guides/without-docker), [Settings](/settings), [Command line](/cli), [Compatibility in detail](/compat), [Benchmarks](/benchmarks).
