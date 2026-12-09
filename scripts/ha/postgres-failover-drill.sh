#!/usr/bin/env bash
# Copyright (c) 2026 [han]. All rights reserved.
# This file is part of NYX, licensed under the AGPL-3.0.
#
# [B2 / docs/44 §44.3.9] Drill failover PostgreSQL dengan Patroni SUNGGUHAN.
#
#   1. dua PostgreSQL 18 + Patroni + etcd (docker compose) membentuk cluster;
#   2. tulis baris, pastikan replika menerimanya;
#   3. hentikan leader (bukan `systemctl stop` yang rapi saja — container stop);
#   4. tunggu node lain menjadi primary, tulis baris kedua;
#   5. hidupkan host lama, tunggu ia kembali sebagai replica (pg_rewind);
#   6. pastikan kedua baris ada di primary baru DAN di replica lama.
#
# Drill ini memakai satu etcd supaya ringan; quorum tiga node diuji di
# produksi (`ops/ha/etcd/`). Tidak menyentuh database nyata: project compose
# terpisah (`nyx-ha-drill`) dan volume dihapus saat keluar.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
COMPOSE=(docker compose -p nyx-ha-drill -f "$ROOT/deploy/ha/docker-compose.drill.yml")
DEADLINE="${DRILL_DEADLINE_SECONDS:-240}"

log() { printf '• %s\n' "$*"; }
fail() { echo "❌ $*" >&2; exit 1; }

cleanup() {
  local status=$?
  if [[ $status -ne 0 ]]; then
    echo "— log terakhir (untuk diagnosis) —" >&2
    "${COMPOSE[@]}" logs --tail=80 >&2 || true
  fi
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  exit $status
}
trap cleanup EXIT

psql_svc() {
  local svc="$1" sql="$2"
  "${COMPOSE[@]}" exec -T "$svc" psql -h /tmp -U postgres -d postgres -v ON_ERROR_STOP=1 -tAc "$sql"
}

# Port REST 18008 = patroni-a, 18009 = patroni-b.
port_for() { [[ "$1" == "patroni-a" ]] && echo 18008 || echo 18009; }
svc_for_port() { [[ "$1" == "18008" ]] && echo patroni-a || echo patroni-b; }

find_leader_port() {
  local port
  for port in 18008 18009; do
    if curl -fsS --max-time 2 "http://127.0.0.1:$port/primary" >/dev/null 2>&1; then
      echo "$port"
      return 0
    fi
  done
  return 1
}

wait_leader_except() {
  local forbidden="${1:-}" started now port
  started=$(date +%s)
  while true; do
    port="$(find_leader_port || true)"
    if [[ -n "$port" && "$port" != "$forbidden" ]]; then
      echo "$port"
      return 0
    fi
    now=$(date +%s)
    (( now - started < DEADLINE )) || return 1
    sleep 2
  done
}

wait_role() {
  local port="$1" role="$2" started now
  started=$(date +%s)
  while true; do
    if curl -fsS --max-time 2 "http://127.0.0.1:$port/$role" >/dev/null 2>&1; then
      return 0
    fi
    now=$(date +%s)
    (( now - started < DEADLINE )) || return 1
    sleep 2
  done
}

log "menyalakan dua node Patroni + etcd"
"${COMPOSE[@]}" up -d --build

log "menunggu leader pertama"
FIRST_PORT="$(wait_leader_except '' || true)"
[[ -n "$FIRST_PORT" ]] || fail "tidak ada leader setelah ${DEADLINE}s"
FIRST_SVC="$(svc_for_port "$FIRST_PORT")"
OTHER_SVC="$([[ "$FIRST_SVC" == "patroni-a" ]] && echo patroni-b || echo patroni-a)"
OTHER_PORT="$(port_for "$OTHER_SVC")"
log "leader awal: $FIRST_SVC (REST :$FIRST_PORT)"

wait_role "$OTHER_PORT" replica || fail "node kedua tidak menjadi replica"
log "replica awal: $OTHER_SVC"

psql_svc "$FIRST_SVC" "create table if not exists ha_drill (id int primary key, note text); insert into ha_drill (id, note) values (1, 'before-failover') on conflict (id) do update set note = excluded.note;" >/dev/null
log "baris 1 ditulis di $FIRST_SVC"

started=$(date +%s)
while [[ "$(psql_svc "$OTHER_SVC" "select count(*) from ha_drill where id = 1;" | tr -d '[:space:]')" != "1" ]]; do
  (( $(date +%s) - started < DEADLINE )) || fail "replica tidak menerima baris 1"
  sleep 1
done

log "menghentikan leader $FIRST_SVC (simulasi host mati)"
"${COMPOSE[@]}" stop "$FIRST_SVC" >/dev/null

NEW_PORT="$(wait_leader_except "$FIRST_PORT" || true)"
[[ -n "$NEW_PORT" ]] || fail "tidak ada promosi setelah leader berhenti"
NEW_SVC="$(svc_for_port "$NEW_PORT")"
log "leader baru: $NEW_SVC (REST :$NEW_PORT)"

psql_svc "$NEW_SVC" "insert into ha_drill (id, note) values (2, 'after-failover');" >/dev/null
log "baris 2 ditulis di primary baru"

log "menghidupkan kembali host lama ($FIRST_SVC)"
"${COMPOSE[@]}" start "$FIRST_SVC" >/dev/null
wait_role "$FIRST_PORT" replica || fail "host lama tidak rejoined sebagai replica (pg_rewind?)"

# Tunggu catch-up, lalu cek kedua baris di dua sisi.
started=$(date +%s)
while [[ "$(psql_svc "$FIRST_SVC" "select count(*) from ha_drill;" | tr -d '[:space:]')" != "2" ]]; do
  (( $(date +%s) - started < DEADLINE )) || fail "replica lama tidak mengejar baris 2"
  sleep 1
done

for svc in "$NEW_SVC" "$FIRST_SVC"; do
  count="$(psql_svc "$svc" "select count(*) from ha_drill;" | tr -d '[:space:]')"
  [[ "$count" == "2" ]] || fail "$svc hanya punya $count baris (harus 2)"
done

log "RPO terpenuhi: baris sebelum failover tidak hilang, baris sesudahnya juga ada"
log "host lama rejoined sebagai replica"
echo
echo "🎉 Drill failover lulus (REST $FIRST_PORT → $NEW_PORT, pg_rewind + catch-up)."
