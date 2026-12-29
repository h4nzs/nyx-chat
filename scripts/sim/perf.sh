#!/usr/bin/env bash
# NYX real-user-flow performance run against the FULL simulation stack, with the
# web app served as a PRODUCTION build (vite build + static nginx), not Vite dev.
#
#   bash scripts/sim/perf.sh
#
# Report-only: writes web/perf-report/results.json with every sample plus p50/p95.
# Timing marks stay in the browser; nothing is sent to the server.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

# PIR + OPRF + OHTTP are on so user search exercises the real privacy path.
export SIM_PIR_CLIENT=1
export NYX_E2E_PIR=1
export SIM_E2E_PORTS=1
# Production bundle, NOT the Vite dev server used by scripts/sim/e2e.sh.
export SIM_WEB_MODE=prod
# A perf spec imports no `/src/...` modules; every measurement comes from the
# built bundle's `performance` marks and the real UI.
unset NYX_E2E_SKIP_RESET || true

bash "$ROOT/scripts/sim/up.sh"

for port in 55432 56379; do
  for _ in $(seq 1 30); do
    if (echo > "/dev/tcp/127.0.0.1/$port") >/dev/null 2>&1; then break; fi
    sleep 1
  done
done

set -a
# shellcheck disable=SC1091
. "$ROOT/.sim/env"
set +a

export NODE_ENV=development
export NYX_E2E_DATABASE_URL="postgresql://nyx:${SIM_DB_PASSWORD}@127.0.0.1:55432/nyx"
export DATABASE_URL="$NYX_E2E_DATABASE_URL"
export REDIS_URL="redis://127.0.0.1:56379"
export NYX_STACK_BASE_URL="http://localhost:8080"
REPORT_PATH="${NYX_PERF_REPORT:-$ROOT/web/perf-report/results.json}"
case "$REPORT_PATH" in
  /*) export NYX_PERF_REPORT="$REPORT_PATH" ;;
  *) export NYX_PERF_REPORT="$ROOT/$REPORT_PATH" ;;
esac

(cd "$ROOT/server" && pnpm exec prisma generate)

cd "$ROOT/web"
rm -f "$NYX_PERF_REPORT"
pnpm exec playwright test --config playwright.perf.config.ts --project=chrome "$@"
