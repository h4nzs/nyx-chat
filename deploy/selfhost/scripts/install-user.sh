#!/usr/bin/env bash
# Install the USER-level systemd units (no root) and enable linger, so the services
# stay up after logout and reboot.
#
#   bash $SELFHOST_DIR/install-user.sh
#
# Idempotent. This path exists because sudo on this machine needs a password; the
# alternative is `sudo bash install.sh` (system units) — NEVER both, because they
# fight over ports 3000/4000/33333 (KT v2 8087/8088/8089, OHTTP relay 4100, PIR
# sidecar 9470).
#
# The KT log runs v2 ONLY. The v1 units (`nyx-kt-query`, `nyx-kt-auditor`) were
# retired together with the v1 write path in the NYX server: step 2 stops and
# removes any v1 unit still installed, then starts
# `nyx-kt-query-v2`/`nyx-kt-auditor-v2` from `systemd/user/` (before this, v2 units
# were installed by hand, not copied from this directory).
#
# This script does NOT delete v1 files or data: `kt/retired-v1/` (old units + env),
# `kt/etc/`, `kt/db/`, `kt/snapshots/`, `kt/auditor-state/` stay as an archive.
# Delete them yourself once you are sure (README §6b).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
SELFHOST_DIR="${SELFHOST_DIR:-$HOME/nyx-selfhost}"
export SELFHOST_DIR NYX_REPO="$REPO_DIR" NYX_STATE="$SELFHOST_DIR"
DEST="$HOME/.config/systemd/user"
SRC="$SELFHOST_DIR"
# nyx-prometheus + nyx-grafana = the observability stack (loopback :9090/:3001).
# Neither is needed to serve users, so a failure there does not stop the app — but
# without them nothing evaluates the alerts in ops/prometheus/alerts.yml.
# nyx-{node,postgres,redis}-exporter = metric sources for the `node`/`postgres`/
# `redis` jobs in prometheus.yml. Without them those targets are `up == 0` and the
# disk/RAM/eviction alerts never get data.
UNITS=(nyx-api nyx-nginx nyx-kt-query-v2 nyx-kt-auditor-v2 nyx-sidecar nyx-ohttp-relay nyx-prometheus nyx-grafana nyx-alertmanager nyx-ntfy-relay nyx-node-exporter nyx-postgres-exporter nyx-redis-exporter)
# PIR = two instances of the `nyx-pir@.service` template (roles a + b). Both are
# required: one instance cannot do XOR-PIR.
PIR_UNITS=(nyx-pir@a nyx-pir@b)
# Units retired on 2026-10-28. They stay listed so a machine that still runs them
# gets cleaned up in one pass; harmless when absent.
RETIRED_UNITS=(nyx-kt-query nyx-kt-auditor)

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=${XDG_RUNTIME_DIR}/bus}"

echo "== 0/6  Sync config from the repo =="
bash "$REPO_DIR/scripts/sync-selfhost.sh" --apply

echo "== 0/6  Check for a clash with system units =="
if systemctl is-active --quiet "${UNITS[@]}" 2>/dev/null; then
  echo "System unit ${UNITS[*]} is active. Stop it first (needs root):" >&2
  echo "  sudo systemctl disable --now ${UNITS[*]}" >&2
  exit 1
fi
echo "   no active system nyx-* unit"

echo "== 1/5  Stop ad-hoc processes =="
pkill -f "nginx -c ${SELFHOST_DIR}/nginx/nginx.conf" 2>/dev/null || true
pkill -f 'node dist/index.js' 2>/dev/null || true
# The v1 pattern stays: an old binary may still run from a manual start.
pkill -f 'server/kt-query/nyx-kt-query' 2>/dev/null || true
pkill -f 'server/kt-query/nyx-kt-auditor' 2>/dev/null || true
pkill -f 'target/release/transport-sidecar' 2>/dev/null || true
pkill -f 'dist/ohttp/relay.js' 2>/dev/null || true
pkill -f 'pir-sidecar/target/release/pir-service' 2>/dev/null || true
pkill -f "${SELFHOST_DIR}/prometheus/bin/prometheus" 2>/dev/null || true
pkill -f "${SELFHOST_DIR}/grafana/bin/grafana" 2>/dev/null || true
for e in node postgres redis; do pkill -f "${SELFHOST_DIR}/$e-exporter/bin/prometheus-$e-exporter" 2>/dev/null || true; done
for _ in $(seq 1 30); do
  if ! grep -qE ':(3000|4000|4100|9470|9471|8087|8088|8089|9100|9121|9187)\b' \
      <<<"$(ss -tln 2>/dev/null)" &&
    ! grep -q ':33333\b' <<<"$(ss -uln 2>/dev/null)"; then
    break
  fi
  sleep 0.5
done
echo "   leftover sockets: $(ss -tuln 2>/dev/null | grep -cE ':(3000|4000|4100|9470|9471|33333|8087|8088|8089)\b')"

echo "== 2/5  Retire KT v1 units (docs/38) =="
for u in "${RETIRED_UNITS[@]}"; do
  if systemctl --user list-unit-files "$u.service" >/dev/null 2>&1; then
    systemctl --user disable --now "$u" 2>/dev/null || true
    rm -f "$DEST/$u.service"
    echo "   $u: stopped + unit file removed (data under kt/ untouched)"
  fi
done

