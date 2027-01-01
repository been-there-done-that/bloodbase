#!/bin/sh
# Throwaway servers for development and comparison: tools/stack.sh up|db|rest|storage|meta|realtime|down
# Databases spec_a (official) and spec_b (Bloodbase) hold the same PostgREST fixtures.
set -eu
DATA=$(cd "$(dirname "$0")/../testdata/rest" && pwd)
P=bloodbase-dev
PGPORT=${PGPORT:-5455}
rest() { # name port [env...]
  n=$1 port=$2; shift 2
  docker run -d --name $P-rest-$n --network $P -p "127.0.0.1:$port:3000" \
    -e PGRST_DB_URI="postgres://authenticator:spec@$P-db:5432/spec_a" \
    -e PGRST_JWT_SECRET=reallyreallyreallyreallyverysafe -e PGRST_DB_ANON_ROLE=postgrest_test_anonymous \
    -e PGRST_DB_SCHEMAS=test -e PGRST_DB_EXTRA_SEARCH_PATH= -e PGRST_DB_PRE_REQUEST=test.switch_role \
    -e PGRST_DB_TX_END=rollback-allow-override "$@" postgrest/postgrest:v14.18 >/dev/null
}
q() { docker exec $P-db psql -q -v ON_ERROR_STOP=0 -U supabase_admin -h 127.0.0.1 "$@"; }
case "$1" in
db) # PostgreSQL with the fixtures: enough for `blood test --tag db`
  docker network create $P >/dev/null
  docker run -d --name $P-db --network $P -p "127.0.0.1:$PGPORT:5432" -e POSTGRES_PASSWORD=spec supabase/postgres:17.6.1.136 >/dev/null
  i=0; until [ "$(docker inspect -f '{{.State.Health.Status}}' $P-db)" = healthy ]; do i=$((i+1)); [ $i -lt 120 ] || exit 1; sleep 0.5; done
  docker exec $P-db mkdir -p /tmp/test/spec
  docker cp "$DATA/fixtures" $P-db:/tmp/test/spec/fixtures >/dev/null
  q -d postgres -c "alter role authenticator reset all" -c "alter role authenticator password 'spec'" -c "create database spec_a template template0"
  q -d spec_a -v PGUSER=authenticator -f /tmp/test/spec/fixtures/load.sql >/dev/null
  q -d postgres -c "create database spec_b template spec_a" -c "alter database spec_b set request.jwt.claim.id = '-1'"
  for d in spec_a spec_b; do q -d $d -c analyze; done
  ;;
rest) # after `db`: the official PostgREST in its ten configurations
  rest base 8121
  rest aggregates 8122 -e PGRST_DB_AGGREGATES_ENABLED=true
  rest plan 8123 -e PGRST_DB_PLAN_ENABLED=true
  rest limited 8124 -e PGRST_DB_MAX_ROWS=2
  rest schemas 8125 -e PGRST_DB_SCHEMAS='v1,v2,SPECIAL "@/\#~_-'
  rest paths 8126 -e PGRST_DB_EXTRA_SEARCH_PATH='public,extensions,EXTRA "@/\#~_-'
  rest unicode 8127 -e LANG=C.UTF-8 -e PGRST_DB_SCHEMAS=تست
  rest root 8128 -e PGRST_DB_ROOT_SPEC=root
  rest openapi 8129 -e PGRST_OPENAPI_MODE=ignore-privileges -e PGRST_OPENAPI_SECURITY_ACTIVE=true -e PGRST_OPENAPI_SERVER_PROXY_URI=https://postgrest.com/openapi.json
  rest noopenapi 8130 -e PGRST_OPENAPI_MODE=disabled -e PGRST_JWT_AUD=youraudience
  ;;
up) # db, rest and the official auth server
  sh "$0" db; sh "$0" rest
  # The official auth server migrates auth_a; Bloodbase starts from a copy of an unmigrated one.
  for d in auth_a auth_b; do
    q -d template1 -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = 'postgres' and pid <> pg_backend_pid()" >/dev/null
    q -d template1 -c "create database $d template postgres owner postgres"
  done
  q -d template1 -c "alter role supabase_auth_admin password 'spec'" -c "alter role supabase_storage_admin password 'spec'"
  docker run -d --name $P-auth --network $P -p 127.0.0.1:8131:9999 \
    -e GOTRUE_API_HOST=0.0.0.0 -e GOTRUE_API_PORT=9999 -e API_EXTERNAL_URL=http://127.0.0.1:8131 \
    -e GOTRUE_DB_DRIVER=postgres -e GOTRUE_DB_DATABASE_URL="postgres://supabase_auth_admin:spec@$P-db:5432/auth_a" \
    -e GOTRUE_SITE_URL=http://localhost:3000 -e GOTRUE_JWT_SECRET=reallyreallyreallyreallyverysafe \
    -e GOTRUE_JWT_EXP=3600 -e GOTRUE_JWT_AUD=authenticated -e GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated -e GOTRUE_JWT_ADMIN_ROLES=service_role \
    -e GOTRUE_EXTERNAL_EMAIL_ENABLED=true -e GOTRUE_MAILER_AUTOCONFIRM=true -e GOTRUE_EXTERNAL_ANONYMOUS_USERS_ENABLED=true \
    -e GOTRUE_MFA_TOTP_ENROLL_ENABLED=true -e GOTRUE_MFA_TOTP_VERIFY_ENABLED=true supabase/gotrue:v2.200.0 >/dev/null
  ;;
