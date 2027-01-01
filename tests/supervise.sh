#!/usr/bin/env bash
# The program restarts its server after a crash and stops it with itself. Needs the dev database.
cd "$(dirname "$0")/.."; B=/tmp/bb-supervise; blood build -o $B >/dev/null 2>&1 || exit 1
set -a; . tools/dev.env; set +a; export BLOODBASE_SUPERVISE=true BLOODBASE_PORT=8154
$B > $B.log 2>&1 & p=$!; up(){ for _ in $(seq 50); do curl -sf -m 1 localhost:8154/health >/dev/null && return; sleep .1; done; echo "FAIL not up: $1"; }
kid(){ pgrep -P $p; }
up start; a=$(kid); kill -ABRT $a; sleep .1; up "after a crash"; b=$(kid); [ -n "$b" ] && [ "$a" != "$b" ] && echo "ok restarted" || echo "FAIL restart $a $b"
kill -KILL $b; up "after a kill"; c=$(kid)
s=$(date +%s%N); kill -TERM $p; wait $p; r=$?; ms=$(( ($(date +%s%N)-s)/1000000 )); sleep .1; kill -0 $c 2>/dev/null && echo "FAIL child left" || echo "ok stopped in $ms ms, code $r"
JWT_SECRET=short $B; [ $? = 1 ] && echo "ok a wrong setting ends it at once" || echo FAIL
$B > $B.log2 2>&1 & p=$!; up again; grep -h VmRSS /proc/$p/status /proc/$(kid)/status | tr '\n' ' '; echo; kill -INT $p; wait $p; cat $B.log
