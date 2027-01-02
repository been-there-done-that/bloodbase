# Auth

Bloodbase implements Supabase Auth's HTTP API: sign-up, sessions, mail and phone codes, social login, multi-factor authentication and passkeys. Your app uses the same `supabase-js` auth methods as on Supabase.

## Password sign-in, reading the user, signing out

```js [password.mjs]
import { createClient } from '@supabase/supabase-js'

const supabase = createClient('http://localhost:8000', 'sb_publishable_...')

const { data: signedUp, error: e1 } = await supabase.auth.signUp({
  email: 'auth-ann@example.com',
  password: 'correct horse 1',
})
if (e1) throw e1
console.log('signed up:', signedUp.user?.email, 'session:', Boolean(signedUp.session))

const { data: signedIn, error: e2 } = await supabase.auth.signInWithPassword({
  email: 'auth-ann@example.com',
  password: 'correct horse 1',
})
if (e2) throw e2

const { data: me, error: e3 } = await supabase.auth.getUser()
if (e3) throw e3
console.log('reading the user:', me.user.id)

const { error: e4 } = await supabase.auth.signOut()
if (e4) throw e4
const { data: after } = await supabase.auth.getUser()
console.log('after sign-out:', after.user)
```

`signInWithPassword` returns an access token and a refresh token. The client stores them and refreshes the session automatically; on a server, pass the user's cookies to a server client instead (see [App with JavaScript](/guides/app-javascript)).

## Mail: confirmation, magic links and codes

Mail uses SMTP. Set these in `.env`, then restart Bloodbase:

```sh [smtp.sh] skip needs your SMTP credentials
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=mailer@example.com
SMTP_PASS=your-smtp-password
SMTP_ADMIN_EMAIL=no-reply@example.com
SMTP_SENDER_NAME=My App
SITE_URL=http://localhost:3000
ADDITIONAL_REDIRECT_URLS=http://localhost:3000/**,https://app.mycompany.example/**
```

With `SMTP_HOST` set, new accounts must confirm their address by following the link in the mail (unless `ENABLE_EMAIL_AUTOCONFIRM=true`). Without `SMTP_HOST`, mail is off and sign-up returns a session straight away, as it did above. Mail to a host other than this computer must use TLS; `BLOODBASE_SMTP_ALLOW_PLAINTEXT=true` is only for a private mail container in the same Docker network.

```js [otp.mjs] skip needs SMTP_HOST to send the link or code
import { createClient } from '@supabase/supabase-js'
const supabase = createClient('http://localhost:8000', 'sb_publishable_...')
await supabase.auth.signInWithOtp({ email: 'someone@example.com', options: { emailRedirectTo: 'http://localhost:3000/welcome' } })
await supabase.auth.verifyOtp({ email: 'someone@example.com', token: '123456', type: 'email' })
```

`signInWithOtp` sends a magic link or a six-digit code; `verifyOtp` exchanges the code or the link's token hash for a session. Use `type: 'email'`, `'magiclink'`, `'recovery'` or `'invite'` to match the mail. Password recovery uses `resetPasswordForEmail`, and `updateUser({ password })` sets the new one.

The six mails can be edited under **Authentication > Email Templates**, or set with
`GOTRUE_MAILER_SUBJECTS_*` and `GOTRUE_MAILER_TEMPLATES_*`; see [Email templates](/guides/email-templates).

## Redirect addresses

`SITE_URL` and `ADDITIONAL_REDIRECT_URLS` decide where mail
links, `/verify`, OAuth and SAML may send the browser. Every path of `SITE_URL`'s
site is allowed; entries in `ADDITIONAL_REDIRECT_URLS` accept Supabase's glob patterns in the host, port and path:

- `*` any run of characters that are not separators (`.` or `/`), `**` any run of characters,
  `?` one character that is not a separator, `[ab]` / `[a-z]` / `[!a]` one of these characters,
  `{a,b}` one of these words, and `\x` the character `x` itself.
- Scheme, host (with port) and path are matched separately: a host wildcard cannot cross into the
  path, and addresses with user info, backslashes, spaces or control characters, or with the schemes
  `javascript:`, `data:`, `vbscript:`, `file:` or `blob:`, are refused. An entry with no path allows
  all paths on that host.
- Pattern commas inside `{a,b}` do not separate list entries.

Preview deployments and mobile apps, for example:

