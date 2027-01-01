# Vault

Vault stores encrypted secrets in Postgres through the `supabase_vault` extension. The encrypted
value lives in `vault.secrets`; `vault.decrypted_secrets` is a view that decrypts it on read, so
secrets stay encrypted in backups and replication streams. Bloodbase uses the extension's own
schema, tables, functions and privileges; it never changes them.

## Install

**Integrations > Vault** shows whether `supabase_vault` is installed. When the extension is
available in your PostgreSQL but not installed, the page offers an **Install Vault** button which
runs `CREATE EXTENSION IF NOT EXISTS supabase_vault;`. Supabase's image
(`supabase/postgres`) has the extension. The plain `postgres:17-alpine` of the quick start does not:
there the page says so and offers nothing. You can also install it yourself:

```sql
create extension if not exists supabase_vault;
```

By default `anon` and `authenticated` have no rights on the `vault` schema or its tables and
view, even when `PGRST_DB_SCHEMAS` lists `vault`. The database owner and `service_role` can read
both the encrypted table and the decrypted values. So if you add `vault` to `PGRST_DB_SCHEMAS`,
anyone with the secret key can read every secret over REST. Do not grant `SELECT` on
`vault.decrypted_secrets` to `anon` or `authenticated`.

## Manage secrets

In the dashboard, **New secret** takes a unique name (up to 255 bytes), an optional description
and a value (up to 1 MB). The list shows name, description, id, created and updated, with search and
pages of 100; it never contains a value. **Reveal** makes one POST for one secret, shows its value
with a copy button, and hides it again after 30 seconds or when you leave the page. **Edit** changes
the name, description and value (leave the value empty to keep the stored secret), and **Delete**
asks for confirmation. Values are always bound parameters, never SQL text, log text or error text.

The same operations are available in SQL:

```sql
select vault.create_secret('sk_live_...', 'billing_api_key', 'Billing provider token');
select id, name, description, created_at, updated_at from vault.secrets order by created_at desc;
select decrypted_secret from vault.decrypted_secrets where name = 'billing_api_key';
select vault.update_secret(id, 'sk_live_new...') from vault.secrets where name = 'billing_api_key';
delete from vault.secrets where name = 'billing_api_key';
```

## Use a secret in a function or webhook

Read `vault.decrypted_secrets` inside a `SECURITY DEFINER` function owned by the database owner so
that the secret reaches your code and never the browser or a trigger definition. For example, a
trigger function that adds a secret bearer token to an outbound webhook:

```sql
create or replace function public.notify_billing() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  token text;
begin
  select decrypted_secret into token
    from vault.decrypted_secrets
   where name = 'billing_api_key';
  perform net.http_post(
    url := 'https://billing.example.com/events',
    headers := jsonb_build_object('Authorization', 'Bearer ' || token, 'Content-Type', 'application/json'),
    body := jsonb_build_object('id', new.id)
  );
  return new;
end $$;

create trigger orders_notify_billing
after insert on public.orders
for each row execute function public.notify_billing();
```

This uses `pg_net`'s `net.http_post()` when `pg_net` is installed. Bloodbase's own
[Database webhooks](/guides/database-webhooks) take header values as literal trigger arguments,
so put a secret header in a `SECURITY DEFINER` function like this one rather than in the trigger
definition, which anybody with direct database access can read.

## More

- Supabase's docs: [Vault](https://supabase.com/docs/guides/database/vault).
- Dashboard: [Dashboard](/guides/dashboard).
