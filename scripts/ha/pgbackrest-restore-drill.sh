#!/usr/bin/env bash
# Copyright (c) 2026 Dehan Amada. All rights reserved.
# SPDX-License-Identifier: AGPL-3.0-only
#
# Restore drill from a pgBackRest S3 repository.
#
# Unlike `postgres-pitr-drill.sh` (local WAL archive), this drill:
#   1. starts PostgreSQL plus an S3 gateway (LocalStack, TLS proxy);
#   2. runs `stanza-create`, a full backup, then writes two rows with WAL archiving;
#   3. deletes PGDATA and restores `--type=time` FROM THE REPOSITORY;
#   4. proves the row before the target returns and the row after it is gone.
#
# A throwaway stack (`nyx-pgbackrest-drill`) on port 18010, volumes deleted on exit.
# Never point it at production R2 or S3.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
COMPOSE=(docker compose -p nyx-pgbackrest-drill -f "$ROOT/deploy/ha/docker-compose.pgbackrest.yml")
DEADLINE="${DRILL_DEADLINE_SECONDS:-300}"

log() { printf '• %s\n' "$*"; }
fail() { echo "❌ $*" >&2; exit 1; }

cleanup() {
  local status=$?
  if [[ $status -ne 0 ]]; then
    echo "— last logs (for diagnosis) —" >&2
    "${COMPOSE[@]}" logs --tail=100 >&2 || true
  fi
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  exit $status
}
trap cleanup EXIT

psql_pg() {
  "${COMPOSE[@]}" exec -T pg psql -U postgres -d postgres -v ON_ERROR_STOP=1 -tAc "$1"
}

pgbackrest_pg() {
  "${COMPOSE[@]}" exec -T pg gosu postgres pgbackrest --stanza=nyx "$@"
}

wait_sql() {
  local started now
  started=$(date +%s)
  while true; do
    # During initdb the official entrypoint starts a temporary server and stops it
    # again. Two successes 2 seconds apart prove the final server answers, not that
    # temporary one.
    if psql_pg 'select 1' >/dev/null 2>&1; then
      sleep 2
      if psql_pg 'select 1' >/dev/null 2>&1; then return 0; fi
    fi
    now=$(date +%s)
    (( now - started < DEADLINE )) || return 1
    sleep 2
  done
}

log "starting PostgreSQL + the S3 gateway"
"${COMPOSE[@]}" up -d --build

wait_sql || fail "PostgreSQL not ready after ${DEADLINE}s"
log "creating pgBackRest stanza + full backup"
pgbackrest_pg stanza-create
pgbackrest_pg check
pgbackrest_pg backup --type=full
pgbackrest_pg info >/dev/null

psql_pg "create table if not exists drill_restore (id int primary key, note text);" >/dev/null
psql_pg "insert into drill_restore values (1, 'before-target') on conflict (id) do update set note = excluded.note;" >/dev/null
psql_pg "select pg_switch_wal();" >/dev/null
sleep 3

# The target sits exactly between two commits. PostgreSQL accepts the +00:00 format.
TARGET="$(date -u '+%Y-%m-%d %H:%M:%S+00')"
log "recovery target: $TARGET"

sleep 2
psql_pg "insert into drill_restore values (2, 'after-target') on conflict (id) do nothing;" >/dev/null
psql_pg "select pg_switch_wal();" >/dev/null
pgbackrest_pg check

[[ "$(psql_pg 'select count(*) from drill_restore;' | tr -d '[:space:]')" == "2" ]] \
  || fail "two rows must exist before restore"

log "deleting PGDATA and restoring from the S3 repository"
"${COMPOSE[@]}" stop pg >/dev/null
"${COMPOSE[@]}" run --rm --no-deps -e TARGET="$TARGET" --entrypoint sh pg -c '
  set -e
  rm -rf "$PGDATA"/*
  gosu postgres pgbackrest --stanza=nyx restore \
    --type=time --target="$TARGET" --target-action=promote
'

log "starting the restored PostgreSQL"
"${COMPOSE[@]}" up -d --no-deps pg >/dev/null
wait_sql || fail "restored PostgreSQL is not ready"

started=$(date +%s)
while [[ "$(psql_pg 'select pg_is_in_recovery();' | tr -d '[:space:]')" != "f" ]]; do
  (( $(date +%s) - started < DEADLINE )) || fail "recovery did not finish"
  sleep 2
done

BEFORE="$(psql_pg "select count(*) from drill_restore where id = 1 and note = 'before-target';" | tr -d '[:space:]')"
AFTER="$(psql_pg "select count(*) from drill_restore where id = 2;" | tr -d '[:space:]')"
[[ "$BEFORE" == "1" ]] || fail "a row before the target is missing after restore"
[[ "$AFTER" == "0" ]] || fail "rows after the target came back too (wrong PITR)"

log "✅ repository restore: before-target present, after-target absent"
