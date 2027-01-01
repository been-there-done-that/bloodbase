#!/usr/bin/env bash
# Builds the image, starts it with a plain PostgreSQL, signs a user up, restarts, signs in. Removes it all afterwards.
set -e; cd "$(dirname "$0")/.."; BLOOD_CPU=generic blood build -o deploy/bloodbase >/dev/null 2>&1
T=$(mktemp -d); cp -r deploy/. $T; cd $T; r(){ openssl rand -hex 24; }
sed -e "s/^POSTGRES_PASSWORD=/&$(r)/; s/^JWT_SECRET=/&$(r)/; s/^SUPABASE_PUBLISHABLE_KEY=/&sb_publishable_k1/; s/^SUPABASE_SECRET_KEY=/&sb_secret_$(r)/; s/^DASHBOARD_USERNAME=/&owner/; s/^DASHBOARD_PASSWORD=/&$(r)/" env.example > .env
export BLOODBASE_PUBLISH=127.0.0.1:8160; C="docker compose -p bloodbase-deploy-test"
trap 'cd $T; $C down -v -t 2 >/dev/null 2>&1; rm -rf $T' EXIT
$C up -d --build >up.log 2>&1 || { tail -20 up.log; exit 1; }
up(){ for _ in $(seq 100); do curl -sf -m 1 localhost:8160/health >/dev/null && return; sleep .3; done; echo "FAIL not up"; $C logs --tail 20; exit 1; }
j(){ curl -s -m 10 -H 'apikey: sb_publishable_k1' -H 'content-type: application/json' "$@"; }
up; j localhost:8160/auth/v1/signup -d '{"email":"a@example.com","password":"secret-pass-1"}' | grep -q access_token && echo "ok sign-up" || echo "FAIL sign-up"
$C restart -t 5 bloodbase >/dev/null 2>&1; up; j "localhost:8160/auth/v1/token?grant_type=password" -d '{"email":"a@example.com","password":"secret-pass-1"}' | grep -q access_token && echo "ok sign-in after a restart" || echo "FAIL sign-in"
curl -s localhost:8160/ | grep -qi '<title>' && echo "ok dashboard" || echo "FAIL dashboard"
$C exec -T db psql -U postgres -tAc 'show wal_level' | sed 's/^/ok wal_level /'
docker image ls bloodbase --format 'image {{.Size}}'; docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | grep bloodbase-deploy; $C logs bloodbase | tail -4
