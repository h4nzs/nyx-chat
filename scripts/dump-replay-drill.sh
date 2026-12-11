#!/usr/bin/env bash
# Copyright (c) 2026 [han]. All rights reserved.
# This file is part of NYX, licensed under the AGPL-3.0.
# For commercial licensing, contact [admin@nyx-app.my.id].
#
# [docs/44 §44.19 K] Dump-replay drill: seed through the real API, take
# `pg_dump`, and fail on any raw identifier or cross-conversation link.
#
# Requirements: local Postgres (migrated), a running API with Redis, and
# `pg_dump` on PATH. Never point it at production: DATABASE_URL is read from
# `server/.env`, and the drill refuses a non-local host.
#
#   bash scripts/dump-replay-drill.sh
#   NYX_DRILL_BASE_URL=http://127.0.0.1:4000 bash scripts/dump-replay-drill.sh
set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v pg_dump >/dev/null 2>&1; then
  echo "FAIL: pg_dump is not on PATH (install the PostgreSQL client)." >&2
  exit 2
fi

base_url="${NYX_DRILL_BASE_URL:-http://127.0.0.1:4000}"
export NYX_DRILL_BASE_URL="$base_url"

echo "== Dump-replay drill =="
echo "API: $base_url"

# The API must be up: the drill writes through its message route.
if ! curl -fsS "$base_url/health/ready" >/dev/null 2>&1; then
  echo "FAIL: $base_url/health/ready is not ready. Start the API and Redis first." >&2
  exit 2
fi

# DATABASE_URL lives in server/.env; read it in a subshell so PORT there does
# not override the caller's shell (same trap as the client-restore drill).
pnpm --filter nyx-server exec tsx scripts/dump-replay-drill.ts
