// Byte-for-byte comparison of all four /pg/generators/* answers against the official
// postgres-meta. Usage: node tests/generated_types.mjs <ours base URL> [--show N]
// Creates the zz_gen_* schemas in meta_a and removes them, also after a failure.
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1] }
const MAIN = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())
const OURS = process.argv[2]
if (MAIN && !OURS) { console.error('usage: node tests/generated_types.mjs <ours base URL>'); process.exit(2) }
const SHOW = +arg('show', 6)
const OFFICIAL = arg('official', 'http://127.0.0.1:8134')
const PGHOST = arg('pg-host', '127.0.0.1')
const PGPORT = arg('pg-port', '5455')
const PGUSER = arg('pg-user', 'supabase_admin')
const PGPASSWORD = process.env.POSTGRES_PASSWORD || 'spec'
const JWT_SECRET = arg('jwt-secret', process.env.JWT_SECRET || 'reallyreallyreallyreallyverysafe')

const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url')
const input = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ role: 'service_role', iss: 'supabase', iat: 1700000000, exp: 4102444800 })}`
const KEY = `${input}.${crypto.createHmac('sha256', JWT_SECRET).update(input).digest('base64url')}`

const qi = s => '"' + s.replaceAll('"', '""') + '"'
const ql = s => "'" + s.replaceAll("'", "''") + "'"
const SCHEMAS = ['zz_gen_types', 'zz_gen_names', 'zz_gen_relations', 'zz_gen_functions', 'zz_gen_edge', 'zz_gen_empty', 'zz_gen_mine', 'zz_gen_shop', 'zz_gen_chat', 'zz_gen_tenants', 'zz_gen_pgcatalog']
const EXISTING = ['auth', 'cron', 'extensions', 'graphql', 'graphql_public', 'pgbouncer', 'pgmq', 'public', 'realtime', 'storage', 'supabase_functions', 'vault']
const KINDS = ['typescript', 'python', 'swift', 'go']

function psql(sql) {
  return execFileSync('psql', ['-h', PGHOST, '-p', PGPORT, '-U', PGUSER, '-d', 'meta_a', '-v', 'ON_ERROR_STOP=1', '-qAt', '-c', sql], {
    env: { ...process.env, PGPASSWORD }, encoding: 'utf8', maxBuffer: 64 << 20,
  })
}

export function setupSql() {
  const s = []
  s.push(`drop schema if exists ${SCHEMAS.join(', ')} cascade;`)
  s.push(`drop extension if exists postgres_fdw cascade;`)
  for (const name of SCHEMAS) s.push(`create schema ${name};`)

  // The known schema given as a starting point, renamed into the permanent test prefix.
  s.push(`create type zz_gen_mine."Order Status" as enum ('new','in-progress','Done!');
