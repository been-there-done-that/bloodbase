#!/bin/sh
# retry.sh <command...>: runs a command that needs the network up to five times, waiting 5, 10,
# 20 and 40 seconds in between. For downloads and uploads only: a failing test must stay failed.
n=1 wait=${RETRY_WAIT:-5}
while :; do
  "$@" && exit 0
  code=$?
  [ "$n" -lt 5 ] || { echo "retry: gave up after $n tries: $*" >&2; exit "$code"; }
  echo "retry: try $n failed ($code), again in $wait s: $*" >&2
  sleep "$wait"; n=$((n + 1)); wait=$((wait * 2))
done