```sh
ADDITIONAL_REDIRECT_URLS=https://*-team.vercel.app/**,https://*.example.com/**,http://localhost:*/**,com.example.app://callback,com.example.app://**,exp://192.168.*.*:*/**
```

**Only use wildcards for names that are yours.** `https://*.vercel.app/**` allows every customer of Vercel, and the site a
user is sent to receives their sign-in. Write `https://*-your-team.vercel.app/**`.

A pattern without `?` allows any query after the path.

`com.example.app://callback` receives `?code=…` for PKCE and `#access_token=…` for implicit
sign-in; `?error=…` is appended on failed flows. `https://**/**` allows every site and prints one
warning line when the server starts; `https://*/**` matches only hosts without a dot.

## Social sign-in

Google, GitHub, GitLab, Azure, Discord, Keycloak and custom OAuth2 or OIDC providers are configured with environment variables. For GitHub:

```sh [oauth.sh] skip needs provider credentials and a browser
GOTRUE_EXTERNAL_GITHUB_ENABLED=true
GOTRUE_EXTERNAL_GITHUB_CLIENT_ID=your-client-id
GOTRUE_EXTERNAL_GITHUB_SECRET=your-client-secret
GOTRUE_EXTERNAL_GITHUB_REDIRECT_URI=http://localhost:8000/auth/v1/callback
```

Set the callback address at the provider, add your app's return address to `SITE_URL` or `ADDITIONAL_REDIRECT_URLS`, then call `supabase.auth.signInWithOAuth({ provider: 'github', options: { redirectTo: ... } })` in the browser. `KEYCLOAK` also needs `GOTRUE_EXTERNAL_KEYCLOAK_URL` for its discovery document; other providers without a built-in definition need `GOTRUE_EXTERNAL_<NAME>_URL`.

## SAML SSO

SAML 2.0 single sign-on is available to projects that need an enterprise identity provider. Turn it on with `GOTRUE_SAML_ENABLED=true` and set `GOTRUE_SAML_EXTERNAL_URL` to the public auth base, for example `http://localhost:8000/auth/v1`. Register each identity provider with the service role:

```sh [saml-provider.sh] skip needs a SAML identity provider and a service key
curl -X POST 'http://localhost:8000/auth/v1/admin/sso/providers' \
  -H 'apikey: sb_secret_...' -H 'Content-Type: application/json' \
  -d '{
    "type": "saml",
    "metadata_xml": "<EntityDescriptor ...>...</EntityDescriptor>",
    "domains": ["company.com"],
    "attribute_mapping": {
      "keys": {
        "email": { "name": "mail" },
        "groups": { "name": "groups", "array": true },
        "role": { "names": ["role", "Role"], "default": "member" }
      }
    }
  }'
```

Alternatively pass `metadata_url` with an HTTPS address. The response contains the provider `id`; use `GET /admin/sso/providers` to list providers, `GET`/`PUT`/`DELETE /admin/sso/providers/{id}` to read, update (domains, attribute mapping, `name_id_format`, `disabled`, metadata with the same EntityID) or remove one. `supabase sso add|list|show|update|remove` calls the same routes. Your service provider metadata is at `GET /auth/v1/sso/saml/metadata` (entity ID is that address, ACS is `/auth/v1/sso/saml/acs`, and `AuthnRequestsSigned="false"`). Give the IdP the entity ID, ACS URL and the certificate you want assertions signed with in your metadata XML.

On the client, `supabase.auth.signInWithSSO({ domain: 'company.com' })` or `signInWithSSO({ providerId: '...' })` posts to `/sso` and redirects the browser to the IdP with a deflated `SAMLRequest` and a `RelayState` id; `options.redirectTo` goes through the same allow list as other auth redirects. The IdP posts back to `/sso/saml/acs`, where the assertion is verified against the provider's metadata certificates, replayed assertion ids are refused in the database, and the browser returns with the implicit session fragment or, when a `code_challenge` was given, with a PKCE `code` for `/token?grant_type=pkce`. IdP-initiated assertions (no RelayState) work too: the provider is chosen by the assertion Issuer, and the return address is the site URL or an allow-listed RelayState.

