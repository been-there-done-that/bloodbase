# The dashboard

Server part in `studio/*.blood`, browser part in `studio/assets/` (plain ES modules, no framework).
After any change under `studio/assets/` run `node studio/embed.mjs`, which writes
`studio/assets_blood.blood` from every file there. On a merge conflict in that file, take either side and
run it again.

## Add a screen

1. `studio/assets/screens/<name>.js`:

```js
import { el, button, useStyle } from '../ui.js';
export default {
  id: 'database/policies',           // the route: #/database/policies; the longest matching id wins
  css: '/assets/screens/<name>.css', // optional, your own styles
  // side: true,                     // set when the screen fills the secondary menu itself
  mount(ctx) {
    ctx.main.append(el('div', { class: 'page' }, el('h1', { class: 'page-title', text: 'Policies' })));
    return { update(ctx) {}, destroy() {} }; // update: same screen, new address; both optional
  }
};
```

2. Import it in `screens/index.js` and add it to `SCREENS`.

The menu entry already exists in `menu.js`; a path without a screen shows its `missing` sentence.
`ctx` has `main`, `side`, `meta` (`database`, `public_url`, `exposed_schemas`), `rest` (path parts after
your id), `query` (URLSearchParams), `go(path, query)`, `replace(path, query)` (new address, same screen),
`href(path, query)`, `connect()` and `closeNav()` (call it when a choice in the secondary menu keeps the screen).

## Server part

One file `studio/<name>.blood` with a function returning `Reply`, and one line in `studio/routes.blood`:

```blood
if call.path.starts_with("/api/policies/") { return .Some(policies_api(app, call, req)) }
```

`api.blood` has: `input<T>(req)` (POST body into an `@derive(std.Json)` struct, or the `Reply` to send back), `transaction(app, options,
{ mut c => try work(mut c) })`, `admin_options(app, read_only)`, `run_sql`, `one_value`, `quoted`,
`qualified`, `refused`, `like_anywhere`. `work` returns JSON text and `fails { ApiFail }`; let PostgreSQL write
the JSON (`json_build_object(...)::text`). Values are bind parameters, names go through `quoted`, and the
browser never sends SQL. POST needs the header `X-Bloodbase`; `post()` sends it. Every `/api/` path needs a
session (checked before your code runs).

## Calling the server

`api.js`: `api(path)` (GET), `post(path, object)`, `qs({a: 1})`. Errors are `Error` with `message`, `code`,
`detail`, `hint`, `status`. A 401 reloads to the sign-in page.

## The kit (`ui.js`, `icons.js`, `table.js`)

All text goes in with `textContent`; never assign markup, and give `style` as an object (the CSP refuses
style attributes).

| Name | Use |
|---|---|
| `el(tag, props, ...children)` | DOM; `class`, `text`, `onClick`, `dataset`, `style: {}` |
| `button(label, run, props)` | `class`: `primary`, `ghost`, `danger`, `sm` |
| `iconButton(icon, label, run)`, `icon(name)` | round or square icon button |
| `field`, `textInput`, `select` | form parts; `select` is our combobox/listbox (never a native `<select>`), also CSS `.textarea`, `.check` |
| `input[type="search"]` | search field with the magnifier inside (CSS) |
| `menu(anchor or {x,y}, items)` | dropdown and right-click menu |
| `popover(anchor, content)` | floating box; returns `{box, close}` |
| `sheet({title, body, width, onSave, saveLabel, dirty})` | right side form; stacks; Ctrl+Enter saves |
| `confirmDialog({title, text, checkbox, confirmLabel, danger})` | resolves `false`, `true` or `{checked}` |
| `toast(message, 'ok' or 'error')`, `emptyState`, `skeleton` | states |
| `copyText`, `download(name, type, text)`, `useStyle(href)` | helpers |
| `createDataTable()` in `table.js` | read-only result grid: `setData({columns, rows})`, `setLoading`, `setEmpty`, `setError` |

