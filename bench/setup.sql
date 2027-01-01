create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create role authenticator login noinherit password 'bench'; grant anon, authenticated, service_role to authenticator;
create schema api; grant usage on schema api to anon, authenticated, service_role;
create table api.grp(id int primary key, title text); insert into api.grp select i, 'group '||i from generate_series(0,999) i;
create table api.big(id int primary key, name text, grp int references api.grp(id), made timestamptz default now()); insert into api.big select i, 'name '||i, i%1000, now() from generate_series(1,1000000) i; create index on api.big(grp);
create table api.mine(id int primary key, owner text, v text); insert into api.mine select i, 'u'||(i%100), 'v'||i from generate_series(1,10000) i; create index on api.mine(owner);
alter table api.mine enable row level security; create policy own on api.mine for select using (owner = current_setting('request.jwt.claims', true)::json->>'sub');
create table api.ins(id bigserial primary key, v text); grant all on all tables in schema api to anon, authenticated, service_role; grant all on all sequences in schema api to anon, authenticated, service_role; vacuum analyze;
