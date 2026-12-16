#!/usr/bin/env bash
# Copyright (c) 2026 Dehan Amada. All rights reserved.
# SPDX-License-Identifier: AGPL-3.0-only
#
# PITR drill: base backup and WAL archive restored to a point between two writes.
#
#   1. Postgres 18 with `archive_mode=on` (archive_command copies to a volume);
#   2. create a table and take a base backup;
#   3. write a "before" row, force a WAL switch, record the target time;
#   4. write an "after" row, which must NOT survive the restore;
#   5. restore base plus WAL to `recovery_target_time` and promote;
#   6. prove "before" exists and "after" does not.
#
# It tests the same PITR semantics as pgBackRest in production
# (`ops/ha/pgbackrest.conf`) without needing R2 credentials. The drill runs in
# throwaway containers and deletes its directories on exit.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
mkdir -p "$ROOT/.cache"
TMP="$(mktemp -d "$ROOT/.cache/ha-pitr.XXXXXX")"
C1="nyx-pitr-source-$$"
C2="nyx-pitr-restore-$$"
PG_IMAGE="${PG_IMAGE:-postgres:18-alpine}"

log() { printf '• %s\n' "$*"; }
fail() { echo "❌ $*" >&2; exit 1; }

cleanup() {
  local status=$?
  if (( status != 0 )); then
    docker logs "$C2" >&2 2>/dev/null || true
  fi
  if [[ "${KEEP_DRILL:-0}" == "1" ]]; then
    echo "ℹ️  KEEP_DRILL=1 — container + $TMP dipertahankan" >&2
    exit $status
  fi
  docker rm -f "$C1" "$C2" >/dev/null 2>&1 || true
  # Cluster files belong to UID postgres (70), which the host user often cannot
  # delete. Clean them through a throwaway container.
  docker run --rm -v "$TMP:/cleanup" alpine:3.22 sh -c 'rm -rf /cleanup/*' >/dev/null 2>&1 \
    || rm -rf "$TMP" 2>/dev/null || true
  rmdir "$TMP" 2>/dev/null || true
  exit $status
}
trap cleanup EXIT

psql_port() {
  local port="$1" sql="$2"
  PGPASSWORD=drill psql "postgresql://postgres:drill@127.0.0.1:$port/postgres" \
    -v ON_ERROR_STOP=1 -tAc "$sql"
}

wait_ready() {
  local port="$1" started now
  started=$(date +%s)
  while ! pg_isready -h 127.0.0.1 -p "$port" -U postgres >/dev/null 2>&1; do
    now=$(date +%s)
    (( now - started < 120 )) || fail "Postgres :$port not ready within 120s"
    sleep 1
  done
}

wait_archived() {
  local before="$1" started now after
  started=$(date +%s)
  while true; do
    after=$(find "$TMP/archive" -type f | wc -l)
    (( after > before )) && return 0
    now=$(date +%s)
    (( now - started < 60 )) || fail "WAL not archived within 60s"
    sleep 1
  done
}

mkdir -p "$TMP/archive" "$TMP/base" "$TMP/pgdata" "$TMP/restore"
chmod 777 "$TMP" "$TMP/archive" "$TMP/base" "$TMP/pgdata" "$TMP/restore"

log "starting Postgres with a WAL archive"
docker run -d --name "$C1" \
  -e POSTGRES_PASSWORD=drill -e POSTGRES_USER=postgres \
  -e PGDATA=/var/lib/postgresql/data \
  -v "$TMP/archive:/archive" \
  -v "$TMP/base:/backup" \
  -v "$TMP/pgdata:/var/lib/postgresql/data" \
  -p 127.0.0.1:15432:5432 \
  "$PG_IMAGE" postgres \
    -c wal_level=replica \
    -c archive_mode=on \
    -c "archive_command=cp %p /archive/%f" \
    -c archive_timeout=1 \
    -c max_wal_senders=5 >/dev/null
wait_ready 15432

psql_port 15432 "create table pitr_drill (id int primary key, note text);" >/dev/null
log "base backup"
docker exec "$C1" pg_basebackup -h 127.0.0.1 -U postgres -D /backup -Fp -Xs -P >/dev/null

archived_before=$(find "$TMP/archive" -type f | wc -l)
psql_port 15432 "insert into pitr_drill values (1, 'before-target');" >/dev/null
psql_port 15432 "select pg_switch_wal();" >/dev/null
wait_archived "$archived_before"
# Leave a gap so the target time is clearly after the "before" commit and before
  # "after".
sleep 2
TARGET_TIME="$(date -u +%Y-%m-%dT%H:%M:%S+00:00)"
log "target time: $TARGET_TIME"

sleep 2
psql_port 15432 "insert into pitr_drill values (2, 'after-target');" >/dev/null
psql_port 15432 "select pg_switch_wal();" >/dev/null
sleep 3

log "stopping the source and restoring base + WAL"
docker stop "$C1" >/dev/null
# The base backup files belong to root (pg_basebackup ran through docker exec), so
# copy them through a container; the host user never needs to read them.
docker run --rm -v "$TMP/base:/from:ro" -v "$TMP/restore:/to" alpine:3.22 \
  sh -c 'cp -a /from/. /to/' >/dev/null
touch "$TMP/restore/recovery.signal"

docker run -d --name "$C2" \
  -e POSTGRES_PASSWORD=drill -e POSTGRES_USER=postgres \
  -e PGDATA=/var/lib/postgresql/data \
  -v "$TMP/archive:/archive:ro" \
  -v "$TMP/restore:/var/lib/postgresql/data" \
  -p 127.0.0.1:15433:5432 \
  "$PG_IMAGE" postgres \
    -c "restore_command=cp /archive/%f %p" \
    -c "recovery_target_time=$TARGET_TIME" \
    -c recovery_target_action=promote \
    -c recovery_target_inclusive=on >/dev/null
wait_ready 15433

# Promotion finishes when recovery is false; give it a moment.
started=$(date +%s)
while [[ "$(psql_port 15433 'select pg_is_in_recovery();' | tr -d '[:space:]')" != "f" ]]; do
  (( $(date +%s) - started < 60 )) || fail "restore did not finish/promote"
  sleep 1
done

before="$(psql_port 15433 "select count(*) from pitr_drill where note = 'before-target';" | tr -d '[:space:]')"
after="$(psql_port 15433 "select count(*) from pitr_drill where note = 'after-target';" | tr -d '[:space:]')"
[[ "$before" == "1" ]] || fail "row before target is missing (count=$before)"
[[ "$after" == "0" ]] || fail "row after target was also restored (count=$after)"

echo
echo "🎉 PITR drill passed: 'before-target' present, 'after-target' absent."