create type zz_gen_mine.money_t as (amount numeric(10,2), cur char(3));
create table zz_gen_mine.customers(id uuid primary key default gen_random_uuid(), "fullName" text not null, email text unique, meta jsonb default '{}', tags text[] not null default '{}', born date, score float4);
create table zz_gen_mine.orders(id bigserial primary key, customer uuid not null references zz_gen_mine.customers on delete cascade, parent bigint references zz_gen_mine.orders, status zz_gen_mine."Order Status" not null default 'new', hist zz_gen_mine."Order Status"[], price zz_gen_mine.money_t, total numeric generated always as (1+1) stored, at timestamptz default now(), span tstzrange, ip inet, raw bytea);
create table zz_gen_mine.profile(customer uuid primary key references zz_gen_mine.customers, bio varchar(200), seen time, wait interval);
create table zz_gen_mine.parts(a int, b int, v text, primary key(a,b)) partition by range(a); create table zz_gen_mine.parts_1 partition of zz_gen_mine.parts for values from (0) to (10);
create table zz_gen_mine.ref2(x int, y int, foreign key(x,y) references zz_gen_mine.parts(a,b));
create view zz_gen_mine.open_orders as select o.id, c."fullName", o.status from zz_gen_mine.orders o join zz_gen_mine.customers c on c.id=o.customer;
create view zz_gen_mine.simple as select id, email, score*2 as twice from zz_gen_mine.customers;
create materialized view zz_gen_mine.totals as select customer, count(*) n from zz_gen_mine.orders group by 1;
create function zz_gen_mine.find(q text, lim int default 10) returns setof zz_gen_mine.customers language sql as 'select * from zz_gen_mine.customers limit 1';
create function zz_gen_mine.stats(out n bigint, out avg numeric) language sql as 'select 1::bigint,2::numeric';
create function zz_gen_mine.tab(a int) returns table(x int, s zz_gen_mine."Order Status") language sql as $$select 1,'new'::zz_gen_mine."Order Status"$$;
create function zz_gen_mine.add(a int,b int) returns int language sql as 'select 1'; create function zz_gen_mine.add(a text,b text) returns text language sql as $$select ''$$;
create function zz_gen_mine.initials(c zz_gen_mine.customers) returns text language sql as $$select ''$$;
create function zz_gen_mine.vari(variadic xs int[]) returns void language sql as $$select$$;
create function zz_gen_mine.trg() returns trigger language plpgsql as $$begin return new; end$$;`)

  // Three ordinary hand-written application schemas: shop, chat and multi-tenant.
  s.push(`create type zz_gen_shop.order_status as enum ('pending', 'paid', 'shipped', 'cancelled', 'refunded');
create type zz_gen_shop.price_tag as (amount numeric(10,2), currency char(3));
create type zz_gen_shop.price_range as range (subtype = numeric);
create domain zz_gen_shop.sku_code as text check (value ~ '^[A-Z0-9-]+$');
create table zz_gen_shop.products (
  sku zz_gen_shop.sku_code primary key,
  name text not null,
  description text,
  price zz_gen_shop.price_tag,
  price_band zz_gen_shop.price_range,
  tags text[] not null default '{}',
  active boolean not null default true,
  added_at timestamptz not null default now()
);
create table zz_gen_shop.customers (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  "Display Name" text,
  vip boolean not null default false,
  created_at timestamptz default now()
);
create table zz_gen_shop.orders (
  id bigint generated by default as identity primary key,
  customer_id uuid not null references zz_gen_shop.customers(id) on delete cascade,
  status zz_gen_shop.order_status not null default 'pending',
  placed_at timestamptz not null default now(),
  note text,
  discount numeric(5,2) default 0
);
create table zz_gen_shop.order_items (
  order_id bigint not null references zz_gen_shop.orders(id),
  sku zz_gen_shop.sku_code not null references zz_gen_shop.products(sku),
  qty int not null default 1,
  unit_price numeric(10,2),
  primary key (order_id, sku)
);
create table zz_gen_shop.inventory (
  sku zz_gen_shop.sku_code primary key references zz_gen_shop.products(sku),
  on_hand int not null default 0,
  reorder_level int not null default 5
);
create table zz_gen_shop."Gift Cards" (
  "code" text primary key,
  "balance $" numeric(10,2) not null default 0,
  "issued at" timestamptz default now()
);
create view zz_gen_shop.open_orders as
  select o.id as order_id, o.customer_id, c.email as customer_email, o.status, o.placed_at
  from zz_gen_shop.orders o join zz_gen_shop.customers c on c.id = o.customer_id
  where o.status in ('pending', 'paid');
create view zz_gen_shop.product_stock as
  select p.sku, p.name, p.active, coalesce(i.on_hand, 0) as on_hand, i.reorder_level
  from zz_gen_shop.products p left join zz_gen_shop.inventory i on i.sku = p.sku;
create materialized view zz_gen_shop.sales_by_customer as
  select o.customer_id, count(*)::int as orders_count, sum(oi.qty)::bigint as units
  from zz_gen_shop.orders o join zz_gen_shop.order_items oi on oi.order_id = o.id
  group by o.customer_id;
create view zz_gen_shop.open_order_totals as
  select oo.customer_id, count(*) as open_count from zz_gen_shop.open_orders oo group by oo.customer_id;
