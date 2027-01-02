#!/usr/bin/env bash
# The sign-in security suite and the attacks on the OAuth server, on two new, empty databases:
# a database older tests have used can hide a missing table or column.
# Usage: tools/auth_gate.sh <program>; needs the container bloodbase-dev-db and ports 8143, 8701, 8702.
set -eu
cd "$(dirname "$0")/.."
program=$1
security_db=gate_auth_$$
oauth_db=gate_oauth_$$
pid=
admin() { docker exec bloodbase-dev-db "$@" > /dev/null; }
finish() {
  [ -z "$pid" ] || kill "$pid" 2> /dev/null || true
  admin dropdb -U postgres --if-exists --force "$security_db" || true
  admin dropdb -U postgres --if-exists --force "$oauth_db" || true
}
trap finish EXIT
admin createdb -U postgres "$security_db"
admin createdb -U postgres "$oauth_db"
set -a; . tools/dev.env; set +a
export BLOODBASE_SETUP=true # as every user has it: the program prepares the empty database

storage=$(mktemp -d)
POSTGRES_DB=$security_db BLOODBASE_PORT=8143 RATE_LIMIT_HEADER=X-Forwarded-For ENABLE_ANONYMOUS_USERS=true \
  JWT_SECRET=reallyreallyreallyreallyverysafe BLOODBASE_REQUIRE_APIKEY=false BLOODBASE_STORAGE_DIR=$storage \
  "$program" > "$storage/server.log" 2>&1 &
pid=$!
for _ in $(seq 50); do curl -s -o /dev/null -m 1 127.0.0.1:8143/health && break; sleep 0.2; done
bad=0
AUTH_BIN=$program POSTGRES_USER=supabase_admin POSTGRES_DB=$security_db node tests/auth_security.mjs http://127.0.0.1:8143/auth/v1 > "$storage/security.out" 2>&1 || bad=1
grep -E '^FAIL|^[0-9]+/[0-9]+' "$storage/security.out" || tail -20 "$storage/security.out"
OAUTH_DB=$oauth_db node tests/oauth_attacks.mjs "$program" || bad=1
[ "$bad" = 0 ] || tail -20 "$storage/server.log"
exit "$bad"
