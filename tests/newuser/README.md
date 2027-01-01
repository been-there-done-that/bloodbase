# New user walk

1. An empty PostgreSQL: `docker run -d --name bb-newuser -p 127.0.0.1:5466:5432 -e POSTGRES_PASSWORD=new-user-pw postgres:17-alpine postgres -c wal_level=logical`
2. In a folder of your own: `npm i @supabase/supabase-js ws`, copy `walk.mjs` there.
3. Start the server with the settings the script names (port 8190, `BLOODBASE_SETUP=true`), then `node walk.mjs`.

# Freeze walk

`freeze.mjs` needs no npm packages beyond Node 18's `fetch`. Start the server on port 8153 with `BLOODBASE_STATEMENT_TIMEOUT=5000`, and point `PG_CONTAINER` at the PostgreSQL container (default `bb-freeze` on 127.0.0.1:5468). Run it after `walk.mjs`; it pauses PostgreSQL for 25 s, sends 40 requests, checks `/health`, `/health/ready` and `/`, then checks recovery, atomicity, leaked connections and 200 parallel requests. It also excludes `pg_sleep(3) x 8` beside normal reads. For TLS, set `POSTGRES_SSLMODE=require` and a container with `ssl=on` and a certificate trusted by the system store.
   For another address or port, set `BLOODBASE_URL` or pass it as the first argument.
