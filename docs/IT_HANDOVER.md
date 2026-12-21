# Pockit IT Handover Guide

This document is for the IT team responsible for maintaining the Pockit
self-hosted deployment. It covers day-to-day operations, monitoring,
troubleshooting and disaster recovery.

## Architecture overview

```
Internet → Caddy (HTTPS) → 127.0.0.1:4000 (Fastify API)
                          → 127.0.0.1:8080 (Keycloak)
                          → /var/www/pockit (static website)

Docker Compose (deploy/selfhost/):
  db        PostgreSQL 17   (not published, internal only)
  keycloak  Keycloak 26.4   (127.0.0.1:8080)
  api       Pockit API      (127.0.0.1:4000)
  migrate   one-off, profile "tools"
```

All traffic enters through Caddy. PostgreSQL is never exposed to the network.
Keycloak and the API listen on localhost only.

## Responsibility matrix

| Area | Owner | Notes |
|---|---|---|
| Ubuntu host, Docker, Caddy | IT | OS updates, certificates, firewall |
| PostgreSQL (via Docker) | IT | Backups, monitoring, disk space |
| Keycloak | IT + Dev | IT manages infra; Dev manages realm config |
| Pockit API | Dev | Builds, migrations, app logic |
| Pockit mobile app | Dev | Expo builds, app store releases |
| DNS and domains | IT | A-records for the three subdomains |
| SMTP | IT | Email delivery for Keycloak |
| Gemini API key | Dev | Rotation, billing |

## Daily operations

### Health checks

```bash
cd /opt/pockit/deploy/selfhost

# All containers healthy?
docker compose ps

# API responding?
curl -f http://127.0.0.1:4000/health

# Keycloak ready?
curl -f http://127.0.0.1:8080/health/ready

# Database accepting connections?
docker compose exec db pg_isready -U postgres
```

### Logs

```bash
# Last 100 lines from each service
docker compose logs --tail 100 api
docker compose logs --tail 100 keycloak
docker compose logs --tail 100 db

# Follow logs in real time
docker compose logs -f api keycloak
```

Log files are capped at 10 MB × 5 files per service (json-file driver).

### Backups

Run daily. The `backup.sh` script creates a timestamped archive with:
- `globals.sql` — PostgreSQL roles and global objects
- `pockit.dump` — Pockit database (custom format)
- `keycloak.dump` — Keycloak database (custom format)
- `SHA256SUMS` — integrity checksums

```bash
# Manual backup
./backup.sh

# With off-server copy
./backup.sh /mnt/nas/pockit-backups
```

Archives older than 14 days are cleaned up automatically.
**Always keep at least one copy off-server** (NAS, cloud storage, etc.).

### Disk space

Monitor these locations:

| Path | Contents | Growth |
|---|---|---|
| Docker volume `pg_data` | PostgreSQL data | Slow (database) |
| `/var/lib/pockit/uploads` | Card photos | Moderate (user uploads, 5 MB max each) |
| `/var/www/pockit` | Static website | Only changes on deploy |
| `deploy/selfhost/backups/` | Backup archives | Daily, auto-cleaned after 14 days |
| `/var/lib/docker` | Docker images and layers | On rebuild |

## Troubleshooting

### API won't start

1. Check logs: `docker compose logs api`
2. Common causes:
   - Database not ready: `docker compose restart db`, wait for healthy, then `docker compose restart api`
   - Missing environment variable: compare `.env` against `.env.example`
   - Keycloak not ready: the API depends on a healthy Keycloak; check `docker compose logs keycloak`

### Keycloak won't start

1. Check logs: `docker compose logs keycloak`
2. Common causes:
   - Database connection: verify `KEYCLOAK_DB_PASSWORD` in `.env` matches what was set at init
   - Port conflict: ensure nothing else uses 8080
   - Realm import error: check `keycloak/realm-pockit.json` is valid JSON

### Users can't log in

1. Verify Keycloak is healthy: `curl -f http://127.0.0.1:8080/health/ready`
2. Check the realm exists: `curl http://127.0.0.1:8080/realms/pockit`
3. Verify the `pockit-app` client exists and has correct redirect URIs
4. Check SMTP if email verification is pending

### Photos not loading

1. Check upload directory permissions: `ls -la /var/lib/pockit/uploads/`
2. Should be owned by uid 1000, mode 0750
3. Check `FILES_SIGNING_SECRET` hasn't changed (invalidates recent links)

### Database connection issues

```bash
# Check PostgreSQL is accepting connections
docker compose exec db pg_isready -U postgres

# Check connection count
docker compose exec db psql -U postgres -d pockit -c "select count(*) from pg_stat_activity;"

# API pool is max 10 connections
```

## Disaster recovery

### Full restore from backup

```bash
cd /opt/pockit/deploy/selfhost
./restore.sh backups/pockit-backup-YYYYMMDD-HHMMSS
```

This drops and recreates both databases, restores from dumps, and restarts
Keycloak and the API. See `restore.sh` for the exact steps.

### Rebuilding from scratch

If the server is lost entirely:

1. Provision a new Ubuntu server with Docker and Caddy
2. Restore `/opt/pockit` from git
3. Restore `.env` from your secure configuration backup
4. Restore `/var/lib/pockit/uploads` from your photo backup
5. Run the standard deployment steps (see `DEPLOYMENT.md`)
6. Restore databases: `./restore.sh <backup-dir>`

### Rollback after a bad migration

If a migration causes problems:
1. Restore from the pre-migration backup
2. Set `MIGRATE_UNTIL` in `.env` to the last good migration number
3. Rerun: `docker compose run --rm migrate`

## Security notes

- `.env` contains all secrets — never commit it; back it up securely and separately
- PostgreSQL is not published to any network interface
- The Keycloak admin console is restricted to office IPs via Caddy
- The API never stores Keycloak client secrets in frontend code
- Photo uploads are limited to 5 MB, image types only
- Card scan rate is limited per user per day (`SCAN_DAILY_LIMIT`)
- Brute-force protection is enabled in Keycloak (5 failures → lockout)
