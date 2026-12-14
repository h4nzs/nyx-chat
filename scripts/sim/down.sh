#!/usr/bin/env bash
# Stop the simulation stack. Default: containers and network; volumes stay.
#   bash scripts/sim/down.sh --volumes   # also drop data and keys (full rebuild)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
COMPOSE=(docker compose -f "$ROOT/docker-compose.yml")
# `${SIM_*}` comes from `.sim/env` (see up.sh) so `down` names the same project and
# services that were started.
if [[ -f "$ROOT/.sim/env" ]]; then
  COMPOSE+=(--env-file "$ROOT/.sim/env")
fi
# The override is loaded too, so the `e2e-publish` network created during E2E is
# removed as well, even when the stack was started without that override.
if [[ -f "$ROOT/deploy/sim/docker-compose.e2e.yml" ]]; then
  COMPOSE+=(-f "$ROOT/deploy/sim/docker-compose.e2e.yml")
fi
"${COMPOSE[@]}" down "$@"
