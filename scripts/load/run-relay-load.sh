#!/usr/bin/env bash
# Copyright (c) 2026 Dehan Amada. All rights reserved.
# SPDX-License-Identifier: AGPL-3.0-only
#
# Run the k6 relay load test in full, but safely:
#
#   1. check the API is up, or exit with a clear message instead of reporting a
#      fast p95 from an endpoint that does not exist;
#   2. provision an idempotent test account, conversation and conversation token;
#   3. run a SMOKE first (5 VU) to prove the token and HMAC proof really travel.
#      Without it, an auth failure looks like light load (401/403 answer fast
#      without touching the DB);
#   4. run the full profile (default 500 VU, about 20 messages/s aggregate in the
#      hold phase).
#
# This load WRITES messages to the local DB and needs Postgres and Redis up. Never
# point it at production. Run it per release or nightly, not per PR.
#
# Usage:
#   BASE_URL=http://127.0.0.1:4000 scripts/load/run-relay-load.sh
#   NYX_MAX_VUS=100 scripts/load/run-relay-load.sh       # small machine
#   NYX_ITER_SLEEP_SECONDS=25 scripts/load/run-relay-load.sh

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BASE_URL="${BASE_URL:-http://127.0.0.1:4000}"

fail() { echo "❌ $*" >&2; exit 1; }
ok() { echo "✅ $*"; }

command -v k6 >/dev/null 2>&1 || fail "k6 is not on PATH (needs k6 v0.5x+ / v2)."

echo "── 1/4 API up? ($BASE_URL/health) ──"
curl -fsS --max-time 5 "$BASE_URL/health" >/dev/null \
  || fail "API does not answer at $BASE_URL — start the server + Postgres + Redis first."
ok "API responds"

echo
echo "── 2/4 prepare test accounts + devices + conversations ──"
# `--exports` prints `export ...` lines, with no runtime PII other than the username hash.
eval "$(cd "$ROOT" && pnpm --filter nyx-server exec tsx scripts/load-test-user.ts --exports 2>/dev/null | grep '^export')"
[[ -n "${NYX_CONVERSATION_ID:-}" && -n "${NYX_CONVERSATION_TOKENS:-}" ]] || fail "account setup failed (incomplete env)."
ok "accounts ready (conversation=$NYX_CONVERSATION_ID)"

common_env=(
  --env "BASE_URL=$BASE_URL"
  --env "NYX_CONVERSATION_ID=$NYX_CONVERSATION_ID"
  --env "NYX_CONVERSATION_TOKEN=$NYX_CONVERSATION_TOKEN"
  --env "NYX_CONVERSATION_TOKENS=$NYX_CONVERSATION_TOKENS"
  --env "NYX_TOKEN_EPOCH=$NYX_TOKEN_EPOCH"
)

echo
echo "── 3/4 SMOKE (5 VU) — prove the token & HMAC proof travel through ──"
k6 run --quiet "${common_env[@]}" --env NYX_SMOKE=1 --env NYX_ITER_SLEEP_SECONDS=1 \
  "$ROOT/scripts/load/relay.k6.js" \
  || fail "SMOKE failed: harness is not healthy yet (do not continue to full load)."
ok "SMOKE lulus (send 201 + fetch 200, 0 error)"

echo
echo "── 4/4 FULL LOAD (NYX_MAX_VUS=${NYX_MAX_VUS:-500}, pause ${NYX_ITER_SLEEP_SECONDS:-25}s) ──"
k6 run --quiet "${common_env[@]}" "$ROOT/scripts/load/relay.k6.js" \
  || fail "load test gate not met (see THRESHOLDS above)."
ok "gate WS-G(3) terpenuhi: send/fetch p95 < 200ms, error rate < 1%"