echo "== 3/5  Install units to ${DEST} =="
mkdir -p "$DEST"
install -m 644 "${SRC}/systemd/user/nyx-api.service" \
               "${SRC}/systemd/user/nyx-nginx.service" \
               "${SRC}/systemd/user/nyx-kt-query-v2.service" \
               "${SRC}/systemd/user/nyx-kt-auditor-v2.service" \
               "${SRC}/systemd/user/nyx-sidecar.service" \
               "${SRC}/systemd/user/nyx-ohttp-relay.service" \
               "${SRC}/systemd/user/nyx-pir@.service" \
               "${SRC}/systemd/user/nyx-prometheus.service" \
               "${SRC}/systemd/user/nyx-grafana.service" \
               "${SRC}/systemd/user/nyx-alertmanager.service" \
               "${SRC}/systemd/user/nyx-ntfy-relay.service" \
               "${SRC}/systemd/user/nyx-node-exporter.service" \
               "${SRC}/systemd/user/nyx-postgres-exporter.service" \
               "${SRC}/systemd/user/nyx-redis-exporter.service" \
               "${SRC}/systemd/user/nyx.target" \
               "${SRC}/systemd/user/nyx-backup.service" \
               "${SRC}/systemd/user/nyx-backup.timer" "$DEST/"
systemctl --user daemon-reload

echo "== 4/5  linger =="
if [[ "$(loginctl show-user "$USER" -p Linger --value)" != "yes" ]]; then
  loginctl enable-linger "$USER"
fi
loginctl show-user "$USER" -p Linger

echo "== 5/5  enable --now ${UNITS[*]} ${PIR_UNITS[*]} =="
systemctl --user enable --now "${UNITS[@]}" "${PIR_UNITS[@]}"
systemctl --user enable nyx.target
if [[ -f "$HOME/.config/nyx-backup/age.pub" ]]; then
  systemctl --user enable --now nyx-backup.timer
else
  echo "   nyx-backup.timer not enabled yet: create ~/.config/nyx-backup/age.pub first"
fi
sleep 4
systemctl --user --no-pager --full --lines=0 status "${UNITS[@]}" "${PIR_UNITS[@]}" || true

echo
echo "Verification:"
echo "  systemctl --user status nyx-api nyx-nginx nyx-kt-query-v2 nyx-kt-auditor-v2 nyx-sidecar"
echo "  journalctl --user -u nyx-api -n 40 --no-pager"
echo "  curl -s http://127.0.0.1:4000/health"
echo "  curl -s http://127.0.0.1:8089/healthz       # log Key Transparency v2"
echo "  curl -s http://127.0.0.1:4100/healthz       # OHTTP relay (needs OHTTP_ENABLED=1)"
echo "  curl -s http://127.0.0.1:9470/health        # sidecar PIR role a"
echo "  curl -s http://127.0.0.1:9471/health        # sidecar PIR role b"
echo "  journalctl --user -u nyx-kt-auditor-v2 -n 20 --no-pager   # 'tree head SENT'"
echo "  curl -s https://api.nyx.example/health"
echo "  curl -s http://127.0.0.1:9090/-/ready                    # Prometheus"
echo "  curl -s 'http://127.0.0.1:9090/api/v1/targets' | grep -o '\"health\":\"[a-z]*\"' | sort | uniq -c"
echo "  curl -s http://127.0.0.1:3001/api/health                  # Grafana (:3001)"
echo
echo "KT note: this unit needs $SELFHOST_DIR/kt/v2/ (config + log keys)"
echo "created once; see README §6b. Without it the service deliberately fails to start."
echo "Auditor note: needs kt/v2/etc/auditor.key + an 'api.auditors' entry in"
echo "kt/v2/etc/config.yaml; without it nyx-kt-auditor-v2 deliberately fails."
echo "Observability note: needs prometheus/conf/prometheus.yml + alerts.yml inside"
echo "nyx-selfhost and grafana/grafana.env (0600, admin password + secret key)."
echo "OHTTP relay note: needs ohttp/relay.env (loopback OHTTP_GATEWAY_TARGET) and"
echo "OHTTP_RELAY_EXTERNAL=1 in server/.env; without OHTTP_ENABLED=1 the relay only answers 502."
echo "  OHTTP_TRUSTED_PROXIES IS EMPTY on selfhost (nginx→relay over loopback);"
echo "  a CIDR value (e.g. 172.16.0.0/12) is only for the Docker profile."
echo "PIR note: needs TWO sidecar instances (template nyx-pir@a/nyx-pir@b) with pir-a/pir.env and"
echo "pir-b/pir.env (different loopback PIR_BIND, PIR_ADMIN_TOKEN same as server/.env,"
echo "PIR_SHARD_DIR each) + shards from the docs/42 WP2 builder. Without shards,"
echo "/manifest and /query answer 404."
echo "Exporter note: needs binaries in node-exporter/bin, postgres-exporter/bin, and"
echo "redis-exporter/bin (extracted Arch prometheus-*-exporter packages, no root),"
echo "plus postgres-exporter/postgres-exporter.env (0600) holding DATA_SOURCE_NAME from"
echo "the app DATABASE_URL with sslmode=disable. Without it the exporter units fail to start."
echo "Configs/rules are copied from the repo, not edited here:"
echo "  install -m 644 ~/nyx-chat/ops/prometheus/{prometheus,alerts}.yml ~/nyx-selfhost/prometheus/conf/"
echo "  install -m 644 ~/nyx-chat/ops/grafana/dashboards/nyx-overview.json ~/nyx-selfhost/grafana/dashboards/"
