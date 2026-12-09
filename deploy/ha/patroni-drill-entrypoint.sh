#!/bin/sh
# Volume data Docker dibuat root-owned; Patroni berjalan sebagai postgres dan
# harus bisa menulis cluster. Chown sekali di sini, lalu drop privilege.
set -eu

mkdir -p /var/lib/postgresql/pgdata
chown -R postgres:postgres /var/lib/postgresql
chmod 700 /var/lib/postgresql/pgdata
exec gosu postgres patroni /config/patroni.yml
