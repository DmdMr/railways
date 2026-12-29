#!/bin/sh
# Set PGHOST, PGPORT, PGUSER and PGDATABASE or use a PostgreSQL service.
set -eu
umask 077
: "${PGDATABASE:?Set PGDATABASE}"
: "${BACKUP_DIR:?Set BACKUP_DIR outside the repository}"
mkdir -p "$BACKUP_DIR"
temp=$(mktemp "$BACKUP_DIR/.incomplete.XXXXXX")
trap 'rm -f "$temp"' EXIT
pg_dump --exclude-table-data=public.journal_workers --no-password --format=custom --file="$temp"
pg_restore --list "$temp" >/dev/null
dest="$BACKUP_DIR/railways-$(date -u +%Y%m%dT%H%M%SZ)-$$.dump"
mv "$temp" "$dest"
printf "%s\n" "$dest"
