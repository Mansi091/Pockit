#!/bin/sh
# Pockit self-hosted backup: PostgreSQL databases + Keycloak realm export.
# Run from deploy/selfhost/ on the host (not inside a container).
#
#   ./backup.sh                  # → backups/pockit-backup-YYYYMMDD-HHMMSS/
#   ./backup.sh /mnt/offsite     # copy the archive there afterwards
set -eu

TIMESTAMP=$(date +%Y%m%d-%H%M%S)
BACKUP_DIR="backups/pockit-backup-${TIMESTAMP}"
OFFSITE_DIR="${1:-}"

mkdir -p "$BACKUP_DIR"
echo "Backing up to $BACKUP_DIR …"

# 1. PostgreSQL global objects (roles, tablespaces)
docker compose exec -T db pg_dumpall -U postgres --globals-only \
  > "$BACKUP_DIR/globals.sql"
echo "  globals.sql"

# 2. Pockit database (custom format for selective restore)
docker compose exec -T db pg_dump -U postgres -Fc pockit \
  > "$BACKUP_DIR/pockit.dump"
echo "  pockit.dump"

# 3. Keycloak database
docker compose exec -T db pg_dump -U postgres -Fc keycloak \
  > "$BACKUP_DIR/keycloak.dump"
echo "  keycloak.dump"

# 4. Keycloak realm export (JSON, includes client config but not secrets)
docker compose exec keycloak \
  /opt/keycloak/bin/kc.sh export --dir /tmp/kc-export --realm pockit 2>/dev/null || true
docker compose cp keycloak:/tmp/kc-export "$BACKUP_DIR/keycloak-realm/" 2>/dev/null || \
  echo "  (realm export skipped — Keycloak may not be running)"

# 5. Record the compose .env (without values) for reference
grep -E '^[A-Z_]+=' .env | sed 's/=.*/=/' > "$BACKUP_DIR/env-keys.txt" 2>/dev/null || true
echo "  env-keys.txt"

# 6. Fingerprint
sha256sum "$BACKUP_DIR"/*.sql "$BACKUP_DIR"/*.dump 2>/dev/null \
  > "$BACKUP_DIR/SHA256SUMS" || true
echo "  SHA256SUMS"

echo ""
echo "Backup complete: $BACKUP_DIR"
echo "Files:"
ls -lh "$BACKUP_DIR"/

# 7. Compress with 14-day label
ARCHIVE="${BACKUP_DIR}.tar.gz"
tar czf "$ARCHIVE" -C "$(dirname "$BACKUP_DIR")" "$(basename "$BACKUP_DIR")"
echo ""
echo "Archive: $ARCHIVE"

# 8. Off-server copy (if a destination was given)
if [ -n "$OFFSITE_DIR" ]; then
  cp "$ARCHIVE" "$OFFSITE_DIR/"
  echo "Copied to $OFFSITE_DIR/$(basename "$ARCHIVE")"
fi

# 9. Clean up backups older than 14 days
find backups/ -name 'pockit-backup-*.tar.gz' -mtime +14 -delete 2>/dev/null || true
echo ""
echo "Done. Keep this archive and a copy off-server."
