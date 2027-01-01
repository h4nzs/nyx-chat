#!/usr/bin/env bash
# NYX full simulation stack (Postgres, Redis, API, WSS relay, WebTransport,
# OHTTP relays + preview egress, dual PIR, KT v2 with auditor, web/nginx, coturn).
#
#   bash scripts/sim/up.sh
#
# The first run builds images (Rust, Go, Node) and takes minutes; later runs reuse
# the build cache. `.sim/` holds secrets generated once and never committed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

SIM_DIR="$ROOT/.sim"
ENV_FILE="$SIM_DIR/env"
PREVIEW_ENV_FILE="$SIM_DIR/preview-egress.env"
mkdir -p "$SIM_DIR" 
chmod 700 "$SIM_DIR"

COMPOSE=(docker compose -f "$ROOT/docker-compose.yml")
# The `${SIM_*}` values in compose MUST come from `.sim/env`, the same file the
# `server` and `relay` services read. Without `--env-file` compose uses its
# "not-for-prod" defaults: sidecar JWT differs from the API JWT (WebTransport
# rejected), empty cert hash (WT falls back to WSS silently), empty PIR manifest keys
# (PIR client dead), and `/admin/rebuild` rejected by a different admin token.
if [[ -f "$ENV_FILE" ]]; then
  COMPOSE+=(--env-file "$ENV_FILE")
fi
# The E2E harness needs loopback Postgres and Redis ports to reset the DB on the host.
if [[ "${SIM_E2E_PORTS:-0}" == "1" ]]; then
  COMPOSE+=(-f "$ROOT/deploy/sim/docker-compose.e2e.yml")
fi
# Split-origin profile (app.localhost:8080 / api.localhost:8081), which mimics a
# deployment that separates the app and the API. Same-origin stays the default so
# scripts/sim/e2e.sh does not change.
if [[ "${SIM_SPLIT_ORIGIN:-0}" == "1" ]]; then
  COMPOSE+=(-f "$ROOT/deploy/sim/docker-compose.split.yml")
  HEALTH_URL="http://localhost:8081/health"
else
  HEALTH_URL="http://localhost:8080/health"
fi

rand_hex() { openssl rand -hex "${1:-32}"; }
rand_url() { openssl rand -base64 48 | tr -d '\n=+/' | cut -c1-48; }

if [[ ! -f "$ENV_FILE" ]]; then
  umask 077
  cat > "$ENV_FILE" <<EOF
# Created by scripts/sim/up.sh. Never commit it.
SIM_DB_PASSWORD=$(rand_hex 16)
SIM_JWT_SECRET=$(rand_hex 32)
SIM_CSRF_SECRET=$(rand_hex 32)
SIM_AT_REST_PEPPER=$(rand_hex 32)
SIM_APP_SECRET=$(rand_url)
SIM_OHTTP_INTERNAL_TOKEN=$(rand_url)
SIM_PIR_ADMIN_TOKEN=$(rand_url)
SIM_TURN_SECRET=$(rand_url)
SIM_TURNSTILE_SITE_KEY=1x00000000000000000000AA
SIM_PIR_RELAYS='{"a":"/api/ohttp/relay-a","b":"/api/ohttp/relay-b"}'
JWT_SECRET=$(rand_hex 32)
CSRF_SECRET=$(rand_hex 32)
NYX_AT_REST_PEPPER=$(rand_hex 32)
BACKUP_KEY_SECRET=$(rand_hex 32)
VAPID_SUBJECT=mailto:sim@localhost
EOF
  chmod 600 "$ENV_FILE"
  echo "🔑 .sim/env created (random secrets, mode 0600)."
fi
if [[ ! -f "$PREVIEW_ENV_FILE" ]]; then
  umask 077
  : > "$PREVIEW_ENV_FILE"
  chmod 600 "$PREVIEW_ENV_FILE"
fi

set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

# Web layer mode. `dev` is the Vite dev server, the only one the E2E suite can use
# because the specs import `/src/...`; `prod` is the `vite build` bundle served by
# nginx, for manual testing like a real user.
WEB_MODE="${SIM_WEB_MODE:-dev}"
case "$WEB_MODE" in
  dev|prod) ;;
  *)
    echo "❌ SIM_WEB_MODE must be 'dev' or 'prod' (given: $WEB_MODE)" >&2
    exit 1
    ;;
esac
export SIM_WEB_MODE="$WEB_MODE"

