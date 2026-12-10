#!/usr/bin/env bash
# Pockit daily backup: full database dump + card photos. Keeps 14 days.
#
# Install on the server (runs every night at 02:30):
#   chmod +x /opt/pockit/app/deploy/backup.sh
#   sudo crontab -e   →   30 2 * * * /opt/pockit/app/deploy/backup.sh >> /var/log/pockit-backup.log 2>&1
#
# IMPORTANT: also copy /opt/pockit/backups OFF this server (another server,
# NAS or cloud bucket). A backup on the same disk is lost with the disk.
set -euo pipefail

SUPABASE_DIR="${SUPABASE_DIR:-/opt/pockit/supabase}"   # the official Supabase docker folder
BACKUP_DIR="${BACKUP_DIR:-/opt/pockit/backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"
DB_CONTAINER="${DB_CONTAINER:-supabase-db}"
STAMP="$(date +%Y-%m-%d_%H%M)"

mkdir -p "$BACKUP_DIR"

echo "[$(date)] Database dump…"
# -Fc = compressed custom format; restore with pg_restore. Includes the auth
# schema, so user accounts and passwords are in the backup.
docker exec "$DB_CONTAINER" pg_dump -U postgres -d postgres -Fc > "$BACKUP_DIR/pockit-db-$STAMP.dump"

echo "[$(date)] Card photos…"
tar -czf "$BACKUP_DIR/pockit-photos-$STAMP.tar.gz" -C "$SUPABASE_DIR/volumes" storage

echo "[$(date)] Removing backups older than $KEEP_DAYS days…"
find "$BACKUP_DIR" -name 'pockit-*' -type f -mtime +"$KEEP_DAYS" -delete

echo "[$(date)] Done: $(ls -1 "$BACKUP_DIR" | wc -l) files in $BACKUP_DIR"
