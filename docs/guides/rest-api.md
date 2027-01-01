# REST API

Every table, view and PostgreSQL function in your exposed schemas is available at `/rest/v1` without generated code. This page shows the headers and query syntax directly with `curl`; `supabase-js` sends the same requests.

## Headers and a first request

Send your key as `apikey` and, when acting as a user, the access token as `Authorization: Bearer …`. Use `sb_publishable_...` for public/anonymous calls, `sb_secret_...` only on a server, and the older `ANON_KEY` / `SERVICE_ROLE_KEY` JWTs if a tool requires them.

```sh [first.sh]
curl -s -i -H "apikey: sb_publishable_..." \
  "http://localhost:8000/rest/v1/announcements?select=id,text&limit=5"
```

The reply includes `Content-Range` with the returned positions and total count when known. `Prefer` changes the response: `return=representation` returns the affected rows from `POST`, `PATCH` and `DELETE`; `count=exact` adds the total to `Content-Range`; `return=minimal` (the default for writes) returns 204 with no body. `Accept: application/vnd.pgrst.object+json` asks for one object instead of an array, and `Range: 0-99` pages results.

## Read, filter and order

Filters go in the query string as `column=operator.value`. Common operators are `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`, `is`, `in`, `cs` and `ov`. Prefix a value with `*` for wildcards in `like`/`ilike`.

```sh [read.sh]
curl -s -H "apikey: sb_publishable_..." \
  "http://localhost:8000/rest/v1/tasks?select=id,title&done=is.true&title=ilike.*phone*&order=id.desc&limit=10"
```

Related rows are requested in `select` by foreign-key name, for example `select=title,projects(name)`. Add `&projects.name=eq.Website` to filter on the related row. `Accept-Profile: public` chooses an exposed schema per request.

## Write with Prefer

`POST` inserts (an array of objects inserts several rows), `PATCH` updates and `DELETE` removes; filters on the URL decide which rows are affected. With `sb_publishable_...` or a user token, row security still applies; `sb_secret_...` bypasses it.

```sh [write.sh]
curl -s -i -X POST \
  -H "apikey: sb_secret_..." \
  -H "content-type: application/json" \
  -H "Prefer: return=representation" \
  -d '{"text":"A note from curl"}' \
  "http://localhost:8000/rest/v1/announcements"
```

For upserts, add `Prefer: resolution=merge-duplicates` (or `resolution=ignore-duplicates`) and target the unique column with `?on_conflict=id`. All SQL values are sent separately from the query structure; never paste untrusted text into a view or function definition.

## Call a function with rpc

PostgreSQL functions are called by `POST /rest/v1/rpc/<function>` with a JSON body of named arguments:

```sh [rpc.sh]
curl -s -X POST \
  -H "apikey: sb_publishable_..." \
  -H "content-type: application/json" \
  -d '{"name":"Ann"}' \
  "http://localhost:8000/rest/v1/rpc/greet"
```

Functions run as the caller's role, so row security inside SQL still holds.

## Schemas and the OpenAPI document

`PGRST_DB_SCHEMAS` lists the schemas exposed by `/rest/v1` (`public` by default). Set it to a comma-separated list such as `public,internal` in `.env`, then use `Accept-Profile` and `Content-Profile` to select one. `PGRST_DB_EXTRA_SEARCH_PATH` lists schemas on the database search path during requests.

`GET /rest/v1/` serves the OpenAPI document describing every exposed table, column, relationship and function:

```sh [openapi.sh]
curl -s -H "apikey: sb_secret_..." http://localhost:8000/rest/v1/ | head -c 160
```

`PGRST_OPENAPI_MODE` can be `follow-privileges` (default), `ignore-privileges` or `disabled`. `PGRST_DB_MAX_ROWS=1000` caps one response at 1000 rows; `0` removes the cap.

## Different from Supabase

- One REST response returns at most 1000 rows (`PGRST_DB_MAX_ROWS=1000`), as on hosted Supabase; self-hosted PostgREST defaults to no limit.
- Aggregates and `EXPLAIN` query plans are off unless `PGRST_DB_AGGREGATES_ENABLED=true` and `PGRST_DB_PLAN_ENABLED=true`; 22 of 48 compared plan cases still differ from PostgREST v14.18, and a few `GET /` OpenAPI document cases differ.
- An embedded filter or `limit` on `PATCH` and `DELETE` is ignored by both PostgREST v14.18 and Bloodbase; use top-level filters.
- With `GOTRUE_JWT_KEYS` set, REST `details` for a bad asymmetric token say `PGRST301` instead of a claim message; REST allows 30 seconds of clock skew on tokens.
- The Blood libraries' cryptography is not independently audited; put HTTPS in front.
- Nothing else known for the core REST surface.

## More

- Supabase's docs: [REST API overview](https://supabase.com/docs/guides/api), [Auto-generated docs](https://supabase.com/docs/guides/api/rest/auto-generated-docs), [Custom schemas](https://supabase.com/docs/guides/api/using-custom-schemas), [PostgREST error codes](https://supabase.com/docs/guides/api/rest/postgrest-error-codes), [Query plans](https://supabase.com/docs/guides/api/query-plans), [JavaScript select](https://supabase.com/docs/reference/javascript/select).
- Our reference: [Tables and data](/guides/tables-and-data), [Settings](/settings), [Compatibility in detail](/compat).