CSS classes: `.page` (centred, limited width for Database, Storage, Policies, Settings),
`.page.home` and `.page.logs-page` (full width), `.page.settings` (768px), `.page-title`,
`.page-head`, `.row`, `.stack`, `.card`, `.badge` (`ok`, `warn`, `danger`, `accent`), `.side-item`,
`.side-section`, `.side-group`. Colours are variables in `styles.css`; use them, so that dark and
light both work. Narrow is `max-width: 800px`: the rail and the secondary menu become a bottom sheet.

`select(options, props)` in `picker.js` (re-exported from `ui.js`) builds a `<button role="combobox">`
with a dim `label:` prefix, a bright value and a chevron, and a fixed-position `<div role="listbox">`
with a check mark on the chosen option and a search field above 8 options. It supports Arrow keys,
Home/End, type-to-find, Enter, Escape (focus returns to the trigger), outside clicks and screen-reader
roles; `setOptions`, `.value`, `.options`, `.disabled` and `change` match `<select>` closely enough for
existing callers.

`#/kit` (or `/_kit`) shows the parts.

## SQL Editor and Policies

Server: `sqllex.blood` (statements), `sqlrun.blood` (execution), `sqlapi.blood` (`/api/sql/run`, `explain`,
`cancel`), `sqlstore.blood` (saved queries and history), `policies.blood` (`/api/policies/`).
Browser: `screens/sql.js`, `screens/policies.js`, `sql-format.js` and the other `sql-*.js` modules.

- **Format** (or Ctrl+Shift+F) lowers keywords, puts one clause on a line and indents sub-selects
  and lists, while keeping blank-separated statements apart. The tokenizer reads whole PostgreSQL
  operators (the longest run of operator characters, with `--` and `/*` ending the run), prefixed
  literals (`B'1'`, `X'1F'`, `N'a'`, `E'a'`, `U&'d'`, `U&"d"`), `:name`, `1..10`, casts, parameters
  and quotes. Where two tokens touched in the original they touch afterwards; where white space
  stood between them, white space or a line break stands afterwards, except after a comma or
  semicolon and around parentheses. Line breaks between two string constants and after a line
  comment are kept. `COPY ... FROM stdin` (data lines), psql lines starting with a backslash and
  empty or white-space-only text are left alone, with a reason for the refusal. Before the text is
  replaced, an independent reading walks both texts at once: outside quotes, dollar quotes and
  comments white space may differ only where the main rule allows, letters may differ only in case
  and only outside quotes, and every other byte must match; any difference refuses the edit. An
  unfinished quote or comment also leaves the text alone and says why. The edit goes through one
  native textarea command, so Ctrl+Z restores the old text and the caret stays near where it was.

Running SQL:

- Each run has a connection of its own, closed afterwards, and one transaction: all of it happens or none of
  it. `BEGIN`, `COMMIT`, `ROLLBACK`, `COPY`, `FETCH` and `EXECUTE` are refused, and what cannot run in a
  transaction (`VACUUM`, `CREATE INDEX CONCURRENTLY`) fails with PostgreSQL's message.
- Rows are streamed (`COPY ... TO STDOUT`): at most the chosen limit (never more than 10,000) and 8 MB per
  answer are kept. The statement timeout is 60 seconds. Cancel finds the run by its `application_name`.
- As `anon` or a user the connection logs in as `authenticator`, so the administrator is out of reach, and
  each statement runs inside a `security definer` function that the role itself owns, where PostgreSQL
  refuses `SET ROLE`, `RESET ROLE`, `set_config('role', ...)` and `SET SESSION AUTHORIZATION`. Deferred
  triggers are fired inside it and held cursors are closed before commit. Errors found there carry no
  position, so the whole statement is marked.
- `EXPLAIN` runs in a transaction that is rolled back.
- "Test as" sends only schema, table, role and user id; the server writes the `SELECT`, in a read-only
  transaction that is rolled back, on an `authenticator` connection.
