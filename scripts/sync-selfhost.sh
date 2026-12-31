#!/usr/bin/env bash
# Copyright (c) 2026 Dehan Amada. All rights reserved.
# SPDX-License-Identifier: AGPL-3.0-only
#
# Copy the ops files that originate from the repo onto the host.
#
# Why it exists: nginx config and systemd units used to live only in
# `~/nyx-selfhost`, so repo changes (CSP, real_ip, OHTTP relay, new units) never
# reached the machine, and host changes never came back. The repo is the source; the
# machine gets a COPY.
#
# Two profiles, because the deployment shape differs, not the config:
#
#   selfhost  config rendered into @NYX_REPO@/@NYX_STATE@, upstream 127.0.0.1
#             ops/systemd/user/*  -> {SELFHOST}/systemd/user/
#             ops/prometheus/*    -> {SELFHOST}/prometheus/conf/
#             (the `nyx-api` job uses a static 127.0.0.1:9464, not pm2 file_sd)
#             ops/grafana dashboards -> {SELFHOST}/grafana/dashboards/
#             (no docker-compose; this machine does not use Docker)
#
#   docker    nginx/nyx.conf      -> as is (server:4000, ohttp-relay:4100)
#             ops/systemd/*.service -> {SELFHOST}/systemd/
#             docker-compose.yml    -> {SELFHOST}/docker-compose.yml
#
# The `selfhost` transforms are explicit below, never wild sed: each line is a
# documented difference from the repo files.
#
# Usage:
#   SELFHOST_DIR=~/nyx-selfhost bash scripts/sync-selfhost.sh            # dry run
#   SELFHOST_DIR=~/nyx-selfhost bash scripts/sync-selfhost.sh --apply    # write
#   SELFHOST_DIR=~/nyx-selfhost bash scripts/sync-selfhost.sh --check    # exit 1 on drift
#   SELFHOST_PROFILE=docker SELFHOST_DIR=/srv/nyx bash scripts/sync-selfhost.sh
#
# Never synced on purpose: .env, keys, KT config, certificates, and the nginx
# master (`nginx/nginx.conf`, whose paths, pid and ports are host specific).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SELFHOST_DIR="${SELFHOST_DIR:-}"
PROFILE="${SELFHOST_PROFILE:-selfhost}"
MODE="dry-run"

for arg in "$@"; do
  case "$arg" in
    --apply) MODE="apply" ;;
    --check) MODE="check" ;;
    -h|--help)
      sed -n '2,40p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "sync-selfhost: unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$SELFHOST_DIR" ]]; then
  echo "sync-selfhost: SELFHOST_DIR is required (e.g. $HOME/nyx-selfhost)" >&2
  exit 2
fi
if [[ ! -d "$SELFHOST_DIR" ]]; then
  echo "sync-selfhost: directory is missing: $SELFHOST_DIR" >&2
  exit 2
fi
case "$PROFILE" in
  selfhost|docker) ;;
  *)
    echo "sync-selfhost: SELFHOST_PROFILE must be 'selfhost' or 'docker'" >&2
    exit 2
    ;;
esac

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

NYX_REPO="${NYX_REPO:-$ROOT_DIR}"
NYX_HOME="${NYX_HOME:-$HOME}"
NYX_STATE="${NYX_STATE:-$SELFHOST_DIR}"

# Every selfhost file uses placeholders, never machine paths. Rendering happens
# here, so the repo stays portable across hosts and users.
render_placeholders() {
  sed \
    -e "s#@NYX_REPO@#${NYX_REPO}#g" \
    -e "s#@NYX_STATE@#${NYX_STATE}#g" \
    -e "s#@NYX_HOME@#${NYX_HOME}#g" \
    "$1"
}

# selfhost transform for the nginx site config.
transform_selfhost_nginx() {
  sed \
    -e 's#root /var/www/nyx-marketing;#root @NYX_REPO@/marketing/dist;#' \
    -e 's#root /var/www/nyx-web;#root @NYX_REPO@/web/dist;#' \
    -e 's#http://server:4000#http://127.0.0.1:4000#g' \
    -e 's#http://ohttp-relay:4100#http://127.0.0.1:4100#g' \
    -e 's#http://ohttp-relay-preview:4110#http://127.0.0.1:4110#g' \
    -e 's#http://preview-egress:4200#http://127.0.0.1:4200#g' \
    "$1"
}

# selfhost transform for prometheus.yml: on the VPS `nyx-api` is scraped through the
# file_sd written by scripts/metrics-targets.mjs, one entry per pm2 instance. A
# selfhost box has a single process on 127.0.0.1:9464, so the file_sd block becomes a
# static target. Without this the `nyx-api` target disappears (promtool warns about a
# missing file_sd) and every API alert loses its data.
transform_selfhost_prometheus() {
  awk '
    /^  # The NYX app \(Express \+ bridge \+ sweeper\)\. Each pm2 worker opens$/ {
      print "  # NYX app (Express + bridge + sweeper). Selfhost: ONE process on"
      print "  # 127.0.0.1:9464 (default METRICS_PORT); the VPS uses file_sd written"
      print "  # by scripts/metrics-targets.mjs — this profile replaces it with a static target."
      next
    }
    /^  # METRICS_PORT \+ NODE_APP_INSTANCE \* 10 \(default 9464, 9474, \.\.\.\)\. The deploy writes$/ { next }
    /^  # scripts\/metrics-targets\.mjs after pm2 start\.$/ { next }
    /^  - job_name: nyx-api$/ { api=1; print; next }
    api && /^    file_sd_configs:$/ {
      print "    static_configs:"
      print "      - targets: [\x27127.0.0.1:9464\x27]"
      skip=1; next
    }
    skip {
      if ($0 ~ /^      /) next
      skip=0
    }
    { print }
  ' "$1"
}

