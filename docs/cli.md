# bloodbase CLI

Run `bloodbase <command> [options]`. With no command, the server starts as usual.
Every command prints lines beginning with `ok`, `problem`, or spaces for notes, and
returns exit code `0` on success, `1` on a problem, `2` for a malformed command line.
Secrets are never printed, passed as arguments to child processes, or written to logs.

Settings come from the environment and the optional settings file that the server also
reads (`BLOODBASE_ENV_FILE`, `NAME=value` lines). The commands that touch the
database need `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_DB`, `POSTGRES_USER`,
`POSTGRES_PASSWORD` and `JWT_SECRET`.

## Commands

### `bloodbase help`, `bloodbase version`

Print usage and `bloodbase 0.1.9`. `-h` / `--help` and `--version` also work.

### `bloodbase init [--url URL]`

Prints a complete settings file for `deploy/compose.yml` with new secrets: database
password, `JWT_SECRET`, both pairs of API keys and the dashboard's sign-in. `--url` is the
address people will use (default `http://localhost:8000`). Nothing is written:
`docker run --rm ghcr.io/been-there-done-that/bloodbase init > .env`.

### `bloodbase check`

Checks each requirement independently and says what to do when one fails:

- settings: `config.load()` on the same environment and settings file as the server;
- database: reachable, version and logged-in role;
- roles: `anon`, `authenticated`, `service_role`, `authenticator`,
  `supabase_auth_admin`, `supabase_storage_admin`, `postgres`;
- extensions: `pgcrypto` and `uuid-ossp`;
- `wal_level`: `logical` is needed for realtime `postgres_changes`;
- replication slots: free slots in `max_replication_slots`;
- realtime rights: whether `POSTGRES_USER` can maintain `realtime.messages` and its daily
  partitions on a Supabase database (names `bloodbase grant-realtime` when it cannot);
- store: writes and reads back a probe file in `BLOODBASE_STORAGE_DIR`, or puts,
  reads and removes a probe object in the configured S3 bucket;
- port: binds and releases `BLOODBASE_PORT` to check it is free.

`problem` lines include a remedy. Exit code is `1` if any check failed.

### `bloodbase keys [--write FILE]`

Generates 32 random bytes as `JWT_SECRET` (64 hex characters), HS256 `ANON_KEY` and
`SERVICE_ROLE_KEY` tokens, and 24-character `SUPABASE_PUBLISHABLE_KEY` /
`SUPABASE_SECRET_KEY` opaque keys. Prints five `.env` lines. Nothing is written
unless `--write FILE` is given, and an existing file is never overwritten. Written
files have mode `0600`. Use `--write=-file.env` or `--write -file.env` for a name
starting with a dash.

### `bloodbase migrate [--dir PATH] [--dry-run]`

Runs `*.sql` in `supabase/migrations` (or `--dir PATH`) in filename order, each in
its own transaction, and records them in `supabase_migrations.schema_migrations`
(`version`, `statements`, `name`, `inserted_at`) the way the Supabase CLI does:
`version` is the leading timestamp of the filename, or a hash when there is none.
A companion `supabase_migrations.bloodbase_checksums` table stores a SHA-256 of
each applied file so changed history is refused before anything else runs.
`--dry-run` prints the plan without writing.

An applied migration whose file is missing or changed is refused with exit code 1;
add a new migration instead of editing applied history.

### `bloodbase seed FILE`, `bloodbase seed -- FILE`

Runs one SQL file in a single transaction as `POSTGRES_USER`, rolling back on any
error. Use `--` before a filename that starts with a dash.

### `bloodbase types <typescript|python|swift|go> [--schemas a,b] [--included-schemas a,b] [--excluded-schemas a,b] [--include-system-schemas] [--out FILE] [--db-url URI]`

Calls the same generator as `/pg/generators/<typescript|python|swift|go>` without starting a server.
Prints the generated types, or writes them to `--out FILE`. `--db-url postgres://user:password@host:port/db` reads the database directly and needs no server settings or `JWT_SECRET`; without it the `POSTGRES_*` variables (or the settings file) are used, and a missing `JWT_SECRET` is not required.

### `bloodbase import --from URI --storage-from URL --service-key-file FILE [options]`

Moves an existing Supabase project into the destination configured by the
environment. See [moving-from-supabase.md](moving-from-supabase.md).

Options:

