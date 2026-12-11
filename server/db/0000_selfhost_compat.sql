-- ════════════════════════════════════════════════════════════════
-- Pockit self-hosting — compatibility layer (run BEFORE supabase/migrations/0001…)
--
-- Pockit's 12 migrations were written for Supabase. Instead of rewriting every
-- table rule and function, this file recreates — on plain PostgreSQL 17 — the
-- small set of Supabase objects they use, so they run UNCHANGED:
--
--   roles   anon · authenticated · service_role   (same meaning as on Supabase)
--   auth    auth.users (our user table, keeps every existing user UUID),
--           auth.uid() / auth.role() (read the user the API set for this request)
--   storage storage.buckets / storage.objects (photo metadata; the bytes live on
--           the server's disk) + storage.foldername() / storage.filename()
--
-- How a request works: the Fastify API connects as `pockit_api` (no rights of
-- its own), and inside ONE transaction runs
--     SET LOCAL ROLE authenticated;
--     SELECT set_config('request.jwt.claims', '{"sub":"<user uuid>","role":"authenticated"}', true);
-- so every existing Row Level Security rule and function applies exactly as on
-- Supabase. Server-only work uses `SET LOCAL ROLE service_role` instead.
--
-- Run as the database OWNER (the role that will own all Pockit tables), never
-- as pockit_api. Safe to re-run.
-- ════════════════════════════════════════════════════════════════

begin;

-- ── Roles ──────────────────────────────────────────────────────────
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    -- Same as Supabase: trusted server operations bypass Row Level Security.
    create role service_role nologin noinherit bypassrls;
  end if;
end $$;

-- ── auth schema ────────────────────────────────────────────────────
create schema if not exists auth;
grant usage on schema auth to anon, authenticated, service_role;

-- Pockit's user table. `id` is the Pockit user UUID every other table uses;
-- `keycloak_sub` links the Keycloak account to it.
create table if not exists auth.users (
  id                   uuid primary key default gen_random_uuid(),
  email                text unique,
  raw_user_meta_data   jsonb not null default '{}'::jsonb,   -- {"full_name": "..."} as before
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  last_sign_in_at      timestamptz,
  email_confirmed_at   timestamptz,
  keycloak_sub         text unique,
  -- Password hash copied from Supabase (bcrypt), kept only until the user has a
  -- Keycloak password. Never readable by the app roles.
  legacy_password_hash text
);
revoke all on auth.users from public, anon, authenticated;
grant select, insert, update, delete on auth.users to service_role;

-- The signed-in user, set per request by the API (Supabase reads the same settings).
create or replace function auth.uid()
returns uuid language sql stable as $$
  select nullif(
    coalesce(
      nullif(current_setting('request.jwt.claim.sub', true), ''),
      nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
    ), ''
  )::uuid
$$;

create or replace function auth.role()
returns text language sql stable as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'
  )
$$;

grant execute on function auth.uid(), auth.role() to anon, authenticated, service_role;

-- ── storage schema (metadata only; files are on disk) ──────────────
create schema if not exists storage;
grant usage on schema storage to authenticated, service_role;

create table if not exists storage.buckets (
  id         text primary key,
  name       text not null,
  public     boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists storage.objects (
  id         uuid primary key default gen_random_uuid(),
  bucket_id  text not null references storage.buckets (id),
  name       text not null,                 -- e.g. <user-uuid>/<contact-id>.jpg
  owner      uuid,
  size       bigint,
  mime_type  text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (bucket_id, name)
);
alter table storage.objects enable row level security;
grant select, insert, update, delete on storage.objects to authenticated;
grant select, insert, update, delete on storage.buckets, storage.objects to service_role;
grant select on storage.buckets to authenticated;

-- Same behaviour as Supabase's helpers:
--   foldername('a/b/c.jpg') = {a,b}    filename('a/b/c.jpg') = 'c.jpg'
create or replace function storage.foldername(name text)
returns text[] language sql immutable as $$
  select (string_to_array(name, '/'))[1 : array_length(string_to_array(name, '/'), 1) - 1]
$$;

create or replace function storage.filename(name text)
returns text language sql immutable as $$
  select (string_to_array(name, '/'))[array_length(string_to_array(name, '/'), 1)]
$$;

grant execute on function storage.foldername(text), storage.filename(text) to authenticated, service_role;

-- ── The API's login role ───────────────────────────────────────────
-- Created by the setup script with a password (see server/README.md):
--   create role pockit_api login password '…' noinherit;
-- It gets no table rights of its own; it may only switch into these roles.
-- On the real server these grants are made once by the superuser
-- (deploy/selfhost/postgres-init); here they are only added when missing and
-- allowed, so this file also works on a developer's database.
do $$
declare r text;
begin
  if exists (select 1 from pg_roles where rolname = 'pockit_api') then
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if not pg_has_role('pockit_api', r, 'member') then
        execute format('grant %I to pockit_api', r);
      end if;
    end loop;
  end if;
end $$;

commit;
