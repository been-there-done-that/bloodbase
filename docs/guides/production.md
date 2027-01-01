# Production

Bloodbase is pre-alpha: its cryptography libraries have not been independently audited. Put HTTPS in front, keep tested backups, and do not trust it with data you cannot lose. This page covers the settings and proxy configuration that make a deployment usable.

## Put HTTPS in front

The program listens on plain HTTP (`BLOODBASE_LISTEN_ALL=false` by default, so bind it to loopback behind a proxy). With [Caddy](https://caddyserver.com/), the proxy handles certificates automatically:

```caddyfile [Caddyfile] skip Caddy configuration for your domain
api.example.com {
  reverse_proxy 127.0.0.1:8000
}
```

With nginx, pass WebSocket upgrades and allow large uploads. Overwrite `X-Forwarded-For` rather than appending to it, so a client cannot forge its address:

```nginx [nginx.conf] skip nginx configuration for your domain
server {
  listen 443 ssl http2;
  server_name api.example.com;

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

Set `RATE_LIMIT_HEADER=X-Forwarded-For` in Bloodbase's `.env` to use that address for login limits, SMS send limits and the request log. Only name a header your proxy overwrites; without it, per-address limits are unavailable and login limits are keyed by account alone.

## Point a domain at it

Create an A or AAAA record for `api.example.com` to the proxy, then set these in `.env`:

```sh [domain.sh] skip your own domain settings
BLOODBASE_PUBLISH=127.0.0.1:8000
SUPABASE_PUBLIC_URL=https://api.example.com
SITE_URL=https://app.example.com
ADDITIONAL_REDIRECT_URLS=https://app.example.com/**,https://example.com/**
```

`SUPABASE_PUBLIC_URL` is used for auth action links and origin checks; `SITE_URL` and `ADDITIONAL_REDIRECT_URLS` allow auth redirects. Use the same public address in your apps' environment.

## Back up and restore

Keep three things: a consistent PostgreSQL dump (`auth`, `storage`, `realtime`, `public` and your own schemas), the files under `BLOODBASE_STORAGE_DIR` (or the S3 bucket when `STORAGE_BACKEND=s3`), and the secret `.env`. Without `JWT_SECRET` and `POSTGRES_PASSWORD`, existing tokens and roles cannot be restored.

```sh [backup.sh] skip run on your own server with its credentials
pg_dump -h 127.0.0.1 -U postgres -Fc -f bloodbase.dump postgres
rsync -a /var/lib/bloodbase/storage/ backup-storage/
```

To restore: restore the dump with `pg_restore --clean --if-exists -d postgres bloodbase.dump`, copy the files back to `BLOODBASE_STORAGE_DIR`, keep the same `.env`, start Bloodbase and run `bloodbase check`. Restoring a dump from an older program version may need the new roles or schemas created on first start.

## Updates

Back up first, then replace the program and restart it. With Docker, pin the image version in `deploy/compose.yml` and use `docker compose pull && docker compose up -d`; without Docker, replace the binary and restart the systemd service. Check `/health` and `/health/ready` and run `bloodbase check` afterwards. Before 1.0 there are no compatibility guarantees, so read the release notes for each upgrade.

## Several servers

You can run several Bloodbase processes on different machines against one PostgreSQL 17. Give every server the same `JWT_SECRET`, `POSTGRES_*` settings and program version, and either share `BLOODBASE_STORAGE_DIR` or use `STORAGE_BACKEND=s3` with `GLOBAL_S3_BUCKET`. Point your proxy at all of them.

Realtime servers share broadcasts and presence over PostgreSQL `LISTEN/NOTIFY` on channel `bloodbase_realtime`, and each reads table changes from the WAL, so all servers see committed changes. Login rate limits and open-upload byte counters live in each process's memory and are not shared across servers. On an existing Supabase database, run `bloodbase grant-realtime --yes` once as a superuser so `POSTGRES_USER` can maintain `realtime.messages` partitions.

## Watch it

- `GET /health` is 200 while the process runs; `GET /health/ready` is 200 when a database pool has answered PostgreSQL in the last 5 seconds.
- `GET /metrics` serves Prometheus text counters (`bloodbase_http_requests_total`, `bloodbase_http_errors_total`, `bloodbase_realtime_relay_dropped_total`, `bloodbase_websocket_connections_open`, `bloodbase_streamed_downloads_open`). It needs `sb_secret_...` as `apikey` or a dashboard session:

```sh [metrics.sh]
curl -s -H "apikey: sb_secret_..." http://localhost:8000/metrics | head -5
```

- The dashboard's **Logs** page searches the bounded in-memory request log (`LOGS_KEEP=10000`, `LOGS_MAX_BYTES=8388608`); server output carries crash details. `BLOODBASE_SUPERVISE=true` (the default) restarts a crashed child automatically.

## Limits to plan for

`PGRST_DB_MAX_ROWS=1000` caps a REST response; `BLOODBASE_STATEMENT_TIMEOUT=60000` (ms) caps a SQL statement; `BLOODBASE_WORKERS=16` sets database worker threads; `FILE_SIZE_LIMIT=52428800` caps an object (50 MiB); `BLOODBASE_MAX_OPEN_UPLOADS=100` and `BLOODBASE_MAX_OPEN_UPLOAD_BYTES=1073741824` bound unfinished uploads; `FUNCTIONS_MAX_BODY=10485760`, `FUNCTIONS_MAX_IN_FLIGHT=256` and `FUNCTIONS_TIMEOUT_MS=150000` bound Edge Function calls; `GOTRUE_RATE_LIMIT_SMS_SENT=30` caps outgoing SMS per hour. All names and defaults are in [Settings](/settings).

## Not ready yet

Bloodbase is **pre-alpha** and its Blood cryptography and TLS libraries are **not audited by an independent party**. Known gaps: SAML SSO, RS256 token signing (keys only verify), the HIBP leaked-password check, SMS with real providers (only local stand-ins were tested), SQLite support, exact `EXPLAIN` text, upload speed and shared in-memory limits across servers. Hosted Supabase services such as database branching, managed backups, read replicas, log drains, CDN, custom domains and a management API are not part of this program. Every known difference is listed in [Compatibility in detail](/compat).

## Different from Supabase

- Supabase's hosted platform provides the network, certificates, backups, branching, replicas, log drains and management API; here you run and watch those pieces yourself.
- HTTPS is not built into Bloodbase; the proxy terminates TLS.
- Login limits and open-upload counters are per server process, not shared between servers.
- The Blood libraries' cryptography is not independently audited; put HTTPS in front.
- Nothing else known for the deployment steps above.

## More

- Supabase's docs: [Deployment overview](https://supabase.com/docs/guides/deployment), [Going into production](https://supabase.com/docs/guides/deployment/going-into-prod), [Backups](https://supabase.com/docs/guides/platform/backups), [Custom domains](https://supabase.com/docs/guides/platform/custom-domains), [Metrics](https://supabase.com/docs/guides/observability/metrics), [Log drains](https://supabase.com/docs/guides/observability/log-drains).
- Our reference: [Without Docker](/guides/without-docker), [Settings](/settings), [Command line](/cli), [Compatibility in detail](/compat), [Benchmarks](/benchmarks).