create view zz_gen_shop.customer_emails as
  select c.email, c."Display Name" from zz_gen_shop.customers c;
create function zz_gen_shop.search_products(q text default '') returns setof zz_gen_shop.products language sql stable as $$ select * from zz_gen_shop.products where name ilike '%' || q || '%' $$;
create function zz_gen_shop.customer_order_total(c zz_gen_shop.customers) returns numeric language sql stable as $$ select coalesce(sum(oi.qty * oi.unit_price), 0) from zz_gen_shop.orders o join zz_gen_shop.order_items oi on oi.order_id = o.id where o.customer_id = c.id $$;
create function zz_gen_shop.order_total(o zz_gen_shop.orders) returns numeric language sql stable as $$ select coalesce(sum(oi.qty * oi.unit_price), 0) from zz_gen_shop.order_items oi where oi.order_id = o.id $$;
create function zz_gen_shop.apply_discount(amount numeric, pct numeric default 5) returns numeric language sql immutable as $$ select amount * (1 - pct / 100) $$;
create function zz_gen_shop.product_summary() returns table (sku text, name text, on_hand int) language sql stable as $$ select sku, name, 0 from zz_gen_shop.products $$;
create function zz_gen_shop.lookup(code text) returns text language sql stable as $$ select name from zz_gen_shop.products where sku = code $$;
create function zz_gen_shop.lookup(id int) returns text language sql stable as $$ select name from zz_gen_shop.products limit 1 $$;
create function zz_gen_shop.order_audit() returns trigger language plpgsql as $$ begin return new; end $$;

create type zz_gen_chat.message_kind as enum ('text', 'image', 'system', 'deleted');
create type zz_gen_chat.attachment as (url text, size_bytes bigint, mime_type text);
create table zz_gen_chat.channels (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  topic text,
  created_at timestamptz default now()
);
create table zz_gen_chat.members (
  channel_id uuid not null references zz_gen_chat.channels(id) on delete cascade,
  user_id uuid not null,
  role text not null default 'member',
  joined_at timestamptz default now(),
  primary key (channel_id, user_id)
);
create table zz_gen_chat.messages (
  id bigserial primary key,
  channel_id uuid not null references zz_gen_chat.channels(id) on delete cascade,
  author_id uuid not null,
  body text,
  kind zz_gen_chat.message_kind not null default 'text',
  attachments zz_gen_chat.attachment[] not null default '{}',
  sent_at timestamptz not null default now(),
  edited_at timestamptz,
  reply_to bigint references zz_gen_chat.messages(id)
);
create table zz_gen_chat.reactions (
  message_id bigint not null references zz_gen_chat.messages(id) on delete cascade,
  user_id uuid not null,
  emoji text not null,
  primary key (message_id, user_id, emoji)
);
create table zz_gen_chat."Direct Messages" (
  "id" bigserial primary key,
  "from" uuid not null,
  "to" uuid not null,
  "body" text,
  "sent at" timestamptz default now()
);
create view zz_gen_chat.latest_messages as
  select distinct on (m.channel_id) m.id, m.channel_id, m.author_id, m.body, m.sent_at
  from zz_gen_chat.messages m order by m.channel_id, m.sent_at desc;
create view zz_gen_chat.channel_activity as
  select c.id as channel_id, c.name, count(m.id) as message_count, max(m.sent_at) as last_message_at
  from zz_gen_chat.channels c left join zz_gen_chat.messages m on m.channel_id = c.id
  group by c.id, c.name;
create materialized view zz_gen_chat.daily_message_counts as
  select channel_id, date_trunc('day', sent_at)::date as day, count(*)::int as messages
  from zz_gen_chat.messages group by channel_id, date_trunc('day', sent_at);
create view zz_gen_chat.thread_roots as
  select m.id, m.channel_id, m.author_id from zz_gen_chat.messages m where m.reply_to is null;
