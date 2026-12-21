# Pockit Self-Hosted Verification Checklist

Run these checks after every deployment or configuration change.

## Infrastructure

- [ ] `docker compose ps` — all services show "Up (healthy)"
- [ ] `docker compose exec db psql -U postgres -c '\l'` — lists `pockit` and `keycloak` databases
- [ ] `docker compose exec db psql -U postgres -d pockit -c "select count(*) from public._pockit_migrations"` — expected migration count
- [ ] `docker compose logs keycloak | tail -20` — no ERROR lines, realm imported
- [ ] `docker compose logs api | tail -20` — no connection errors, "listening on 4000"

## Network and TLS

- [ ] `curl -f http://127.0.0.1:4000/health` — returns `{"status":"ok"}`
- [ ] `curl -f http://127.0.0.1:8080/health/ready` — returns `{"status":"UP"}`
- [ ] `curl -sI https://<API_DOMAIN>/health` — 200, `Strict-Transport-Security` header present
- [ ] `curl -sI https://<AUTH_DOMAIN>/realms/pockit` — 200, Keycloak realm metadata
- [ ] `curl -sI https://<WEB_DOMAIN>/` — 200, `Cross-Origin-Embedder-Policy` header present
- [ ] Keycloak admin console (`https://<AUTH_DOMAIN>/admin`) — accessible only from office IPs

## Authentication

- [ ] Keycloak realm `pockit` exists with clients `pockit-app` and `pockit-admin-api`
- [ ] `pockit-app` is public, PKCE required, correct redirect URIs
- [ ] `pockit-admin-api` has service account with `manage-users` role only
- [ ] Email verification flow sends an email (check SMTP config)
- [ ] Password reset flow sends an email
- [ ] Brute-force protection is active (Realm Settings → Security Defenses)

## Database

- [ ] `SELECT current_user;` as `pockit_api` returns `pockit_api`
- [ ] `SET LOCAL ROLE authenticated;` succeeds for `pockit_api`
- [ ] `SET LOCAL ROLE service_role;` succeeds for `pockit_api`
- [ ] `auth.uid()` returns NULL when no JWT claims are set
- [ ] RLS policies are active on `contacts`, `organizations`, etc.

## Application

- [ ] Mobile app can authenticate via Keycloak and reach `/me`
- [ ] Website loads at `https://<WEB_DOMAIN>`, OPFS database initialises
- [ ] Card scan works (Gemini API key is set, daily limit enforced)
- [ ] Photo upload and signed-URL retrieval work
- [ ] Organization creation and invite codes work

## Backups

- [ ] `./backup.sh` completes without errors
- [ ] Archive contains `globals.sql`, `pockit.dump`, `keycloak.dump`, `SHA256SUMS`
- [ ] Checksums verify: `cd backups/pockit-backup-*/ && sha256sum -c SHA256SUMS`
- [ ] Off-server copy is stored (NAS, S3, etc.)

## Security

- [ ] `.env` is not in version control (`git status` shows no `.env`)
- [ ] PostgreSQL port 5432 is not exposed to the network
- [ ] Keycloak and API ports are on 127.0.0.1 only
- [ ] No `KEYCLOAK_ADMIN_CLIENT_SECRET` or database passwords appear in logs
- [ ] `UPLOADS_DIR` is owned by uid 1000 with mode 0750
