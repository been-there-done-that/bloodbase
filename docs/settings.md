# Environment settings

Bloodbase reads settings once when it starts. The environment wins over a `.env` file in the current directory, or over the file named by `BLOODBASE_ENV_FILE`. The file uses Docker Compose's `NAME=value` syntax: `#` comments, optional `export`, single quotes for literal text, double quotes with backslash escapes. A malformed line stops the start.

`deploy/env.example` is a template. Long random values: `openssl rand -hex 32`. Without `POSTGRES_PASSWORD` or `JWT_SECRET` the program stops with the name of the missing setting. An invalid number, port, URL or switch also stops it and names the setting.

## Core and database

| Name | Default | What it does |
|---|---|---|
| `BLOODBASE_ENV_FILE` | `.env` in the current directory, if present | File of extra settings. The named file must exist. Values already in the environment are not overwritten. |
| `BLOODBASE_PORT` | `8000` | HTTP port to listen on. 1..65535. |
| `BLOODBASE_LISTEN_ALL` | `false` | Listen on every address instead of loopback. The Dockerfile sets it to `true`. |
| `BLOODBASE_WORKERS` | `16` | Number of worker threads that handle database requests. 1..512. |
| `BLOODBASE_STATEMENT_TIMEOUT` | `60000` | Longest a statement may run, in milliseconds. Five seconds later the connection itself is cut, so a frozen database cannot hold a request. `0` means no limit. |
| `BLOODBASE_STATEMENT_TIMEOUT_MS` | `60000` | Older spelling of `BLOODBASE_STATEMENT_TIMEOUT`, which wins. |
| `BLOODBASE_SETUP` | `true` | On start, create the missing roles, schemas, extensions and auth tables in the database. |
| `BLOODBASE_WEBHOOKS` | `true` | Run database webhooks: create and use `supabase_functions.http_request()`, its queue and its result table. `false` turns both the trigger function and the sender off. A database that already has Supabase's `http_request()` is left alone either way. |
| `BLOODBASE_CRON` | `true` | Run the built-in scheduled jobs service when `pg_cron` is not installed. `false` leaves the database and scheduler untouched. See [Scheduled jobs](/guides/scheduled-jobs). |
| `BLOODBASE_SUPERVISE` | `true` | The first process starts a child and restarts it after a crash. Look at the server log to see the crash. |
| `BLOODBASE_CHILD` | unset | Internal marker set by the supervisor in its child. Not a user setting. |
| `POSTGRES_HOST` | `127.0.0.1` | PostgreSQL host. Realtime needs logical WAL (`wal_level=logical`). |
| `POSTGRES_PORT` | `5432` | PostgreSQL port. 1..65535. |
| `POSTGRES_DB` | `postgres` | Database name. |
| `POSTGRES_PASSWORD` | required | Password of the login roles the pool uses (`authenticator`, `supabase_auth_admin`, `supabase_storage_admin`, `POSTGRES_USER`). |
| `POSTGRES_USER` | `postgres` | Administrative role used for setup, `/pg` and the signed-in dashboard. It must be able to create roles. |
| `POSTGRES_SSLMODE` | `disable` on a loopback host, `prefer` otherwise | `disable`, `prefer`, `allow`, `require`, `verify-full` or `verify-ca`. The last two verify the server certificate against the system trust store. |
| `BLOODBASE_REQUIRE_APIKEY` | `true` | Refuse API calls without a key. Set `false` only for a bare REST endpoint. |

## Keys, tokens and redirects

| Name | Default | What it does |
|---|---|---|
| `JWT_SECRET` | required, at least 32 characters | Signs and verifies HS256 tokens when `GOTRUE_JWT_KEYS` is empty. |
| `JWT_EXPIRY` | `3600` | Lifetime of an access token in seconds. |
| `ANON_KEY` | empty | Legacy JWT with the `anon` role, sent as `apikey`. |
| `SERVICE_ROLE_KEY` | empty | Legacy JWT with the `service_role` role, sent as `apikey`. Bypasses row security. |
| `SUPABASE_PUBLISHABLE_KEY` | empty | Opaque `sb_publishable_…` key with the `anon` role. |
| `SUPABASE_SECRET_KEY` | empty | Opaque `sb_secret_…` key with the `service_role` role. At least 24 characters if set. Never put it in a browser. |
| `SITE_URL` | `http://localhost:3000` | Base address allowed for auth redirect links. |
| `SUPABASE_PUBLIC_URL` | `http://localhost:8000` | Address where this server is reached from outside. Used for action links and origin checks. |
| `ADDITIONAL_REDIRECT_URLS` | empty | Comma-separated extra addresses or glob patterns that auth redirects may lead to. `*` matches within one segment. |
| `RATE_LIMIT_HEADER` | empty | Header set by a trusted proxy that names the client address, such as `X-Forwarded-For`. Used for login limits, the documented per-address rate limits, SMS send limits, the `ip_address` of the `before-user-created` auth hook payload and the request log. Only name a header your proxy overwrites; without it, per-address limits are unavailable because the gateway does not pass the connection address to auth, so limits are keyed by account and the global SMS cap still applies. |
| `BLOODBASE_SHARED_LIMITS` | `false` | Count the limits that otherwise live in process memory in `auth.bloodbase_limits` (password sign-in attempts and email-code tries, plus the documented `GOTRUE_RATE_LIMIT_*` limits below), so several servers on one database agree and a restart keeps the counts. The table is in the `auth` schema, owned and created by `supabase_auth_admin` like `auth.bloodbase_phone_sends`, `UNLOGGED` (a crash of PostgreSQL may forget counts), with row level security on and all privileges revoked from `PUBLIC`, `anon`, `authenticated` and `service_role`; REST does not expose it and `bloodbase import` leaves it out. Keys are HMAC-SHA-256 under a key derived from `JWT_SECRET`, decisions are one statement each on a short pool connection before or after the request transaction, and at most 200,000 rows are kept: the idle task removes at most 5,000 expired rows every 10 seconds and, above 200,000 rows, the oldest count-1 rows in portions. If PostgreSQL cannot answer, the in-memory limit decides. Off (default): no use of or query to that table; each process counts in memory as before. |

