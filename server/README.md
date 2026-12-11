# Pockit API — self-hosted backend (replaces Supabase)

Fastify + TypeScript + PostgreSQL 17 (`pg`) + Keycloak. Runs on the company
Ubuntu server behind the existing Caddy. **Status: foundation (phase 1 of the
migration).** The live app still uses Supabase until the switch-over.

## How it keeps Pockit's security

Pockit's 12 migrations (`supabase/migrations/`) hold all business rules: ~50
SQL functions, triggers and Row Level Security. They run **unchanged** on
plain PostgreSQL thanks to `db/0000_selfhost_compat.sql`, which recreates the
few Supabase objects they use (`auth.users`, `auth.uid()`, `auth.role()`,
`storage.objects`, roles `anon / authenticated / service_role`).

Every request:

1. `auth.ts` verifies the Keycloak access token (signature via JWKS, issuer,
   client) and maps the Keycloak `sub` to the Pockit user UUID
   (`auth.users.keycloak_sub`; migrated users are linked by **verified** email,
   so they keep their UUID, contacts and photos).
2. `db.ts` opens a transaction as `pockit_api` (no rights of its own), runs
   `SET LOCAL ROLE authenticated` and sets the user id → `auth.uid()`.
3. The existing database rules decide what the user may read or change.

## Done in this phase (tested)

| Part | File | Tested |
|---|---|---|
| Compatibility layer | `db/0000_selfhost_compat.sql` | all 12 migrations apply unchanged on PostgreSQL 17, also as a non-superuser owner |
| Migration runner | `src/migrate.ts` | applies once, tracks in `_pockit_migrations` |
| Keycloak token check + user mapping | `src/auth.ts` | wrong key / issuer / client refused; first sign-in creates the user; migrated users keep their UUID; unverified email never links |
| Per-request user context | `src/db.ts` | private rows invisible to other users; no access without a user |
| Offline sync API (10 tables) | `src/routes/sync.ts` | own rows only; can't overwrite others; client `user_id` ignored; **paging no longer skips rows written in the same instant** (bug in the Supabase version) |
| Who am I | `src/routes/me.ts` | roles, company, suspension status |
| CORS (own websites only) | `src/app.ts` | other websites refused |
| Docker / Caddy | `Dockerfile`, `../deploy/selfhost/` | not yet run on the server |

## Not done yet (next phases)

1. Keycloak realm setup (client `pockit-app`, Google, SMTP) + the app's sign-in
   screens — **waits on the decisions** (login page style, email codes vs
   links, existing passwords).
2. Card photos on disk (`/var/lib/pockit/uploads`) with permission checks.
3. Company, team and Super Admin endpoints (call the existing SQL functions).
4. `scan-card` (Gemini) and user suspension ported from the Edge Functions.
5. App switch-over: replace `src/lib/supabase.ts` + the remote store with this
   API; new Android build.
6. Data copy from Supabase (users, all tables, photos) and validation.

## Run locally

```bash
cd server
npm install
# a PostgreSQL 17 with roles pockit_owner / pockit_api (see deploy/selfhost/postgres-init)
DATABASE_OWNER_URL=postgres://pockit_owner:…@localhost:5432/pockit npm run migrate
DATABASE_URL=postgres://pockit_api:…@localhost:5432/pockit \
KEYCLOAK_ISSUER=https://auth.pockit.yourcompany.com/realms/pockit \
KEYCLOAK_CLIENT_IDS=pockit-app \
npm run dev
```

## Tests (real database, Keycloak simulated with a local key)

```bash
TEST_OWNER_URL=postgres://pockit_owner:…@localhost:5432/pockit_test \
TEST_API_URL=postgres://pockit_api:…@localhost:5432/pockit_test \
npm test
```

## Deploy on the server

See `../deploy/selfhost/` — `docker-compose.yml` (PostgreSQL 17 with separate
`pockit` and `keycloak` databases, Keycloak, API), `.env.example`,
`postgres-init/` and `Caddyfile.snippet` for the existing Caddy.

(The older `deploy/docker-compose.yml`, `deploy/web/` and `docs/SELF_HOSTING.md`
describe the self-hosted-Supabase plan, which is no longer the chosen path.)