SSO accounts use the provider name `sso:<provider uuid>`, are marked `is_sso_user`, cannot change their password, phone or e-mail through `/user`, and are never found by or linked to an ordinary account by e-mail (and the reverse). Profile fields come from the SAML assertion: default e-mail detection checks the LDAP OID, Microsoft e-mail claim, `mail`/`email` and an `emailAddress` NameID; the subject is the `urn:oasis:names:tc:SAML:attribute:subject-id` attribute when present, otherwise the NameID. Attribute mappings support `name`, `names`, `default` and `array`; standard fields (`email`, `phone`, `name`, `full_name`, `given_name`, `family_name`, `avatar_url`, `picture`) go to `user_metadata` and the rest go into `user_metadata.custom_claims`. Sessions carry the `sso/saml` amr method with the provider uuid, and `SessionNotOnOrAfter` becomes the session's `not_after`. Access token hooks and the sign-up switches apply as for other providers.

**Limits to know:** requests to the identity provider are **not signed** (`GOTRUE_SAML_PRIVATE_KEY` is accepted but ignored, and the metadata says `AuthnRequestsSigned="false"`), encrypted assertions are refused, and single logout is not implemented. Relay states last 2 minutes by default (`GOTRUE_SAML_RELAY_STATE_VALIDITY_PERIOD`). Assertion posts are limited to 15 per 5 minutes per address when `RATE_LIMIT_HEADER` is set (`GOTRUE_SAML_RATE_LIMIT_ASSERTION`). Removing a provider leaves its existing users and sessions in place, as the official service does, but no new sign-in for it is possible. All settings are in [Settings](/settings).

## Phone login

Phone login needs an SMS provider (`twilio`, `twilio_verify`, `messagebird`, `vonage` or `textlocal`) or a `send_sms` hook, plus `GOTRUE_EXTERNAL_PHONE_ENABLED=true`. Without one, phone routes answer `phone_provider_disabled`.

```sh [sms.sh] skip needs real SMS provider credentials
GOTRUE_SMS_PROVIDER=twilio
GOTRUE_SMS_TWILIO_ACCOUNT_SID=AC...
GOTRUE_SMS_TWILIO_AUTH_TOKEN=...
GOTRUE_SMS_TWILIO_MESSAGE_SERVICE_SID=MG...
```

`signInWithOtp({ phone: '+14155552671' })` sends a code and `verifyOtp({ phone, token, type: 'sms' })` signs in. `GOTRUE_SMS_AUTOCONFIRM=true` skips checking the code and is unsafe outside local development. The provider requests were tested against a local stand-in built from the providers' public documentation, not against the real services.

## Anonymous users

Set `ENABLE_ANONYMOUS_USERS=true` to let visitors start with an anonymous session, then convert it to a permanent account later with `updateUser({ email, password })`. An anonymous user has the role `authenticated`, so your policies `to authenticated` let them in too:

```js [anonymous.mjs]
import { createClient } from '@supabase/supabase-js'

const supabase = createClient('http://localhost:8000', 'sb_publishable_...', { auth: { persistSession: false } })
const { data, error } = await supabase.auth.signInAnonymously()
if (error) throw error
console.log('anonymous user:', data.user?.is_anonymous)
```

## Second factor and passkeys

TOTP apps work out of the box. Enroll a factor, show the secret or QR code to the user, then challenge and verify a six-digit code:

```js [mfa.mjs]
import crypto from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
function totp(secret) {
  let bits = 0, value = 0
  const bytes = []
  for (const ch of secret.replace(/=+$/, '').toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(ch)
    bits += 5
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8 }
  }
  const count = Buffer.alloc(8)
  count.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))
  const h = crypto.createHmac('sha1', Buffer.from(bytes)).update(count).digest()
  const off = h[h.length - 1] & 15
  return String((h.readUInt32BE(off) & 0x7fffffff) % 1000000).padStart(6, '0')
}

const supabase = createClient('http://localhost:8000', 'sb_publishable_...')
await supabase.auth.signUp({ email: `mfa-${Date.now()}@example.com`, password: 'correct horse 1' })
const { data: factor, error: e1 } = await supabase.auth.mfa.enroll({ factorType: 'totp' })
if (e1) throw e1
const { data: challenge, error: e2 } = await supabase.auth.mfa.challenge({ factorId: factor.id })
if (e2) throw e2
const { data: verified, error: e3 } = await supabase.auth.mfa.verify({
  factorId: factor.id, challengeId: challenge.id, code: totp(factor.totp.secret),
})
if (e3) throw e3
const claims = JSON.parse(Buffer.from(verified.access_token.split('.')[1], 'base64url').toString())
console.log('assurance level after verification:', claims.aal)
```