- `bloodbase.sql_snippets` and `bloodbase.sql_history` (the last 200 runs) are kept per dashboard user and
  readable by the administrator only.

Checks, against a server started with `DASHBOARD_USERNAME=owner DASHBOARD_PASSWORD=correct-horse-battery`:
`node tests/studio_sql.mjs <url> <db>`, `node tests/studio_policies.mjs <url> <db>`, and from a folder with
playwright `node tests/studio-sql-checks.mjs <url> <db>`. They remove only what they made.

## Database pages

Server: `database.blood` (`/api/database/`, shared helpers, tables) and one `db_*.blood` file per page.
Functions and procedures, publications, enumerated types and CHECK constraints are written from names
and values; triggers, extensions and roles also call the admin API in `meta/` (only the handlers listed
in `meta_handler`). Browser: `screens/database/`; `common.js` has the list page shape (schema, search,
pages of 100, loading, empty and error states).

- Functions and procedures share one list with a Type filter; new ones take argument modes (IN, OUT,
  INOUT, VARIADIC) and defaults from closed lists. A changed one keeps its arguments, modes, defaults,
  return type, `STRICT`, `PARALLEL`, `COST` and `ROWS` from the catalogue; procedures have no volatility
  or cost attributes.
- Publications show every publication with its tables, all tables or schemas and the four switches;
  creation, deletion and single-table switches are written here. Dropping `supabase_realtime` warns
  that live updates stop and asks for the name to be typed.
- Enumerated types can be created, have values added before or after another and renamed, and be
  dropped; PostgreSQL cannot remove a value, so the panel says so.
- The Table Editor's column and table panels list the table's CHECK constraints, add one (name and
  expression) and drop one; PostgreSQL's error, including a violated constraint, stays in the panel.
- Expressions typed by the owner (policy conditions, CHECK expressions) sit on their own lines inside
  parentheses and go through the extended query protocol, which accepts one statement only.
- A changed trigger is dropped and created again in one transaction; one that names columns or transition
  tables can only be renamed or switched.
- `create index concurrently` runs on a connection of its own.
- Superusers and the roles the database and its services use cannot be changed (`reserved_role`).
- Pasting cells into the grid (tab-separated from a spreadsheet, or CSV, with quoted cells that may
  hold line breaks and text after a closing quote kept in the cell) opens a preview of the column
  mapping, first rows, row count and size in bytes (or KB from 1 KB up): by header when the first
  row names columns, otherwise in order from the selected cell. Generated columns and ALWAYS
  identity columns are not offered; a header naming one is set to Skip and said so. The mapping is
  cut when the pasted text has fewer columns and kept only while the header is the same; two
  columns with the same target are refused before sending. `paste-parse.js` parses the text, drops
  entirely empty lines and keeps their original line numbers, and enforces 5,000 rows and 5 MB
  before anything is sent; `/api/editor/insert` checks the same limit with `report_row` before
  asking PostgreSQL and answers 413 with a plain message. An empty cell becomes NULL for every
  column except text, where it is `""` unless the switch makes empty text cells NULL. A json/jsonb
  cell that is not valid JSON is marked in the preview and refused with its row; an array column
  takes PostgreSQL's `{a,b}` text as it is. "Insert rows" sends one `/api/editor/insert` request,
  so all rows go into one transaction; with `report_row`, a refusal carries PostgreSQL's own
  message prefixed with `Row <n>:`, followed by the line of the pasted text it came from.

Checks: `node tests/studio_database.mjs <url> <db>`, `node tests/studio_database2.mjs <url> <db>`,
`node tests/studio_editor.mjs <url> <db>` and `node tests/studio_paste.mjs <url> <db>` and,
from a folder with playwright, `node tests/studio-database-checks.mjs <url> <db>`,
`node tests/studio-database2-checks.mjs <url> <db>` and `node tests/studio-ui2-checks.mjs <url> <db>`.
They make only `zz_` objects and remove them. `node tests/studio-format-checks.mjs` checks the
formatter alone and `node tests/studio_format_db.mjs <db>` compares formatted statements and DDL
through PostgreSQL.

