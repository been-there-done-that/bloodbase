#!/usr/bin/env bash
# All ten REST configurations, two at a time, each on its own server: bash tools/oracle_all.sh [--methods GET,HEAD]
# Prints one total per configuration; details in /tmp/oracle-<config>.txt.
cd "$(dirname "$0")/.."; BIN=$(mktemp /tmp/bloodbase-oracle-XXXX); blood build -o "$BIN" >/dev/null 2>&1 || { echo "does not build"; exit 1; }
trap 'rm -f "$BIN"' EXIT
one() { # config port settings...
  local c=$1 p=$2; shift 2
  ( set -a; . tools/dev.env; for s in "$@"; do export "$s"; done; BLOODBASE_PORT=$p; exec "$BIN" ) >/tmp/oracle-$c.log 2>&1 & local pid=$!
  for _ in $(seq 50); do curl -s -o /dev/null -m 1 127.0.0.1:$p/health && break; sleep .1; done
  timeout 100 node tools/oracle.mjs --config "$c" --port "$p" --show 100 "${ARGS[@]}" > /tmp/oracle-$c.txt 2>&1; tail -1 /tmp/oracle-$c.txt; kill $pid; wait $pid 2>/dev/null
}
ARGS=("$@")
# Two at a time: the test database has 100 connections, shared with everything else that runs.
one base 8161 &
one aggregates 8162 PGRST_DB_AGGREGATES_ENABLED=true; one plan 8163 PGRST_DB_PLAN_ENABLED=true
one limited 8164 PGRST_DB_MAX_ROWS=2; one schemas 8165 'PGRST_DB_SCHEMAS=v1,v2,SPECIAL "@/\#~_-'
one paths 8166 'PGRST_DB_EXTRA_SEARCH_PATH=public,extensions,EXTRA "@/\#~_-'; one unicode 8167 PGRST_DB_SCHEMAS=تست
one root 8168 PGRST_DB_ROOT_SPEC=root
one openapi 8169 PGRST_OPENAPI_MODE=ignore-privileges PGRST_OPENAPI_SECURITY_ACTIVE=true PGRST_OPENAPI_SERVER_PROXY_URI=https://postgrest.com/openapi.json
one noopenapi 8171 PGRST_OPENAPI_MODE=disabled PGRST_JWT_AUD=youraudience
wait