## Dashboard and log

| Name | Default | What it does |
|---|---|---|
| `DASHBOARD_USERNAME` | empty | Dashboard user name. Empty locks dashboard sign-in. |
| `DASHBOARD_PASSWORD` | empty | Dashboard password. Empty locks dashboard sign-in. |
| `DASHBOARD_IDLE_MINUTES` | `120` | Minutes a signed-in dashboard session may stay idle before it ends; 0 disables the idle limit. The 12-hour total limit stays. |
| `LOGS_KEEP` | `10000` | How many answered requests the in-memory log keeps. 1..100000. The ring stores a fixed 120-byte record per keeper, so the record table reserves `LOGS_KEEP` × 120 bytes (about 1.2 MB at the default) on top of `LOGS_MAX_BYTES`. |
| `LOGS_MAX_BYTES` | `8388608` | Maximum real bytes of the kept request texts; older entries are dropped first. The text buffer starts at 256 KiB and doubles when the entries that must be kept do not fit, never past this limit, and frees the old block at once. 256..1073741824. Record table memory comes on top (see `LOGS_KEEP`). |
| `BLOODBASE_QUERY_MAX_BYTES` | `52428800` | Largest JSON answer `/pg/query` builds, in bytes (50 MB); a larger result answers 413 and the query continues no further. 1..1073741824. |
| `BLOODBASE_LOG_DRAIN_TYPE` | empty | Kind of the one log drain set from the environment: `http`, `loki` or `datadog`. Empty means no environment drain. See [Log drains](/guides/log-drains). |
| `BLOODBASE_LOG_DRAIN_URL` | empty | Address of that drain: the HTTP endpoint, the Loki push URL, or the Datadog intake URL (a Datadog region name is also accepted). |
| `BLOODBASE_LOG_DRAIN_HEADERS` | empty | JSON object of header names and string values added to every request of that drain. Never returned to the dashboard, error texts, server log or SQL history; an edit with a blank value keeps it only while the address host stays the same. |
| `BLOODBASE_LOG_DRAIN_TOKEN` | empty | Secret of that drain: bearer token for HTTP, password for Loki, or `DD-API-KEY` for Datadog. Never returned to the dashboard, error texts, server log or SQL history; an edit with a blank value keeps it only while the address host stays the same. |

## Auth and mail

