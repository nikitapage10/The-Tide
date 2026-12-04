-- The parts of the Supabase platform that supabase/migrations rely on, for
-- Azure Database for PostgreSQL. Safe to run again.
--
--  * Roles anon / authenticated / service_role. The app connects as its
--    Microsoft Entra managed identity (which owns the tables) and switches to
--    anon or authenticated per request with SET LOCAL ROLE, so RLS applies.
--    Machine publishing runs as the owner with role=service_role in the claims.
--  * auth.users, auth.jwt() and auth.uid(), reading request.jwt.claims exactly as
--    Supabase does. Users are Microsoft accounts from App Service authentication.
--  * A storage schema so the storage policies in the migrations can be created.
--    Private asset storage is not served on Azure (there were no stored objects).
--  * tide_meta.applied_migrations, so each migration runs once.

create extension if not exists pgcrypto;

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin noinherit; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin noinherit; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin noinherit; end if;
  -- The connecting identity must be able to SET ROLE to the API roles.
  execute format('grant anon, authenticated, service_role to %I with set true, inherit false', current_user);
end $$;

create schema if not exists auth;
create table if not exists auth.users (id uuid primary key, email text);
create or replace function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;
create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif(auth.jwt() ->> 'sub', '')::uuid
$$;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on all functions in schema auth to anon, authenticated, service_role;

-- Supabase's default grants on the public schema (RLS then restricts rows).
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;

create schema if not exists storage;
create table if not exists storage.buckets (id text primary key, name text not null, public boolean not null default false);
create table if not exists storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id), name text not null);
create or replace function storage.foldername(name text) returns text[] language sql immutable as $$
  select (string_to_array(name, '/'))[1:greatest(array_length(string_to_array(name, '/'), 1) - 1, 0)]
$$;
alter table storage.objects enable row level security;
grant usage on schema storage to authenticated, service_role;
grant select, insert, update, delete on storage.objects to authenticated;
grant all on storage.objects, storage.buckets to service_role;
grant execute on function storage.foldername(text) to authenticated;

create schema if not exists tide_meta;
revoke all on schema tide_meta from public;
create table if not exists tide_meta.applied_migrations (name text primary key, applied_at timestamptz not null default now());
