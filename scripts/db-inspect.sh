#!/bin/bash
# Read-only psql helper for the local NYX DB; credentials are never echoed.
# Usage: bash scripts/db-inspect.sh "SELECT ..."
DB_URL=$(grep -m1 '^DATABASE_URL' "$(dirname "$0")/../server/.env" | cut -d= -f2- | tr -d '"')
if [ -z "$DB_URL" ]; then
  echo "DATABASE_URL is missing from server/.env" >&2
  exit 1
fi
# Strip ?schema=... because libpq rejects query parameters Prisma accepts.
exec psql "${DB_URL%%\?*}" -v ON_ERROR_STOP=1 "$@"