## Authentication and Storage

Server: `forward.blood` passes `/api/auth/...` (only the admin user paths, invite, recover, magic link) and
`/api/storage/bucket...`, `/api/storage/object/...` to the auth and storage services as the service role,
after the session and header checks; `users.blood` has the user list and factors, `authconfig.blood` the
settings in force. A stored file read through the dashboard gets a safe type and a `sandbox` policy; PDF is
the exception, because the browser's viewer does not open in a sandbox. File uploads use the gateway's large
body limit, under `/api/storage/object/`.

Browser: `screens/users.js`, `user-panel.js`, `auth-config.js`, `storage.js`, `buckets.js`, `files.js` and the
`file-*.js` modules; `svc.js` calls the two services. Storage > Policies is `screens/policies.js`.

Files above 6 MB use the storage service's TUS resumable protocol through the dashboard's own
session: `file-tus.js` creates the upload at `/api/storage/upload/resumable`, sends 5 MB pieces,
asks the server for its `Upload-Offset` (HEAD) before resuming after a pause or broken connection,
continues from the server's `Upload-Offset` when a piece ends short, and sends DELETE on cancel so
no unfinished upload is left — including when cancel is pressed before the first POST answers. An
existing name gets the same Replace button as a small file instead of a refusal that Resume can
never clear. No key is held in the browser;
`forward.blood` checks the session and `X-Bloodbase` just like the ordinary upload route, and
`unsigned_dashboard_upload` in the gateway refuses these requests early when either is missing.
Smaller files stay on the ordinary POST route.

Checks: `node tests/studio_auth.mjs <url> <db>`, `node tests/studio_storage.mjs <url>`, and from a folder with
playwright `node tests/studio-auth-checks.mjs <url> <db>`, `node tests/studio-storage-checks.mjs <url> <db>`
and `node tests/studio-ui2-checks.mjs <url> <db>`.

## Logs, Observability and the API page

Server: `logs/` (ring, sanitising, minute numbers), `studio/logs.blood` (`/api/logs/list`,
`/api/observability/metrics`, `/api/observability/query-performance`), `studio/metrics.blood`
(`GET /metrics`) and `studio/api_page.blood` (`/api/api-page`, `POST /api/api-page/secret`).
The gateway notes every answered request with its time, method, path, sanitised query, status,
duration in microseconds, service, role, user id, answer size, client address (`X-Forwarded-For` or
`X-Real-IP`; `unknown` otherwise), user agent and error code. Never stored: Authorization, apikey,
cookies, bodies, or values of query parameters whose name carries a secret (`apikey`, `token`,
`access_token`, `refresh_token`, `code`, `password`, `signature` and similar); the name stays and the
value becomes `***`. The ring keeps `LOGS_KEEP` entries (default 10,000) and at most
`LOGS_MAX_BYTES` bytes (default 8 MiB), cutting long fields. The same lock updates 24 hours of
fixed-memory per-minute buckets (7 services); p50/p95/p99 are approximate from 49 fixed latency
buckets. `GET /metrics` is Prometheus text (`text/plain; version=0.0.4`) with service totals for
the last 24 hours and is allowed only with a service key or a dashboard session.

`Query Performance` reads `pg_stat_statements` for the current database and lists the steps to
enable it when the extension is absent. The API page shows the project URL, publishable keys and
the exposed schemas' tables, views and functions with copy-ready curl and supabase-js examples;
secret keys are only returned by the POST endpoint the reveal button calls and are not written to
the request log.

Browser: `screens/logs.js`, `screens/observability.js`, `screens/charts.js`, `screens/api-docs.js`,
`screens/api-examples.js` and their CSS files. Checks: `node tests/studio_logs.mjs <url> <db>` and,
from a folder with playwright, `node tests/studio-logs-checks.mjs <url> <db>`.