| Name | Default | What it does |
|---|---|---|
| `SMTP_HOST` | empty | SMTP server. Empty turns mail off and makes new accounts usable without confirmation. |
| `SMTP_PORT` | `587` | SMTP port. |
| `SMTP_USER` | empty | SMTP user name. |
| `SMTP_PASS` | empty | SMTP password. |
| `SMTP_ADMIN_EMAIL` | empty | From address of mails. |
| `SMTP_SENDER_NAME` | `Bloodbase` | Display name of the sender. |
| `BLOODBASE_SMTP_ALLOW_PLAINTEXT` | `false` | Allow SMTP without TLS to a host other than this computer. Only safe for a mail container on a private Docker network; mails carry sign-in links. |
| `GOTRUE_MAILER_SUBJECTS_CONFIRMATION` | built in | Subject of the confirmation mail. |
| `GOTRUE_MAILER_SUBJECTS_INVITE` | built in | Subject of the invitation mail. |
| `GOTRUE_MAILER_SUBJECTS_MAGIC_LINK` | built in | Subject of the magic link and one-time code mail. |
| `GOTRUE_MAILER_SUBJECTS_EMAIL_CHANGE` | built in | Subject of the change of the email address mail. |
| `GOTRUE_MAILER_SUBJECTS_RECOVERY` | built in | Subject of the password recovery mail. |
| `GOTRUE_MAILER_SUBJECTS_REAUTHENTICATION` | built in | Subject of the confirmation of a sensitive change mail. |
| `GOTRUE_MAILER_TEMPLATES_CONFIRMATION` | built in | Address (`http`, `https`) or absolute path of the HTML text of the confirmation mail. See [Email templates](/guides/email-templates). |
| `GOTRUE_MAILER_TEMPLATES_INVITE` | built in | Address (`http`, `https`) or absolute path of the HTML text of the invitation mail. See [Email templates](/guides/email-templates). |
| `GOTRUE_MAILER_TEMPLATES_MAGIC_LINK` | built in | Address (`http`, `https`) or absolute path of the HTML text of the magic link and one-time code mail. See [Email templates](/guides/email-templates). |
| `GOTRUE_MAILER_TEMPLATES_EMAIL_CHANGE` | built in | Address (`http`, `https`) or absolute path of the HTML text of the change of the email address mail. See [Email templates](/guides/email-templates). |
| `GOTRUE_MAILER_TEMPLATES_RECOVERY` | built in | Address (`http`, `https`) or absolute path of the HTML text of the password recovery mail. See [Email templates](/guides/email-templates). |
| `GOTRUE_MAILER_TEMPLATES_REAUTHENTICATION` | built in | Address (`http`, `https`) or absolute path of the HTML text of the confirmation of a sensitive change mail. See [Email templates](/guides/email-templates). |
| `SSL_CERT_FILE` | empty | PEM file of certificate authorities trusted for SMTP, instead of the system store. |
| `ENABLE_EMAIL_AUTOCONFIRM` | `false` | Let new accounts sign in without proving their address when SMTP is configured. Without SMTP this is always in effect. |
| `DISABLE_SIGNUP` | `false` | Refuse new sign-ups. |
| `ENABLE_ANONYMOUS_USERS` | `false` | Allow anonymous sign-ins. |
| `GOTRUE_SECURITY_MANUAL_LINKING_ENABLED` | `true` | Allow linking an OAuth identity to a signed-in account by email. |
| `GOTRUE_AUDIT_LOG_DISABLE_POSTGRES` | `false` | Write authentication audit entries to `auth.audit_log_entries`. Set to `true` to stop writing them to PostgreSQL; the dashboard's Audit Logs page then says the server does not write entries. |
| `GOTRUE_SECURITY_CAPTCHA_ENABLED` | `false` | Require a CAPTCHA answer on sign-in, sign-up, OTP, magic link, recovery, resend, SSO and passkey sign-in start. When enabled, `GOTRUE_SECURITY_CAPTCHA_PROVIDER` (default `hcaptcha`) must be `hcaptcha` or `turnstile` and `GOTRUE_SECURITY_CAPTCHA_SECRET` must be set, or the server refuses to start. |
| `GOTRUE_SECURITY_CAPTCHA_PROVIDER` | `hcaptcha` | CAPTCHA provider: `hcaptcha` or `turnstile`. |
| `GOTRUE_SECURITY_CAPTCHA_SECRET` | empty | Secret key of the CAPTCHA provider. Never logged, returned in an error, or shown in `/settings`. |
| `GOTRUE_SECURITY_CAPTCHA_TIMEOUT` | `10s` | Total time allowed for one siteverify request and its answer; Go duration (`10s`, `1s`, `1m`) or plain seconds, 1 second to 5 minutes. |
| `BLOODBASE_CAPTCHA_VERIFY_URL` | empty | Replaces the provider's documented siteverify endpoint, for tests or a proxy only. HTTPS everywhere, plain HTTP only on loopback; no query or fragment. Redirects are never followed, TLS is always checked for HTTPS, and the exchange is bounded by `GOTRUE_SECURITY_CAPTCHA_TIMEOUT` and a 64 KiB answer limit. |
| `GOTRUE_PASSWORD_MIN_LENGTH` | `6` | Shortest new password in characters. 1..72. |
| `GOTRUE_PASSWORD_REQUIRED_CHARACTERS` | empty | Colon-separated character sets a new password must draw from; `\:` escapes a colon. |
| `GOTRUE_RATE_LIMIT_TOKEN_REFRESH` | `150` | Per trusted address: sign-in and token refresh requests per 5 minutes on `/token` (all grants share it, failed sign-ins count). `0` turns it off. Matches the public Supabase Auth rate-limit defaults. |
| `GOTRUE_RATE_LIMIT_WEB3` | `30` | Per trusted address: `grant_type=web3` token requests per 5 minutes (`RATE_LIMIT_HEADER` must name the client header). `0` turns it off. |
| `GOTRUE_RATE_LIMIT_ANONYMOUS_USERS` | `30` | Per trusted address: anonymous sign-ins per hour (`/signup` without email or phone). `0` turns it off. |
| `GOTRUE_RATE_LIMIT_OTP` | `30` | Per trusted address, per endpoint: `/signup` (email or phone), `/otp`, `/magiclink`, `/recover`, `/resend` and `PUT /user` requests per 5 minutes; each endpoint has its own bucket and failed validation still counts. `0` turns it off. |
| `GOTRUE_RATE_LIMIT_VERIFY` | `30` | Per trusted address: `/verify` requests per 5 minutes. `0` turns it off. |
| `GOTRUE_RATE_LIMIT_EMAIL_SENT` | empty (off) | Whole server when set: outgoing auth emails per hour on email-sending endpoints; unset adds no limit. Answers 429 `over_email_send_rate_limit`. |
| `GOTRUE_PASSWORD_HIBP_ENABLED` | `false` | Refuse new passwords found in known leaks, using the Have I Been Pwned Pwned Passwords range API (only the first five uppercase hex digits of the SHA-1 hash leave the server). Applies to sign-up, password change and admin create/update; at password sign-in an existing weak password still signs in and adds a `weak_password` object to the session answer. |
| `GOTRUE_PASSWORD_HIBP_FAIL_CLOSED` | `false` | When the leak check cannot complete, refuse with 500 `unexpected_failure` instead of allowing the password. Off means fail open and one generic log line per minute. |
| `GOTRUE_PASSWORD_HIBP_USER_AGENT` | `bloodbase-auth` | `User-Agent` sent with the range request; never built from request text. Control characters are rejected and fall back to the default. |
| `BLOODBASE_PASSWORD_HIBP_URL` | `https://api.pwnedpasswords.com` | Base address of the Pwned Passwords range service, for tests or a mirror. HTTPS only, except plain HTTP on loopback (`localhost`, `127.0.0.1`, `[::1]`); no path, query or fragment. Redirects are never followed, and answers are capped at 5 seconds and 1 MB with TLS verification always on. |
| `GOTRUE_JWT_KEYS` | empty | JSON array of JWKs for signing and verifying access tokens. HS256 and ES256 keys can sign; RS256 keys only verify. Exactly one key may carry `"key_ops":["sign"]`. With no key marked, the key that signs is chosen automatically and `JWT_SECRET` still verifies legacy tokens. |

