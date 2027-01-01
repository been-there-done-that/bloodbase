#!/bin/sh
# Builds Bloodbase and runs it against the dev stack: tools/dev.sh [port] [NAME=value ...]
# Prints the process id. Stop it with: kill <pid>
set -eu
cd "$(dirname "$0")/.."
PORT=${1:-8140}; [ $# -gt 0 ] && shift
OUT=${TMPDIR:-/tmp}/bloodbase-$PORT
if curl -s -o /dev/null "http://127.0.0.1:$PORT/health"; then echo "port $PORT is in use by another server" >&2; exit 1; fi
blood build -o "$OUT" >&2
set -a; . ./tools/dev.env; set +a
env BLOODBASE_PORT="$PORT" "$@" "$OUT" >"$OUT.log" 2>&1 &
pid=$!
i=0; until curl -sf "http://127.0.0.1:$PORT/health" >/dev/null; do i=$((i+1)); [ $i -lt 50 ] && kill -0 $pid 2>/dev/null || { cat "$OUT.log" >&2; exit 1; }; sleep 0.1; done
echo $pid
