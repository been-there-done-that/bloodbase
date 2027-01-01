#!/bin/bash
# Runs the README's quick start as written, in a copy, as project bb-readme on port 8210, and signs somebody up. Removes everything after.
cd "$(dirname "$0")/.."; T=$(mktemp -d /tmp/bbqs.XXXX); git checkout-index -a --prefix="$T/"
trap 'cd "$T/deploy" && docker compose -p bb-readme --profile images down -v --rmi local >/dev/null 2>&1; rm -rf "$T"' EXIT
cd "$T"; awk '/^## Start in five/{f=1} f&&/^```sh/{p=1;next} p&&/^```/{exit} p' README.md | sed 's/^docker compose up/echo BLOODBASE_PUBLISH=127.0.0.1:8210 >> .env; docker compose -p bb-readme up/; /^curl /d' > qs.sh
bash -e qs.sh >qs.log 2>&1 || { tail -5 qs.log; echo "FAIL quick start"; exit 1; }
for i in $(seq 30); do curl -sf http://127.0.0.1:8210/health >/dev/null && break; sleep 1; done
K=$(sed -n 's/^SUPABASE_PUBLISHABLE_KEY=//p' deploy/.env)
S=$(curl -s -o /dev/null -w '%{http_code}' -H "apikey: $K" -H 'content-type: application/json' -d '{"email":"a@example.com","password":"correct horse 1"}' http://127.0.0.1:8210/auth/v1/signup)
D=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8210/)
[ "$S $D" = "200 200" ] && echo "ok quick start: sign up $S, dashboard $D" || { echo "FAIL sign up $S, dashboard $D"; cd deploy; docker compose -p bb-readme logs bloodbase | tail -5; exit 1; }
