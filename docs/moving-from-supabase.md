# Moving from Supabase to Bloodbase

**Import only a project you trust: its functions, triggers and policies will run in your database.**

`bloodbase import` copies a Supabase project's database and storage files into the
Bloodbase database and store configured by your environment. The source is only
read; nothing is written to it, so you can always switch back.

## Before you start

1. Install `postgresql-client` (`pg_dump` and `pg_restore` on `PATH`). Without them,
   the CLI reports the problem and does not move database data.
2. Start Bloodbase with an empty database for the destination (for example
   `POSTGRES_DB=zz_cli_dst`), or leave it stopped — `import` prepares the roles,
   schemas and extensions itself. The destination storage API must be reachable at
   `http://127.0.0.1:$BLOODBASE_PORT` while files are copied (set `--to-storage`
   to point elsewhere).
3. Get a `service_role` key (or `sb_secret_…` key) for the source project and put
   it alone in a file readable only by you (`chmod 600 source-key.txt`).
4. Create a read-only source database role for the dump, with a password you can
   put in the `--from` URI, for example:

   ```sql
   CREATE ROLE cli_migrate LOGIN PASSWORD 'a-long-random-password' BYPASSRLS;
   GRANT pg_read_all_data TO cli_migrate;
   ```

   `BYPASSRLS` is needed because `pg_dump` uses `COPY`, which otherwise obeys row
   security. Drop this role on the source when you are done.

5. Percent-encode special characters in the password: `@` → `%40`, `:` → `%3A`,
   `/` → `%2F`, `#` → `%23`, `%` → `%25`, `+` → `%2B`.
   For a project hosted by Supabase also download its certificate (database settings,
   SSL) and end the URI with `?sslmode=verify-full&sslrootcert=/path/to/ca.crt`.
6. Keep the source URI out of the command line, where every user on the machine can
   read it in `ps`: set `BLOODBASE_IMPORT_FROM`, or pass `--from @FILE` (a mode-600
   file holding the URI), or pipe it in with `--from -`.
7. **Stop uploads to the source before the final run.** The importer compares the
   source `storage.objects` names and versions (size, ETag and `updated_at`) against
   everything it handled after copying, and copies anything new or changed in up to
   three rounds. Rows deleted or still changing after those rounds are reported as
   problems, so a quiet source is needed for a clean final import.

8. **Set `FILE_SIZE_LIMIT` on the destination to at least the size of your largest file**, in bytes.
   It is 50 MiB when not set, and a larger file is then reported as a problem and not copied. Above
   1 GiB also raise `BLOODBASE_MAX_OPEN_UPLOAD_BYTES`. To see the largest file, run on the source:

   ```sql
   select max((metadata->>'size')::bigint) from storage.objects;
   ```

## Steps

```sh
# Check the destination first.
bloodbase check

# Generate keys for the new installation.
bloodbase keys --write .env

# Keep the password out of argv.
export BLOODBASE_IMPORT_FROM='postgres://cli_migrate:p%40ss%3Aword@db.example.com:5432/postgres'

# See the plan (no writes).
bloodbase import \
  --storage-from https://abcdefgh.supabase.co \
  --service-key-file source-key.txt \
  --dry-run

# Run the import.
bloodbase import \
  --storage-from https://abcdefgh.supabase.co \
  --service-key-file source-key.txt
```

Instead of the environment variable you can pipe the URI on standard input with
`--from -`, for example
`printf '%s' 'postgres://cli_migrate:p%40ss%3Aword@db.example.com:5432/postgres' | bloodbase import --from - ...`.

`import` refuses a destination that already has data, checking `pg_class` so that a
table hidden by missing privileges or row security is not mistaken for empty; such a
table is reported and the import stops. If an import was interrupted after the
database was restored, run the same command with `--into-existing`: the database
restore is skipped and file copying resumes from the progress state.

An import reports by name the source's `SECURITY DEFINER` functions, triggers on
`auth` and `storage` tables, and policies on `storage.objects` open to `anon` or
`PUBLIC` without a condition. With `--into-existing`, policies and triggers for
`auth` and `storage` tables are not restored unless `--with-service-policies` is
given, because they would change access to files that are already there.
Without `--overwrite-files`, existing destination files are never replaced.

The state file is appended in place in a mode-700 folder with mode-600 permissions;
its first line records host, port, database and storage URLs of both ends without
secrets, and a file made for another pair is refused (including with `--state`). A
torn last line is ignored and cleared before the next write. State files from older
versions with `"t":"u"` lines (written for a whole page before probing) are ignored,
since those lines cannot tell an interrupted upload of ours from a foreign file.

Before copying a page the destination is asked about each file; an under-way line
(`"t":"w"`) is written only for files the destination answered are missing or are
already ours. The next run with `--into-existing` treats those files as its own,
compares size, ETag and `updated_at` (or content), copies them again with `x-upsert`
if needed, and restores `owner`, `owner_id`, `created_at`, `last_accessed_at` and
`user_metadata` even when the upload had already finished. A `"t":"c"` line counts
only while the destination's size, ETag and `updated_at` equal the source's present
row, so a source file changed since the first run is copied again at any size,
including above 6 MiB; a destination file changed by somebody after our copy is
reported and never replaced. Without `--overwrite-files`, a foreign file that differs
is never replaced in any number of runs.

