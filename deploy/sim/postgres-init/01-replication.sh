#!/bin/sh
# Runs once, from the postgres image, while the data volume is still empty.
# This role is used only by `postgres-b` (standby) on the `data` network;
# production uses Patroni + WireGuard replication, not this sim role.
set -eu

: "${DB_REPLICATION_PASSWORD:?DB_REPLICATION_PASSWORD required}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nyx_replicator') THEN
    CREATE ROLE nyx_replicator WITH REPLICATION LOGIN PASSWORD '${DB_REPLICATION_PASSWORD}';
  END IF;
END
\$\$;
SQL

# The official image writes only `host all all all scram-sha-256`; replication
# connections need their own rule. Only the internal `data` network can reach this
# port, and the role is replication-only.
printf '%s\n' 'host replication nyx_replicator 0.0.0.0/0 scram-sha-256' >> "$PGDATA/pg_hba.conf"
