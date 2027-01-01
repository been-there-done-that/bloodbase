#!/usr/bin/env bash
# Runs the whole REST comparison and fails when a score is below tools/rest_scores.txt.
# Needs `sh tools/stack.sh db` and `sh tools/stack.sh rest`. A better score is asked to be written there.
set -u
cd "$(dirname "$0")/.."
got=$(bash tools/oracle_all.sh); echo "$got"
bad=0
while read -r config want; do
  line=$(grep "^$config total " <<<"$got")
  have=$(sed -n 's/^.* total \([0-9]*\)\/.*/\1/p' <<<"$line")
  if [ -z "$have" ] || [ "$have" -lt "${want%/*}" ]; then
    echo "WORSE: $config ${line:-gave no score}, wanted $want"; bad=1
    sed -n 1,80p "/tmp/oracle-$config.txt" 2>/dev/null
  elif [ "$have" -gt "${want%/*}" ]; then
    echo "better: $line, write it into tools/rest_scores.txt"
  fi
done < tools/rest_scores.txt
exit $bad