| Option | Meaning |
|---|---|
| `--from postgres://user:pass@host:port/db` | Source database; password must be percent-encoded in the URI |
| `--storage-from https://<ref>.supabase.co` | Source storage API origin (or `http://host:port`) |
| `--service-key-file FILE` | File holding the source `service_role` key or `sb_secret_…` key |
| `--dry-run` | Print the database and storage plan; write nothing |
| `--with-sessions` | Also import `auth.sessions` (left out by default) |
| `--into-existing` | Skip the database restore and resume copying files into an existing destination |
| `--overwrite-files` | Replace existing destination files with `x-upsert` (and replace their row metadata) |
| `--with-service-policies` | With `--into-existing`, also restore `auth` and `storage` triggers and policies |
| `--insecure` | Allow plain `http://` to a non-loopback storage host |
| `--state FILE` | Append-only progress state file in a mode-700 folder owned by you; defaults to a file under `${XDG_STATE_HOME:-~/.local/state}/bloodbase` keyed by source, destination and destination database OID. Its first line records host, port, database and storage URLs of both ends (no secrets) and a file made for another pair is refused, including with `--state` |
| `--storage-buckets a,b` | Only copy these source buckets |
| `--to-storage URL` | Destination storage API origin; defaults to `http://127.0.0.1:$BLOODBASE_PORT` |
| `--jobs N` | Copy up to `N` files at once, 1–8 (default 4) |
| `--lock-wait-timeout SECONDS` | Bound lock waits in `pg_dump`, `psql`, `pg_restore` and our own sessions, 1–86400 (default 60); there is no total time limit, so large projects can take hours |

The database half needs `pg_dump` and `pg_restore` on `PATH`; if they are missing,
the CLI says so clearly and leaves database data untouched. Source and destination
credentials are written to temporary mode-`0600` `PGPASSFILE` files and passed to
child processes only through the environment. Child processes receive only `PATH`,
`HOME`, `LANG`, `PGPASSFILE`, `PGSSL*` (except `PGSSLPASSWORD`) and `PGOPTIONS`; no
password, API key or server secret reaches them. A password containing a newline
cannot be put in `PGPASSFILE` and is refused. Temporary folders are named
`bloodbase-import-<pid>-<24 hex>` and removed when the command exits; at the start
of a run, folders of that name owned by this user with mode `0700` whose process is
gone are removed (symlinks are never followed).

`pg_dump` gets `--lock-wait-timeout` in milliseconds, and all child and own source
sessions set `lock_timeout` plus `default_transaction_read_only=on`; destination
sessions set `lock_timeout` only. Before a full import the destination's emptiness is
checked through `pg_class`; a table that cannot be read (no `SELECT` privilege, or
row security on a role without bypass) is refused rather than taken for empty.

For a remote source the default is `sslmode=require`. `pg_dump` then does not check the
server's certificate, but our own connection always does, against the certificates this
computer trusts. Supabase's authority is not among them: pass it with
`sslmode=verify-full&sslrootcert=/path/to/ca.crt` in `--from`. That option goes
to `pg_dump` as `PGSSLMODE`/`PGSSLROOTCERT` and to our own connection via
`tls.TrustStore.from_pem`, so both check the chain and hostname; `verify-full`
requires a DNS hostname (`pkg/pg` fails closed on IP literals), while `verify-ca`
accepts an IP in `pg_dump` but our own connection still verifies the hostname.
`disable`, `allow` and `prefer` on a remote host print a warning.

### `bloodbase grant-realtime [--yes]`

On an existing Supabase database, `realtime.messages` and its daily partitions belong to
`supabase_realtime_admin`, so `POSTGRES_USER` cannot add partitions and SQL/REST broadcasts are
lost. This command gives `POSTGRES_USER` the least rights that let Bloodbase keep the partitions
and the unsent-broadcast index, without changing the table's owner, its row level security, or
anything held by `anon` and `authenticated`:

```sql
GRANT USAGE ON SCHEMA realtime TO "<POSTGRES_USER>";
GRANT supabase_realtime_admin TO "<POSTGRES_USER>" WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;
```

Inherited membership gives ownership-level maintenance of `supabase_realtime_admin`'s objects;
`SET FALSE` refuses `SET ROLE supabase_realtime_admin` and `ADMIN FALSE` refuses granting the role
onward. PostgreSQL 15 and older know no such limits: there the second statement has no `WITH` part,
and the role can also use `SET ROLE supabase_realtime_admin`. Without `--yes` the command only prints these statements and changes nothing. With `--yes`
it runs them in one transaction against `POSTGRES_DB`; it can be run again without harm.

