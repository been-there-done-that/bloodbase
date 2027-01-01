#!/usr/bin/env bash
# Setup of a managed PostgreSQL 17 in a throwaway container. Build first: blood build -o /tmp/bb-setup
docker run -d --rm --name bloodbase-dev-managed -e POSTGRES_USER=root0 -e POSTGRES_PASSWORD=spec -p 127.0.0.1:5457:5432 postgres:17-alpine >/dev/null
mkdir -p /tmp/setupm && cd /tmp/setupm; K='JWT_SECRET=reallyreallyreallyreallyverysafe POSTGRES_PASSWORD=spec POSTGRES_PORT=5457 SUPABASE_SECRET_KEY=sb_secret_only_for_this_test_1 SUPABASE_PUBLISHABLE_KEY=sb_publishable_x'
t(){ env $K BLOODBASE_PORT=$1 "${@:2}" /tmp/bb-setup > l$1 2>&1 & echo $! > p$1; for i in $(seq 40); do curl -sf localhost:$1/health >/dev/null && break; kill -0 $(cat p$1) 2>/dev/null || break; sleep .3; done; cat l$1; }
for i in $(seq 60); do docker logs bloodbase-dev-managed 2>&1 | grep -q "init process complete" && docker exec bloodbase-dev-managed pg_isready -q && break; sleep .3; done; sleep .5
D="docker exec bloodbase-dev-managed psql -U root0 -d template1"
$D -tAc "create role boss login createrole createdb bypassrls password 'spec'" ; $D -tAc "create database managed owner boss"; $D -d managed -tAc "create table public.old_secret(x int)"
echo "== not a superuser"; t 8158 POSTGRES_USER=boss POSTGRES_DB=managed; $D -d managed -tAc "select 'anon may read old table: '||has_table_privilege('anon','old_secret','select')"
curl -s -X POST localhost:8158/auth/v1/signup -H 'apikey: sb_publishable_x' -H 'content-type: application/json' -d '{"email":"a@example.com","password":"secret-pass-1"}' | cut -c1-100; echo
kill $(cat p8158) 2>/dev/null; echo "== wrong password"; t 8159 POSTGRES_PASSWORD=no; $D -tAc "select evtname from pg_event_trigger"
docker stop bloodbase-dev-managed >/dev/null
