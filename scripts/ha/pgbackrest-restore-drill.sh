#!/usr/bin/env bash
# Copyright (c) 2026 [han]. All rights reserved.
# This file is part of NYX, licensed under the AGPL-3.0.
#
# [B2 / docs/44 §44.3.7] Drill restore dari repository pgBackRest S3.
#
# Berbeda dari `postgres-pitr-drill.sh` (arsip WAL lokal), drill ini:
#   1. menyalakan PostgreSQL + gateway S3 (LocalStack, TLS proxy);
#   2. `stanza-create`, full backup, lalu menulis dua baris dengan WAL archive;
#   3. menghapus PGDATA dan restore `--type=time` DARI REPOSITORY;
#   4. membuktikan baris sebelum target kembali, baris sesudah target hilang.
#
# Stack sekali pakai (`nyx-pgbackrest-drill`), port 18010, volume dihapus saat
# keluar. Jangan arahkan ke R2/S3 produksi.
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
    echo "— log terakhir (untuk diagnosis) —" >&2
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
    # Saat initdb, entrypoint resmi menyalakan server sementara lalu
    # mematikannya lagi. Dua sukses berjarak 2 detik memastikan yang menjawab
    # adalah server final, bukan server sementara itu.
    if psql_pg 'select 1' >/dev/null 2>&1; then
      sleep 2
      if psql_pg 'select 1' >/dev/null 2>&1; then return 0; fi
    fi
    now=$(date +%s)
    (( now - started < DEADLINE )) || return 1
    sleep 2
  done
}

log "menyalakan PostgreSQL + S3 gateway"
"${COMPOSE[@]}" up -d --build

wait_sql || fail "PostgreSQL tidak siap setelah ${DEADLINE}s"
log "membuat stanza pgBackRest + full backup"
pgbackrest_pg stanza-create
pgbackrest_pg check
pgbackrest_pg backup --type=full
pgbackrest_pg info >/dev/null

psql_pg "create table if not exists drill_restore (id int primary key, note text);" >/dev/null
psql_pg "insert into drill_restore values (1, 'before-target') on conflict (id) do update set note = excluded.note;" >/dev/null
psql_pg "select pg_switch_wal();" >/dev/null
sleep 3

# Target tepat di antara dua commit. Format +00:00 diterima PostgreSQL.
TARGET="$(date -u '+%Y-%m-%d %H:%M:%S+00')"
log "recovery target: $TARGET"

sleep 2
psql_pg "insert into drill_restore values (2, 'after-target') on conflict (id) do nothing;" >/dev/null
psql_pg "select pg_switch_wal();" >/dev/null
pgbackrest_pg check

[[ "$(psql_pg 'select count(*) from drill_restore;' | tr -d '[:space:]')" == "2" ]] \
  || fail "dua baris harus ada sebelum restore"

log "menghapus PGDATA dan restore dari repository S3"
"${COMPOSE[@]}" stop pg >/dev/null
"${COMPOSE[@]}" run --rm --no-deps -e TARGET="$TARGET" --entrypoint sh pg -c '
  set -e
  rm -rf "$PGDATA"/*
  gosu postgres pgbackrest --stanza=nyx restore \
    --type=time --target="$TARGET" --target-action=promote
'

log "menyalakan PostgreSQL hasil restore"
"${COMPOSE[@]}" up -d --no-deps pg >/dev/null
wait_sql || fail "PostgreSQL hasil restore tidak siap"

started=$(date +%s)
while [[ "$(psql_pg 'select pg_is_in_recovery();' | tr -d '[:space:]')" != "f" ]]; do
  (( $(date +%s) - started < DEADLINE )) || fail "recovery tidak selesai"
  sleep 2
done

BEFORE="$(psql_pg "select count(*) from drill_restore where id = 1 and note = 'before-target';" | tr -d '[:space:]')"
AFTER="$(psql_pg "select count(*) from drill_restore where id = 2;" | tr -d '[:space:]')"
[[ "$BEFORE" == "1" ]] || fail "baris sebelum target hilang setelah restore"
[[ "$AFTER" == "0" ]] || fail "baris sesudah target ikut kembali (PITR salah)"

log "✅ restore repository: before-target ada, after-target tidak ada"