Passkeys and WebAuthn second factors exist but are off by default. Turn on `GOTRUE_PASSKEY_ENABLED`, `GOTRUE_WEBAUTHN_RP_ID`, `GOTRUE_WEBAUTHN_RP_DISPLAY_NAME` and `GOTRUE_WEBAUTHN_RP_ORIGINS` (HTTPS except on loopback); `GOTRUE_MFA_WEB_AUTHN_ENROLL_ENABLED` and `GOTRUE_MFA_WEB_AUTHN_VERIFY_ENABLED` control WebAuthn factors. Passkey sign-in asks for user verification (PIN, fingerprint or face).

## Users as administrator

The secret key opens `/auth/v1/admin`, which can list, create, update, ban and delete users and read their factors and identities:

```js [admin.mjs]
import { createClient } from '@supabase/supabase-js'

const admin = createClient('http://localhost:8000', 'sb_secret_...', {
  auth: { autoRefreshToken: false, persistSession: false },
})
const { data: created, error: e1 } = await admin.auth.admin.createUser({
  email: 'invited@example.com', password: 'correct horse 1', email_confirm: true,
})
if (e1) throw e1
const { data: users, error: e2 } = await admin.auth.admin.listUsers()
if (e2) throw e2
console.log('users in the project:', users.users.length)
await admin.auth.admin.deleteUser(created.user.id)
```

## Captcha protection

Supabase Auth can require a solved hCaptcha or Cloudflare Turnstile challenge before sign-in, sign-up and password recovery. Set these in `.env`, then restart Bloodbase:

```sh [captcha.sh] skip needs a captcha provider secret
GOTRUE_SECURITY_CAPTCHA_ENABLED=true
GOTRUE_SECURITY_CAPTCHA_PROVIDER=turnstile
GOTRUE_SECURITY_CAPTCHA_SECRET=your-secret-key
GOTRUE_SECURITY_CAPTCHA_TIMEOUT=10s
```

`GOTRUE_SECURITY_CAPTCHA_PROVIDER` accepts `hcaptcha` (the default) or `turnstile`. With CAPTCHA enabled, both the provider and the secret must be usable or the server refuses to start. The secret never appears in a log, an error or `/settings`, and `/settings` has no captcha field.

Pass the widget's token as `options.captchaToken` (or `{ captchaToken }` for `resetPasswordForEmail`) and reset the widget after each call, since tokens are single-use:

```js [captcha.mjs] skip needs captcha protection and a widget token
const { error } = await supabase.auth.signUp({ email, password, options: { captchaToken } })
await supabase.auth.signInWithPassword({ email, password, options: { captchaToken } })
await supabase.auth.signInWithOtp({ email, options: { captchaToken } })
await supabase.auth.resetPasswordForEmail(email, { captchaToken })
```

Protected routes are `POST /signup` (including anonymous), `/token?grant_type=password`, `/otp`, `/magiclink`, `/recover`, `/resend`, `/sso` and `/passkeys/authentication/options`. Refresh, PKCE and `id_token` grants, `/verify`, admin routes and service-role requests need no token. A signed-in user does need one on the protected routes: otherwise one solved captcha would be enough to guess other people's passwords. The check follows the rate limits and runs before password hashing or any database write, with no database connection held while the provider answers. A missing or rejected token answers 400 `captcha_failed` with the provider's error codes; an unreachable, slow or nonsensical provider fails closed with 500 `unexpected_failure`. All names are in [Settings](/settings).

## Hooks and other settings

Hooks can be PostgreSQL functions or signed HTTP endpoints. Enable `GOTRUE_HOOK_<HOOK>_ENABLED` and set `GOTRUE_HOOK_<HOOK>_URI` to `pg-functions://<database>/<schema>/<function>` or an HTTP address (with `GOTRUE_HOOK_<HOOK>_SECRETS`) for `BEFORE_USER_CREATED`, `CUSTOM_ACCESS_TOKEN`, `SEND_EMAIL`, `SEND_SMS`, `MFA_VERIFICATION_ATTEMPT` and `PASSWORD_VERIFICATION_ATTEMPT`. See [Auth hooks](/guides/auth-hooks) for payloads, signing, limits and transaction behaviour. For example, a custom access token hook can add claims that policies read through `auth.jwt()`:

