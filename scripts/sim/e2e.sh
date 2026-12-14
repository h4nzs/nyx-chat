#!/usr/bin/env bash
# NYX Playwright E2E against the full simulation stack, not the dev webServer.
#
#   bash scripts/sim/e2e.sh                      # whole suite, chrome project
#   bash scripts/sim/e2e.sh e2e/auth.spec.ts     # one spec
#
# Deliberate differences from the dev suite:
#   - web is a Vite dev server behind nginx (:8080) and the API goes through a proxy
#   - WSS fallback runs in a separate `relay` process (nginx /socket.io -> relay:4001)
#   - WebTransport/QUIC is on (Rust sidecar) with the certificate pinned at build
#   - OHTTP is on (separate relay process), KT v2 and its auditor run
#   - the PIR sidecars AND the PIR client run. The E2E override uses a 5-second dirty
#     cron (production default 3 minutes) so a new account enters the snapshot before
#     a search; the helper waits for that tick instead of disabling PIR.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

# The PIR client is on (see header). Exported BEFORE up.sh so VITE_PIR_* is read
# when the web container is created.
export SIM_PIR_CLIENT=1
export NYX_E2E_PIR=1
export SIM_E2E_PORTS=1
# The E2E suite imports `/src/...`, which the prod bundle does not have.
export SIM_WEB_MODE=dev

# up.sh uses the loopback port override (SIM_E2E_PORTS) so Postgres and Redis are
# already published when the containers are first created.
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

# `reset-test-env.ts` (Playwright globalSetup) imports `PrismaClient` from
# `@prisma/client`, and `pnpm install` does not generate it. On a fresh clone or
# runner the module has no `PrismaClient` export, so global setup fails before any
# test runs. The CI `e2e-stack` job has no separate Prisma step, so this script
# guarantees it, for fresh local clones too.
(cd "$ROOT/server" && pnpm exec prisma generate)

cd "$ROOT/web"
pnpm exec playwright test --config playwright.stack.config.ts --project=chrome "$@"

# The gate only applies to the full suite. When an operator runs one spec to debug,
# `minTotal`/`mustPass` cannot be collected, so the gate would always be red and hide
# the real spec result.
if [[ "$#" -eq 0 ]]; then
  node e2e/verify-required-tests.mjs --project chrome
fi