# Values are always single-quoted: JSON (PIR keys) and hashes are safe, and compose
# env_file strips the quotes. Without quoting, `source .sim/env` fails on `{`.
set_env_in_file() {
  local file="$1" key="$2" value="$3"
  grep -v "^${key}=" "$file" > "$file.tmp" || true
  printf "%s='%s'\n" "$key" "$value" >> "$file.tmp"
  mv "$file.tmp" "$file"
  chmod 600 "$file"
  export "$key=$value"
}

set_env() {
  set_env_in_file "$ENV_FILE" "$1" "$2"
}

# An old `.sim/env` does not get new keys when the template changes. Fill only the
# empty ones and never replace a secret already used by a volume or the DB; a new JWT
# or pepper makes old data unreadable.
ensure_secret() {
  local key="$1" bytes="${2:-32}"
  if [[ -z "${!key:-}" ]]; then
    set_env "$key" "$(rand_hex "$bytes")"
  fi
}

ensure_secret SIM_DB_PASSWORD 16
# Replication role password for `nyx_replicator` on the core-b standby.
ensure_secret SIM_DB_REPLICATION_PASSWORD 24
ensure_secret SIM_JWT_SECRET 32
ensure_secret SIM_CSRF_SECRET 32
ensure_secret SIM_AT_REST_PEPPER 32
ensure_secret SIM_APP_SECRET 48
ensure_secret SIM_OHTTP_INTERNAL_TOKEN 48
ensure_secret SIM_PREVIEW_OHTTP_INTERNAL_TOKEN 48
ensure_secret SIM_PIR_ADMIN_TOKEN 48
ensure_secret SIM_TURN_SECRET 48
ensure_secret JWT_SECRET 32
ensure_secret CSRF_SECRET 32
ensure_secret NYX_AT_REST_PEPPER 32
ensure_secret BACKUP_KEY_SECRET 32
ensure_secret PREVIEW_TOKEN_SECRET 48