create view zz_gen_chat.thread_replies as
  select r.id as reply_id, r.reply_to, t.channel_id from zz_gen_chat.messages r join zz_gen_chat.thread_roots t on t.id = r.reply_to;
create view zz_gen_chat.channel_members as
  select c.name as channel, m.user_id, m.role from zz_gen_chat.channels c join zz_gen_chat.members m on m.channel_id = c.id;
create function zz_gen_chat.messages_in(c zz_gen_chat.channels) returns setof zz_gen_chat.messages language sql stable as $$ select * from zz_gen_chat.messages where channel_id = c.id $$;
create function zz_gen_chat.send_message(channel_id uuid, author_id uuid, body text) returns zz_gen_chat.messages language sql as $$ insert into zz_gen_chat.messages(channel_id, author_id, body) values ($1, $2, $3) returning * $$;
create function zz_gen_chat.search_messages(q text) returns table (id bigint, channel_id uuid, snippet text) language sql stable as $$ select id, channel_id, left(body, 100) from zz_gen_chat.messages where body ilike '%' || q || '%' $$;
create function zz_gen_chat.channel_message_count(c zz_gen_chat.channels) returns bigint language sql stable as $$ select count(*) from zz_gen_chat.messages where channel_id = c.id $$;
create function zz_gen_chat.touch_message() returns trigger language plpgsql as $$ begin new.edited_at = now(); return new; end $$;
create trigger messages_touch before update on zz_gen_chat.messages for each row execute function zz_gen_chat.touch_message();
create function zz_gen_chat.react(mid bigint, uid uuid, e text) returns void language sql as $$ insert into zz_gen_chat.reactions values (mid, uid, e) $$;

create type zz_gen_tenants.plan_tier as enum ('free', 'pro', 'enterprise');
create type zz_gen_tenants.usage_window as (starts_at timestamptz, ends_at timestamptz);
create table zz_gen_tenants.tenants (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  display_name text not null,
  tier zz_gen_tenants.plan_tier not null default 'free',
  settings jsonb not null default '{}',
  created_at timestamptz default now()
);
create table zz_gen_tenants.accounts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references zz_gen_tenants.tenants(id) on delete cascade,
  code text not null,
  name text,
  active boolean default true,
  unique (tenant_id, code)
);
create table zz_gen_tenants.memberships (
  tenant_id uuid not null references zz_gen_tenants.tenants(id) on delete cascade,
  user_id uuid not null,
  role text not null check (role in ('owner', 'admin', 'member')),
  usage zz_gen_tenants.usage_window,
  primary key (tenant_id, user_id)
);
create table zz_gen_tenants.events (
  id bigserial primary key,
  tenant_id uuid not null references zz_gen_tenants.tenants(id) on delete cascade,
  account_id uuid references zz_gen_tenants.accounts(id),
  kind text not null,
  payload jsonb,
  occurred_at timestamptz not null default now()
);
create table zz_gen_tenants."Audit Log" (
  "id" bigserial primary key,
  "tenant" uuid references zz_gen_tenants.tenants(id),
  "what happened" text,
  "at" timestamptz default now()
);
create view zz_gen_tenants.tenant_overview as
  select t.id as tenant_id, t.slug, t.tier, count(distinct a.id) as accounts, count(distinct m.user_id) as members
  from zz_gen_tenants.tenants t
  left join zz_gen_tenants.accounts a on a.tenant_id = t.id
  left join zz_gen_tenants.memberships m on m.tenant_id = t.id
  group by t.id, t.slug, t.tier;
create view zz_gen_tenants.active_accounts as
  select a.id, a.tenant_id, a.code as "select", a.name as "group by" from zz_gen_tenants.accounts a where a.active;
create view zz_gen_tenants.tenant_events as
  select e.id, e.tenant_id, t.slug, e.kind, e.occurred_at
  from zz_gen_tenants.events e join zz_gen_tenants.tenants t on t.id = e.tenant_id;
create materialized view zz_gen_tenants.events_per_tenant as
  select tenant_id, count(*)::int as events, max(occurred_at) as latest from zz_gen_tenants.events group by tenant_id;
