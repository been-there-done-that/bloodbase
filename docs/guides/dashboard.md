# Dashboard

The dashboard is built into the Bloodbase binary at `http://localhost:8000`. You use it to create tables, run SQL, write policies, inspect users and files, and read request logs — all with a sign-in of your own, not an API key.

## Sign in

Open `http://localhost:8000` and sign in with `DASHBOARD_USERNAME` and `DASHBOARD_PASSWORD` from `.env` (`owner` and a generated password after `bloodbase init`). The session is an HttpOnly, SameSite=Strict cookie (`bb_session`) that lasts 12 hours and ends after `DASHBOARD_IDLE_MINUTES` of inactivity (120 by default). Below is the same login request the browser makes:

```js [login.mjs]
const base = 'http://localhost:8000'
const r = await fetch(base + '/api/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-bloodbase': '1', origin: base },
  body: JSON.stringify({ username: 'owner', password: process.env.DASHBOARD_PASSWORD ?? 'your-dashboard-password' }),
})
if (r.status !== 200) throw new Error(`login failed: ${r.status}`)
console.log('session cookie:', (r.headers.get('set-cookie') ?? '').split(';')[0])
```

The browser never receives a database key: SQL runs as `POSTGRES_USER` on the server, and only that signed-in session may call `/api/...`. Change actions require the `X-Bloodbase` header. **Sign out everywhere** in the account menu ends all sessions for that user.

## First things to do

1. Open **SQL Editor** and create a table with `enable row level security` and a policy. [Quick start](/guides/quickstart) has a complete example.
2. Open **Table Editor** to see the rows, add columns and edit cells directly.
3. Open **Policies** and use **Test as** to check what a signed-in user can see before you put the table in an app.
4. Open **Logs** while you call the API from your app to see each request's status and duration.

Everything you change in the dashboard is ordinary PostgreSQL state or configuration; you can leave it and come back later with the same `.env`.

## A tour of the pages

- **Project Overview**: the starting page for your project.
- **Table Editor**: browse and edit rows, create tables and columns, see which tables have row level security off. Paste rows copied from a spreadsheet. One page of rows holds at most 8 MB, one cell 10 MB.
- **SQL Editor**: run SQL in one transaction (all of it happens or none of it), cancel a run, format it, keep saved queries and history, and view `EXPLAIN` plans. `EXPLAIN ANALYZE` always rolls back. A run has a 60-second statement timeout and keeps at most 10,000 rows / 8 MB of answer.
- **Policies**: create and edit row security policies for tables, storage and realtime; use **Test as** to check a table as a given role and user id without changing data.
- **Database**: Schema Visualizer, Tables, Functions, Triggers, Enumerated Types, Extensions, Indexes, Publications, Roles, Settings and Migrations. The Schema Visualizer copies the shown tables as `CREATE TABLE` SQL and saves the whole diagram as SVG or PNG.
- **Authentication**: the menu follows Supabase's order — Manage: Users and OAuth Apps; Configuration: Policies, Sign In / Providers, Passkeys, OAuth Server, Sessions, Rate Limits, Email Templates, Multi-Factor, URL Configuration, Attack Protection, Auth Hooks and Audit Logs. Users lists, adds, invites, bans and deletes accounts and shows identities and factors. OAuth Apps lists with search, type and registration filters, pages of 100, copy client ID, create, edit, change type, regenerate secret and delete; a secret is shown only once when created or regenerated. Every configuration page is read-only and shows each setting's value in force from the running server's configuration with the variable that sets it; secrets appear only as **Set** or **Not set**. Sign In / Providers lists every supported method (Email, Phone with its SMS service, Anonymous, Manual linking, SAML 2.0, Web3 Wallet for Solana and Ethereum, every configured OAuth provider and the custom providers in `auth.custom_oauth_providers`); opening a row shows the client ID, redirect address with a copy button and whether a secret is set. OAuth Server shows whether the server and dynamic registration are on, the authorization path, the issuer and discovery addresses with copy buttons, and warns when `SUPABASE_PUBLIC_URL` is still the default or no ES256 signing key is set. With the OAuth server off, OAuth Apps explains how to switch it on and changes nothing. Passkeys and Sessions show the relying party and the limits the server really applies (access token lifetime and the 10-second refresh reuse window). Multi-Factor shows TOTP, phone and WebAuthn enrolment and verification plus the 10-factor cap. Attack Protection shows CAPTCHA and leaked-password protection including fail-open/fail-closed behaviour. Auth Hooks shows each hook's state, its HTTP or `pg-functions://` address (without user info or query values) and whether secrets are set. Audit Logs reads the newest entries of `auth.audit_log_entries` with search, action filter, pages of 100 and entry details as text; the page says the server writes entries unless `GOTRUE_AUDIT_LOG_DISABLE_POSTGRES` is on, in which case it says the server does not write them.
- **Storage**: buckets and files, plus storage policies. Files over 6 MB go up in pieces, with pause and resume.
- **Realtime**: Inspector and channel policies.
- **Edge Functions**: the functions in `FUNCTIONS_DIR`, whether the runtime at `FUNCTIONS_URL` answers, and the names in `FUNCTIONS_SECRET_NAMES`.
- **Advisors**: Security and Performance checks from MCP's `get_advisors` rules (tables without RLS, functions without a fixed `search_path`, foreign keys without an index).
- **Logs**: search the bounded in-memory request log by service and time, and see observability / query performance pages.
- **Integrations**: Data API, Cron, [Vault](/guides/vault), Queues, Database Webhooks and GraphQL. Vault installs the `supabase_vault` extension when it is available, lists secrets by name, description, id, created and updated with search and pages of 100, and adds, edits, deletes and reveals one value at a time (hidden again after 30 seconds or when leaving the page; never in the list, logs, errors or query statistics).
- **API**: the generated REST documentation endpoint.
- **Project Settings**: General, API Keys, JWT Keys and Log Drains. Add, edit, pause and delete up to five log drains here, or send a test entry; secrets are never sent back to the browser. See [Log drains](/guides/log-drains).
- **`/_kit`**: the dashboard's own UI components, for contributors.

