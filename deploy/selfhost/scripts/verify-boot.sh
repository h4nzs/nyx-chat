#!/usr/bin/env bash
# Post-reboot check for nyx-selfhost (user level, no root).
#
# Goal: one command that answers "did EVERY NYX service come back by itself after
# boot?". Run it after a reboot:
#
#   $SELFHOST_DIR/verify-boot.sh
#
# Exits 0 only when every check passes. This script changes nothing (read-only:
# systemctl show/is-active, ss, curl).
set -uo pipefail

# The user unit owner is the caller, not $USER, which is not always set when the
# script runs from a non-interactive context.
TARGET_USER="$(id -un)"

USER_UNITS="nyx-api nyx-sidecar nyx-nginx nyx-kt-query-v2 nyx-kt-auditor-v2 nyx-prometheus nyx-grafana nyx-alertmanager nyx-ntfy-relay nyx-node-exporter nyx-postgres-exporter nyx-redis-exporter nyx-ohttp-relay nyx-pir@a nyx-pir@b"
SYSTEM_UNITS="postgresql valkey cloudflared"
# KT v1 (`nyx-kt-query`, `nyx-kt-auditor`, ports 8081/8082/8085 + exporters
# 9466/9467) is retired; this list holds v2 only. 9465 = sidecar exporter,
# 9468 = KT v2 log, 9469 = v2 auditor; 4100 = OHTTP relay, 9470 = PIR sidecar;
# 8087/8088/8089 = KT v2 auditor/write/read.
TCP_PORTS="3000 4000 4100 9470 9471 8087 8088 8089 9090 9093 9464 9465 9468 9469 3001 9100 9121 9187"
FAILED=0

ok()   { printf '  \033[32mOK\033[0m   %s\n' "$1"; }
bad()  { printf '  \033[31mFAILED\033[0m %s\n' "$1"; FAILED=1; }
hdr()  { printf '\n== %s ==\n' "$1"; }

hdr "1. User manager runs without a login session (linger)"
if [ "$(loginctl show-user "$TARGET_USER" -p Linger --value 2>/dev/null)" = "yes" ]; then
  ok "linger enabled for $TARGET_USER — user units start at boot without a login"
else
  bad "linger NOT active → fix: loginctl enable-linger $TARGET_USER"
fi

hdr "2. System units (prerequisites)"
for u in $SYSTEM_UNITS; do
  if systemctl is-enabled "$u" >/dev/null 2>&1; then
    systemctl is-active "$u" >/dev/null 2>&1 && ok "$u enabled + running" || bad "$u enabled but NOT running"
  else
    bad "$u is not enabled"
  fi
done

hdr "3. Unit user NYX (enabled + active)"
for u in $USER_UNITS; do
  en=$(systemctl --user is-enabled "$u" 2>&1)
  ac=$(systemctl --user is-active "$u" 2>&1)
  if [ "$en" = "enabled" ] && [ "$ac" = "active" ]; then
    ok "$u (enabled, active)"
  else
    bad "$u (enabled=$en, active=$ac)"
  fi
done
if [[ -f "$HOME/.config/nyx-backup/age.pub" ]]; then
  en=$(systemctl --user is-enabled nyx-backup.timer 2>&1)
  ac=$(systemctl --user is-active nyx-backup.timer 2>&1)
  if [ "$en" = "enabled" ] && [ "$ac" = "active" ]; then
    ok "nyx-backup.timer (enabled, active)"
  else
    bad "nyx-backup.timer (enabled=$en, active=$ac)"
  fi
fi

hdr "4. Loopback ports are up"
for p in $TCP_PORTS; do
  if grep -q ":$p " <<<"$(ss -ltn 2>/dev/null)"; then
    ok "tcp/$p is listening"
  else
    bad "tcp/$p NOT listening"
  fi
done
if grep -q ':33333 ' <<<"$(ss -lun 2>/dev/null)"; then
  ok "udp/33333 (WebTransport sidecar) is listening"
else
  bad "udp/33333 NOT listening"
fi

hdr "5. Health endpoint"
check_http() { # $1=name $2=url
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$2" 2>/dev/null)
  [ "$code" = "200" ] && ok "$1 → 200" || bad "$1 → ${code:-no response} ($2)"
}
check_http "nyx-api /health"        "http://127.0.0.1:4000/health"
check_http "nginx :3000 (frontend)" "http://127.0.0.1:3000/"
check_http "ohttp-relay /healthz"   "http://127.0.0.1:4100/healthz"
check_http "pir-sidecar a /health"  "http://127.0.0.1:9470/health"
check_http "pir-sidecar b /health"  "http://127.0.0.1:9471/health"
check_http "prometheus /-/ready"    "http://127.0.0.1:9090/-/ready"
check_http "grafana /api/health"    "http://127.0.0.1:3001/api/health"

