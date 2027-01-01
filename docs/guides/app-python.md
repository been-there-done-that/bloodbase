# App with Python

Bloodbase answers the same HTTP APIs that Supabase's Python client library uses, so you can point an existing Python app at your own server by changing the URL and key. This page shows the smallest login-and-query example and where to keep the keys on a server.

## Smallest example

Install the client library in your virtual environment:

```sh [install.sh] skip installs a Python package
pip install supabase
```

Put the address and the value of `SUPABASE_PUBLISHABLE_KEY` from `.env` into the environment, then make a client. This signs in the user from [Quick start](/guides/quickstart) and reads their rows:

```py [app.py] skip Python is not run by node tests/guides.mjs
import os
from supabase import create_client

url = os.environ["SUPABASE_URL"]
key = os.environ["SUPABASE_PUBLISHABLE_KEY"]
supabase = create_client(url, key)

supabase.auth.sign_in_with_password({"email": "ann@example.com", "password": "correct horse 1"})
notes = supabase.table("notes").select("id, body").execute()
print(notes.data)
```

```sh [run.sh] skip run in your own virtual environment
export SUPABASE_URL=http://localhost:8000
export SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
python app.py
```

The client sends the signed-in user's token on each request. PostgreSQL row security still decides which rows come back, whether the request came from Python, JavaScript or `curl`.

## Keys on a server

A Python process runs on your server, so you can read settings from the environment without exposing them to a browser. Use the publishable key when acting as a signed-in user. Use `SUPABASE_SECRET_KEY` only for jobs that deliberately ignore row security, such as migration scripts or administration.

```py [admin.py] skip Python is not run by node tests/guides.mjs
import os
from supabase import create_client

admin = create_client(os.environ["SUPABASE_URL"], os.environ["SUPABASE_SECRET_KEY"])
rows = admin.table("notes").select("*").execute()
print(rows.data)
```

The async client uses the same methods with `await`. Realtime subscriptions need a WebSocket-capable event loop; table changes require the table to be in the `supabase_realtime` publication.

::: tip What was checked
The guide test runner executes only JavaScript examples (`@supabase/supabase-js`) against the server. The Python examples on this page follow the same client API but are not run here; the underlying REST, Auth, Storage and Realtime endpoints are the same ones `supabase-js` uses.
:::

## Different from Supabase

- Keys are opaque `sb_publishable_…` and `sb_secret_…` strings; legacy `ANON_KEY` and `SERVICE_ROLE_KEY` JWTs also work.
- Without `SMTP_HOST`, new accounts do not confirm their mail address.
- One REST request returns at most 1000 rows (`PGRST_DB_MAX_ROWS=1000`); use range queries for more.
- OAuth flows are protected by PKCE rather than a `state` cookie; SAML SSO and RS256 token signing are missing.
- The Blood libraries' cryptography is not independently audited; put HTTPS in front.
- Nothing else known for apps using the same client API.

## More

- Supabase's docs: [Python client introduction](https://supabase.com/docs/reference/python/introduction), [Python quick start (Flask)](https://supabase.com/docs/guides/getting-started/quickstarts/flask), [Row level security](https://supabase.com/docs/guides/database/postgres/row-level-security), [API keys](https://supabase.com/docs/guides/getting-started/api-keys).
- Our reference: [REST API](/guides/rest-api), [Auth](/guides/auth), [Row security](/guides/row-security), [Settings](/settings), [Compatibility in detail](/compat).
