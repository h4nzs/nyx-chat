#!/usr/bin/env bash
# Rebuild the self-host production artifacts, in the right order.
#
#   bash $SELFHOST_DIR/rebuild.sh                 # shared + web + server + marketing
#   bash $SELFHOST_DIR/rebuild.sh --sidecar       # also cargo build --release sidecar
#   bash $SELFHOST_DIR/rebuild.sh --pir           # also cargo build --release PIR sidecar
#   bash $SELFHOST_DIR/rebuild.sh --restart       # also restart the systemd units (no sudo)
#   bash $SELFHOST_DIR/rebuild.sh --sidecar --pir --restart
#
# `--restart` always restarts `nyx-ohttp-relay` too: the relay entrypoint is
# `server/dist/ohttp/relay.js`, so without a restart the relay keeps running the old
# code after the server changes.
#
# Order is MANDATORY: @nyx/shared first — web and server consume
# packages/shared/dist, so building web/server before shared hides the change.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../../.." && pwd)"
DO_SIDECAR=0
DO_PIR=0
DO_RESTART=0
for arg in "$@"; do
  case "$arg" in
    --sidecar) DO_SIDECAR=1 ;;
    --pir) DO_PIR=1 ;;
    --restart) DO_RESTART=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

cd "$REPO"

echo "== 1/6  @nyx/shared =="
pnpm --filter @nyx/shared run build

echo "== 2/6  server (tsc → dist/, including dist/ohttp/relay.js) =="
pnpm --filter nyx-server run build

echo "== 3/6  web (tsc -b && vite build → web/dist) =="
pnpm --filter nyx-web run build

echo "== 4/6  marketing (astro build → marketing/dist) =="
pnpm --filter marketing run build

if [[ $DO_SIDECAR -eq 1 ]]; then
  echo "== 5/6  sidecar WebTransport (cargo build --release) =="
  (cd server/transport-sidecar && cargo build --release)
  echo "   Note: the sidecar certificate can rotate on expiry — new hash"
  echo "   only needs to be copied to web/.env (VITE_TRANSPORT_CERT_HASH) for DEV."
else
  echo "== 5/6  WebTransport sidecar: skipped (add --sidecar if needed) =="
fi

if [[ $DO_PIR -eq 1 ]]; then
  echo "== 6/6  sidecar PIR (cargo build --release --locked) =="
  (cd server/pir-sidecar && cargo build --release --locked)
  echo "   Note: PIR shards are loaded at boot. After a new user registers:"
  echo "     pnpm --filter nyx-server run pir:snapshot"
  echo "     systemctl --user restart nyx-pir@a nyx-pir@b"
else
  echo "== 6/6  PIR sidecar: skipped (add --pir if needed) =="
fi

if [[ $DO_RESTART -eq 1 ]]; then
  echo "== restart units (user level, no sudo needed) =="
  systemctl --user restart nyx-api nyx-nginx nyx-ohttp-relay
  TOCheck="nyx-api nyx-nginx nyx-ohttp-relay"
  if [[ $DO_SIDECAR -eq 1 ]]; then
    systemctl --user restart nyx-sidecar
    TOCheck="$TOCheck nyx-sidecar"
  fi
  if [[ $DO_PIR -eq 1 ]]; then
    systemctl --user restart nyx-pir@a nyx-pir@b
    TOCheck="$TOCheck nyx-pir@a nyx-pir@b"
  fi
  sleep 3
  systemctl --user --no-pager --full --lines=0 status $TOCheck || true
fi

echo
echo "Done. If web/ changed, only nginx needs a reload:"
echo "  systemctl --user reload nyx-nginx          # static, no downtime"
echo "  systemctl --user restart nyx-api nyx-ohttp-relay  # if server/ changed (relay.js changes too)"
echo "  systemctl --user restart nyx-pir@a nyx-pir@b   # only if the PIR binary was rebuilt"
