#!/bin/sh
# Runs ONCE, as the PostgreSQL superuser, when the data volume is first created.
# Creates two separate databases on the same server:
#   pockit    owned by pockit_owner; the API logs in as pockit_api (no rights of its own)
#   keycloak  owned by keycloak; Pockit roles cannot connect to it
# and the three request roles Pockit's database rules use (same names as on Supabase).
set -eu

psql -v ON_ERROR_STOP=1 --username postgres --dbname postgres \
  -v pockit_owner_pw="$POCKIT_OWNER_PASSWORD" \
  -v pockit_api_pw="$POCKIT_API_PASSWORD" \
  -v keycloak_pw="$KEYCLOAK_DB_PASSWORD" \
  <<'SQL'
create role pockit_owner login password :'pockit_owner_pw';
create role pockit_api   login password :'pockit_api_pw' noinherit;
create role keycloak     login password :'keycloak_pw';

-- Request roles. Only a superuser may create a role with BYPASSRLS.
create role anon          nologin noinherit;
create role authenticated nologin noinherit;
create role service_role  nologin noinherit bypassrls;
-- The API may switch into them (SET LOCAL ROLE), nothing else.
grant anon, authenticated, service_role to pockit_api;

create database pockit   owner pockit_owner;
create database keycloak owner keycloak;

revoke connect on database keycloak from public;
revoke connect on database pockit   from public;
grant  connect on database pockit   to pockit_owner, pockit_api;
SQL
