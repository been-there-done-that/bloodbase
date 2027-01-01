# Queues

Bloodbase can install a Postgres-native message queue with the documented `pgmq` SQL API, written in plain SQL and PL/pgSQL. No `pgmq` extension is required. Messages live in `pgmq.q_<name>`, archived messages in `pgmq.a_<name>`, and the queue catalog in `pgmq.meta`.

On start, Bloodbase checks whether PostgreSQL already has the `pgmq` extension or a `pgmq` schema it did not create (marked with the schema comment `bloodbase-queues-1`). If either is present, it leaves the database untouched and prints one log line. Otherwise it creates the schema once under an advisory lock; starting several servers together is safe, and later starts do no DDL.

`BLOODBASE_QUEUES` is on by default; set it to `false` to install nothing.

## Queue names and lifecycle

Queue names are 1 to 47 characters: ASCII letters, digits, hyphens and underscores, not starting with a hyphen. Upper case means the same queue in lower case. Every dynamic statement quotes the derived table, index and sequence names with `format('%I')`, so other characters are refused with `invalid queue name`.

```sql
select pgmq.create('emails');            -- logged queue (q_emails, a_emails)
select pgmq.create_unlogged('metrics');  -- unlogged queue table, logged archive
select * from pgmq.list_queues();        -- queue_name, created_at, is_partitioned, is_unlogged
select * from pgmq.metrics('emails');
select * from pgmq.metrics_all();
select pgmq.drop_queue('metrics');       -- removes q_metrics, a_metrics and the meta row
```

`pgmq.create_partitioned` is present but refused with a clear error: partitioned queues need `pg_partman` and are not supported here. Both `q_` and `a_` tables have row level security enabled.

## Send, read, finish

`send` and `send_batch` take an optional delay in seconds or a `timestamp with time zone`, and optional `headers` (`jsonb` for one message, `jsonb[]` of the same length for a batch). They return the generated `msg_id` values.

```sql
select * from pgmq.send('emails', '{"to": "ann@example.com"}');
select * from pgmq.send('emails', '{"to": "ben@example.com"}', 30);
select * from pgmq.send('emails', '{"to": "cat@example.com"}', '{"trace": "abc"}'::jsonb, 0);
select * from pgmq.send('emails', '{"to": "dan@example.com"}', now() + interval '1 hour');

select * from pgmq.send_batch('emails',
  array['{"n": 1}'::jsonb, '{"n": 2}'::jsonb], 5);
```

`read` returns up to `qty` messages in `msg_id` order as `msg_id`, `read_ct`, `enqueued_at`, `last_read_at`, `vt`, `message`, `headers`. It uses `FOR UPDATE SKIP LOCKED` and moves `vt` forward by `vt` seconds, so two readers never receive the same message within its visibility time. `read_ct` increments on every read. `read_with_poll` waits up to `max_poll_seconds` (default 5) when the queue is empty, waking every `poll_interval_ms` (default 100). `pop` reads and deletes in one call.

```sql
select * from pgmq.read('emails', 30, 5);
select * from pgmq.read_with_poll('emails', 30, 5, 5, 100);
select * from pgmq.pop('emails');
```

`archive` moves a message (or an array of ids) into `a_emails`, `delete` removes it, `set_vt` changes when it becomes visible again, and `purge_queue` removes every message from the queue table.

```sql
select pgmq.archive('emails', 1);          -- boolean
select * from pgmq.archive('emails', array[2, 3]::bigint[]);  -- setof bigint
select pgmq.delete('emails', 4);           -- boolean
select * from pgmq.delete('emails', array[4, 5]::bigint[]);
select * from pgmq.set_vt('emails', 6, 60);
select pgmq.purge_queue('emails');         -- number of messages removed
```

## Consumer API over REST

`BLOODBASE_QUEUES_API` is off by default. When it is `true`, Bloodbase creates the `pgmq_public` schema with the six documented consumer functions (`pop`, `send`, `send_batch`, `archive`, `delete`, `read`) and adds `pgmq_public` to the schemas REST serves, in addition to `PGRST_DB_SCHEMAS`.

```js
const supabase = createClient('http://localhost:8000', key)
await supabase.schema('pgmq_public').rpc('send', {
  queue_name: 'emails',
  message: { hello: 'world' },
  sleep_seconds: 0,
})
const { data: messages } = await supabase.schema('pgmq_public').rpc('read', {
  queue_name: 'emails',
  sleep_seconds: 30,
  n: 5,
})
for (const m of messages ?? []) {
  await supabase.schema('pgmq_public').rpc('delete', { queue_name: 'emails', message_id: m.msg_id })
}
```

By default `anon` and `authenticated` have no rights on `pgmq` or its tables; `service_role` and the database administrator can call the queue functions. Turning the API on lets `authenticated` and `service_role` call the six `pgmq_public` functions; `anon` still gets nothing.

Every queue has row level security, and no policy is made for you. A signed-in user therefore sees no messages and cannot send any until you write a policy for that queue:

```sql
create policy "signed-in users may send" on pgmq.q_emails
  for insert to authenticated with check (true);
create policy "send returns the id" on pgmq.q_emails
  for select to authenticated using (message->>'user_id' = (select auth.uid())::text);
```

`read` also needs `update`, `pop` and `delete` need `delete`, and `archive` needs `insert` on `pgmq.a_emails`. The secret key (`service_role`) is not held back by policies, so a worker on your own server needs none. Setting `BLOODBASE_QUEUES_API` back to `false` takes the rights away again.

Several servers on one database need the same value of `BLOODBASE_QUEUES_API`: the last one to start decides.

The functions that create or drop a queue run as the owner of the schema (`SECURITY DEFINER`, `search_path = ''`); all others run as the caller.


## In the dashboard

**Integrations > Queues** lists the queues with name, ordinary or unlogged type, message count,
visible message count, age of the oldest message and creation time. **New queue** explains the
name rule (1 to 47 letters, digits, hyphens or underscores, not starting with a hyphen, saved in
lower case) and creates a logged or unlogged queue. Opening a queue shows its last 100 waiting or
archived messages with the message JSON as text, read count and time it becomes visible again;
one message can be sent, archived or deleted. Purge and Delete queue require typing the queue
name.

The page says in one sentence whether `BLOODBASE_QUEUES_API` is on. When it is on and a queue has
no row-level security policy, it warns that signed-in users get nothing from it until a policy is
written, with a link to **Database > Policies** for the `pgmq` schema. The same page works on the
tables of an installed `pgmq` extension. With `BLOODBASE_QUEUES=false`, or a `pgmq` schema
Bloodbase did not create, it says so in one sentence and offers no create button.
