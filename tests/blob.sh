#!/usr/bin/env bash
# The S3 client against Floci (a local AWS emulator) in a throwaway container.
cd "$(dirname "$0")/.."; N=bloodbase-dev-floci
docker run -d --rm --name $N -p 127.0.0.1:4566:4566 floci/floci:latest >/dev/null || exit 1
trap 'docker stop -t 1 $N >/dev/null' EXIT
for _ in $(seq 60); do curl -s -m 1 -o /dev/null -X PUT http://127.0.0.1:4566/files && break; sleep .3; done
BLOOD_NO_VERDICT_CACHE=1 BLOOD_TEST_TIMEOUT_MS=60000 BLOB_TEST_ENDPOINT=http://127.0.0.1:4566 blood test blob/ 2>&1 | tail -20
