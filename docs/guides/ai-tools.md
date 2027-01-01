# AI tools

Bloodbase serves the Model Context Protocol at `/mcp`, so an AI coding tool can list your tables, run SQL and read logs against your own database. It is a stateless streamable HTTP endpoint over JSON-RPC, off by default and guarded by the service role key.

## Turn it on and connect

Add two settings to `.env` and restart:

```sh [settings.sh] skip edit your own .env
MCP_ENABLED=true
MCP_READ_ONLY=true
```

Point your AI tool at `http://localhost:8000/mcp` with `sb_secret_...` as `apikey` (or `Authorization: Bearer …`). Other roles answer 403, missing credentials 401, and `GET` or `DELETE` 405. The `Origin` header must match `SUPABASE_PUBLIC_URL` or the loopback host.

```json [client.json] skip configuration of your AI tool
{
  "mcpServers": {
    "bloodbase": {
      "type": "http",
      "url": "http://localhost:8000/mcp",
      "headers": { "apikey": "sb_secret_..." }
    }
  }
}
```

::: warning
This key passes every policy. Keep the file out of Git, and do not open `/mcp` to the internet.
:::

Protocol versions `2025-06-18`, `2025-03-26` and `2024-11-05` are accepted; batch JSON-RPC requests are not.

## Call it directly

```js [mcp.mjs]
const key = 'sb_secret_...'
const rpc = async (body) => {
  const r = await fetch('http://localhost:8000/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', apikey: key },
    body: JSON.stringify({ jsonrpc: '2.0', ...body }),
  })
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`)
  return r.json()
}

const ready = await rpc({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'guide', version: '1' } } })
console.log('protocol:', ready.result.protocolVersion)

const tools = await rpc({ id: 2, method: 'tools/list' })
console.log('tools:', tools.result.tools.map(t => t.name).join(', '))

const tables = await rpc({ id: 3, method: 'tools/call', params: { name: 'list_tables', arguments: { schemas: ['public'] } } })
console.log('list_tables ok:', !tables.result.isError)

const write = await rpc({ id: 4, method: 'tools/call', params: { name: 'execute_sql', arguments: { query: "insert into public.announcements (text) values ('nope')" } } })
console.log('write refused in read-only mode:', Boolean(write.result.isError))
```

## The tools

| Tool | What it does |
|---|---|
| `list_tables` | List tables, columns, primary keys and relationships |
| `list_extensions` | List installed PostgreSQL extensions |
| `list_migrations` | List migrations recorded by `bloodbase migrate` |
| `apply_migration` | Apply a named SQL migration and record it. Refused while `MCP_READ_ONLY=true` |
| `execute_sql` | Run SQL statements as the configured role |
| `get_logs` | Read the bounded, sanitised in-memory request log by service and `last_minutes` |
| `get_advisors` | Run `security` and `performance` checks (tables without RLS, functions without a fixed `search_path`, foreign keys without an index) |
| `generate_typescript_types` | Produce the same `Database` type as `/pg/generators/typescript` |
| `get_project_url`, `get_publishable_key` | Return `SUPABASE_PUBLIC_URL` and `SUPABASE_PUBLISHABLE_KEY` |

`MCP_READ_ONLY` defaults to `true`: database tools use `supabase_read_only_user` when `db_admin` can assume it (otherwise `pg_read_all_data`; without either they answer with an error) and a read-only transaction, and SQL is checked against transaction control, `SET`, `CALL`, `set_config`, `nextval`/`LO`/`dblink` and embedded semicolons. Results are capped at 1,000 rows and 1 MB, and text coming from the database is wrapped in `<untrusted-data>` markers so a model treats row contents as data, not instructions.

## Different from Supabase

- Admin read-only parity (bypassing row security) needs `supabase_read_only_user` granted to `db_admin`, or `pg_read_all_data` where it lacks it.
- `get_logs` covers the bounded in-memory request log only, not container stdout; it accepts Bloodbase service names and Supabase aliases (`api`, `gotrue`, `edge_function`, `database`, `postgres`, `pgexporter`, `pooler`).
- `search_docs` and other hosted-only tools are not provided.

## More

- Supabase's docs: [MCP server](https://supabase.com/docs/guides/ai-tools/mcp), [Bring your own MCP server](https://supabase.com/docs/guides/ai-tools/byo-mcp), [Advisors](https://supabase.com/docs/guides/observability/advisors).
- Our reference: [Settings](/settings), [Dashboard](/guides/dashboard), [Command line](/cli), [Compatibility in detail](/compat).