Leaked-password screening sends `Add-Padding: true`, ignores padded entries with count 0 and caches at most 1,000 hash verdicts for 10 minutes. The official server's settings for a local bloom filter are not implemented.

## Passkeys and WebAuthn

Passkeys are off by default. Turning `GOTRUE_PASSKEY_ENABLED` on requires the relying party settings; they are also used by WebAuthn second factors. `GOTRUE_MFA_WEB_AUTHN_ENROLL_ENABLED` and `GOTRUE_MFA_WEB_AUTHN_VERIFY_ENABLED` are off by default and independently allow enrolling and using a `webauthn` factor.

| Name | Default | What it does |
|---|---|---|
| `GOTRUE_PASSKEY_ENABLED` | `false` | Allow registering and signing in with passkeys (`/passkeys` routes). `/settings` reports it as `passkeys_enabled`. |
| `GOTRUE_PASSKEY_MAX_PASSKEYS_PER_USER` | `10` | Maximum passkeys one account may register, 1 to 1000. |
| `GOTRUE_WEBAUTHN_RP_ID` | empty, required when passkeys are on | Relying party ID: a bare domain such as `example.com` or `localhost`, without scheme, port or path. |
| `GOTRUE_WEBAUTHN_RP_DISPLAY_NAME` | empty, required when passkeys are on | Name shown in the passkey prompt. |
| `GOTRUE_WEBAUTHN_RP_ORIGINS` | empty, required when passkeys are on | Comma-separated allowed origins, up to 10. HTTPS is required except for loopback hosts (`localhost`, `127.0.0.1`, `[::1]`); origins must match or be a subdomain of the relying party ID. `android:apk-key-hash:<base64url>` is also accepted. |
| `GOTRUE_WEBAUTHN_CHALLENGE_EXPIRY_DURATION` | `5m` | Lifetime of a WebAuthn challenge; Go duration (`5m`, `300s`) or plain seconds, 1 second to 1 day. |
| `GOTRUE_MFA_WEB_AUTHN_ENROLL_ENABLED` | `false` | Allow enrolling WebAuthn second factors through `/factors`. |
| `GOTRUE_MFA_WEB_AUTHN_VERIFY_ENABLED` | `false` | Allow challenging and verifying WebAuthn second factors. |

## Web3 sign-in

Web3 wallet sign-in is off by default. `/settings` does not list these switches, as in the official server; see [Web3 sign-in](/guides/web3).

| Name | Default | What it does |
|---|---|---|
| `GOTRUE_EXTERNAL_WEB3_SOLANA_ENABLED` | `false` | Allow `POST /auth/v1/token?grant_type=web3` with `chain: "solana"` (Ed25519 signature over the exact SIWS message bytes). |
| `GOTRUE_EXTERNAL_WEB3_ETHEREUM_ENABLED` | `false` | Allow `POST /auth/v1/token?grant_type=web3` with `chain: "ethereum"` (EIP-191 / secp256k1 public key recovery over the exact SIWE message bytes). |

## OAuth providers and database hooks

`GOTRUE_EXTERNAL_<NAME>_ENABLED` is scanned from the environment. `<NAME>` is the provider in upper case, with punctuation turned into `_`, for example `GOOGLE`, `GITHUB`, `GITLAB`, `AZURE`, `DISCORD`, `KEYCLOAK`. `EMAIL`, `PHONE` and `ANONYMOUS_USERS` are skipped. A provider without a built-in definition needs `GOTRUE_EXTERNAL_<NAME>_URL` pointing at its OIDC discovery document; `KEYCLOAK` requires that URL. A bad value stops the start.

