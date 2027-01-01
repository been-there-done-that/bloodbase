# Auth hooks

Auth hooks run at defined points of the login flow, as either a PostgreSQL function or a signed
HTTP endpoint. Enable one with `GOTRUE_HOOK_<HOOK>_ENABLED=true` and set
`GOTRUE_HOOK_<HOOK>_URI` and, for HTTP, `GOTRUE_HOOK_<HOOK>_SECRETS`. All names are in
[Settings](/settings).

| Hook | `<HOOK>` | When it runs | Answer |
|---|---|---|---|
| Before User Created | `BEFORE_USER_CREATED` | Before any new `auth.users` row: email/phone signup, anonymous signup, OAuth, SSO/SAML, admin creation, invites and magic-link/OTP user creation | `{}` (or 204) allows; an `error` object with `message` and `http_code` refuses and leaves no user, identity, token or mail |
| Custom Access Token | `CUSTOM_ACCESS_TOKEN` | Before every access token is signed | `{"claims": {…}}`; all required claims must still be present and correctly typed |
| Send Email | `SEND_EMAIL` | Instead of SMTP for each auth mail | 200 `{}` or 204; no outputs required |
| Send SMS | `SEND_SMS` | Instead of the SMS provider | 200/204; no outputs required |
| Password Verification Attempt | `PASSWORD_VERIFICATION_ATTEMPT` | Each password sign-in | `{"decision":"continue"}` or `{"decision":"reject","message":"…","should_logout_user":true}` |
| MFA Verification Attempt | `MFA_VERIFICATION_ATTEMPT` | Each MFA factor verification | `{"decision":"continue"}` or `{"decision":"reject","message":"…"}` |

## PostgreSQL functions

`GOTRUE_HOOK_<HOOK>_URI=pg-functions://postgres/<schema>/<function>` calls
`<schema>.<function>(event jsonb) returns jsonb` as `supabase_auth_admin` inside the request's
transaction. Give that role `USAGE` on the schema and `EXECUTE` on the function, and revoke
`EXECUTE` from `anon`, `authenticated` and `public`. PostgreSQL functions have a 2 s budget and
their errors are not retried. The `error` object may carry `http_code` and `message`; without an
`http_code` the answer is HTTP 500.

```sql [pg-hook.sql] skip run in your own project; needs the hook settings above
create or replace function public.custom_access_token_hook(event jsonb)
returns jsonb language plpgsql stable as $$
declare claims jsonb;
begin
  claims := event -> 'claims';
  claims := jsonb_set(claims, '{department}', '"engineering"');
  return jsonb_set(event, '{claims}', claims);
end;
$$;
grant usage on schema public to supabase_auth_admin;
grant execute on function public.custom_access_token_hook(jsonb) to supabase_auth_admin;
revoke execute on function public.custom_access_token_hook(jsonb) from anon, authenticated, public;
```

## HTTP hooks

`GOTRUE_HOOK_<HOOK>_URI` may be `https://` anywhere, or `http://` only for `localhost`,
`127.0.0.1`, `::1` and `host.docker.internal`. Redirects are not followed. Every POST carries
Standard Webhooks headers `webhook-id`, `webhook-timestamp` and `webhook-signature`; the signature
is `v1,base64(HMAC-SHA256(secret, "<webhook-id>.<webhook-timestamp>.<body>"))` and is computed
with **all** `|`-separated secrets, so receivers can rotate keys using any one of them. Secrets
are commonly written `v1,whsec_<base64>`; the `v1,whsec_` prefix is stripped before base64
decoding. An HTTP hook without at least one secret stops the server at start. Secrets and
payloads are never logged.

```dotenv [hook.env] skip example configuration
GOTRUE_HOOK_BEFORE_USER_CREATED_ENABLED=true
GOTRUE_HOOK_BEFORE_USER_CREATED_URI=http://host.docker.internal:54321/functions/v1/before-user-created
GOTRUE_HOOK_BEFORE_USER_CREATED_SECRETS=v1,whsec_old|v1,whsec_new
```

Limits and answers follow Supabase's documented behaviour:

- 5 s total budget for one invocation, 20 KB maximum request payload and answer (both the
  maximum request and an answer of exactly 20,480 bytes are allowed; one byte more is refused),
  uncompressed JSON with `Content-Type: application/json` on every answer.
- 200, 202 and 204 allow (204 only where no output is required); 400 and 403 become 500
  `unexpected_failure`; 500 and malformed JSON refuse the action. `before_user_created` returns
  its error object's `message` and `http_code` (or the HTTP status).
- `429` or `503` with a non-empty `Retry-After` retry up to three times with a 2 s back-off inside
  the 5 s budget. Other statuses and transport errors are not retried.
- `custom_access_token` answers are checked for the required claims (`aud`, `sub`, `email`,
  `phone`, `role`, `aal`, `session_id`, `exp`, `iat`, `is_anonymous`, `app_metadata`,
  `user_metadata`, `amr`) and fail closed if any is missing or mistyped.
- A request makes at most 4 HTTP hook calls. At most 48 calls to HTTP hooks run at the
  same time on a server, on threads that are started in addition to `BLOODBASE_WORKERS`. When all
  are taken, requests get 503 with `Retry-After`. A hook that answers in 200 ms can so be called
  about 240 times a second.

### Payloads

`before-user-created` sends `metadata` (`uuid`, `time`, `name`, `ip_address`) and the prospective
`user` (`id`, `aud`, `role`, `email`, `phone`, `app_metadata`, `user_metadata`, `identities`,
`created_at`, `updated_at`, `is_anonymous`). `ip_address` is the last entry of the trusted header
named by `RATE_LIMIT_HEADER`, or `unknown` when that setting is not set. `custom-access-token`
sends `user_id`, `claims` and `authentication_method`. `send-email` sends `user` and `email_data`;
`send-sms` sends `user` and `sms.otp`. `password-verification-attempt` sends `user_id` and
`valid`; `mfa-verification-attempt` adds `factor_id` and `factor_type`.

### No database connection during an HTTP call

An HTTP hook never runs while a connection or transaction is held. When a hook is reached inside
a transaction, that transaction's savepoint is rolled back and the connection returns to the
pool; the HTTP call runs with no database connection, and then only that transaction body runs
again on a fresh connection with the memoized answer. Limits, CAPTCHA, leaked-password screening,
OAuth code exchange, SAML or provider answers and SMS delivery happen once per request, never
in a retry. The retried transaction re-checks current state: a user deleted or banned in the
meantime, a one-time token already used, an ended session or a rotated refresh token all refuse
as they would without a hook.

Identifiers and payload time are drawn once per request by purpose: the user id, session id,
`before-user-created` event uuid and time, and the token `iat`/`exp` and `amr` timestamp are the
same in every round, so the whole payload is equal between rounds. Answers are memoized by whole
payload equality, the `custom_access_token` answer is used as the new claims directly, and a
claim copied from `sub` or `session_id` matches the stored user and session. Refresh tokens and
one-time codes are freshly drawn every round. `send_email` HTTP calls are made after commit with
the stored one-time tokens; if the receiver refuses, those tokens are deleted before answering.
PostgreSQL-function hooks keep running inside the request transaction as before.