create view zz_gen_tenants.active_account_events as
  select e.kind, count(*) as n from zz_gen_tenants.events e join zz_gen_tenants.active_accounts aa on aa.id = e.account_id group by e.kind;
create function zz_gen_tenants.tenant_accounts(t zz_gen_tenants.tenants) returns setof zz_gen_tenants.accounts language sql stable as $$ select * from zz_gen_tenants.accounts where tenant_id = t.id $$;
create function zz_gen_tenants.tenant_event_count(t zz_gen_tenants.tenants) returns bigint language sql stable as $$ select count(*) from zz_gen_tenants.events where tenant_id = t.id $$;
create function zz_gen_tenants.record_event(tid uuid, kind text, payload jsonb default '{}') returns zz_gen_tenants.events language sql as $$ insert into zz_gen_tenants.events(tenant_id, kind, payload) values ($1, $2, $3) returning * $$;
create function zz_gen_tenants.lookup_tenant(slug text) returns setof zz_gen_tenants.tenants language sql stable as $$ select * from zz_gen_tenants.tenants where slug = $1 $$;
create function zz_gen_tenants.active_account_count(tid uuid) returns int language sql stable as $$ select count(*)::int from zz_gen_tenants.accounts where tenant_id = tid and active $$;
create function zz_gen_tenants.event_totals() returns table (tenant_id uuid, total bigint) language sql stable as $$ select tenant_id, count(*) from zz_gen_tenants.events group by tenant_id $$;
create function zz_gen_tenants.audit_event() returns trigger language plpgsql as $$ begin return new; end $$;
create trigger audit_events after insert on zz_gen_tenants.events for each row execute function zz_gen_tenants.audit_event();`)

  // One column (and array) for every pg_catalog base, range and multirange type.
  s.push(`do $pgtypes$
declare cols text := '';
  first_col boolean := true;
  rec record;
begin
  for rec in
    select t.typname, t.typarray::oid::int8 as arr_oid
    from pg_type t join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'pg_catalog' and t.typtype in ('b', 'r', 'm') and t.typcategory <> 'A' and t.typisdefined
    order by t.typname
  loop
    if not first_col then cols := cols || ', '; end if;
    first_col := false;
    cols := cols || quote_ident('c_' || rec.typname) || ' pg_catalog.' || quote_ident(rec.typname);
    if rec.arr_oid <> 0 then
      cols := cols || ', ' || quote_ident('c_' || rec.typname || '_a') || ' pg_catalog.' || quote_ident(rec.typname) || '[]';
    end if;
  end loop;
  execute 'create table zz_gen_pgcatalog.all_pg (' || cols || ')';
