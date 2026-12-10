#!/usr/bin/env bash
# Copyright (c) 2026 [han]. All rights reserved.
# This file is part of NYX, licensed under the AGPL-3.0.
#
# [B2 / docs/44 §44.3.2 · §44.3.9] Redis failover drill with real Sentinel.
#
#   1. one master, one replica, three Sentinel instances, HAProxy in front;
#   2. write a key through the HAProxy endpoint, wait for replication;
#   3. stop the master container (a host death, not a clean shutdown);
#   4. wait for Sentinel promotion + HAProxy role check, read the old key and
#      write a new one through the same endpoint;
#   5. start the old master again and wait for Sentinel to demote it;
#   6. verify both keys on both nodes.
#
# The app never talks to one Redis instance: `REDIS_URL` points at HAProxy, the
# same way Prisma points at PgBouncer. No real data is touched: separate compose
# project (`nyx-redis-drill`), no volumes, ports pinned to 127.0.0.1.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
COMPOSE=(docker compose -p nyx-redis-drill -f "$ROOT/deploy/ha/docker-compose.redis.yml")
DEADLINE="${DRILL_DEADLINE_SECONDS:-90}"

log() { printf '• %s\n' "$*"; }
fail() { echo "❌ $*" >&2; exit 1; }

cleanup() {
  local status=$?
  if [[ $status -ne 0 ]]; then
    echo "— last logs (for diagnosis) —" >&2
    "${COMPOSE[@]}" logs --tail=60 >&2 || true
  fi
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  exit $status
}
trap cleanup EXIT

# All commands run inside a container that is already on the compose network,
# so the drill does not need `redis-cli` on the host.
cli() {
  local svc="$1"
  shift
  "${COMPOSE[@]}" exec -T "$svc" redis-cli "$@"
}

# The endpoint the application uses.
proxy() {
  local svc="$1"
  shift
  cli "$svc" -h redis-ha -p 6379 "$@"
}

role_of() {
  cli "$1" INFO replication | tr -d '\r' | sed -n 's/^role://p'
}

wait_for() {
  local what="$1" started now
  started=$(date +%s)
  while true; do
    if eval "$2" >/dev/null 2>&1; then return 0; fi
    now=$(date +%s)
    (( now - started < DEADLINE )) || fail "$what (deadline ${DEADLINE}s)"
    sleep 1
  done
}

log "starting master, replica, three Sentinels, and HAProxy"
"${COMPOSE[@]}" up -d

wait_for "HAProxy endpoint did not answer PING" \
  '[[ "$(proxy redis ping 2>/dev/null | tr -d "\r")" == "PONG" ]]'
wait_for "Sentinel quorum is not usable" \
  'cli sentinel-a -p 26379 SENTINEL ckquorum nyx-redis 2>/dev/null | grep -q "OK 3 usable"'
log "endpoint is live and three Sentinels agree"

proxy redis SET before-failover v1 >/dev/null
wait_for "replica did not receive the first key" \
  '[[ "$(cli redis-b GET before-failover 2>/dev/null | tr -d "\r")" == "v1" ]]'
log "first key written through HAProxy and replicated"

log "stopping the master container (simulated host death)"
"${COMPOSE[@]}" stop redis >/dev/null

# `redis-b` is stopped too by nothing, but its role changes only after Sentinel
# promotes it. Wait for the promoted node to answer through HAProxy.
wait_for "no promotion: HAProxy still refuses writes" \
  '[[ "$(proxy redis-b GET before-failover 2>/dev/null | tr -d "\r")" == "v1" ]]'
[[ "$(role_of redis-b)" == "master" ]] || fail "redis-b was not promoted by Sentinel"
log "replica promoted; endpoint serves the old key"

proxy redis-b SET after-failover v2 >/dev/null
[[ "$(proxy redis-b GET after-failover | tr -d '\r')" == "v2" ]] \
  || fail "write after failover did not arrive at the new master"
log "second key written through the same endpoint"

log "starting the old master again"
"${COMPOSE[@]}" start redis >/dev/null
wait_for "old master was not demoted to replica" \
  '[[ "$(role_of redis 2>/dev/null)" == "slave" ]]'
wait_for "old master did not catch up with the new write" \
  '[[ "$(cli redis GET after-failover 2>/dev/null | tr -d "\r")" == "v2" ]]'

for svc in redis redis-b; do
  [[ "$(cli "$svc" GET before-failover | tr -d '\r')" == "v1" ]] \
    || fail "$svc lost before-failover"
  [[ "$(cli "$svc" GET after-failover | tr -d '\r')" == "v2" ]] \
    || fail "$svc lost after-failover"
done

log "RPO met: no committed key lost, and the new write exists on both nodes"
log "old master rejoined as a replica"
echo
echo "🎉 Redis failover drill passed (Sentinel promoted the replica, HAProxy followed)."