```sql [hook.sql] skip run in your own project; needs the hook settings above
create or replace function public.custom_access_token_hook(event jsonb)
returns jsonb language plpgsql stable as $$
declare claims jsonb;
begin
  claims := event -> 'claims';
  claims := jsonb_set(claims, '{department}', '"engineering"');
  return jsonb_set(event, '{claims}', claims);
end;
$$;
```

Other useful settings are `GOTRUE_PASSWORD_MIN_LENGTH` (default 6), `GOTRUE_PASSWORD_REQUIRED_CHARACTERS`, `DISABLE_SIGNUP`, `SITE_URL`, `ADDITIONAL_REDIRECT_URLS`, `RATE_LIMIT_HEADER` and `GOTRUE_JWT_KEYS` (HS256 and ES256 sign; RS256 only verifies). All names are in [Settings](/settings).

## Audit logs

Authentication events are written to `auth.audit_log_entries` in the same transaction as the change: sign-up, sign-in, sign-out, invites, recoveries, confirmations, password and profile changes, token refreshes and revocations, MFA factors and verification, identity unlinking, passkeys, OAuth, SAML and wallet sign-in. Entries hold the action, log type, actor, traits and the client address from the header named by `RATE_LIMIT_HEADER` (empty when that header is not configured or absent); passwords, tokens, codes and secrets are never stored. Failed attempts that change nothing write no entry, and a rolled-back transaction leaves none.

`GOTRUE_AUDIT_LOG_DISABLE_POSTGRES=true` turns the PostgreSQL writes off. Entries are readable in **Authentication > Audit Logs** in the dashboard or with SQL, and the table grows without limit, so prune old rows as shown in [Production](/guides/production#keep-the-audit-log-bounded).

## Different from Supabase

- Without `SMTP_HOST`, mail is off and new accounts sign in without confirming their address.
- 50 wrong typed mail codes per account per day; after that, links in mails still work. Email OTP voids after 5 wrong tries (the official dev service accepted more than 7).
- Refresh-token reuse after 10 seconds revokes the whole token family, stricter than the official dev container. A second `/recover` for a known address answers silent 200 `{}` (official answers 429); NUL bytes or lone UTF-16 surrogates in signup/verify answer 400 (official answers 500, 200 or 303).
- RS256 keys only verify; `GOTRUE_JWT_KEYS` signs with HS256 or ES256. With those keys set, REST `details` for a bad asymmetric token differ (`PGRST301`) and realtime also refuses a token whose `nbf` is in the future.
- SAML SSO works with the limits above: AuthnRequests are not signed and encrypted assertions are refused.
- OAuth `state` is not bound to a browser cookie; PKCE is the protection. Private provider addresses are allowed. Custom OAuth/OIDC provider options are stricter than the official service.
- Phone providers were checked against a local stand-in, never the real services; without a provider the answer is `phone_provider_disabled`.
- Passkey sign-in requires user verification (PIN, fingerprint or face); managing passkeys after a second factor is enrolled needs an `aal2` session.
- Login limits count per server, or for all servers together with `BLOODBASE_SHARED_LIMITS=true`. `RATE_LIMIT_HEADER` must name a header set by your proxy, otherwise limits are keyed by account alone.

## More

- Supabase's docs: [Auth overview](https://supabase.com/docs/guides/auth), [Password-based auth](https://supabase.com/docs/guides/auth/passwords), [Magic links](https://supabase.com/docs/guides/auth/auth-email-passwordless), [Social sign-in](https://supabase.com/docs/guides/auth/social-sign-in), [Phone login](https://supabase.com/docs/guides/auth/phone-login), [Anonymous users](https://supabase.com/docs/guides/auth/auth-anonymous), [MFA](https://supabase.com/docs/guides/auth/auth-mfa), [Passkeys](https://supabase.com/docs/guides/auth/passkeys), [Captcha protection](https://supabase.com/docs/guides/auth/auth-captcha), [Auth hooks](https://supabase.com/docs/guides/auth/auth-hooks), [SMTP](https://supabase.com/docs/guides/auth/auth-smtp), [Redirect URLs](https://supabase.com/docs/guides/auth/redirect-urls).
- Our reference: [Settings](/settings), [Auth hooks](/guides/auth-hooks), [Web3 sign-in](/guides/web3), [Row security](/guides/row-security), [App with JavaScript](/guides/app-javascript), [Compatibility in detail](/compat).
