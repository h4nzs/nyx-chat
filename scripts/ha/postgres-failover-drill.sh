#!/usr/bin/env bash
# Copyright (c) 2026 Dehan Amada. All rights reserved.
# SPDX-License-Identifier: AGPL-3.0-only
#
# PostgreSQL failover drill with a REAL Patroni cluster.
#
#   1. two PostgreSQL 18 instances with Patroni and etcd (docker compose) form a cluster;
#   2. write a row and check the replica receives it;
#   3. stop the leader (a container stop, not a clean `systemctl stop`);
#   4. wait for the other node to become primary and write a second row;
#   5. start the old host and wait for it to return as a replica (pg_rewind);
#   6. check both rows on the new primary AND on the old replica.
#
# One etcd keeps it light; the three-node quorum is tested in production
# (`ops/ha/etcd/`). It touches no real database: separate compose project
# (`nyx-ha-drill`) and volumes deleted on exit.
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
    echo "— last logs (for diagnosis) —" >&2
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

# REST ports: 18008 for patroni-a, 18009 for patroni-b.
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

log "starting two Patroni nodes + etcd"
"${COMPOSE[@]}" up -d --build

log "waiting for the first leader"
FIRST_PORT="$(wait_leader_except '' || true)"
[[ -n "$FIRST_PORT" ]] || fail "no leader after ${DEADLINE}s"
FIRST_SVC="$(svc_for_port "$FIRST_PORT")"
OTHER_SVC="$([[ "$FIRST_SVC" == "patroni-a" ]] && echo patroni-b || echo patroni-a)"
OTHER_PORT="$(port_for "$OTHER_SVC")"
log "initial leader: $FIRST_SVC (REST :$FIRST_PORT)"

wait_role "$OTHER_PORT" replica || fail "the second node did not become a replica"
log "initial replica: $OTHER_SVC"

psql_svc "$FIRST_SVC" "create table if not exists ha_drill (id int primary key, note text); insert into ha_drill (id, note) values (1, 'before-failover') on conflict (id) do update set note = excluded.note;" >/dev/null
log "row 1 written on $FIRST_SVC"

started=$(date +%s)
while [[ "$(psql_svc "$OTHER_SVC" "select count(*) from ha_drill where id = 1;" | tr -d '[:space:]')" != "1" ]]; do
  (( $(date +%s) - started < DEADLINE )) || fail "replica did not receive row 1"
  sleep 1
done

# Synchronous_mode only allows promoting the synchronous standby; give Patroni a
# loop tick to select the replica as sync before stopping the leader.
log "waiting for the synchronous standby"
started=$(date +%s)
while [[ "$(psql_svc "$FIRST_SVC" "select count(*) from pg_stat_replication where state = 'streaming' and sync_state = 'sync';" | tr -d '[:space:]')" != "1" ]]; do
  (( $(date +%s) - started < DEADLINE )) || fail "the replica did not become synchronous standby"
  sleep 1
done

# Promotion also requires the DCS /sync key to name the replica; pg_stat_replication alone races Patroni's next loop tick.
wait_role "$OTHER_PORT" sync || fail "the replica did not become the DCS sync standby"

log "stopping leader $FIRST_SVC (simulated host failure)"
"${COMPOSE[@]}" stop "$FIRST_SVC" >/dev/null

NEW_PORT="$(wait_leader_except "$FIRST_PORT" || true)"
[[ -n "$NEW_PORT" ]] || fail "no promotion after the leader stopped"
NEW_SVC="$(svc_for_port "$NEW_PORT")"
log "new leader: $NEW_SVC (REST :$NEW_PORT)"

psql_svc "$NEW_SVC" "insert into ha_drill (id, note) values (2, 'after-failover');" >/dev/null
log "row 2 written on the new primary"

log "bringing the old host back up ($FIRST_SVC)"
"${COMPOSE[@]}" start "$FIRST_SVC" >/dev/null
wait_role "$FIRST_PORT" replica || fail "old host did not rejoin as a replica (pg_rewind?)"

# Wait for catch-up, then check both rows on both sides.
started=$(date +%s)
while [[ "$(psql_svc "$FIRST_SVC" "select count(*) from ha_drill;" | tr -d '[:space:]')" != "2" ]]; do
  (( $(date +%s) - started < DEADLINE )) || fail "old replica did not catch up to row 2"
  sleep 1
done

for svc in "$NEW_SVC" "$FIRST_SVC"; do
  count="$(psql_svc "$svc" "select count(*) from ha_drill;" | tr -d '[:space:]')"
  [[ "$count" == "2" ]] || fail "$svc has only $count rows (must be 2)"
done

log "RPO met: rows before the failover are not lost, and the rows after it exist too"
log "old host rejoined as a replica"
echo
echo "🎉 Failover drill passed (REST $FIRST_PORT → $NEW_PORT, pg_rewind + catch-up)."