| Name | Default | What it does |
|---|---|---|
| `GOTRUE_EXTERNAL_<NAME>_ENABLED` | `false` | Turn the provider on. Accepts `true`, `1`, `yes`, `on`, `false`, `0`, `no`, `off`. |
| `GOTRUE_EXTERNAL_<NAME>_CLIENT_ID` | required when enabled | OAuth client id. |
| `GOTRUE_EXTERNAL_<NAME>_SECRET` | empty | OAuth client secret. |
| `GOTRUE_EXTERNAL_<NAME>_REDIRECT_URI` | empty | Callback address registered with the provider. |
| `GOTRUE_EXTERNAL_<NAME>_URL` | empty | Base URL of the discovery document; required for `KEYCLOAK` and custom providers. |
| `BLOODBASE_ALLOW_PRIVATE_PROVIDER_ADDRESSES` | `false` | Let admin-defined custom OAuth/OIDC providers reach private-network and loopback addresses, and use plain `http://` on loopback. Without it only public `https://` addresses work. Redirects are never followed. |
| `GOTRUE_HOOK_<HOOK>_ENABLED` | `false` | Turn the hook on. `<HOOK>` is one of `BEFORE_USER_CREATED`, `CUSTOM_ACCESS_TOKEN`, `SEND_EMAIL`, `SEND_SMS`, `MFA_VERIFICATION_ATTEMPT`, `PASSWORD_VERIFICATION_ATTEMPT`. |
| `GOTRUE_HOOK_<HOOK>_URI` | required when enabled | `pg-functions://<database>/<schema>/<function>` or an HTTP address: `https://` anywhere, plain `http://` only for `localhost`, `127.0.0.1`, `::1` and `host.docker.internal`. An HTTP address without secrets stops the start. |
| `GOTRUE_HOOK_<HOOK>_SECRETS` | empty | `|`-separated Standard Webhooks secrets (`v1,whsec_<base64>`) for HTTP hooks; at least one is required when the URI is HTTP. |

HTTP hooks sign every request with all configured secrets (`webhook-id`, `webhook-timestamp`, `webhook-signature`), require a JSON answer of at most 20 KB within a 5 s total budget, never follow redirects, and retry `429`/`503` with a non-empty `Retry-After` up to three times with a 2 s back-off inside that budget. No PostgreSQL connection or open transaction is held while the HTTP call runs; the request's transaction rolls back first and re-runs with the answer, re-checking what changed. PostgreSQL-function hooks keep running inside the request transaction (2 s budget).

## SAML single sign-on

SAML 2.0 SSO is off by default. When it is off, `/sso`, `/sso/saml/metadata` and `/sso/saml/acs` answer 404 `saml_provider_disabled`, as the official service does; the admin routes remain available. Identities are created and matched only by `sso:<provider uuid>` and the NameID (or the `urn:oasis:names:tc:SAML:attribute:subject-id` attribute); an asserted e-mail never links to or finds an ordinary account, and an ordinary account never takes over an SSO account. `/settings` reports `saml_enabled` truthfully.

**Requests are not signed and encrypted assertions are refused.** `GOTRUE_SAML_PRIVATE_KEY` is accepted for compatibility, but it is not used: AuthnRequests are sent without `SigAlg`/`Signature`, the published metadata says `AuthnRequestsSigned="false"`, and a start-up line says so when the key is set. Assertions containing `<EncryptedAssertion>` are refused. Single logout is advertised in metadata for compatibility but is not implemented.

| Name | Default | What it does |
|---|---|---|
| `GOTRUE_SAML_ENABLED` | `false` | Turn on the SAML SSO routes (`/sso`, `/sso/saml/metadata`, `/sso/saml/acs`). Admin provider routes stay available when off. |
| `GOTRUE_SAML_EXTERNAL_URL` | `SUPABASE_PUBLIC_URL` plus `/auth/v1` | Public base address used to form the SP entity ID (`.../sso/saml/metadata`), ACS (`.../sso/saml/acs`) and SLO URL. Must be an `http` or `https` URL without query or fragment. |
| `GOTRUE_SAML_RELAY_STATE_VALIDITY_PERIOD` | `2m` | How long a RelayState row in `auth.saml_relay_states` stays valid; Go duration (`2m`, `120s`) or plain seconds, at least 1 second. Older RelayStates answer `saml_relay_state_expired`. |
| `GOTRUE_SAML_RATE_LIMIT_ASSERTION` | `15` | Per trusted address: assertion posts to `/sso/saml/acs` per 5 minutes. `0` turns the limit off. Only applies when `RATE_LIMIT_HEADER` names the client address header; above the limit answers 429 `over_request_rate_limit`. |
| `GOTRUE_SAML_PRIVATE_KEY` | empty | Accepted but never used. Setting it prints one start-up line saying SAML requests are not signed and encrypted assertions are refused. |