The administrator's `postgres://user:password@host:port/db` URI is accepted for this one run only
through `BLOODBASE_ADMIN_DB_URL`, `--admin-url @FILE` or `--admin-url -` (standard input), so no
password appears in `ps`. A plain `--admin-url postgres://...` argument is refused. The URI's
database is ignored for the statements: they always run against `POSTGRES_DB`. Output and errors
are scrubbed of every password and URI password.

## Security and hostile input

SQL values are bind parameters; SQL identifiers go through `pg.quote_ident`.
Child processes receive explicit argv arrays, never a shell command containing
user text. Names with quotes, newlines and leading dashes in migration files, seed
files, schemas, tables and storage objects are kept as data. Output from child
processes is scrubbed of source and destination passwords and API keys.

Scheduled jobs (`cron`) and queues (`pgmq`) are not copied, as the destination has its own. The
command names those of the source; create them again with `cron.schedule` and `pgmq.create`.

## Storage file import

Files come from the source database's `storage.objects` joined to `storage.buckets`,
paged by `(bucket_id, name COLLATE "C")` with current versions only (`archived_at is null`
and no delete marker where those columns exist). The `/object/list` API is not used,
because it only returns one level of names and hides nested files.

Each upload sends the source row's `metadata->>'mimetype'` and `metadata->>'cacheControl'`.
After every page one bind-parameter statement (`jsonb_to_recordset`) restores `owner`,
`owner_id`, `created_at`, `last_accessed_at` and `user_metadata` for files this import
copied, without overwriting a destination row that already has another owner unless
`--overwrite-files` is given.

The state file starts with an identity line naming both ends. Before copying a page
the destination is asked about every file; an under-way line (`"t":"w"`) is appended
only for files the destination answered are missing or are already in our progress
state. Older state files with `"t":"u"` lines (written for a whole page before probing
the destination) are ignored and confer no ownership. A `"t":"c"` line counts only
while the destination's size, ETag and `updated_at` equal the source's present row;
if the source changed, our file is copied again with `x-upsert` at any size, including
over 6 MiB. If the destination contradicts the version our `"c"` line recorded, the
file was changed by somebody after our copy and is reported, not replaced. A foreign
file that differs is never replaced without `--overwrite-files`, in any number of runs.

Files over 6 MiB are read in 6 MiB ranged GETs with a fixed `If-Match` ETag and
uploaded through TUS (`/upload/resumable`), with a measured peak RSS at `--jobs 8`
of 28.2 MiB on the real-source suite (a 200 MiB file plus thousands of small files)
and 12.6 MiB on 1,005 small files, so memory stays well under 100 MiB and there is
no 64 MiB file limit. The `COPY` dumps of the `auth` and `storage` tables
are filtered line by line as a stream, never held whole. The number of handled files
must equal the number of source rows; otherwise the report names the first ten
unhandled files.

Object names with control characters, `%`, `#`, backslash or non-ASCII bytes are refused
by both the official storage API and Bloodbase's storage validation; the import reports
those rows as problems instead of failing silently. Names with spaces, quotes and `+` work.

## Tests

`node tests/grant_realtime.mjs` creates `zz_grant` on `127.0.0.1:5455`, runs Bloodbase on port
`8290` with a role of its own, and checks the start message, lost broadcasts before the grant,
SQL and REST broadcasts and tomorrow's partition after it, unchanged `anon`/`authenticated`
catalogue, a second run, a weak login, missing `--yes`, and all three administrator URI inputs.

`node tests/cli.mjs` builds the binary and exercises every command (right and
wrong), then imports from `zz_cli_src` on `127.0.0.1:5455` into `zz_cli_dst`,
starts a server on port `8149`, and verifies sign-in with the old password, row
security and byte-equal files. It uses port `8147` for a source storage mock.

`node tests/cli_real.mjs` imports from the official storage service on
`127.0.0.1:8133` (database `storage_a`) into `zz_cli_real_dst` on a Bloodbase of
its own on port `8185`, comparing every file byte by byte and every storage.objects
metadata column, including a 200 MiB file, 1,005 small files, 105 folders, allowed
MIME types, a private bucket with an imported user owner, and sign-in by email and
phone with imported TOTP factors and REST row security. It removes everything it
created, including on failure.
