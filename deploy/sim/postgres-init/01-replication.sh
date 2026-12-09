#!/bin/sh
# Dijalankan sekali oleh image postgres saat volume data masih kosong.
# Role ini hanya dipakai `postgres-b` (standby) di jaringan `data`; produksi
# memakai Patroni + replikasi WireGuard, bukan role sim ini.
set -eu

: "${DB_REPLICATION_PASSWORD:?DB_REPLICATION_PASSWORD wajib}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nyx_replicator') THEN
    CREATE ROLE nyx_replicator WITH REPLICATION LOGIN PASSWORD '${DB_REPLICATION_PASSWORD}';
  END IF;
END
\$\$;
SQL

# Image resmi hanya menulis `host all all all scram-sha-256`; koneksi
# replikasi punya aturan sendiri. Hanya jaringan `data` internal yang bisa
# menjangkau port ini, dan role-nya khusus replikasi.
printf '%s\n' 'host replication nyx_replicator 0.0.0.0/0 scram-sha-256' >> "$PGDATA/pg_hba.conf"
