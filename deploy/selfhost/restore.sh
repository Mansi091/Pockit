#!/bin/sh
# Pockit self-hosted restore from a backup created by backup.sh.
# Run from deploy/selfhost/ on the host (not inside a container).
#
#   ./restore.sh backups/pockit-backup-20261215-120000
#
# This script:
#   1. Verifies checksums
#   2. Drops and recreates the pockit and keycloak databases
#   3. Restores both from the custom-format dumps
#   4. Restarts Keycloak and the API
#
# WARNING: this REPLACES all data in both databases.
set -eu

if [ $# -lt 1 ]; then
  echo "Usage: $0 <backup-directory>"
  echo "  e.g. $0 backups/pockit-backup-20261215-120000"
  exit 1
fi

BACKUP_DIR="$1"

if [ ! -f "$BACKUP_DIR/pockit.dump" ] || [ ! -f "$BACKUP_DIR/keycloak.dump" ]; then
  echo "ERROR: $BACKUP_DIR does not contain pockit.dump and keycloak.dump"
  exit 1
fi

# If a .tar.gz was given, extract first
if [ -f "${BACKUP_DIR}.tar.gz" ] && [ ! -d "$BACKUP_DIR" ]; then
  echo "Extracting ${BACKUP_DIR}.tar.gz …"
  tar xzf "${BACKUP_DIR}.tar.gz" -C "$(dirname "$BACKUP_DIR")"
fi

echo "Restoring from: $BACKUP_DIR"

# 1. Verify checksums
if [ -f "$BACKUP_DIR/SHA256SUMS" ]; then
  echo "Verifying checksums…"
  (cd "$BACKUP_DIR" && sha256sum -c SHA256SUMS)
else
  echo "WARNING: no SHA256SUMS file; skipping checksum verification"
fi

# 2. Stop API and Keycloak
echo "Stopping api and keycloak…"
docker compose stop api keycloak 2>/dev/null || true

# 3. Restore global objects (roles)
echo "Restoring global objects…"
docker compose exec -T db psql -U postgres -f - < "$BACKUP_DIR/globals.sql" 2>/dev/null || true

# 4. Drop and restore Pockit database
echo "Restoring pockit database…"
docker compose exec -T db psql -U postgres -c "drop database if exists pockit with (force);"
docker compose exec -T db psql -U postgres -c "create database pockit owner pockit_owner;"
docker compose exec -T db pg_restore -U postgres -d pockit --no-owner --role=pockit_owner \
  < "$BACKUP_DIR/pockit.dump"

# 5. Drop and restore Keycloak database
echo "Restoring keycloak database…"
docker compose exec -T db psql -U postgres -c "drop database if exists keycloak with (force);"
docker compose exec -T db psql -U postgres -c "create database keycloak owner keycloak;"
docker compose exec -T db pg_restore -U postgres -d keycloak --no-owner --role=keycloak \
  < "$BACKUP_DIR/keycloak.dump"

# 6. Re-grant connect privileges
docker compose exec -T db psql -U postgres -c "
  revoke connect on database keycloak from public;
  revoke connect on database pockit   from public;
  grant  connect on database pockit   to pockit_owner, pockit_api;
"

# 7. Restart
echo "Starting keycloak and api…"
docker compose up -d keycloak api

echo ""
echo "Restore complete. Verify with:"
echo "  docker compose exec db psql -U postgres -d pockit -c 'select count(*) from auth.users;'"
echo "  curl -f http://127.0.0.1:4000/health"
echo "  curl -f http://127.0.0.1:8080/health/ready"