storage) # after `up`: the official storage server on 8133 with database storage_a, and storage_b for ours
  for d in storage_a storage_b; do
    q -d template1 -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = 'postgres' and pid <> pg_backend_pid()" >/dev/null
    q -d template1 -c "create database $d template postgres owner postgres"
  done
  # HS256 tokens of the roles anon and service_role, valid until 2100, for the test secret only.
  tok() { node -e 'const c=require("crypto"),b=x=>Buffer.from(x).toString("base64url"),s=b(JSON.stringify({alg:"HS256",typ:"JWT"}))+"."+b(JSON.stringify({role:process.argv[1],iss:"supabase",iat:1700000000,exp:4102444800}));console.log(s+"."+c.createHmac("sha256","reallyreallyreallyreallyverysafe").update(s).digest("base64url"))' "$1"; }
  docker run -d --name $P-imgproxy --network $P -e IMGPROXY_BIND=:5001 -e IMGPROXY_LOCAL_FILESYSTEM_ROOT=/ -e IMGPROXY_USE_ETAG=false -e IMGPROXY_AUTO_WEBP=true -e IMGPROXY_MAX_SRC_RESOLUTION=16.8 -v $P-files:/var/lib/storage ghcr.io/imgproxy/imgproxy:v4.0.25 >/dev/null
  docker run -d --name $P-storage --network $P -p 127.0.0.1:8133:5000 \
    -e ANON_KEY="$(tok anon)" -e SERVICE_KEY="$(tok service_role)" -e AUTH_JWT_SECRET=reallyreallyreallyreallyverysafe -e PGRST_JWT_SECRET=reallyreallyreallyreallyverysafe \
    -e DATABASE_URL="postgres://supabase_storage_admin:spec@$P-db:5432/storage_a" -e REQUEST_ALLOW_X_FORWARDED_PATH=true -e STORAGE_PUBLIC_URL=http://127.0.0.1:8133 \
    -e FILE_SIZE_LIMIT=52428800 -e STORAGE_BACKEND=file -e FILE_STORAGE_BACKEND_PATH=/var/lib/storage -e TENANT_ID=stub -e REGION=local -e GLOBAL_S3_BUCKET=stub \
    -e S3_PROTOCOL_ACCESS_KEY_ID=devkey -e S3_PROTOCOL_ACCESS_KEY_SECRET=devsecret \
    -e ENABLE_IMAGE_TRANSFORMATION=true -e IMGPROXY_URL=http://$P-imgproxy:5001 -v $P-files:/var/lib/storage supabase/storage-api:v1.112.8 >/dev/null
  ;;
meta) # after `up`: the official postgres-meta on 8134 with database meta_a, and meta_b for ours
  for d in meta_a meta_b; do
    q -d template1 -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = 'postgres' and pid <> pg_backend_pid()" >/dev/null
    q -d template1 -c "create database $d template postgres owner postgres"
  done
  docker run -d --name $P-meta --network $P -p 127.0.0.1:8134:8080 -e PG_META_PORT=8080 \
    -e PG_META_DB_HOST=$P-db -e PG_META_DB_PORT=5432 -e PG_META_DB_NAME=meta_a -e PG_META_DB_USER=supabase_admin -e PG_META_DB_PASSWORD=spec \
    supabase/postgres-meta:v1.1.1 >/dev/null
  ;;
realtime) # after `up`: the official realtime server on 8135 with database realtime_a, and realtime_b for ours
  for d in realtime_a realtime_b; do
    q -d template1 -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = 'postgres' and pid <> pg_backend_pid()" >/dev/null
    q -d template1 -c "create database $d template postgres owner postgres"
    q -d $d -c "create schema if not exists _realtime" -c "alter schema _realtime owner to supabase_admin"
  done
  docker run -d --name realtime-dev.$P-realtime --network $P -p 127.0.0.1:8135:4000 \
    -e PORT=4000 -e DB_HOST=$P-db -e DB_PORT=5432 -e DB_USER=supabase_admin -e DB_PASSWORD=spec -e DB_NAME=realtime_a \
    -e DB_AFTER_CONNECT_QUERY='SET search_path TO _realtime' -e DB_ENC_KEY=supabaserealtime -e API_JWT_SECRET=reallyreallyreallyreallyverysafe \
    -e SECRET_KEY_BASE=UpNVntn3cDxHJpq99YMc1T1AQgQpc8kfYTuRgBiYa15BLrx8etQoXz3gZv1/u2oq -e METRICS_JWT_SECRET=reallyreallyreallyreallyverysafe \
    -e ERL_AFLAGS='-proto_dist inet_tcp' -e GEN_RPC_SOCKET_IP=127.0.0.1 -e DNS_NODES="''" -e RLIMIT_NOFILE=10000 -e APP_NAME=realtime \
    -e SEED_SELF_HOST=true -e RUN_JANITOR=true supabase/realtime:v2.190.20 >/dev/null
  ;;
down)
  docker ps -aq --filter "name=^$P-" --filter "name=^realtime-dev.$P-" | xargs -r docker rm -fv >/dev/null
  docker volume rm $P-files >/dev/null 2>&1 || true
  docker network rm $P >/dev/null 2>&1 || true ;;
*) echo "usage: $0 up|db|rest|storage|meta|realtime|down" >&2; exit 2 ;;
esac
