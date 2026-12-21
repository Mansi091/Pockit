# Pockit Self-Hosted Deployment Guide

This guide deploys Pockit on a company Ubuntu server using PostgreSQL 17,
Keycloak 26.4 and Fastify, with the existing Caddy for HTTPS.

## Prerequisites

- Ubuntu 22.04+ with Docker Engine 24+ and Docker Compose v2
- Existing Caddy installation (system-wide, with auto-HTTPS)
- Three DNS A-records pointing to this server:
  - `pockit.yourcompany.com` (website)
  - `api.pockit.yourcompany.com` (API)
  - `auth.pockit.yourcompany.com` (Keycloak)
- SMTP credentials for email verification (any provider)
- Google Gemini API key for card scanning (server-side only)

## 1. Prepare the host

```bash
# Card photo storage, owned by the container's node user (uid 1000)
sudo mkdir -p /var/lib/pockit/uploads
sudo chown 1000:1000 /var/lib/pockit/uploads
sudo chmod 0750 /var/lib/pockit/uploads

# Static website (populated later by expo export)
sudo mkdir -p /var/www/pockit
```

## 2. Clone and configure

```bash
git clone <repo-url> /opt/pockit
cd /opt/pockit/deploy/selfhost

cp .env.example .env
nano .env
# Fill in ALL passwords (use: openssl rand -base64 32 | tr -d '/+=' | cut -c1-32)
# Fill in domains, SMTP, and Gemini key
```

## 3. Add Caddy routes

Append the contents of `Caddyfile.snippet` to `/etc/caddy/Caddyfile`,
replacing `yourcompany.com` with your actual domains and updating the
office IP ranges in the Keycloak admin restriction.

```bash
sudo systemctl reload caddy
```

## 4. Start the database

```bash
docker compose up -d db
# Wait for healthy:
docker compose ps
```

The init script creates roles (`pockit_owner`, `pockit_api`, `keycloak`)
and databases (`pockit`, `keycloak`) automatically on first start.

## 5. Run migrations

```bash
# Apply all migrations:
docker compose run --rm migrate

# Or stop at a specific migration (for staged rollout):
# MIGRATE_UNTIL=0005 docker compose run --rm migrate
```

## 6. Start Keycloak and the API

```bash
docker compose up -d
```

Keycloak imports the `pockit` realm from `keycloak/realm-pockit.json`
on first start. This creates the `pockit-app` (public PKCE) and
`pockit-admin-api` (service account) clients.

After Keycloak starts:
1. Log in to the admin console at `https://auth.yourcompany.com/admin`
2. Navigate to the `pockit` realm
3. Under Clients → `pockit-admin-api` → Credentials, copy the secret
4. Add it to `.env` as `KEYCLOAK_ADMIN_CLIENT_SECRET`
5. Restart the API: `docker compose restart api`

## 7. Verify

Run through every item in `deploy/selfhost/VERIFY.md`.

## 8. Deploy the website

```bash
cd /opt/pockit
npx expo export --platform web
sudo cp -r dist/* /var/www/pockit/
```

## 9. Set up backups

```bash
cd /opt/pockit/deploy/selfhost
chmod +x backup.sh restore.sh

# Test:
./backup.sh

# Cron (daily at 02:00, copy to NAS):
# 0 2 * * * cd /opt/pockit/deploy/selfhost && ./backup.sh /mnt/nas/pockit-backups
```

## Updating

```bash
cd /opt/pockit
git pull
docker compose build api
docker compose run --rm migrate
docker compose up -d api
```

## Restoring from backup

```bash
cd /opt/pockit/deploy/selfhost
./restore.sh backups/pockit-backup-20261215-120000
```

See `restore.sh` for details. This replaces all data in both databases.

## Environment variables

See `.env.example` for the full list with descriptions. Key variables:

| Variable | Required | Description |
|---|---|---|
| `POSTGRES_SUPERUSER_PASSWORD` | Yes | PostgreSQL superuser |
| `POCKIT_OWNER_PASSWORD` | Yes | Schema owner (migrations) |
| `POCKIT_API_PASSWORD` | Yes | API connection (limited privileges) |
| `KEYCLOAK_DB_PASSWORD` | Yes | Keycloak's database user |
| `KEYCLOAK_ADMIN_PASSWORD` | Yes | Keycloak admin console login |
| `FILES_SIGNING_SECRET` | Yes | Signs photo download URLs |
| `GEMINI_API_KEY` | Yes | Google Gemini for card scanning |
| `SMTP_HOST` / `SMTP_USER` / `SMTP_PASSWORD` | Yes | Email delivery |
| `MIGRATE_UNTIL` | No | Stop migrations at this number |
| `KEYCLOAK_JWKS_URL` | No | Override internal JWKS fetch URL |
