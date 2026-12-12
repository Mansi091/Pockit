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
   (`auth.users.keycloak_sub`; a new user is created on first sign-in; an
   existing account is only ever linked by a **verified** email).
2. `db.ts` opens a transaction as `pockit_api` (no rights of its own), runs
   `SET LOCAL ROLE authenticated` and sets the user id → `auth.uid()`.
3. The existing database rules decide what the user may read or change.

## Done in this phase (tested)

| Part | File | Tested |
|---|---|---|
| Compatibility layer | `db/0000_selfhost_compat.sql` | all 12 migrations apply unchanged on PostgreSQL 17, also as a non-superuser owner |
| Migration runner | `src/migrate.ts` | applies once, tracks in `_pockit_migrations` |
| Keycloak token check + user mapping | `src/auth.ts` | wrong key / issuer / client refused; first sign-in creates the user and keeps the same id after; unverified email never links to an account |
| Per-request user context | `src/db.ts` | private rows invisible to other users; no access without a user |
| Offline sync API (10 tables) | `src/routes/sync.ts` | own rows only; can't overwrite others; client `user_id` ignored; **paging no longer skips rows written in the same instant** (bug in the Supabase version) |
| Who am I | `src/routes/me.ts` | roles, company, suspension status |
| CORS (own websites only) | `src/app.ts` | other websites refused |
| Card photos on disk | `src/routes/images.ts` | upload / view / delete front and back; only the owner, or a company admin for **shared** contacts (same database rules as before); private photos stay private; uploads into another user's folder refused; non-images, bad names, path tricks and files over 5 MB refused; photo links last 2 minutes and can't be altered or reused for another photo |
| Company, team, Super Admin | `src/routes/rpc.ts`, `src/routes/team.ts` | `POST /rpc/<name>` = the same SQL functions as `supabase.rpc` (allow-list of 30, arguments checked; internal helpers unreachable). Tested: Super Admin grants company creation → CEO creates company → invite code (admins only) → member joins → CEO and Super Admin see **shared** contacts only (never private) → counts for admins only → members can't change roles → leaving un-shares; normal users refused on all Super Admin actions; activity only for own sync events |
| Delete account | `src/routes/team.ts` | user, contacts and photo files removed; signing in again starts an empty account |
| Card reading (website) | `src/routes/scan.ts`, `src/scan/gemini.ts` | same request and answer as the old `scan-card` Edge Function; Gemini key only on the server; newest stable model with backup models when busy (never previews); bad images refused before Gemini is called; daily limit per user; suspended accounts refused; successes/failures counted for the Super Admin reports; the old function's retry/timeout/privacy tests carried over |
| Suspend / re-activate users | `src/routes/adminUsers.ts` | Super Admin only (checked by the database); data access blocked at once; Keycloak login disabled and signed out everywhere; re-activate restores; if Keycloak fails, data stays blocked and the Super Admin is told |
| Docker / Caddy | `Dockerfile`, `../deploy/selfhost/` | not yet run on the server |

## Not done yet (next phases)

1. Keycloak realm setup (client `pockit-app`, Google, SMTP) + the app's sign-in
   screens. Decided: the hosted Keycloak login page with Pockit styling, email
   links (not codes).
2. App switch-over: replace `src/lib/supabase.ts` + the remote store with this
   API; new Android build.

**Fresh start (decided):** no users or data are copied from Supabase. Everyone
signs up again on the new server. The Supabase project is left as it is (not
deleted) until the new server is live.

## Run locally

```bash
cd server
npm install
# a PostgreSQL 17 with roles pockit_owner / pockit_api (see deploy/selfhost/postgres-init)
DATABASE_OWNER_URL=postgres://pockit_owner:…@localhost:5432/pockit npm run migrate
DATABASE_URL=postgres://pockit_api:…@localhost:5432/pockit \
KEYCLOAK_ISSUER=https://auth.pockit.yourcompany.com/realms/pockit \
KEYCLOAK_CLIENT_IDS=pockit-app \
UPLOADS_DIR=./uploads FILES_SIGNING_SECRET=$(openssl rand -base64 48) \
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
