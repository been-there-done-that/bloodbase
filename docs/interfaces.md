# Interfaces between modules

Read this instead of other modules' code. `blood show --docs <name>` prints the source of any of them.

## A service
Each service is one folder and one namespace, entered by `handle` in its `module.blood`:

```blood
pub fn handle(app: bloodbase.gateway.App, call: bloodbase.gateway.Call, req: http.Request) -> http.Response
    needs { std.sys.Net, std.sys.Dns, std.sys.Poll, std.sys.Clock, std.sys.Random, std.sys.TlsRoots, std.sys.Fs, crypto.Crypto, tls.Tls }
```

It runs on one of `config.workers` threads and may block. Do not change its signature.
`call.path` is the percent-encoded path below the prefix, `call.query` the raw query. `call.caller` is verified: `role`, `claims` (JSON text), `subject`. Headers: `req.header("name")`. Body: `req.body_bytes()`.

## Database
`app.pool.tx(options, { mut c => ... })?` runs one transaction and fails with `bloodbase.db.PoolError` or whatever the body fails with (`pg.Error`, your own type). COMMIT happens when the body returns, ROLLBACK when it fails or when `options.rollback` is set.

```blood
let options = bloodbase.db.TxOptions {
    role: call.caller.role.clone()
    settings: [("request.jwt.claims", call.caller.claims.clone())]
    read_only: true
}
let r = c.query("select id from t where name = $1", [pg.Param.text(name)], 0, .None)?   // r.rows: Vec<Vec<Option<Vec<u8>>>>
```

SQL written by a person (the SQL editor, `/pg/query`) needs `discard: true`. A body must not end the transaction itself.
Bodies over 10 MB are refused outside `/storage/v1` (50 MB there). Queries stop after `BLOODBASE_STATEMENT_TIMEOUT` (milliseconds, 60 s; the old `BLOODBASE_STATEMENT_TIMEOUT_MS` name is also read). A request waits at most that plus 5 s for PostgreSQL; then it is answered 503 (`PoolError.Down`: REST PGRST000/PGRST002, auth and storage in their own JSON form) and its connection is closed, never returned to the pool. A transaction with its own longer limit passes `TxOptions.timeout_ms` (`.Some(ms)`; `.Some(0)` means none) — raise it whenever the body sets a larger `statement_timeout`. After a pool has had requests waiting 5 s with no answer from PostgreSQL, further requests get 503 and one probe at a time tries again; the first answer opens the pool fully.
`/health` and `/health/ready`, and the dashboard's `/` and `/assets/*`, are answered on the reactor thread even while every worker waits for PostgreSQL. `/health` is 200 while the process runs; `/health/ready` is 200 when any pool heard from PostgreSQL in the last 5 s, else 503, without querying per call.
The dashboard gets every path that no service owns, without a key check: it must use its own session and never trust `call.caller`.

