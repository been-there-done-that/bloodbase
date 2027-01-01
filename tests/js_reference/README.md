# supabase-js public reference checks
These checks follow the public JavaScript reference (`https://supabase.com/llms/js.txt`, supabase-js 2.121.0), one check per documented method and per example on its page, for database, filters, modifiers, auth, auth admin, MFA, storage, realtime and functions.
`/tmp/bb-jsref` holds `@supabase/supabase-js`, `ws` and `typescript` (npm i @supabase/supabase-js ws typescript); nothing is vendored in this repository.
Start our server on 8191 with `POSTGRES_DB=spec_b` (REST) and on 8192 with `POSTGRES_DB=realtime_b ENABLE_EMAIL_AUTOCONFIRM=true ENABLE_ANONYMOUS_USERS=true GOTRUE_SECURITY_MANUAL_LINKING_ENABLED=false` (auth, storage, realtime); for image transforms add `BLOODBASE_LISTEN_ALL=true IMGPROXY_URL=http://172.19.0.14:5001 IMGPROXY_SOURCE_HOST=172.19.0.1 IMGPROXY_ALLOW_UNSIGNED=true`.
Run `node tests/js_reference/run.mjs [--area name] [--filter text] [--show] [--json out]`; it proxies the official stack (8121, 8131, 8133, 8135) and our two servers behind one address each, compares status, error code/message and normalized data, and prints the methods/examples/equal/different/not comparable table.
Checks reset seeded `zz_jsref_` tables in `spec_b`/`spec_a`, seed a `public.zz_jsref_rt_countries` table in `realtime_a`/`realtime_b`, and clean auth, storage and realtime rows with the `zz_jsref_`/`zz-jsref-` prefixes on start and finish.
Ids, times, tokens and server origins are masked; phone numbers are compared as stored.
An official service that is disabled or unconfigured locally (object lifecycles, CDN purge, mail/SMS/OAuth providers, passkeys, OAuth server, functions runtime) is marked `not comparable`, never equal.
Run `node tests/js_reference/typescript.mjs` to generate types for the temporary `zz_jsref_ts` schema through `/pg/generators/typescript` and type-check `typed/example{1,2,3}.ts` with `tsc` (drops the schema afterwards).
Differences that remain are listed in `docs/compat.md`.
