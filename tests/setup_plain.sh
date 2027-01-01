#!/usr/bin/env bash
# Setup of a plain PostgreSQL 17 in a throwaway container. Build first: blood build -o /tmp/bb-setup
docker run -d --rm --name bloodbase-dev-plain -e POSTGRES_PASSWORD=spec -p 127.0.0.1:5456:5432 postgres:17-alpine >/dev/null
mkdir -p /tmp/setupt && cd /tmp/setupt; K='JWT_SECRET=reallyreallyreallyreallyverysafe POSTGRES_PASSWORD=spec POSTGRES_PORT=5456 SUPABASE_SECRET_KEY=sb_secret_only_for_this_test_1 SUPABASE_PUBLISHABLE_KEY=sb_publishable_x'
t(){ env $K BLOODBASE_PORT=$1 "${@:2}" /tmp/bb-setup > l$1 2>&1 & echo $! > p$1; for i in $(seq 40); do curl -sf localhost:$1/health >/dev/null && break; kill -0 $(cat p$1) 2>/dev/null || break; sleep .3; done; cat l$1; }
echo "== superuser, started while the database starts"; t 8157
curl -s -X POST localhost:8157/auth/v1/signup -H 'apikey: sb_publishable_x' -H 'content-type: application/json' -d '{"email":"a@example.com","password":"secret-pass-1"}' | cut -c1-140; echo
kill $(cat p8157); sleep .5; echo "== second start"; t 8157; kill $(cat p8157)
sleep .3; docker stop bloodbase-dev-plain >/dev/null
