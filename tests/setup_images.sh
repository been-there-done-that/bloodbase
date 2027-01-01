#!/bin/bash
# Starts the program on databases other people prepared: Supabase's image bare and with role passwords, plain PostgreSQL fresh, with a
# foreign auth schema, and an older Supabase. bash tests/setup_images.sh <program>   (containers bb-setupcheck*, ports 5489 and 5491)
B=$1; bad=0; say(){ if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: $2, wanted $3"; bad=1; fi; }
start(){ env -i PATH="$PATH" HOME="$HOME" POSTGRES_HOST=127.0.0.1 POSTGRES_PORT=$1 POSTGRES_PASSWORD=spec POSTGRES_DB=$2 JWT_SECRET=reallyreallyreallyreallyverysafe BLOODBASE_PORT=8172 BLOODBASE_REQUIRE_APIKEY=false BLOODBASE_SUPERVISE=false $B > /tmp/bb-setup.log 2>&1 & S=$!; sleep 4; }
signup(){ curl -s -m 9 -o /dev/null -w '%{http_code}' -XPOST -H 'content-type: application/json' -d "{\"email\":\"$1@example.com\",\"password\":\"correct horse\"}" http://127.0.0.1:8172/auth/v1/signup; }
stop(){ kill $S 2>/dev/null; wait $S 2>/dev/null; }
wait_db(){ sleep 3; for i in $(seq 60); do docker exec $1 env PGPASSWORD=spec psql -U postgres -h 127.0.0.1 -c 'select 1' >/dev/null 2>&1 && break; sleep 1; done; sleep 2; }
trap 'docker rm -fv bb-setupcheck bb-setupcheck2 >/dev/null 2>&1' EXIT
docker run -d --name bb-setupcheck -e POSTGRES_PASSWORD=spec -p 127.0.0.1:5489:5432 supabase/postgres:17.6.1.136 >/dev/null
docker run -d --name bb-setupcheck2 -e POSTGRES_PASSWORD=spec -p 127.0.0.1:5491:5432 postgres:17-alpine >/dev/null
Q="docker exec -i bb-setupcheck env PGPASSWORD=spec psql -h 127.0.0.1 -U supabase_admin -d postgres -At -q"; P="docker exec -i bb-setupcheck2 psql -U postgres -v ON_ERROR_STOP=1 -q -At"
wait_db bb-setupcheck; wait_db bb-setupcheck2
start 5489 postgres; say "bare image: starts" "$(curl -s -m 3 http://127.0.0.1:8172/health)" ok; say "bare image: names the refused roles" "$(grep -c 'refuses the role' /tmp/bb-setup.log)" 3; stop
$Q -c "alter role authenticator password 'spec'" -c "alter role supabase_auth_admin password 'spec'" -c "alter role supabase_storage_admin password 'spec'"
start 5489 postgres; say "image with passwords: sign up" "$(signup a)" 200; say "image with passwords: no complaint" "$(grep -c 'refuses the role' /tmp/bb-setup.log)" 0; stop
start 5489 postgres; say "image, second start: sign up" "$(signup b)" 200; say "image, second start: says nothing was created" "$(grep -c 'created the roles' /tmp/bb-setup.log)" 0; stop
for d in fresh otherapp older; do $P -c "create database $d"; done; $P -d otherapp -c "create schema auth" -c "create table auth.members(id int)"
start 5491 fresh; say "fresh: sign up" "$(signup a)" 200; stop
start 5491 otherapp; say "other application's auth: refuses to start" "$(grep -c 'another application' /tmp/bb-setup.log)" 1; stop; say "other application's auth: untouched" "$($P -d otherapp -c "select string_agg(tablename,',') from pg_tables where schemaname='auth'")" members
start 5491 older; stop; $P -d older -c "insert into auth.schema_migrations select '2020'||g from generate_series(1,40) g" -c "drop table auth.scim_users, auth.scim_tokens cascade"
b=$($P -d older -c "select count(*) from pg_tables where schemaname='auth'"); start 5491 older; stop; say "older Supabase: tables left alone" "$($P -d older -c "select count(*) from pg_tables where schemaname='auth'")" "$b"
exit $bad