Keyboard shortcuts for the main sections are shown beside the menu (`t` for Table Editor, `s` for SQL Editor, `l` for Logs, and so on); narrow screens turn the menu into a bottom sheet.

## Acting as a user

The **Viewing as** button in the SQL Editor and the Table Editor chooses `postgres`, `anon` or an authenticated user. Search up to 20 users by email, phone or id, pick `aal1` or `aal2`, and optionally add extra claims as a JSON object (they cannot replace `sub`, `role` or `aud`). The button names whose eyes you look through, and **Back to postgres** returns in one click. The choice lives only in that browser tab.

The browser sends only the user id, assurance level and extra claims. The server builds the rest of the claims from `auth.users` as this server's access tokens do (`sub`, `role`, `aud`, `email`, `phone`, `app_metadata`, `user_metadata`, `is_anonymous`, `aal`, `session_id`, `iat`, `exp`, `amr`), sets the role and `request.jwt.claims` for the transaction only with `set_config(..., true)`, and never creates a token for the browser. An unknown or deleted user is refused. In the Table Editor, writing is switched off while viewing as another identity, and an empty result under row security says that policies or grants may hide rows. Statements that would end the transaction or change the role are refused, and the chosen claims and role are re-asserted between statements.

## Different from Supabase

- The dashboard has its own visual design and code, not Supabase Studio's.
- Queries run as `POSTGRES_USER` on the server by default; the browser never receives a key. Browser tokens for realtime and Edge Functions are signed for `service_role`, `anon` or `authenticated`, never `postgres`; running as a user in the SQL and Table editors uses server-built transaction claims and creates no token.
- Sign-in options on the settings screens are read only; server settings come from [Settings](/settings).
- A log search without `before` examines only the newest 20,000 entries, and the client address is `unknown` unless `RATE_LIMIT_HEADER` is set. What goes through a WebSocket is not in the request log.
- Login attempts count before the password is checked: 10 a minute per trusted address with a 300 total, or without `RATE_LIMIT_HEADER` 30 a minute for unrecognised browsers and 10 a minute per signed device cookie (`bb_attempt`, 90 days, never authenticates).
- Not there: a minimap in the SQL Editor, acting as a user on pages other than the SQL and Table editors, an AI assistant.

## More

- Supabase's docs: [Studio overview](https://supabase.com/docs/guides/getting-started), [Table Editor](https://supabase.com/docs/guides/database/tables), [Policies](https://supabase.com/docs/guides/database/postgres/row-level-security), [Testing policies](https://supabase.com/docs/guides/database/postgres/testing-row-level-security), [Logs](https://supabase.com/docs/guides/observability/logs), [Advisors](https://supabase.com/docs/guides/observability/advisors).
- Our reference: [Dashboard code](/dashboard), [Row security](/guides/row-security), [Settings](/settings), [Compatibility in detail](/compat).
- Checks for the Vault page: `node tests/vault.mjs <program>` over HTTP (including a plain PostgreSQL without the extension) and, from a folder with playwright, `node tests/vault-checks.mjs [url] [program]` in the browser.
- Checks for the OAuth pages: `node tests/oauth_apps.mjs <program>` over HTTP and, from a folder with playwright, `node tests/oauth-apps-checks.mjs <program>` in the browser. Both create the `oauthui_w` database fresh and use ports 8710-8719.
- Checks for the Authentication configuration pages: `blood test studio/auth_pages_tests.blood` for the JSON builders, and from a folder with playwright `node tests/auth-pages-checks.mjs <program>`, which creates the `authpages_w` database fresh and uses ports 8750-8759.