Providers are managed with the service role at `/admin/sso/providers` (GET/POST) and `/admin/sso/providers/{id}` (GET/PUT/DELETE): `metadata_xml` or `metadata_url` (HTTPS only, fetched with private-address, timeout and size protections; metadata is refreshed after `validUntil` or a day, keeping the old XML if the fetch fails), `domains`, `attribute_mapping`, `name_id_format`, `disabled` and `resource_id`. The metadata is stored in `auth.saml_providers`; accepted assertion ids are recorded in `auth.bloodbase_saml_assertions` with a primary key on the assertion id so a second copy is refused across all servers. Deleting a provider removes the provider, domains, metadata and relay states; as observed on the official service, existing user rows, identities and sessions are left in place and the provider can no longer sign in.

## Phone login and SMS

Phone login is on when `GOTRUE_SMS_PROVIDER` has all its credentials (or a send-SMS hook is configured) and `GOTRUE_EXTERNAL_PHONE_ENABLED` is not false. Each provider uses its documented public address unless `BLOODBASE_SMS_PROVIDER_URL` replaces it for tests or a proxy. When credentials are missing, phone login is off and `bloodbase.config.sms_missing_warning` names the missing settings in one line. Codes are HMAC-hashed with `JWT_SECRET` and stored in `auth.bloodbase_phone_codes`; sends are counted in `auth.bloodbase_phone_sends`, so frequency and hourly caps survive restarts. Without `RATE_LIMIT_HEADER` the per-address cap is unavailable, but the global hourly cap below stays and answers 429 `over_sms_send_rate_limit`. Phone MFA challenges for a number the user has not proven use their own per-number cap (5 per 15 minutes) rather than the global SMS budget.

`GOTRUE_SMS_AUTOCONFIRM=true` confirms a phone number and signs the user in **without proof of ownership**; this is the official setting's meaning and is unsafe outside local development.

| Name | Default | What it does |
|---|---|---|
| `GOTRUE_SMS_PROVIDER` | empty | `twilio`, `twilio_verify`, `messagebird`, `vonage` or `textlocal`. Empty turns phone login off unless a send-SMS hook is set. |
| `GOTRUE_EXTERNAL_PHONE_ENABLED` | `true` | Turn phone login off when `false`. |
| `GOTRUE_SMS_AUTOCONFIRM` | `false` | Confirm phone signups without sending or checking a code. Unsafe outside local development. |
| `GOTRUE_SMS_OTP_LENGTH` | `6` | Number of digits in a login code, 6 to 10. |
| `GOTRUE_SMS_OTP_EXP` | `60` | Seconds a login code stays valid, 1 to 86400. |
| `GOTRUE_SMS_MAX_FREQUENCY` | `60s` | Minimum seconds between codes for one number; Go duration (`5s`, `1m30s`) or plain seconds. |
| `GOTRUE_SMS_TEMPLATE` | `Your code is {{ .Code }}` | Body of an SMS; `{{ .Code }}` is replaced by the code. |
| `GOTRUE_SMS_TEST_OTP` | empty | Comma-separated `<phone>:<code>` or `<phone>=<code>` fixed code overrides for local development. |
| `GOTRUE_SMS_TEST_OTP_VALID_UNTIL` | empty | RFC 3339 cutoff after which `GOTRUE_SMS_TEST_OTP` stops applying. |
| `GOTRUE_RATE_LIMIT_SMS_SENT` | `30` | Global outgoing SMS per hour across all numbers and addresses, 1 to 1000000. Exceeding it answers 429. |
| `BLOODBASE_SMS_PROVIDER_URL` | provider's public address | Base address replacing `https://api.twilio.com`, `https://verify.twilio.com`, `https://rest.messagebird.com`, `https://rest.nexmo.com` or `https://api.textlocal.in`, for tests and proxies only. |
| `GOTRUE_SMS_TWILIO_ACCOUNT_SID` | empty | Twilio account SID. |
| `GOTRUE_SMS_TWILIO_AUTH_TOKEN` | empty | Twilio auth token. |
| `GOTRUE_SMS_TWILIO_MESSAGE_SERVICE_SID` | empty | Twilio messaging service SID, or a phone number in `GOTRUE_SMS_TWILIO_CONTENT_SID` form. |
| `GOTRUE_SMS_TWILIO_CONTENT_SID` | empty | Optional Twilio Content SID for templated messages. |
| `GOTRUE_SMS_TWILIO_VERIFY_ACCOUNT_SID` | empty | Twilio Verify account SID. |
| `GOTRUE_SMS_TWILIO_VERIFY_AUTH_TOKEN` | empty | Twilio Verify auth token. |
| `GOTRUE_SMS_TWILIO_VERIFY_MESSAGE_SERVICE_SID` | empty | Twilio Verify service SID (`VA…`). |
| `GOTRUE_SMS_MESSAGEBIRD_ACCESS_KEY` | empty | MessageBird access key. |
| `GOTRUE_SMS_MESSAGEBIRD_ORIGINATOR` | empty | MessageBird sender name or number. |
| `GOTRUE_SMS_VONAGE_API_KEY` | empty | Vonage (Nexmo) API key. |
| `GOTRUE_SMS_VONAGE_API_SECRET` | empty | Vonage API secret. |
| `GOTRUE_SMS_VONAGE_FROM` | empty | Vonage sender. |
| `GOTRUE_SMS_TEXTLOCAL_API_KEY` | empty | Textlocal API key. |
| `GOTRUE_SMS_TEXTLOCAL_SENDER` | empty | Textlocal sender. |
| `GOTRUE_MFA_PHONE_ENROLL_ENABLED` | `false` | Allow enrolling phone MFA factors. |
| `GOTRUE_MFA_PHONE_VERIFY_ENABLED` | `false` | Allow challenging and verifying phone MFA factors. |
| `GOTRUE_MFA_PHONE_MAX_FREQUENCY` | `60s` | Minimum seconds between MFA challenges for one number. |
| `GOTRUE_MFA_PHONE_OTP_LENGTH` | `6` | Digits in an MFA code, 6 to 10. |
| `GOTRUE_MFA_PHONE_TEMPLATE` | empty | MFA SMS body; falls back to `GOTRUE_SMS_TEMPLATE`. |
| `GOTRUE_HOOK_SEND_SMS_ENABLED` | `false` | Turn the send-SMS hook on, replacing provider delivery. |
| `GOTRUE_HOOK_SEND_SMS_URI` | empty | `pg-functions://<database>/<schema>/<function>` or an HTTP URL signed with Standard Webhooks. |
| `GOTRUE_HOOK_SEND_SMS_SECRETS` | empty | `|`-separated Standard Webhooks secrets for the HTTP send-SMS hook. |