Internal work (not on a user's behalf) uses the role `supabase_auth_admin`, `supabase_storage_admin` or `service_role`.
`pg.ServerError` has `code`, `message`, `detail`, `hint`. Map errors to responses; never let one escape as a trap.

## Running
`sh tools/stack.sh up` once. `pid=$(sh tools/dev.sh 8141 NAME=value)` builds and starts; `kill $pid` stops it. Use your own port.
`node tools/oracle.mjs --config base --port 8141 --spec QuerySpec --show 3` compares with the official server.

## Blood notes learned here
- A `linear struct` cannot be shared between threads; use a plain struct that holds the linear value.
- `path[a..b]` is a view: `.clone()` it before it outlives `path`.
- `.Some(x)` needs an expected type: annotate `let v: Option<str> = ...`.
- A `catch` arm names its type: `pg.Error.Server(e) => ...`.
- `str` passes where `[u8]` is expected.

## Connections of the admin roles

`app.pool` logs in as `authenticator` (anon, authenticated, service_role). `app.auth_pool` logs in as `supabase_auth_admin`,
`app.storage_pool` as `supabase_storage_admin`; pass that role in `TxOptions`. No service opens connections of its own, and
none logs in as `supabase_admin`. `app.meta_pool` logs in as
`postgres` and is for `/pg` and the signed-in dashboard only, always with `discard: true` for SQL written by a person. bcrypt needs the schema `extensions`, which the auth role may not use: call
`extensions.crypt` through `app.pool` as `service_role`. A task may hold a connection of an admin pool and then take one of
`app.pool`, never the other way round, so that two tasks cannot wait for each other.

## Realtime across servers

Realtime servers sharing one PostgreSQL form one bus over LISTEN/NOTIFY channel `bloodbase_realtime`. Every message and stored record on it is sealed with AES-256-GCM (`realtime/seal.blood`; key from `JWT_SECRET` and the sender's id), because any database login may LISTEN and NOTIFY; all servers therefore need the same `JWT_SECRET` and the same version, others are ignored with a log line. `/api/broadcast` takes at most 5000 messages and 200 private topics per request. Each server holds one session advisory lock (namespace 16978, slots 0..255) on a dedicated connection and polls `pg_locks` every 350 ms; while it is the only holder it sends no NOTIFY at all, and local broadcast/presence stay in memory as before. When a peer appears, client broadcasts, presence diffs, and presence sync requests/snapshots are sent as small JSON envelopes (up to 7,999 bytes) with a per-sender sequence number; receivers dedupe by that sequence, skip their own sender id, and re-check each local client's `read_broadcast` / `read_presence` / private flag before fanning out. Envelopes over 7,999 bytes put the full record in `realtime.bloodbase_relay` (created when allowed) or, on a database where that table cannot be created, in `realtime.messages` with `extension = 'bloodbase_relay'` and `skip_broadcast = true`, then send the small reference envelope; rows are deleted after 60 seconds. Presence metas carry their owning server instance; a peer whose slot has been gone for 2.5 s gets all its metas removed and its leave diffs sent to local clients (within 30 s of kill -9). Each room has a token bucket (4096 burst, 4096/s; global 16384) before the bounded outbound channel; drops increment `relay_drops` and the shared bus logs `bloodbase realtime: dropped N relayed messages (total M): channel flood or relay queue full`. `/metrics` has no custom realtime counters (the logs package only aggregates request entries); ask for a metrics hook there if dropped counts should join `/metrics`. The change reader fetches the replication slot through a cursor in 256-row pieces and spools raw pgoutput messages in an unlinked temporary file under the host temp directory until each transaction's Commit, then decodes and runs row security in batches of 1,000 rows before handing events to the hub; rows reach clients only after commit, and a kill -9 drops the temporary slot, so undelivered changes are lost and not repeated. Temporary spool files are unlinked immediately and use no shared state between workers.

Schema startup runs once as `config.db_admin`. If schema `realtime` exists but that role lacks CREATE there (Supabase's image owns it by `supabase_admin`), it prints one line, `bloodbase realtime: role <role> lacks CREATE on schema realtime; as a superuser run: GRANT USAGE, CREATE ON SCHEMA realtime TO <role>; existing realtime objects are used`, skips all schema-local parts, and still uses Supabase's existing `realtime.messages`, its partitions, `realtime.send`, `realtime.topic` and `realtime.authorize`. Missing database-level objects that the role may create are still created.

## State shared by all workers

`app.limits` counts attempts in memory (`take`, `spent`, `forget`; keys are hashes or ids, never raw secrets). A flood
of new keys can empty it, so a limit that must hold belongs in the database (as the one for TOTP codes does). A service
that migrates its schema does it at its first request under an advisory lock and then sets `app.auth_ready` or
`app.storage_ready`, so that later requests do not ask again. No files in `/tmp`, no helper rows in official tables.

## Files, other servers, schema changes

- `app.files` (`blob/store.blood`) keeps the bytes of stored files: `put`, `get` with an optional byte span, `remove`, all by
  `blob.Id { bucket, name, version }`. It is a folder or, with `STORAGE_BACKEND=s3`, a bucket; services must not care which.
- `http.Client` is provided to every worker: one pooled client for requests to other servers. Only addresses from the
  settings may be called with it, never one from a request (it reaches private networks).
- `app.schema_clock.now()` rises when PostgreSQL announces a schema change. A service that caches the schema stores the
  number with its copy and loads again when it differs.
- Administrative SQL runs through `app.meta_pool` as `app.config.db_admin`, which need not be called `postgres`.
- Waiting: `std.time.sleep`. `std.tasks.fiber_sleep` returns at once outside Blood's test machine and burns a core.
- Reply bodies from 64 KiB to 4 MiB go back to a pool of at most 8 buffers (`Exchange.release_body`, `Streams.take_buffer`), so that not every worker keeps its own. A buffer is emptied before it enters the pool.
- Downloads above 1 MiB do not go through the worker's reply: `storage.handle_outcome` returns `http.Outcome.Pull` (folder, 256 KiB pieces read when the socket has room) or `http.Outcome.Pipe` (S3, its signed GET with our headers). Plans live in `App.streams`, keyed by request id (`storage/stream.blood`). Only `storage.handle`, used by the dashboard's preview, still refuses above 64 MB. A folder file is opened once and stays open until the download ends, so a download finishes with the version it began with.

## Storage security decisions

- `storage/tus.blood` and `storage/s3_multipart.blood` keep the creator's role, claims, subject,
  bucket and key (and, for signed TUS, the exact `x-signature` token) with the upload state under
  `<storage_dir>.tus` and `<storage_dir>.s3mp/<id>/state.json`. Every operation checks that binding
  before touching bytes; a wrong caller gets the same 404 as an unknown id. Row security is probed
  at creation and again at completion as the creator.
- Open-upload counts and bytes live in an in-memory ledger (`storage/open_uploads.blood`), rebuilt
  from disk at startup and on the rare over-limit path; the normal create is O(1) and no directory
  scan or database call runs under a lock other uploads wait for. Signed TUS tokens keep their own
  allowance and share one per-bucket limit over all signed owners (`BLOODBASE_MAX_OPEN_UPLOADS` and
  `BLOODBASE_MAX_OPEN_UPLOAD_BYTES`); S3 multipart parts count in the same owner byte budget and
  their size check plus write is serialized per upload. State files are written by atomic rename
  under the upload's lock; sweep only removes orphan directories older than an hour, and startup
  removes only spool files older than an hour. When several servers share one storage directory,
  the per-upload directory locks and atomic renames keep state consistent and the sweep hour guard
  keeps a live create safe, but each server's in-memory counters are its own view: while below the
  limits they can admit more than one server's share together, and the next over-limit reconcile
  reads the shared directory to include other servers' uploads.
- Large raw `POST|PUT /object/...` bodies (over 1 MiB, not multipart/chunked) are received by one
  poll thread (`gateway/upload_stream.blood`) that reads all sockets without blocking; only the
  permission/bucket/size/type precheck before the body and the finished-body database commit go to
  the four upload workers. The precheck runs the same rolled-back insert/upsert probe as
  `upload_sign_create`; the end check stays. A body with no byte for 30 s or below 10 KB/s average
  after the first 30 s gets 408 and is closed. At most `BLOODBASE_MAX_LARGE_UPLOADS` (default 256)
  uploads are accepted at once, one `RATE_LIMIT_HEADER` address gets a quarter of the places once
  more than half are taken, and a bounded FIFO waiting queue (16 for the default limit, at least 4)
  holds overflow; above those limits the answer is 503 with `Retry-After: 1` at once. SIGTERM closes
  every open and queued connection and spool file.
- Signed upload tokens live for `UPLOAD_SIGNED_URL_EXPIRATION_TIME` seconds (two hours, as Supabase documents; the bare official container has 60), carry `upsert` from the
  header used when creating the token, and that claim is the only authority for `x-upsert` on PUT.
- SigV4 requires `x-amz-content-sha256` on header-signed requests. `UNSIGNED-PAYLOAD` is allowed as
  in S3; `STREAMING-AWS4-HMAC-SHA256-PAYLOAD` and `STREAMING-UNSIGNED-PAYLOAD` are decoded in
  hexadecimal chunks with a required final empty chunk and exact `x-amz-decoded-content-length`;
  `*-TRAILER` variants are refused.
- `config.blood` holds `imgproxy_url`, `imgproxy_key`, `imgproxy_salt`, `imgproxy_allow_unsigned`
  and `imgproxy_source_host`; no `/proc` read is needed for `IMGPROXY_URL`. imgproxy URLs are
  signed as its public documentation specifies, and private transforms answer `private` cache
  control. `deploy/compose.yml` has an `images` profile with `IMGPROXY_ALLOWED_SOURCES` and no
  published port.
- Requests for `main.blood`: `tidy` should call `bloodbase.storage.tus_sweep(app)` and
  `bloodbase.storage.mp_sweep(app)` every ~6 minutes (needs `std.sys.Fs` in `tidy`'s `needs`) so
  abandoned uploads are swept at least hourly while idle; and `http.WorkerPool`'s
  Replies built by a worker are limited by `max_response_bytes` (67 MB); downloads above 1 MiB are not.

## GraphQL

`/graphql/v1` is `bloodbase.graphql.handle(app, call, req)` (`graphql/module.blood`), routed by the gateway after normal API-key and JWT identification. POST takes a JSON GraphQL request (`query`, `variables`, `operationName`, `extensions`, 1 MiB body limit); GET takes the documented query parameters. It runs `graphql.resolve(query, variables, "operationName", extensions)` in one `app.pool.tx` transaction as the caller's role with REST's `request.method`, `request.path`, `request.headers`, `request.cookies`, `search_path` and `request.jwt.claims` settings, so row security holds. GET transactions are read-only; POST commits mutations. Responses are GraphQL JSON documents (HTTP 200 for execution errors, 400 for malformed requests, 413 for oversized bodies). Without the extension it answers a GraphQL error naming the SQL that installs it (`CREATE EXTENSION IF NOT EXISTS pg_graphql;`) and grants `graphql` schema usage to the API roles.

## MCP

`/mcp` is `bloodbase.mcp.handle(app, call, req)` (`mcp/module.blood`), stateless streamable HTTP (POST JSON-RPC, JSON responses; GET/DELETE 405). It is off unless `MCP_ENABLED=true` (then a 404 explains the setting), requires the service role key (missing credentials 401, other roles 403), checks Origin against `public_url` or the loopback Host (403 otherwise), and accepts protocol versions `2025-06-18`, `2025-03-26` and `2024-11-05`. Tools: `list_tables`, `list_extensions`, `list_migrations`, `apply_migration`, `execute_sql`, `get_logs` (reads the bounded in-memory request log for a service and the last minutes, returning the sanitized entries wrapped as untrusted data), `get_advisors` (`security` and `performance` checks: tables without RLS, functions without a fixed `search_path`, foreign keys without an index), `generate_typescript_types` (through `bloodbase.meta.generator_typescript`), `get_project_url`, `get_publishable_key`. `MCP_READ_ONLY` defaults to true: all database tools use a read-only role (`supabase_read_only_user` when `db_admin` can assume it, else `pg_read_all_data`) in a read-only transaction, and SQL is split with `studio.statements` and guarded against transaction control, `SET`, `CALL`, `set_config`, nextval/LO/dblink and embedded semicolons. Results are limited to 1,000 rows and 1 MB, and database-derived text is wrapped in `<untrusted-data>` markers. SQL text runs through `app.meta_pool` with `discard: true`; `apply_migration` records migrations in `supabase_migrations.schema_migrations`. For full admin read-only parity (RLS bypass) grant `supabase_read_only_user` to `db_admin`, or grant `pg_read_all_data` where it lacks it.

## Login service

- Its settings are in `app.config.auth` (`config/auth.blood`), read once at the start like all others.
- Requests to sign-in providers are sent without a transaction or a connection held. `/callback` claims the flow in one
  short transaction, asks the provider, and signs in in a second one. Discovery documents and key sets are cached in
  `app.auth_cache` (ten minutes, 64 entries).
- Decision: the OAuth `state` is not bound to a browser cookie. The client libraries start flows with `fetch` from
  another origin, so a cookie would break them; PKCE is the protection against a code falling into other hands.
- Decision: providers on private addresses are allowed (a Keycloak in the owner's own network is normal). Provider
  addresses come from the settings only, never from a request.

## Edge Functions

`/functions/v1/<name>[/path]` is handled on the reactor thread for the route ids `gateway.is_functions_route(id)`. `bloodbase.functions.refuse_early` validates the name strictly and checks the caller's token before any request body is read (`FUNCTIONS_VERIFY_JWT`, `FUNCTIONS_NO_VERIFY_JWT`, legacy anon/service JWTs and `sb_publishable_`/`sb_secret_` keys, OPTIONS open for preflights; a WebSocket upgrade also accepts the browser ways from the public Supabase docs: `?jwt=<token>` or a `Sec-WebSocket-Protocol` value `jwt-<token>`, and `?apikey=`). Bodiless requests without an upgrade use `bloodbase.functions.handle(app, req) -> http.Outcome` and `Outcome.Pipe` for streaming replies/SSE. Requests with a body and WebSocket upgrades are handed by the gateway's `Front.check_head`/`on_upgrade` to the functions streaming manager (`functions/manager.blood`, one poll loop started in `main.blood` beside the realtime service so it also runs when realtime cannot start). The manager forwards headers through the same filter as the buffered path, builds the upstream request from the settings-only `FUNCTIONS_URL`, streams request bodies as they arrive with bounded per-connection buffers (so memory does not grow with the body and a runtime that answers early or disconnects ends the upload cleanly), and proxies WebSocket frames in both directions unchanged (text, binary, ping/pong, close codes, 1 MB messages, bounded slow-reader buffers, idle close). It wakes through a `std.sys.Waker` for new tasks and stopping, serves a connection when poll reports an event, refreshes its resolved addresses in a helper thread every 30 s and after a failed connection trying every address, answers `Expect: 100-continue` after the key and length checks, and sweeps deadlines every 250 ms. WebSocket requests keep the dashboard `bb_session` cookie out, replace client `X-Forwarded-*`/`X-Real-IP`/`CF-Connecting-IP` with the gateway's own values, add the sandbox CSP to responses, send `Connection: close` and no runtime hop-by-hop headers (connection, keep-alive, proxy-*, upgrade except in a 101), and never receive server secrets. Every answered function call is logged once for both paths with method, path without query, status and duration; WebSocket queries are never logged. `FUNCTIONS_TIMEOUT_MS` counts from the end of the request body to the answer head, adds 10 KB/s of received upload bytes while the body arrives, and is the longest gap between bytes of a streaming answer; `FUNCTIONS_WS_IDLE_MS` (defaulting to it) is the WebSocket idle limit. `FUNCTIONS_MAX_BODY` and `FUNCTIONS_MAX_IN_FLIGHT` bound every path; more than the in-flight limit answers 503 with `Retry-After: 1` (the streaming manager counts calls and WebSockets together, while the buffered path enforces the same limit on its own calls); without `FUNCTIONS_URL` it answers 503 JSON. Unreachable is 502, timeout 504, overload 503; upstream redirects are not followed. Plain `http://` runtimes use the streaming manager; an `https://` runtime stays on the buffered `Outcome.Pipe` path (and WebSocket upgrades to it are not proxied), whose `ClientTimeout` uses the same answer-head and idle-gap limits with no total cap. The optional runtime is Supabase's unchanged `supabase/edge-runtime` image with our `deploy/functions/main/index.ts` main worker and `deploy/compose.functions.yml`; secrets and `SUPABASE_*` variables belong in that container's environment/file, never in a request. `/metrics` exposes `bloodbase_realtime_relay_dropped_total`, `bloodbase_websocket_connections_open` (function WebSockets tracked by the manager) and `bloodbase_streamed_downloads_open` (storage stream plans currently held).
