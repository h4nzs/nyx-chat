#!/usr/bin/env bash
# Restore a NYX bundle onto this host. Dry-run by default; pass --apply to write.
#
#   bash restore.sh --bundle ~/nyx-backups/nyx-backup-....tar.gz.age
#   bash restore.sh --bundle ... --age-key ~/.config/nyx-backup/age-identity --apply
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
STATE_DIR="${NYX_STATE:-$HOME/nyx-selfhost}"
BUNDLE=""
AGE_KEY="${NYX_AGE_KEY:-$HOME/.config/nyx-backup/age-identity}"
APPLY=0
DB_PUSH=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundle) BUNDLE="${2:-}"; shift 2 ;;
    --age-key) AGE_KEY="${2:-}"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    --db-push) DB_PUSH=1; shift ;;
    *) echo "restore: unknown argument: $1" >&2; exit 2 ;;
  esac
done
[[ -f "$BUNDLE" ]] || { echo "restore: --bundle is required and must exist" >&2; exit 2; }
[[ -f "$AGE_KEY" ]] || { echo "restore: age private key missing: $AGE_KEY" >&2; exit 2; }
command -v age >/dev/null || { echo "restore: age is not installed" >&2; exit 1; }
command -v pg_restore >/dev/null || { echo "restore: pg_restore is not installed" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
age -d -i "$AGE_KEY" "$BUNDLE" > "$TMP/bundle.tar.gz"
tar -C "$TMP" -xzf "$TMP/bundle.tar.gz"
STAGE="$(find "$TMP" -maxdepth 1 -type d -name 'nyx-backup-*' | head -1)"
[[ -n "$STAGE" ]] || { echo "restore: unknown bundle structure" >&2; exit 1; }

# Anchor of the KT v2 log from the bundle: the tree size + root seen at backup
# time. Step 6 uses it to prove the recovered log is the SAME log (a partly
# corrupted LevelDB can recover with a smaller tree and still exit 0). Older bundles
# have no value here: the restore still runs, but the warning must be visible.
META_FILE="$STAGE/meta.txt"
KT_EXPECT_SIZE=""
KT_EXPECT_ROOT=""
if [[ -f "$META_FILE" ]]; then
  KT_EXPECT_SIZE="$(sed -n 's/^ktV2TreeSize=//p' "$META_FILE" | head -1)"
  KT_EXPECT_ROOT="$(sed -n 's/^ktV2Root=//p' "$META_FILE" | head -1)"
fi
if [[ -z "$KT_EXPECT_SIZE" || -z "$KT_EXPECT_ROOT" ]]; then
  echo "WARNING: this bundle does NOT contain the KT v2 log anchor (ktV2TreeSize/ktV2Root)." >&2
  echo "            Restore can still run, but there is no automatic proof that the recovered KT v2 log" >&2
  echo "            equals the backed-up log. Compare it by hand with snapshot/latest.json," >&2
  echo "            or run a new backup with the updated script." >&2
fi

echo "Bundle : $BUNDLE"
echo "Stage  : $STAGE"
echo "Repo   : $REPO_DIR"
echo "State  : $STATE_DIR"
if [[ -n "$KT_EXPECT_SIZE" ]]; then
  echo "KT v2  : treeSize=$KT_EXPECT_SIZE root=$KT_EXPECT_ROOT"
fi
[[ "$APPLY" -eq 1 ]] || { echo "DRY-RUN: nothing changed. Add --apply."; exit 0; }

# shellcheck disable=SC1090
set -a; . "$STAGE/env/server.env"; set +a
[[ -n "${DATABASE_URL:-}" ]] || { echo "restore: DATABASE_URL is not in the bundle" >&2; exit 1; }

echo "== 1/6  Stop services =="
systemctl --user stop nyx.target 2>/dev/null || true

echo "== 2/6  Postgres =="
PG_URL="${DATABASE_URL%%\?*}"
pg_restore --clean --if-exists --no-owner --no-privileges -d "$PG_URL" "$STAGE/db.dump"

echo "== 3/6  Env + certificates =="
install -m 600 "$STAGE/env/server.env" "$REPO_DIR/server/.env"
[[ -f "$STAGE/env/web.env" ]] && install -m 600 "$STAGE/env/web.env" "$REPO_DIR/web/.env"
mkdir -p "$STATE_DIR/ohttp" "$STATE_DIR/pir" "$STATE_DIR/grafana" \
         "$STATE_DIR/attestation" "$STATE_DIR/alertmanager" "$STATE_DIR/postgres-exporter" \
         "$STATE_DIR/sidecar-cert-backup"
for pair in \
  "ohttp-relay.env:$STATE_DIR/ohttp/relay.env" \
  "grafana.env:$STATE_DIR/grafana/grafana.env" \
  "ntfy-relay.env:$STATE_DIR/alertmanager/ntfy-relay.env" \
  "NTFY-TOPIC:$STATE_DIR/alertmanager/NTFY-TOPIC" \
  "postgres-exporter.env:$STATE_DIR/postgres-exporter/postgres-exporter.env" \
  "roots.pem:$STATE_DIR/attestation/roots.pem"; do
  src="${pair%%:*}"; dst="${pair#*:}"
  [[ -f "$STAGE/env/$src" ]] && install -m 600 "$STAGE/env/$src" "$dst"
done
# PIR: one env per role (the nyx-pir@a / nyx-pir@b template).
for role in a b; do
  [[ -f "$STAGE/env/pir-$role.env" ]] && install -m 600 "$STAGE/env/pir-$role.env" "$STATE_DIR/pir/pir-$role.env"
done
if [[ -f "$STAGE/env/sidecar-cert-backup.tgz" ]]; then
  tar -C "$STATE_DIR" -xzf "$STAGE/env/sidecar-cert-backup.tgz"
fi

echo "== 4/6  KT v2 =="
mkdir -p "$STATE_DIR/kt"
if [[ -d "$STATE_DIR/kt/v2" ]]; then
  mv "$STATE_DIR/kt/v2" "$STATE_DIR/kt/v2.pre-restore-$(date +%s)"
fi
tar -C "$STATE_DIR/kt" -xzf "$STAGE/kt/kt-v2.tgz"

echo "== 5/6  Unit + schema + KT v2 (log → auditor) =="
if [[ "$DB_PUSH" -eq 1 ]]; then
  (cd "$REPO_DIR" && pnpm --filter nyx-server exec prisma db push)
fi
bash "$SCRIPT_DIR/install-user.sh"

# Mode 3 (ThirdPartyAuditing) refuses to serve proofs a client can verify until a
# fresh auditor head exists. A bundle made while the auditor was down really does
# not carry an auditor head — see `auditorTreeSize` in that bundle's `latest.json`.
# So after LevelDB is restored, wait for the log to be ready and then run the
# auditor; without it clients see `unavailable`/`unverifiable` even though the data
# is intact.
kt_ready=0
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 http://127.0.0.1:8089/healthz >/dev/null 2>&1; then
    kt_ready=1
    break
  fi
  sleep 1
done
if [[ "$kt_ready" -eq 1 ]]; then
  echo "   KT v2 log ready (:8089)"
else
  echo "   WARNING: KT v2 log (:8089) is not answering yet; the auditor may fail its first round" >&2
fi
systemctl --user restart nyx-kt-auditor-v2 2>/dev/null || true

echo "== 6/6  Verification =="
bash "$SCRIPT_DIR/verify-boot.sh"

# Compare the recovered KT v2 log head with the bundle anchor. A mismatch means the
# archive is not intact or not the one you meant: do not report the restore as a
# success. `-expect-size`/`-expect-root` of `nyx-kt-v2-check` are used when that
# binary exists; if not, the script still compares with curl and warns.
kt_anchor_check() {
  if [[ -z "$KT_EXPECT_SIZE" || -z "$KT_EXPECT_ROOT" ]]; then
    echo "   WARNING: KT v2 anchor is not in the bundle metadata — tree size/root comparison SKIPPED." >&2
    return 0
  fi
  local read_url="${NYX_KT_V2_READ_URL:-http://127.0.0.1:8089}"
  local bin="${NYX_KT_V2_CHECK_BIN:-$(command -v nyx-kt-v2-check 2>/dev/null || true)}"
  if [[ -n "$bin" ]]; then
    if "$bin" head -url "$read_url" \
      -expect-size "$KT_EXPECT_SIZE" -expect-root "$KT_EXPECT_ROOT"; then
      echo "   KT v2 anchor matches (treeSize=$KT_EXPECT_SIZE root=$KT_EXPECT_ROOT)"
      return 0
    fi
    echo "   FAILED: the restored KT v2 log head does NOT match the bundle (want size=$KT_EXPECT_SIZE root=$KT_EXPECT_ROOT)." >&2
    return 1
  fi
  local head_json size root
  head_json="$(curl -fsS --max-time 3 "${read_url%/}/head" 2>/dev/null || true)"
  size="$(printf '%s' "$head_json" | sed -n 's/.*"treeSize"[[:space:]]*:[[:space:]]*\([0-9]\{1,\}\).*/\1/p')"
  root="$(printf '%s' "$head_json" | sed -n 's/.*"root"[[:space:]]*:[[:space:]]*"\([0-9a-fA-F]\{1,\}\)".*/\1/p')"
  if [[ -z "$size" || -z "$root" ]]; then
    echo "   WARNING: /head is unreadable and nyx-kt-v2-check is missing — KT v2 anchor comparison SKIPPED." >&2
    echo "              Run manually: nyx-kt-v2-check head -url $read_url -expect-size $KT_EXPECT_SIZE -expect-root $KT_EXPECT_ROOT" >&2
    return 0
  fi
  if [[ "$size" != "$KT_EXPECT_SIZE" || "${root,,}" != "${KT_EXPECT_ROOT,,}" ]]; then
    echo "   FAILED: recovered KT v2 log head size=$size root=$root, want size=$KT_EXPECT_SIZE root=$KT_EXPECT_ROOT." >&2
    return 1
  fi
  echo "   KT v2 anchor matches (treeSize=$size root=$root)"
  return 0
}

if ! kt_anchor_check; then
  echo "restore: FAILED — the restored KT v2 log does not match the anchor in the bundle." >&2
  echo "         DO NOT expose the service to the public before this is resolved (see docs/39 §39.5d)." >&2
  systemctl --user stop nyx.target 2>/dev/null || true
  exit 1
fi

echo "restore complete"
