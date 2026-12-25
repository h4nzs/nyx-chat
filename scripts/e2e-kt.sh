#!/usr/bin/env bash
# Copyright (c) 2026 Dehan Amada. All rights reserved.
# SPDX-License-Identifier: AGPL-3.0-only
# Run one command against a disposable KT v2 log + auditor for E2E tests.
# Sealed sender trust fails closed when no KT service is configured, so the
# browser E2E jobs need a real local log instead of an unavailable endpoint.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${NYX_E2E_KT_WORK:-/tmp/nyx-e2e-kt}"
READ_PORT="${NYX_E2E_KT_READ_PORT:-18089}"
WRITE_PORT="${NYX_E2E_KT_WRITE_PORT:-18088}"
AUDITOR_PORT="${NYX_E2E_KT_AUDITOR_PORT:-18087}"
BASE="http://127.0.0.1:${READ_PORT}"
AUDITOR_NAME="e2e-auditor"

if [[ $# -eq 0 ]]; then
  echo "usage: scripts/e2e-kt.sh <command> [args...]" >&2
  exit 2
fi

QUERY_PID=""
AUDITOR_PID=""
stop_service() {
  if [[ -n "$1" ]] && kill -0 "$1" 2>/dev/null; then
    kill "$1" 2>/dev/null || true
    wait "$1" 2>/dev/null || true
  fi
}
cleanup() {
  stop_service "$AUDITOR_PID"
  stop_service "$QUERY_PID"
}
trap cleanup EXIT

rm -rf "$WORK"
mkdir -p "$WORK/bin" "$WORK/data" "$WORK/audit"

NYX_KT_V2_BINARY="$WORK/bin/nyx-kt-query-v2" \
NYX_KT_V2_AUDITOR_BINARY="$WORK/bin/nyx-kt-auditor-v2" \
NYX_KT_V2_INIT_BINARY="$WORK/bin/nyx-kt-v2-init" \
NYX_KT_V2_CHECK_BINARY="$WORK/bin/nyx-kt-v2-check" \
  "$ROOT/server/kt-query/build.sh" >"$WORK/build.log" 2>&1 || {
    tail -40 "$WORK/build.log" >&2
    exit 1
  }

QUERY="$WORK/bin/nyx-kt-query-v2"
AUDITOR="$WORK/bin/nyx-kt-auditor-v2"
rand_hex() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
SIGN_SEED="$(rand_hex)"
PREFIX_KEY="$(rand_hex)"
OPENING_KEY="$(rand_hex)"
rand_hex >"$WORK/auditor.key"
chmod 600 "$WORK/auditor.key"
AUDITOR_PUB="$("$AUDITOR" -name "$AUDITOR_NAME" -key-file "$WORK/auditor.key" -print-public-key | sed -n '1p')"

cat >"$WORK/config.yaml" <<YAML
api:
  signing-key: $SIGN_SEED
  prefix-key: $PREFIX_KEY
  opening-key: $OPENING_KEY
  auditors:
    $AUDITOR_NAME: $AUDITOR_PUB
  distinguished: 1h
db:
  file: $WORK/data/tree.db
YAML
chmod 600 "$WORK/config.yaml"

"$QUERY" \
  -config "$WORK/config.yaml" \
  -read-addr "127.0.0.1:${READ_PORT}" \
  -write-addr "127.0.0.1:${WRITE_PORT}" \
  -auditor-addr "127.0.0.1:${AUDITOR_PORT}" \
  -metrics-addr 0 >"$WORK/query.log" 2>&1 &
QUERY_PID=$!

for _ in $(seq 1 80); do
  if curl -fsS --max-time 2 "$BASE/healthz" >/dev/null 2>&1; then break; fi
  if ! kill -0 "$QUERY_PID" 2>/dev/null; then
    tail -30 "$WORK/query.log" >&2
    exit 1
  fi
  sleep 0.5
done
curl -fsS --max-time 2 "$BASE/healthz" >/dev/null

"$AUDITOR" \
  -name "$AUDITOR_NAME" \
  -key-file "$WORK/auditor.key" \
  -state-file "$WORK/audit/state.json" \
  -read-url "$BASE" \
  -auditor-addr "127.0.0.1:${AUDITOR_PORT}" \
  -metrics-addr 0 \
  -interval 1s \
  -signature-interval 1s >"$WORK/auditor.log" 2>&1 &
AUDITOR_PID=$!

for _ in $(seq 1 60); do
  if grep -q 'tree head SENT' "$WORK/auditor.log" 2>/dev/null; then break; fi
  if ! kill -0 "$AUDITOR_PID" 2>/dev/null; then
    tail -30 "$WORK/auditor.log" >&2
    exit 1
  fi
  sleep 0.5
done
if ! grep -q 'tree head SENT' "$WORK/auditor.log" 2>/dev/null; then
  tail -30 "$WORK/auditor.log" >&2
  exit 1
fi

export KT_V2_SERVER_URL="http://127.0.0.1:${WRITE_PORT}"
export KT_QUERY_URL="$BASE"
set +e
"$@"
status=$?
set -e
exit "$status"
