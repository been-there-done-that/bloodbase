# OAuth 2.1 server

Turn your Bloodbase project into an OAuth 2.1 and OpenID Connect (OIDC) identity provider, so other apps and MCP clients can sign in your users with their consent.

The server is **off by default**. With it off, no OAuth routes are exposed and every existing route answers as before.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `GOTRUE_OAUTH_SERVER_ENABLED` | `false` | Enable the OAuth 2.1 / OIDC endpoints under `/auth/v1` and root discovery. |
| `GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION` | `false` | Allow `POST /auth/v1/oauth/clients/register` (RFC 7591), used by MCP clients. |
| `GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH` | `/oauth/consent` | Path under `SITE_URL` where users review and decide authorization requests. |

Set `SUPABASE_PUBLIC_URL` to the address apps use to reach the server: discovery sends them there, and a wrong value makes every client fail at registration.

Use an asymmetric signing key (`GOTRUE_JWT_KEYS` with an ES256 private JWK; signing with RS256 is not supported) when you want OpenID Connect ID tokens. With only the legacy HS256 secret, `openid` requests are refused; other scopes still work.

## Endpoints

All endpoints below are under `/auth/v1`, except root discovery at `/.well-known/oauth-authorization-server/auth/v1`:

- `GET /oauth/authorize` — validates the request and redirects to `SITE_URL` + `GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH?authorization_id=...`.
- `GET /oauth/authorizations/{id}` — signed-in user's view of a pending request, or a prepared redirect when an earlier consent already covers the requested scopes.
- `POST /oauth/authorizations/{id}/consent` — `{"action":"approve"}` or `{"action":"deny"}`; returns `{"redirect_url": ...}`.
- `POST /oauth/token` — `authorization_code` and `refresh_token` grants, form-encoded (`application/x-www-form-urlencoded`), with `Cache-Control: no-store`.
- `GET /oauth/userinfo` — OIDC claims limited to the granted scopes, or `{"sub": ...}` for an ordinary session token.
- `POST /oauth/clients/register` — dynamic registration when enabled.
- `GET` and `DELETE /user/oauth/grants` (with `?client_id=...`) — list and revoke user grants.
- `POST/GET /admin/oauth/clients`, `GET/PUT/DELETE /admin/oauth/clients/{id}`, `POST /admin/oauth/clients/{id}/regenerate_secret` — service-role client administration.
- `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration` and `/.well-known/jwks.json`.

## Consent page

`/oauth/authorize` sends the browser to your configured authorization path with an `authorization_id` query parameter. Sign the user in with your normal Auth flow, then call `getAuthorizationDetails` and `approveAuthorization` / `denyAuthorization` with the user's bearer token (`supabase.auth.oauth.*` in JavaScript). A minimal page:

```html
<!doctype html>
<script type="module">
  import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
  const id = new URLSearchParams(location.search).get('authorization_id')
  const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY)
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) {
    location.href = `/login?redirectTo=${encodeURIComponent(location.pathname + location.search)}`
  } else {
    const { data, error } = await supabase.auth.oauth.getAuthorizationDetails(id)
    if (error) document.body.textContent = error.message
    else if ('redirect_url' in data) location.href = data.redirect_url
    else if (confirm(`Allow ${data.client.name} (${data.scope})?`)) {
      const res = await supabase.auth.oauth.approveAuthorization(id)
      if (res.error) document.body.textContent = res.error.message
      else location.href = res.data.redirect_url
    } else {
      const res = await supabase.auth.oauth.denyAuthorization(id)
      if (res.data) location.href = res.data.redirect_url
    }
  }
</script>
```

The first signed-in user to open an authorization request claims it and may reload it as often as needed while it is pending; another user gets `404 oauth_authorization_not_found`. A real user session or an anonymous session can decide (as the official server allows); an API key alone cannot, and an OAuth client access token is refused with `403 no_authorization`.

## What a connected app can reach

Scopes decide which **profile details** an app receives. They do not limit your data: like on Supabase, an app's access token has the role `authenticated` and can read and change every row its user can, through the REST, GraphQL, Realtime and Storage APIs. Limit it in your policies. This one keeps connected apps out of a table and leaves your own sign-ins untouched:

```sql
create policy "no connected apps" on public.invoices
  as restrictive for all to authenticated
  using ((select auth.jwt() ->> 'client_id') is null);
```

## Security

- Redirect URIs must match a registered URI exactly (`https`, or `http` on exact loopback hosts `localhost`, `127.0.0.1` or `[::1]` on any port, or a custom scheme with a host); userinfo, raw whitespace, wildcards, fragments and control characters are refused. `client_uri` and `logo_uri`, shown on consent pages, must be `http` or `https`.
- PKCE is mandatory for every client. Both `S256` and `plain` are accepted; the verifier must be 43–128 unreserved characters and is compared in constant time.
- Authorization codes carry 256 random bits, are stored only as a SHA-256 digest (looked up by equality on its unique index), expire after 10 minutes and can be redeemed once. Replaying a used code answers `invalid_grant`; a replay by the same client more than 10 seconds after use also ends the session the first exchange created, while concurrent or immediate replays never kill the winner's new session. Old authorization rows are swept by `/oauth/authorize`, at most 1,000 at a time and once a minute, keeping used rows for one hour.
- Confidential client secrets are stored only as SHA-256 digests, compared in constant time and shown only when created or regenerated. Unknown clients, wrong secrets and wrong authentication methods get the same refusal. Public clients use `none`; confidential clients use `client_secret_basic` or `client_secret_post`.
- Refresh tokens belong to their client: the normal `/auth/v1/token?grant_type=refresh_token` refuses OAuth refresh tokens and `/oauth/token` refuses ordinary refresh tokens. Rotation and reuse detection follow normal sessions.
- OAuth access tokens include `client_id` and `scope` in addition to the standard Supabase claims, so Row Level Security policies can use `auth.jwt() ->> 'client_id'`. Any bearer token carrying `client_id` may call only `GET /user`, `GET /oauth/userinfo`, `POST /oauth/token`, `POST /token`, `GET /health`, `GET /settings` and the discovery/JWKS routes; every other Auth route answers `403 no_authorization`. Tokens issued earlier stay limited this way while the server is switched off.
- Custom access token hooks (PostgreSQL functions and HTTP hooks) run with `authentication_method` set to `oauth_provider/authorization_code` or `oauth_provider/refresh_token`; while the server is on, a hook cannot remove or change `sub`, `session_id` or `client_id`, nor add `client_id` to an ordinary token.
- Revoking a grant, deleting a client, deleting a user or banning a user ends their OAuth sessions, consents and codes immediately. Foreign keys cascade deletions and the admin ban route revokes OAuth rows explicitly (no database triggers are installed).
- Request bodies are bounded (64 KiB), and authorize, token and registration share the documented per-address rate limits (`RATE_LIMIT_HEADER`). Codes, verifiers, client secrets and access/refresh/id tokens never reach the request log, server stderr, error texts or SQL history.

## MCP authentication

Point an MCP client at the project URL and it discovers the server through `/.well-known/oauth-authorization-server/auth/v1`, registers dynamically if `GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION=true`, sends the user to `/oauth/authorize`, and exchanges the code at `/auth/v1/oauth/token`. Tokens work like any other Supabase JWT, with `client_id` available to your Row Level Security policies.

Tested end to end with the official MCP client (`@modelcontextprotocol/sdk` 1.32.3) and `@supabase/supabase-js` 2.121.0: `tests/oauth_clients.mjs`.