# Keep the preview egress secrets out of the API container: that service reads its
# own env file and never receives DATABASE_URL/JWT_SECRET. The token secret is
# shared only to verify anonymous 120 s capability tokens.
_saved_preview_token="${PREVIEW_TOKEN_SECRET:?PREVIEW_TOKEN_SECRET is empty}"
if [[ -f "$PREVIEW_ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  . "$PREVIEW_ENV_FILE"
  set +a
fi
PREVIEW_TOKEN_SECRET="$_saved_preview_token"
set_env_in_file "$PREVIEW_ENV_FILE" PREVIEW_TOKEN_SECRET "$PREVIEW_TOKEN_SECRET"
set_env_in_file "$PREVIEW_ENV_FILE" PREVIEW_OHTTP_INTERNAL_TOKEN "${SIM_PREVIEW_OHTTP_INTERNAL_TOKEN:?SIM_PREVIEW_OHTTP_INTERNAL_TOKEN is empty}"

# The old PIR relay (one relay for two shares) breaks the privacy model. Migrate only
# the old default value; a custom operator value is left alone.
PIR_RELAYS_DEFAULT='{"a":"/api/ohttp/relay-a","b":"/api/ohttp/relay-b"}'
PIR_RELAYS_LEGACY='{"a":"/api/ohttp/relay","b":"/api/ohttp/relay"}'
if [[ -z "${SIM_PIR_RELAYS:-}" || "${SIM_PIR_RELAYS}" == "$PIR_RELAYS_LEGACY" ]]; then
  set_env SIM_PIR_RELAYS "$PIR_RELAYS_DEFAULT"
fi

if [[ -z "${VAPID_SUBJECT:-}" ]]; then
  set_env VAPID_SUBJECT "mailto:sim@localhost"
fi

# The sidecar verifies JWTs signed by the API. Two different random values reject
# every WebTransport connection, so align them here; this also fixes old `.sim/env`
# files that ended up with two values.
if [[ "${JWT_SECRET:-}" != "${SIM_JWT_SECRET:-}" ]]; then
  set_env JWT_SECRET "${SIM_JWT_SECRET:?SIM_JWT_SECRET is empty}"
fi

echo "🏗️  Build image Node (API/relay WSS/OHTTP/tools)..."
"${COMPOSE[@]}" build server relay migrate ohttp-relay ohttp-relay-a ohttp-relay-b ohttp-relay-preview preview-egress

# OHTTP keys (P-256)
if [[ -z "${OHTTP_PRIVATE_KEY:-}" || -z "${OHTTP_PUBLIC_KEY:-}" ]]; then
  echo "🔐 Generating OHTTP gateway key..."
  OHTTP_OUT="$("${COMPOSE[@]}" run --rm --no-deps -T server \
    pnpm exec tsx scripts/ohttp-key.ts)"
  OHTTP_PRIVATE_KEY="$(printf '%s\n' "$OHTTP_OUT" | sed -n 's/^OHTTP_PRIVATE_KEY=//p')"
  OHTTP_PUBLIC_KEY="$(printf '%s\n' "$OHTTP_OUT" | sed -n 's/^OHTTP_PUBLIC_KEY=//p')"
  [[ -n "$OHTTP_PRIVATE_KEY" && -n "$OHTTP_PUBLIC_KEY" ]] || {
    echo "❌ Failed to generate OHTTP key" >&2
    exit 1
  }
  set_env OHTTP_PRIVATE_KEY "$OHTTP_PRIVATE_KEY"
  set_env OHTTP_PUBLIC_KEY "$OHTTP_PUBLIC_KEY"
fi

# Hybrid OHTTP keys (X-Wing). Clients always ask for
# `application/ohttp-keys+xwing`. Without an X-Wing slot the gateway serves the P-256
# collection only, so this stack never tests the suite production uses and the hybrid
# assertion in web/e2e/ohttp.spec.ts cannot pass.
if [[ -z "${OHTTP_XWING_PRIVATE_KEY:-}" || -z "${OHTTP_XWING_PUBLIC_KEY:-}" ]]; then
  echo "🔐 Generating OHTTP X-Wing gateway key..."
  XWING_OUT="$("${COMPOSE[@]}" run --rm --no-deps -T server \
    pnpm exec tsx scripts/ohttp-key.ts --suite=xwing)"
  OHTTP_XWING_PRIVATE_KEY="$(printf '%s\n' "$XWING_OUT" | sed -n 's/^OHTTP_XWING_PRIVATE_KEY=//p')"
  OHTTP_XWING_PUBLIC_KEY="$(printf '%s\n' "$XWING_OUT" | sed -n 's/^OHTTP_XWING_PUBLIC_KEY=//p')"
  [[ -n "$OHTTP_XWING_PRIVATE_KEY" && -n "$OHTTP_XWING_PUBLIC_KEY" ]] || {
    echo "❌ Failed to generate OHTTP key X-Wing" >&2
    exit 1
  }
  set_env OHTTP_XWING_PRIVATE_KEY "$OHTTP_XWING_PRIVATE_KEY"
  set_env OHTTP_XWING_PUBLIC_KEY "$OHTTP_XWING_PUBLIC_KEY"
fi

# Separate preview egress OHTTP keys (P-256 + X-Wing). Never reuse the core
# gateway key pair: the egress host must not open core OHTTP envelopes.
if [[ -z "${PREVIEW_OHTTP_PRIVATE_KEY:-}" || -z "${PREVIEW_OHTTP_PUBLIC_KEY:-}" ]]; then
  echo "🔐 Generating preview egress OHTTP gateway key..."
  PV_OUT="$("${COMPOSE[@]}" run --rm --no-deps -T server \
    pnpm exec tsx scripts/ohttp-key.ts --prefix=PREVIEW_OHTTP)"
  PV_PRIVATE="$(printf '%s\n' "$PV_OUT" | sed -n 's/^PREVIEW_OHTTP_PRIVATE_KEY=//p')"
  PV_PUBLIC="$(printf '%s\n' "$PV_OUT" | sed -n 's/^PREVIEW_OHTTP_PUBLIC_KEY=//p')"
  [[ -n "$PV_PRIVATE" && -n "$PV_PUBLIC" ]] || {
    echo "❌ Failed to generate preview OHTTP key" >&2
    exit 1
  }
  set_env_in_file "$PREVIEW_ENV_FILE" PREVIEW_OHTTP_PRIVATE_KEY "$PV_PRIVATE"
  set_env_in_file "$PREVIEW_ENV_FILE" PREVIEW_OHTTP_PUBLIC_KEY "$PV_PUBLIC"
fi
if [[ -z "${PREVIEW_OHTTP_XWING_PRIVATE_KEY:-}" || -z "${PREVIEW_OHTTP_XWING_PUBLIC_KEY:-}" ]]; then
  echo "🔐 Generating preview egress OHTTP X-Wing gateway key..."
  PVX_OUT="$("${COMPOSE[@]}" run --rm --no-deps -T server \
    pnpm exec tsx scripts/ohttp-key.ts --suite=xwing --prefix=PREVIEW_OHTTP_XWING)"
  PVX_PRIVATE="$(printf '%s\n' "$PVX_OUT" | sed -n 's/^PREVIEW_OHTTP_XWING_PRIVATE_KEY=//p')"
  PVX_PUBLIC="$(printf '%s\n' "$PVX_OUT" | sed -n 's/^PREVIEW_OHTTP_XWING_PUBLIC_KEY=//p')"
  [[ -n "$PVX_PRIVATE" && -n "$PVX_PUBLIC" ]] || {
    echo "❌ Failed to generate preview OHTTP X-Wing key" >&2
    exit 1
  }
  set_env_in_file "$PREVIEW_ENV_FILE" PREVIEW_OHTTP_XWING_PRIVATE_KEY "$PVX_PRIVATE"
  set_env_in_file "$PREVIEW_ENV_FILE" PREVIEW_OHTTP_XWING_PUBLIC_KEY "$PVX_PUBLIC"
fi

# PIR manifest signing keys (ML-DSA-65)
mkdir -p "$SIM_DIR/pir-keys"
# Keys A and B must differ, because the two PIR operators verify manifests with their
# own pinned keys. An old build used one seed for both roles; such a value is detected
# here and regenerated.
pir_keys_shared() {
  [[ -n "${SIM_PIR_MANIFEST_KEYS:-}" ]] || return 1
  SIM_PIR_MANIFEST_KEYS="$SIM_PIR_MANIFEST_KEYS" node -e '
    let parsed;
    try { parsed = JSON.parse(process.env.SIM_PIR_MANIFEST_KEYS); } catch { process.exit(0); }
    process.exit(parsed && parsed.a && parsed.b && parsed.a === parsed.b ? 0 : 1);
  '
}
if [[ -z "${SIM_PIR_MANIFEST_KEYS:-}" || -z "${PIR_SIGNING_KEYS:-}" ]] || pir_keys_shared; then
  echo "🔐 Generating PIR manifest key..."
  # The target mount MUST differ from the `server` service `/keys:ro`; a second mount
  # on the same path makes `:ro` win and keygen fails with EROFS. The printed file
  # path is not used: PIR_SIGNING_KEYS points at the read-only `/keys/...` mount.
  PIR_OUT="$("${COMPOSE[@]}" run --rm --no-deps -T \
    -v "$SIM_DIR/pir-keys:/keygen" -e OUT_DIR=/keygen \
    server pnpm exec tsx scripts/pir-e2e-keys.ts)"
  MANIFEST_JSON="$(PIR_OUT="$PIR_OUT" node -e '
    const parsed = JSON.parse(process.env.PIR_OUT);
    const out = {};
    for (const [id, entry] of Object.entries(parsed)) out[id] = entry.publicKey;
    process.stdout.write(JSON.stringify(out));
  ')"
  SIGNING_JSON='{"a":"/keys/a.key","b":"/keys/b.key"}'
  set_env SIM_PIR_MANIFEST_KEYS "$MANIFEST_JSON"
  set_env PIR_MANIFEST_KEYS "$MANIFEST_JSON"
  set_env PIR_SIGNING_KEYS "$SIGNING_JSON"
fi

# VAPID keys (local push notifications). The push path only exists in a production
# build, but without keys the server warns and the app is unready when a build with a
# service worker is tested. These keys are local only; never use them in production.
if [[ -z "${VAPID_PUBLIC_KEY:-}" || -z "${VAPID_PRIVATE_KEY:-}" ]]; then
  echo "🔐 Generating VAPID key..."
  VAPID_OUT="$("${COMPOSE[@]}" run --rm --no-deps -T server \
    node -e "const w=require('web-push');const k=w.generateVAPIDKeys();console.log('VAPID_PUBLIC_KEY='+k.publicKey);console.log('VAPID_PRIVATE_KEY='+k.privateKey)")"
  VAPID_PUBLIC_KEY="$(printf '%s\n' "$VAPID_OUT" | sed -n 's/^VAPID_PUBLIC_KEY=//p')"
  VAPID_PRIVATE_KEY="$(printf '%s\n' "$VAPID_OUT" | sed -n 's/^VAPID_PRIVATE_KEY=//p')"
  [[ -n "$VAPID_PUBLIC_KEY" && -n "$VAPID_PRIVATE_KEY" ]] || {
    echo "❌ Failed to generate VAPID key" >&2
    exit 1
  }
  set_env VAPID_PUBLIC_KEY "$VAPID_PUBLIC_KEY"
  set_env VAPID_PRIVATE_KEY "$VAPID_PRIVATE_KEY"
fi

# WebTransport certificate (self-signed, created by the sidecar)
echo "🏗️  Build sidecar transport + PIR + KT..."
"${COMPOSE[@]}" build sidecar pir-a pir-b kt-init kt-query kt-auditor kt-auditor-java

# The `ktauditorkey` volume only appears once the auditor stops mounting `ktdata`.
# Run the bootstrap here so an existing stack gets its key copy without a manual
# `--force-recreate`; the command is idempotent and never overwrites a config.
echo "🔑 Preparing auditor key copies (separate volumes for Go + Java auditors)..."
"${COMPOSE[@]}" run --rm --no-deps kt-init

echo "🚀 Starting Postgres, Redis HA, and the sidecar (to create the certificate)..."
"${COMPOSE[@]}" up -d postgres redis redis-b redis-ha sentinel-a sentinel-b sentinel-c sidecar

for _ in $(seq 1 90); do
  if "${COMPOSE[@]}" exec -T sidecar test -s /certs/transport_cert.der >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
CERT_HASH="$("${COMPOSE[@]}" exec -T sidecar sha256sum /certs/transport_cert.der 2>/dev/null | cut -d' ' -f1 || true)"
if [[ ! "$CERT_HASH" =~ ^[0-9a-f]{64}$ ]]; then
  echo "❌ Sidecar certificate could not be read; check 'docker compose logs sidecar'" >&2
  exit 1
fi
set_env SIM_TRANSPORT_CERT_HASH "$CERT_HASH"
echo "🔏 WebTransport cert SHA-256: $CERT_HASH"

# Web build (Vite dev image; VITE_* is read at start)
echo "🏗️  Build web (image Vite dev server)..."
"${COMPOSE[@]}" build web

echo "🚀 Starting the whole stack..."
"${COMPOSE[@]}" up -d --remove-orphans

# The sidecar holds long-lived Redis connections. `compose up` does not always
# recreate dependents when Redis is recreated, and an old connection can point at a
# gone container IP (symptom: WT events vanish, chat and device links never arrive).
# A recreate is cheap and the certificate lives in a volume.
echo "🔁 Refreshing sidecar, preview egress/relay, and edge (nginx config)..."
# nginx files and generated preview keys are mounted/env files, so Compose may not
# see them change. Without a recreate, a new route stays 404 after `up.sh`.
"${COMPOSE[@]}" up -d --no-deps --force-recreate preview-egress ohttp-relay-preview
"${COMPOSE[@]}" up -d --no-deps --force-recreate sidecar edge

# Do not wait for the API alone: other services can be up but not ready, and the user
# then hits PIR/KT/OHTTP 502s. This checks each container healthcheck, or plain
# running state for services without one, and prints the log of a failed service.
wait_service() {
  local svc="$1" timeout="${2:-120}" cid status started
  started=$(date +%s)
  while (( $(date +%s) - started < timeout )); do
    cid="$("${COMPOSE[@]}" ps -q "$svc" 2>/dev/null | head -1)"
    if [[ -n "$cid" ]]; then
      status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || true)"
      case "$status" in
        healthy|running) return 0 ;;
        exited|dead) break ;;
      esac
    fi
    sleep 2
  done
  echo ""
  echo "❌ Service '$svc' is not ready (status: ${status:-none}). Last log:" >&2
  "${COMPOSE[@]}" logs --tail=80 "$svc" >&2 || true
  return 1
}