hdr "6. Metrics exporters (NYX + host/Postgres/Valkey)"
for m in "9464 nyx-api" "9465 nyx-sidecar" "9468 nyx-kt-query-v2" "9469 nyx-kt-auditor-v2" "9100 node" "9187 postgres" "9121 redis"; do
  port=${m%% *}; name=${m##* }
  n=$(curl -s --max-time 5 "http://127.0.0.1:$port/metrics" 2>/dev/null | grep -c '^# TYPE')
  [ "${n:-0}" -gt 0 ] && ok "$name: $n metric families" || bad "$name: exporter does not respond"
done

hdr "7. Prometheus scrapes all targets"
down=$(curl -s --max-time 5 http://127.0.0.1:9090/api/v1/targets 2>/dev/null \
  | grep -o '"health":"[a-z]*"' | grep -c 'down' || true)
up=$(curl -s --max-time 5 http://127.0.0.1:9090/api/v1/targets 2>/dev/null \
  | grep -o '"health":"up"' | grep -c up || true)
if [ "${down:-1}" -eq 0 ] && [ "${up:-0}" -ge 5 ]; then
  ok "$up target up, 0 down"
else
  bad "target Prometheus: $up up, $down down (curl http://127.0.0.1:9090/api/v1/targets)"
fi

hdr "8. KT v2 log running again (auditor produces a new round)"
rounds=$(curl -s --max-time 5 http://127.0.0.1:9469/metrics 2>/dev/null | awk -F' ' '/^nyx_kt_auditor_rounds_total/{sum+=$2} END{print sum+0}')
if grep -q ':8089 ' <<<"$(ss -ltn 2>/dev/null)"; then tree=yes; else tree=no; fi
[ "$rounds" -gt 0 ] && ok "auditor v2: $rounds rounds since start" || bad "auditor v2 has not completed a round yet"
[ "$tree" = "yes" ] && ok "KT v2 log (read :8089) ready" || bad "KT v2 log (:8089) is not listening"

hdr "9. Trust proxy relay OHTTP (audit N10-03)"
# Selfhost: nginx and the relay share this host and nginx connects to
# 127.0.0.1:4100, so the correct value here is EMPTY (loopback default). A
# container-network CIDR belongs to the Docker profile only. A wrong value makes the
# relay see the nginx address for every client → one shared rate-limit bucket.
# Both an IPv4 and an IPv6 CIDR are invalid here and flagged `bad`, so a wrong
# setting cannot degrade into one silent bucket.
SELFHOST_STATE_DIR="${SELFHOST_DIR:-$HOME/nyx-selfhost}"
RELAY_ENV="$SELFHOST_STATE_DIR/ohttp/relay.env"
if [ ! -f "$RELAY_ENV" ]; then
  ok "relay env not present yet ($RELAY_ENV) — OHTTP is not enabled on this machine"
else
  trust_raw=$(grep -E '^[[:space:]]*OHTTP_TRUSTED_PROXIES=' "$RELAY_ENV" 2>/dev/null \
    | tail -1 | sed 's/^[^=]*=//; s/[[:space:]"'"'"']//g' || true)
  if [ -z "$trust_raw" ]; then
    ok "OHTTP_TRUSTED_PROXIES empty (correct for selfhost: relay hop = loopback)"
  elif grep -vqE '^(127\.0\.0\.1|::1|127\.0\.0\.0/8)$' \
      <<<"$(printf '%s' "$trust_raw" | tr ',' '\n')"; then
    bad "OHTTP_TRUSTED_PROXIES=$trust_raw — selfhost has no container network; leave it empty (see deploy/selfhost/README.md)"
  else
    ok "OHTTP_TRUSTED_PROXIES=$trust_raw (loopback-only)"
  fi
fi

SITE_CONF="$SELFHOST_STATE_DIR/nginx/nyx.conf"
if [ ! -f "$SITE_CONF" ]; then
  bad "site config is missing: $SITE_CONF (run scripts/sync-selfhost.sh --apply)"
else
  # This line is what stops a client from picking its own tag/bucket through a header.
  cf_lines=$(grep -c 'proxy_set_header CF-Connecting-IP \$remote_addr;' "$SITE_CONF" 2>/dev/null || true)
  if [ "${cf_lines:-0}" -ge 4 ]; then
    ok "nginx overwrites CF-Connecting-IP with \$remote_addr ($cf_lines blocks)"
  else
    bad "nginx does not overwrite CF-Connecting-IP yet ($cf_lines/4 blocks) — re-sync the config, the client tag can be forged"
  fi
  if grep -qE '^[[:space:]]*set_real_ip_from 127\.0\.0\.1;' "$SITE_CONF"; then
    ok "real_ip trusts cloudflared loopback (\$remote_addr = real client)"
  else
    bad "set_real_ip_from 127.0.0.1 is missing — behind cloudflared \$remote_addr stays loopback"
  fi
fi

printf '\n%s\n' "------------------------------------------------------------------"
if [ "$FAILED" -eq 0 ]; then
  printf '\033[32mALL PASSED\033[0m — all NYX services are back up after boot.\n'
else
  printf '\033[31mSOME CHECKS FAILED\033[0m — see the lines marked FAILED above, then:\n'
  printf '  systemctl --user status <unit>   # or: journalctl --user -u <unit> -n 50\n'
fi
printf '%s\n' "------------------------------------------------------------------"
exit "$FAILED"