end
$pgtypes$;`)

  // Every usual column type and arrays of them, domains, enums with odd values and quotes,
  // composites and arrays of them, identities, stored generated columns, defaults, nullability.
  s.push(`create type zz_gen_types.mood as enum ('ok', 'a"b', 'c''d', 'e\\nf', 'line\nbreak', '  ', 'üñî', '123', '');`)
  s.push(`create type zz_gen_types.addr as (street text, zip int4, note varchar(20));`)
  s.push(`create domain zz_gen_types.posint as int4 check (value > 0);`)
  s.push(`create domain zz_gen_types.textarr as text[];`)
  // A domain that is NOT NULL by itself: in a table, a view and a function.
  s.push(`create domain zz_gen_types.always as int4 not null; create domain zz_gen_types.always_one as int4 not null default 1;`)
  // Not compared: a domain inside a composite type. The official Python names a class it never defines; ours says `int`.
  s.push(`create table zz_gen_types.domains(id int4 primary key, a zz_gen_types.always, o zz_gen_types.always_one, n zz_gen_types.always not null, d zz_gen_types.always default 3);`)
  s.push(`create view zz_gen_types.domains_view as select id, a, o from zz_gen_types.domains;`)
  s.push(`create function zz_gen_types.domains_rows() returns setof zz_gen_types.domains language sql as $$select * from zz_gen_types.domains$$;`)
  s.push(`create function zz_gen_types.domains_fn(x zz_gen_types.always) returns table(y zz_gen_types.always) language sql as $$select 1$$;`)
  s.push(`create table zz_gen_types.all_types (
    c_bool bool, c_bool_a bool[],
    c_int2 int2, c_int2_a int2[],
    c_int4 int4, c_int4_a int4[],
    c_int8 int8, c_int8_a int8[],
    c_float4 float4, c_float4_a float4[],
    c_float8 float8, c_float8_a float8[],
    c_numeric numeric(10,2), c_numeric_a numeric[],
    c_text text, c_text_a text[],
    c_varchar varchar(12), c_char char(3), c_name name,
    c_bytea bytea, c_bytea_a bytea[],
    c_date date, c_time time, c_timetz timetz, c_timestamp timestamp, c_timestamptz timestamptz, c_interval interval,
    c_uuid uuid, c_uuid_a uuid[],
    c_json json, c_jsonb jsonb, c_jsonb_a jsonb[],
    c_oid oid, c_money money, c_xml xml, c_inet inet, c_cidr cidr, c_macaddr macaddr, c_point point, c_bit bit(4), c_varbit varbit(8),
    c_enum zz_gen_types.mood, c_enum_a zz_gen_types.mood[],
    c_comp zz_gen_types.addr, c_comp_a zz_gen_types.addr[],
    c_dom zz_gen_types.posint, c_dom_a zz_gen_types.textarr
  );`)
  s.push(`create table zz_gen_types.identities (
    id_always int8 generated always as identity primary key,
    id_default int4 generated by default as identity,
    serial_col serial,
    gen_stored int4 generated always as (id_default * 2) stored,
    with_default text default 'hi',
    required text not null,
    nullable text
  );`)
  s.push(`create table zz_gen_types."1st" (id int primary key, "Weird Col" text);`)

  // Hostile names: capitals, spaces, quotes, digits first, leading underscore,
  // reserved words of each language, non-ASCII; views, matviews, partitioned tables.
  s.push(`create table zz_gen_names."Caps Table" (${qi('Select')} int primary key, ${qi('class')} text, ${qi('func')} text, ${qi('let')} text, ${qi('var')} text, ${qi('type')} text, ${qi('struct')} text, ${qi('enum')} text, ${qi('None')} text, ${qi('True')} text, ${qi('from')} text, ${qi('import')} text, ${qi('1col')} text, ${qi('_lead')} text, ${qi('a b')} text, ${qi('q"uote')} text, ${qi('back`tick')} text, ${qi('semi;colon')} text, ${qi('café')} text, ${qi('日本語')} text, ${qi('line\nbreak')} text);`)
  s.push(`create view zz_gen_names."Updatable View" as select ${qi('Select')}, ${qi('class')} from zz_gen_names."Caps Table";`)
  s.push(`create view zz_gen_names."No Insert View" as select ${qi('Select')} from zz_gen_names."Caps Table" group by ${qi('Select')};`)
  s.push(`create materialized view zz_gen_names."Mat View" as select ${qi('Select')} from zz_gen_names."Caps Table";`)
  s.push(`create table zz_gen_names.partitioned (id int, part int, val text) partition by range (part);`)
  s.push(`create table zz_gen_names.partitioned_1 partition of zz_gen_names.partitioned for values from (0) to (100);`)
  s.push(`create table zz_gen_names."2nd" (id int primary key);`)
  s.push(`create extension if not exists postgres_fdw schema zz_gen_names;`)
  s.push(`create server zz_gen_fdw_srv foreign data wrapper postgres_fdw options (host '127.0.0.1', dbname 'meta_a');`)
  s.push(`create foreign table zz_gen_names.foreign_tab (id int options (column_name 'id'), label text) server zz_gen_fdw_srv options (schema_name 'zz_gen_types', table_name 'all_types');`)

  // One to one, one to many, self, composite and cross-schema foreign keys, relations through views.
  s.push(`create table zz_gen_relations.users (id int primary key, name text, manager_id int references zz_gen_relations.users(id));`)
  s.push(`create table zz_gen_relations.profiles (id int primary key, user_id int unique references zz_gen_relations.users(id), bio text);`)
  s.push(`create table zz_gen_relations.posts (id int primary key, author_id int not null references zz_gen_relations.users(id), title text);`)
  s.push(`create table zz_gen_relations.composite_parent (a int, b int, primary key (a, b));`)
  s.push(`create table zz_gen_relations.composite_child (id int primary key, pa int, pb int, foreign key (pa, pb) references zz_gen_relations.composite_parent(a, b));`)
  s.push(`create table zz_gen_relations.cross_child (id int primary key, ref_id int references zz_gen_types."1st"(id));`)
  s.push(`create view zz_gen_relations.users_view as select id, name from zz_gen_relations.users;`)
  s.push(`create materialized view zz_gen_relations.users_mv as select id from zz_gen_relations.users;`)
  s.push(`create view zz_gen_relations.posts_view as select p.id, p.title, u.name as author from zz_gen_relations.posts p join zz_gen_relations.users u on u.id = p.author_id;`)
  s.push(`create table zz_gen_relations.no_pk (val text);`)

  // Functions: no arguments, defaults, named and unnamed, variadic, in/out/inout,
  // returns table, setof table, setof scalar, void, trigger, record, domain, overloaded,
  // computed fields.
  s.push(`create type zz_gen_functions.counter as (n int, label text);`)
  s.push(`create domain zz_gen_functions.smallint_dom as int2;`)
  s.push(`create function zz_gen_functions.no_args() returns int language sql stable as $$ select 1 $$;`)
  s.push(`create function zz_gen_functions.with_defaults(a int default 1, b text default 'x') returns text language sql stable as $$ select b $$;`)
  s.push(`create function zz_gen_functions.unnamed(int, text) returns int language sql stable as $$ select $1 $$;`)
  s.push(`create function zz_gen_functions.variadic_fn(a int, variadic rest text[]) returns int language sql stable as $$ select a $$;`)
  s.push(`create function zz_gen_functions.in_out(in a int, out b int, out c text) language sql stable as $$ select a, 'x' $$;`)
  s.push(`create function zz_gen_functions.inout_fn(inout x int) language sql stable as $$ select x + 1 $$;`)
  s.push(`create function zz_gen_functions.returns_table(a int) returns table (id int, name text) language sql stable as $$ select a, 'n' $$;`)
  s.push(`create function zz_gen_functions.setof_table() returns setof zz_gen_relations.users language sql stable as $$ select id, name, manager_id from zz_gen_relations.users $$;`)
  s.push(`create function zz_gen_functions.setof_scalar() returns setof int language sql stable as $$ select 1 $$;`)
  s.push(`create function zz_gen_functions.void_fn(a int) returns void language sql stable as $$ select $$;`)
  s.push(`create function zz_gen_functions.trigger_fn() returns trigger language plpgsql as $$ begin return new; end; $$;`)
  s.push(`create trigger zz_gen_trig before insert on zz_gen_relations.no_pk for each statement execute function zz_gen_functions.trigger_fn();`)
  s.push(`create function zz_gen_functions.record_fn() returns record language sql stable as $$ select 1, 'a' $$;`)
  s.push(`create function zz_gen_functions.domain_fn() returns zz_gen_functions.smallint_dom language sql stable as $$ select 1::int2 $$;`)
  s.push(`create function zz_gen_functions.overloaded(a int) returns int language sql stable as $$ select a $$;`)
  s.push(`create function zz_gen_functions.overloaded(a text) returns text language sql stable as $$ select a $$;`)
  s.push(`create function zz_gen_functions.overloaded_one(x int) returns int language sql stable as $$ select x $$;`)
  s.push(`create function zz_gen_functions.overloaded_one(x text) returns text language sql stable as $$ select x $$;`)
  s.push(`create function zz_gen_functions.compound_fn(a int) returns zz_gen_functions.counter language sql stable as $$ select a, 'c' $$;`)
  s.push(`create table zz_gen_functions.computed (id int primary key, first_name text, last_name text);`)
  s.push(`create function zz_gen_functions.full_name(t zz_gen_functions.computed) returns text language sql stable as $$ select t.first_name || ' ' || t.last_name $$;`)

  // Tables without columns or without a primary key, and an empty schema (zz_gen_empty).
  s.push(`create table zz_gen_edge.no_columns ();`)
  s.push(`create table zz_gen_edge.no_primary_key (a text, b int);`)
  return s.join('\n')
}

export function cleanupSql() {
  return `drop schema if exists ${SCHEMAS.join(', ')} cascade; drop extension if exists postgres_fdw cascade;`
}

async function generate(base, kind, query) {
  const url = `${base}/${kind}${query ? '?' + query : ''}`
  const r = await fetch(url, { headers: { apikey: KEY, authorization: `Bearer ${KEY}` } })
  return { status: r.status, text: await r.text(), url }
}

function diffLines(a, b) {
  const la = a.split('\n'), lb = b.split('\n')
  let i = 0
  while (i < Math.min(la.length, lb.length) && la[i] === lb[i]) i++
  const out = [`first differing line ${i + 1} (official lines ${la.length}, ours ${lb.length})`]
  for (let j = Math.max(0, i - 1); j < Math.min(Math.max(la.length, lb.length), i + SHOW); j++) {
    out.push(`  ${j + 1} official: ${JSON.stringify(la[j])}`)
    out.push(`  ${j + 1} ours:     ${JSON.stringify(lb[j])}`)
  }
  return out.join('\n')
}

const CASES = []
for (const sc of [...EXISTING, ...SCHEMAS]) CASES.push({ label: sc, query: `included_schemas=${sc}` })
CASES.push({ label: 'all together', query: `included_schemas=${[...EXISTING, ...SCHEMAS].join(',')}` })
CASES.push({ label: 'none given', query: '' })
CASES.push({ label: 'excluded_schemas', query: `excluded_schemas=${EXISTING.join(',')}` })
CASES.push({ label: 'included + excluded', query: `included_schemas=${[...EXISTING, ...SCHEMAS].join(',')}&excluded_schemas=vault,zz_gen_empty` })
CASES.push({ label: 'include_system_schemas', query: `include_system_schemas=true&included_schemas=${SCHEMAS.join(',')}` })
CASES.push({ label: 'detect_one_to_one_relationships', query: `included_schemas=${SCHEMAS.join(',')}&detect_one_to_one_relationships=true` })
CASES.push({ label: 'limit and offset', query: `included_schemas=${SCHEMAS.join(',')}&limit=3&offset=1` })

export const scores = Object.fromEntries(KINDS.map(k => [k, { equal: 0, total: 0 }]))

export async function runComparisons() {
let failures = 0
try {
  psql(setupSql())
  const officialBase = `${OFFICIAL}/generators`
  const oursBase = OURS.endsWith('/pg') || OURS.endsWith('/pg/') ? `${OURS.replace(/\/$/, '')}/generators` : `${OURS.replace(/\/$/, '')}/pg/generators`
  for (const c of CASES) {
    for (const k of KINDS) {
      const a = await generate(officialBase, k, c.query)
      const b = await generate(oursBase, k, c.query)
      scores[k].total++
      if (a.status === b.status && a.text === b.text) {
        scores[k].equal++
      } else {
        failures++
        console.log(`DIFF ${k} [${c.label}] status ${a.status}/${b.status}`)
        console.log(diffLines(a.text, b.text))
      }
    }
  }
} finally {
  try { psql(cleanupSql()) } catch (e) { console.error('cleanup failed:', e.message) }
}
for (const k of KINDS) console.log(`${k}: ${scores[k].equal}/${scores[k].total} equal`)
console.log(`${failures} differing comparisons`)
return failures
}

if (MAIN) process.exit((await runComparisons()) ? 1 : 0)