`--lock-wait-timeout SECONDS` (default 60) bounds `pg_dump --lock-wait-timeout`,
`lock_timeout` on child and our own sessions, and source sessions are read-only;
there is no overall time limit, so large projects can take hours. Temporary folders
are named `bloodbase-import-<pid>-<24 hex>` and removed when the command exits; at
the start of a run, such folders of your own user with mode `0700` whose process is
gone are removed (symlinks are never followed).

At the end it reports tables, rows, users, files, bytes and what was left out.

## What is moved

- Schemas `public` and the project's own user schemas: tables, data, row security
  policies, sequences, types, views and functions, in two `pg_dump` passes.
- `auth.users`, `auth.identities`, `auth.mfa_factors`. Bcrypt password hashes are
  preserved, so existing users sign in with their old password.
- `storage.buckets`, then every bucket's files from `storage.objects` (current
  versions only), paged by `(bucket_id, name COLLATE "C")` with up to `--jobs`
  parallel uploads (default 4, maximum 8). Files up to 6 MiB use one POST that
  carries the source `Content-Type` and `Cache-Control`; larger files stream in
  6 MiB ranged GETs with a fixed ETag into TUS resumable uploads. After each
  page, `owner`, `owner_id`, `created_at`, `last_accessed_at` and `user_metadata`
  are restored for the copied files by one bind-parameter statement.
- Non-system roles without passwords, from `pg_roles`, created on the destination
  with `CREATE ROLE ... NOLOGIN NOSUPERUSER ...` (never login, superuser,
  `BYPASSRLS`, `REPLICATION` or `CREATEROLE`; `INHERIT` and `CREATEDB` are
  preserved). Role memberships and passwords are not copied. Service tables are
  given back to `supabase_auth_admin` and `supabase_storage_admin`, and API role
  grants are applied to imported schemas so their migrations work on the
  destination.
- Publications from `pg_publication`: publish options (`insert`, `update`,
  `delete`, `truncate`), `publish_via_partition_root`, column lists, row filters
  and `FOR TABLES IN SCHEMA`. Tables and schemas that were not imported are left
  out with a note naming the publication and object.
- The destination `auth` and `storage` schemas are brought to the layout the
  services expect (`CREATE TABLE IF NOT EXISTS`, preserving imported rows).

## What is different

- **Realtime partitions are not imported.** Realtime starts with fresh partitions
  on the destination; past broadcast messages do not move.
- **Auth sessions are not imported** by default, so users must sign in again.
  Pass `--with-sessions` if you need `auth.sessions` copied too. Refresh tokens,
  one-time tokens and OAuth flow state stay on the source and are not copied.
- **Database role passwords are not copied.** Roles are recreated without
  passwords; Bloodbase sets the passwords of its own login roles from
  `POSTGRES_PASSWORD`. User passwords in `auth.users` are untouched.
- **Storage object names with control characters** (including newlines), `%`,
  `#`, backslash or non-ASCII bytes are refused by Bloodbase's storage validation
  (as they are by Supabase Storage's own upload validation). The CLI reports each
  such row as a problem and continues with the rest. Quotes, spaces, `+`, nested
  paths and leading dashes work.
- **Files are compared by size, ETag and `updated_at`**, not re-encrypted or
  re-signed: old signed URLs from the source project are not valid on the
  destination. Over 6 MiB the source must support `Range` requests with a stable
  `ETag`; a mid-upload change restarts that file.
- **TLS certificate**: a hosted Supabase database uses a certificate authority that
  computers do not know. Our own connection always checks the certificate, so
  without that authority's file the import stops at the first connection. Download
  the certificate in the project's database settings (SSL) and add
  `sslmode=verify-full&sslrootcert=/path/to/ca.crt` to the
  `--from` URI (percent-encode the path). It checks the chain and hostname in both
  `pg_dump` (`PGSSLMODE`/`PGSSLROOTCERT`) and our own connection (PEM loaded into
  `tls.TrustStore`). `verify-full` requires a DNS hostname; `verify-ca` accepts an
  IP in `pg_dump` but our own connection still checks the hostname. `disable`,
  `allow` and `prefer` on a remote host print a warning.
- **Extensions** are installed by the destination's setup (`pgcrypto`,
  `uuid-ossp`); other extensions used by your project must be installed on the
  destination database before running the import if tables depend on them.
- **Edge Functions, secrets, SMTP credentials and external OAuth provider
  settings** live in the environment, not in the database; copy them to your new
  `.env` by hand.

## Verify

```sh
# Sign in with an existing user's old password.
curl -X POST 'http://127.0.0.1:8000/auth/v1/token?grant_type=password' \
  -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d '{"email":"someone@example.com","password":"their-old-password"}'

# Check row security: the anon key must not see private rows.
curl -H "apikey: $SUPABASE_PUBLISHABLE_KEY" 'http://127.0.0.1:8000/rest/v1/your_table'

# Check a file through the storage API with the new service key.
curl -H "apikey: $SUPABASE_SECRET_KEY" 'http://127.0.0.1:8000/storage/v1/object/bucket/file.txt'

# Sign in with an imported phone number (configure GOTRUE_SMS_PROVIDER first).
curl -X POST 'http://127.0.0.1:8000/auth/v1/token?grant_type=password' \
  -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d '{"phone":"15550109901","password":"their-old-password"}'
```

`bloodbase check` verifies settings, database roles and extensions, `wal_level`,
replication slots, store and port.

## Going back

The source project was never modified. Point your application's URL and keys back
to the original Supabase project; existing users still have their passwords and
sessions there. Nothing in Bloodbase needs to be undone. If you want a second
copy later, drop the destination database (or use a fresh one) and run
`bloodbase import` again.