## REST, Realtime, Storage, Functions, MCP

| Name | Default | What it does |
|---|---|---|
| `PGRST_DB_SCHEMAS` | `public` | Comma-separated schemas exposed by `/rest/v1`. |
| `PGRST_DB_EXTRA_SEARCH_PATH` | `public,extensions` | Extra schemas on the PostgreSQL search path during REST requests. |
| `PGRST_DB_ANON_ROLE` | `anon` | PostgreSQL role used for anonymous REST requests. Must not be empty. |
| `PGRST_DB_PRE_REQUEST` | empty | `schema.function` called at the start of every REST transaction. |
| `PGRST_DB_MAX_ROWS` | `0` | Maximum rows returned by one REST request. `0` means no limit. |
| `PGRST_DB_AGGREGATES_ENABLED` | `false` | Allow aggregate functions in REST queries. |
| `PGRST_DB_PLAN_ENABLED` | `false` | Allow the `application/vnd.pgrst.plan` EXPLAIN media type. |
| `PGRST_DB_ROOT_SPEC` | empty | Name of a PostgreSQL function serving `GET /` as a custom root. |
| `PGRST_DB_PREPARED_STATEMENTS` | `true` | Keep up to 200 named prepared statements per database connection and reuse their plans. Turn off behind a PgBouncer in transaction mode. |
| `PGRST_OPENAPI_MODE` | `follow-privileges` | `follow-privileges`, `ignore-privileges` or `disabled`. |
| `PGRST_OPENAPI_SECURITY_ACTIVE` | `false` | Include security schemes in the OpenAPI document. |
| `PGRST_OPENAPI_SERVER_PROXY_URI` | empty | Override the server URL in the OpenAPI document. |
| `PGRST_JWT_AUD` | empty | Required `aud` claim for REST tokens. |
| `PGRST_DB_TX_END` | `commit` | `commit`, `commit-allow-override`, `rollback` or `rollback-allow-override`. |
| `REALTIME_MAX_SLOT_LAG_MB` | `1073741824` | A replication slot further behind than this many MiB of WAL is dropped. Unset default is in bytes (1 GiB); a set value is multiplied by MiB. |
| `REALTIME_MAX_PARTIAL_MB` | `268435456` | Maximum bytes of unfinished WebSocket frames across all connections. Unset default is in bytes (256 MiB); a set value is multiplied by MiB. |
| `REALTIME_PARTIAL_TIMEOUT_S` | `30000` | How long an unfinished frame may stay open. Unset default is in milliseconds (30 s); a set value is multiplied by seconds. |
| `BROADCAST_REPLAY_MAX_MESSAGES` | `100` | Largest `limit` a private channel's broadcast replay may request (capped at 10000). |
| `BLOODBASE_STORAGE_DIR` | `data/storage` | Folder holding stored file bytes when `STORAGE_BACKEND=file`. |
| `STORAGE_BACKEND` | `file` | `file` or `s3`. |
| `GLOBAL_S3_ENDPOINT` | `https://s3.$REGION.amazonaws.com` | S3 endpoint for `STORAGE_BACKEND=s3`; must start with `http://` or `https://`. |
| `GLOBAL_S3_BUCKET` | required with `s3` | Bucket holding the stored bytes. |
| `REGION` | `us-east-1` | S3 region, also used in the default endpoint. |
| `AWS_ACCESS_KEY_ID` | required with `s3` | S3 access key id. |
| `AWS_SECRET_ACCESS_KEY` | required with `s3` | S3 secret access key. |
| `GLOBAL_S3_FORCE_PATH_STYLE` | `true` | Use path-style requests to the S3 endpoint. |
| `TENANT_ID` | `stub` | First part of object keys in the bucket. |
| `FILE_SIZE_LIMIT` | `52428800` | Largest stored object in bytes (50 MiB). |
| `S3_PROTOCOL_ACCESS_KEY_ID` | empty | Access key id for the `/storage/v1/s3` protocol endpoint. |
| `S3_PROTOCOL_ACCESS_KEY_SECRET` | empty | Secret access key for the `/storage/v1/s3` protocol endpoint. |
| `BLOODBASE_MAX_OPEN_UPLOADS` | `100` | Resumable and multipart uploads that may be open at once. |
| `BLOODBASE_MAX_OPEN_UPLOAD_BYTES` | `1073741824` | Bytes that unfinished uploads may take together. |
| `BLOODBASE_MAX_LARGE_UPLOADS` | `256` | Large raw `POST`/`PUT` uploads received at once; more wait in a bounded first-in-first-out queue. One client address is capped at a quarter once more than half are taken. |
| `UPLOAD_SIGNED_URL_EXPIRATION_TIME` | `7200` | Lifetime of signed upload addresses in seconds, 1 to 604800. |
| `IMGPROXY_URL` | empty | Address of an imgproxy server; empty switches image resizing off. |
| `IMGPROXY_KEY` | empty | Key for signed imgproxy addresses, as hex. |
| `IMGPROXY_SALT` | empty | Salt for signed imgproxy addresses, as hex. |
| `IMGPROXY_ALLOW_UNSIGNED` | `false` | Use imgproxy without key and salt. Only when nobody else reaches it. |
| `IMGPROXY_SOURCE_HOST` | empty | Host name or address under which imgproxy reaches this program. |
| `FUNCTIONS_URL` | empty | Address of the optional edge-runtime process, such as `http://functions:9000`. Absolute `http(s)` URL without query or fragment. Empty answers 503. |
| `FUNCTIONS_DIR` | empty | Local folder with one directory per function, so the dashboard can list them. |
| `FUNCTIONS_SECRET_NAMES` | empty | Comma-separated secret names shown on the dashboard's Secrets page. Values are never shown. |
| `FUNCTIONS_VERIFY_JWT` | `true` | Require a caller token for Edge Functions. Anon and service keys still pass. |
| `FUNCTIONS_NO_VERIFY_JWT` | empty | Comma-separated function names that skip the token check. |
| `FUNCTIONS_TIMEOUT_MS` | `150000` | Time in milliseconds until a function answers (from the end of its request body), and the longest gap between bytes of a streaming answer (`0` disables; while an upload is arriving its received bytes add time at 10 KB per second). On the buffered `https://` and `GET` path this is also the connect and answer-head limit and the idle gap between response chunks, with no total cap. |
| `FUNCTIONS_WS_IDLE_MS` | `FUNCTIONS_TIMEOUT_MS` | Idle limit in milliseconds for proxied WebSocket connections; `0` disables it. |
| `FUNCTIONS_MAX_BODY` | `10485760` | Largest request body forwarded to a function in bytes (10 MiB); bodies of any allowed size stream to the runtime without being held in memory. |
| `FUNCTIONS_MAX_IN_FLIGHT` | `256` | Concurrent calls with a body, WebSockets, and calls without a body: each of the three has this limit of its own, so open WebSockets cannot block calls. Above it the answer is 503 with `Retry-After: 1`. |
| `BLOODBASE_QUEUES` | `true` | On start, create the plain-SQL `pgmq` schema and functions when PostgreSQL has neither the `pgmq` extension nor a `pgmq` schema made by someone else. `false` installs nothing. |
| `BLOODBASE_QUEUES_API` | `false` | Create the `pgmq_public` schema (the six consumer functions `pop`, `send`, `send_batch`, `archive`, `delete`, `read`), grant it to `authenticated` and `service_role` (signed-in users still need a policy on each queue), and add `pgmq_public` to the schemas REST serves. `anon` gets no rights. Off by default. |
| `GOTRUE_OAUTH_SERVER_ENABLED` | `false` | Serve the OAuth 2.1 / OpenID Connect authorization server under `/auth/v1` (and root discovery). Off by default; with it off every OAuth route answers as before. |
| `GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION` | `false` | Allow unauthenticated `POST /auth/v1/oauth/clients/register` (RFC 7591), for MCP clients. |
| `GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH` | `/oauth/consent` | Path under `SITE_URL` where users are sent to review and decide authorization requests. |
| `MCP_ENABLED` | `false` | Serve `/mcp`. |
| `MCP_READ_ONLY` | `true` | Run MCP database tools as a read-only role in a read-only transaction. |

Request bodies larger than the documented default are allowed by raising `FUNCTIONS_MAX_BODY`; `https://` runtimes stay on the buffered path.

The optional edge-runtime container (`deploy/compose.functions.yml`) reads `SUPABASE_URL`, `SUPABASE_PUBLIC_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_DB_URL`, `SUPABASE_PUBLISHABLE_KEYS` and `SUPABASE_SECRET_KEYS` from its own environment. The Bloodbase binary does not read those names.

`node tests/settings_doc.mjs` checks that the names in this file and the names the code reads are the same.