for svc in postgres postgres-b pgbouncer redis redis-b redis-ha sentinel-a sentinel-b sentinel-c \
  server server-b relay kt-query kt-auditor kt-auditor-java pir-a pir-b \
  ohttp-relay ohttp-relay-a ohttp-relay-b ohttp-relay-preview preview-egress sidecar web edge; do
  echo -n "⏳ $svc"
  if wait_service "$svc" 150; then echo " ✅"; else exit 1; fi
done

if ! curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
  echo "❌ API health did not respond at $HEALTH_URL" >&2
  "${COMPOSE[@]}" logs --tail=60 server migrate >&2 || true
  exit 1
fi

echo ""
echo "✅ Simulation stack is up:"
if [[ "${SIM_SPLIT_ORIGIN:-0}" == "1" ]]; then
  echo "   app        http://app.localhost:8080  (without /api)"
  echo "   API        http://api.localhost:8081/api"
  echo "   mode       SPLIT-ORIGIN (like app.* / api.* in production)"
else
  echo "   app        http://localhost:8080"
  echo "   API        http://localhost:8080/api"
fi
if [[ "$WEB_MODE" == "prod" ]]; then
  echo "   web        production bundle (vite build + static nginx)"
else
  echo "   web        Vite dev (/src modules for E2E; not a production bundle)"
fi
echo "   WebTransport UDP 33333 (pin $CERT_HASH)"
echo "   WSS relay  internal :4001 via nginx /socket.io"
echo "   PIR client $([[ "${SIM_PIR_CLIENT:-1}" == "1" ]] && echo 'ENABLED (index follows within ≤3 minutes)' || echo 'off')"
echo ""
"${COMPOSE[@]}" ps