pairs=()   # format: src|dest_rel|transform(0=no, 1=nginx, 2=prometheus)

if [[ "$PROFILE" == "selfhost" ]]; then
  pairs+=("$ROOT_DIR/ops/nginx/nginx.conf.in|nginx/nginx.conf|0")
  pairs+=("$ROOT_DIR/ops/nginx/nyx.conf|nginx/nyx.conf|1")
  pairs+=("$ROOT_DIR/ops/prometheus/prometheus.yml|prometheus/conf/prometheus.yml|2")
  pairs+=("$ROOT_DIR/ops/prometheus/alerts.yml|prometheus/conf/alerts.yml|0")
  pairs+=("$ROOT_DIR/ops/prometheus/tests.yml|prometheus/conf/tests.yml|0")
  pairs+=("$ROOT_DIR/ops/alertmanager/alertmanager.yml|alertmanager/conf/alertmanager.yml|0")
  pairs+=("$ROOT_DIR/ops/grafana/custom.ini.in|grafana/conf/custom.ini|0")
  pairs+=("$ROOT_DIR/ops/grafana/provisioning/datasources/prometheus.yml|grafana/provisioning/datasources/prometheus.yml|0")
  pairs+=("$ROOT_DIR/ops/grafana/provisioning/dashboards/nyx.yml|grafana/provisioning/dashboards/nyx.yml|0")
  pairs+=("$ROOT_DIR/ops/grafana/dashboards/nyx-overview.json|grafana/dashboards/nyx-overview.json|0")
  for unit in "$ROOT_DIR"/ops/systemd/user/*.service "$ROOT_DIR"/ops/systemd/user/*.timer "$ROOT_DIR"/ops/systemd/user/nyx.target; do
    [[ -e "$unit" ]] || continue
    pairs+=("$unit|systemd/user/$(basename "$unit")|0")
  done
else
  pairs+=("$ROOT_DIR/ops/nginx/nyx.conf|nginx/nyx.conf|0")
  pairs+=("$ROOT_DIR/docker-compose.yml|docker-compose.yml|0")
  for unit in "$ROOT_DIR"/ops/systemd/*.service "$ROOT_DIR"/ops/systemd/*.env.example; do
    [[ -e "$unit" ]] || continue
    pairs+=("$unit|systemd/$(basename "$unit")|0")
  done
fi

# Compare the transformed source with the target file. `candidate` is what --apply
# installs; `--check` compares the same version.
prepare_candidate() {
  local src="$1" transform="$2" out="$3"
  case "$transform" in
    1) transform_selfhost_nginx "$src" > "$out" ;;
    2) transform_selfhost_prometheus "$src" > "$out" ;;
    *) cp "$src" "$out" ;;
  esac
  if [[ "$PROFILE" == "selfhost" ]]; then
    render_placeholders "$out" > "$out.rendered"
    mv "$out.rendered" "$out"
  fi
}

drift=0
same=0
missing=0
idx=0

for pair in "${pairs[@]}"; do
  src="${pair%%|*}"
  rest="${pair#*|}"
  dest_rel="${rest%%|*}"
  transform="${rest##*|}"
  dest="$SELFHOST_DIR/$dest_rel"
  idx=$((idx + 1))
  candidate="$TMP_DIR/candidate-$idx"
  prepare_candidate "$src" "$transform" "$candidate"

  if [[ ! -f "$dest" ]]; then
    echo "MISSING  $dest_rel  (not on the machine yet)"
    missing=$((missing + 1))
    drift=$((drift + 1))
    if [[ "$MODE" == "apply" ]]; then
      mkdir -p "$(dirname "$dest")"
      install -m 0644 "$candidate" "$dest"
    fi
    continue
  fi

  if cmp -s "$candidate" "$dest"; then
    same=$((same + 1))
    continue
  fi

  drift=$((drift + 1))
  echo "DRIFT    $dest_rel  (repo ≠ machine)"
  if [[ "$MODE" == "apply" ]]; then
    install -m 0644 "$candidate" "$dest"
    echo "         → copied"
  fi
done

echo "sync-selfhost: profile=$PROFILE, $same same, $drift different ($missing missing), mode=$MODE"

if [[ "$MODE" == "check" && "$drift" -gt 0 ]]; then
  echo "sync-selfhost: drift detected — run --apply after reviewing the diff." >&2
  exit 1
fi

if [[ "$MODE" == "apply" && "$drift" -gt 0 ]]; then
  echo "sync-selfhost: copies updated. Reload the affected units:"
  if [[ "$PROFILE" == "selfhost" ]]; then
    echo "  nginx -t -c $SELFHOST_DIR/nginx/nginx.conf && systemctl --user reload nyx-nginx"
    echo "  systemctl --user daemon-reload   # if units changed"
    echo "  $SELFHOST_DIR/prometheus/bin/promtool check config $SELFHOST_DIR/prometheus/conf/prometheus.yml"
    echo "  systemctl --user reload nyx-prometheus   # if config/rules changed"
  else
    echo "  sudo nginx -t && sudo systemctl reload nginx"
    echo "  sudo systemctl daemon-reload"
  fi
fi
