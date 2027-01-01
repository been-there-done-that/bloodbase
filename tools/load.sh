#!/bin/sh
# Compares throughput with the official server: tools/load.sh <port> <path> <official url>
for u in "http://127.0.0.1:$1$2" "$3"; do echo "== $u"; oha --no-tui -z 5s -c 16 "$u" 2>&1 | grep -E 'Requests/sec|Success rate|Average:|99.00%|\[[0-9]{3}\] [0-9]+ resp' | head -6; done
