#!/bin/sh
# Docker makes the data volume root-owned; Patroni runs as postgres and must
# write the cluster. Chown once here, then drop privileges.
set -eu

mkdir -p /var/lib/postgresql/pgdata
chown -R postgres:postgres /var/lib/postgresql
chmod 700 /var/lib/postgresql/pgdata
exec gosu postgres patroni /config/patroni.yml
