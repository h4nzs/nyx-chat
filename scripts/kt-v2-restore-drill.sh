#!/usr/bin/env bash
# Copyright (c) 2026 Dehan Amada. All rights reserved.
# SPDX-License-Identifier: AGPL-3.0-only
#
# KT v2 LOG RECOVERY DRILL.
#
# The v1 drill was deleted with the v1 log. This is its v2 replacement (ML-DSA-65),
# and it covers the chain that no automated test has covered since 2026-10-28:
#   write (production path) -> verified snapshot -> disaster -> restore from archive
#   -> proof accepted by the same verifier the client uses -> growth without a fork
#
# Eleven steps, all with real code: the production writer and the
# `nyx-kt-v2-check` verifier, which uses `transparency.VerifySearch` (an
# INDEPENDENT Go implementation, not a copy of the client verifier).
#
# The client WASM verifier is NOT run by this drill: the two implementations (Go and
# Rust->WASM) are tested apart, so byte-for-byte agreement between them is unproven
# here.
#
# The drill never touches a production service, port or file: its own workspace in
# /tmp, its own ports (18087-18089, 19468-19469), random keys per run, and output
# binaries redirected to `$WORK/bin`.
#
# Usage:
#   bash scripts/kt-v2-restore-drill.sh
#   NYX_KT_DRILL_DIR=/tmp/other NYX_KT_DRILL_ENTRIES=8 bash scripts/kt-v2-restore-drill.sh
#   bash scripts/kt-v2-restore-drill.sh --bundle ~/nyx-backups/....tar.gz.age \
#     --age-key ~/.config/nyx-backup/age-identity   # operator only
#
# Needs go, jq, tar, curl and node (server node_modules installed). `--bundle` also
# needs `age`.

set -euo pipefail

# `NYX_REPO_ROOT` matters when the script is tested from a copy, for example a
# negative-control drill that runs a damaged copy against the real repo.
ROOT="${NYX_REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
WORK="${NYX_KT_DRILL_DIR:-/tmp/nyx-kt-v2-restore-drill}"
ENTRIES="${NYX_KT_DRILL_ENTRIES:-5}"
READ_PORT="${NYX_KT_DRILL_READ_PORT:-18089}"
WRITE_PORT="${NYX_KT_DRILL_WRITE_PORT:-18088}"
AUDITOR_PORT="${NYX_KT_DRILL_AUDITOR_PORT:-18087}"
METRICS_PORT="${NYX_KT_DRILL_METRICS_PORT:-19468}"
# The auditor runs `-once` (deterministic), not as a daemon, so no auditor exporter
# starts here and port 19469 is unused. To inspect the exporter, run the daemon by
# hand with `-interval 1m -metrics-addr 127.0.0.1:19469`.
BASE="http://127.0.0.1:${READ_PORT}"
# `${DistinguishedSearchKey}` in base64url: the only search key usable without
# knowing a user hash (the `--bundle` mode).
DISTINGUISHED_KEY_B64="ZGlzdGluZ3Vpc2hlZA"
AUDITOR_NAME="drill-auditor"

BUNDLE=""
AGE_KEY="${NYX_AGE_IDENTITY:-${NYX_AGE_KEY:-}}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundle) BUNDLE="${2:-}"; shift 2 ;;
    --age-key) AGE_KEY="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,40p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

# 11 steps. The initial status is NOT RUN on purpose: never a false pass.
STEP_LABELS=(
  "write through the production writer path"
  "verified snapshot (latest.json = live tree)"
  "pre-disaster proof passes verifier + auditor head"
  "disaster: processes stopped, live DB deleted"
  "recover ONLY from the archive; identical head"
  "recovered instance serves proofs that pass the verifier"
  "grows without a fork (pre-disaster anchor)"
  "v2 auditor completes one round on the recovered instance"
  "negative controls (fake root, fake value, wrong key, corrupted archive)"
  "rollback scenario: client + auditor behavior recorded"
  "post-recovery metrics without identity labels"
)
declare -a STEP_STATUS
for i in $(seq 0 10); do STEP_STATUS[$i]="⏭️ NOT RUN"; done
CURRENT=-1

summary() {
  local failed=0
  echo
  echo "── drill summary ──"
  for i in $(seq 0 10); do
    local status="${STEP_STATUS[$i]}"
    printf '%-24s %2d. %s\n' "$status" "$((i + 1))" "${STEP_LABELS[$i]}"
    case "$status" in
      ✅) ;;
      ➖*) ;;
      *) failed=1 ;;
    esac
  done
  if [[ "$failed" -eq 1 ]]; then
    echo
    echo "❌ DRILL FAILED — a step failed or did not run."
    return 1
  fi
}
trap 'summary || exit 1' EXIT

fail() {
  STEP_STATUS[$CURRENT]="❌"
  echo "❌ DRILL FAILED (step $((CURRENT + 1))): $*" >&2
  exit 1
}
step() {
  # Close the previous step as passed, then open the next one.
  if [[ "$CURRENT" -ge 0 ]]; then STEP_STATUS[$CURRENT]="✅"; fi
  CURRENT="$1"
  echo
  echo "── $((CURRENT + 1))/11  ${STEP_LABELS[$CURRENT]} ──"
}
ok() { echo "   ✅ $*"; }
# `pass` closes the LAST step, which no following `step` closes.
pass() { STEP_STATUS[$CURRENT]="✅"; }

# Prerequisites
for tool in go jq tar curl od dd; do
  command -v "$tool" >/dev/null 2>&1 || { echo "❌ '$tool' is not on PATH" >&2; exit 1; }
done
[[ -x "$ROOT/server/node_modules/.bin/tsx" ]] || {
  echo "❌ server/node_modules/.bin/tsx is missing — run pnpm install" >&2
  exit 1
}
if [[ -n "$BUNDLE" ]]; then
  command -v age >/dev/null 2>&1 || { echo "❌ --bundle mode needs 'age'" >&2; exit 1; }
  [[ -n "$AGE_KEY" && -f "$AGE_KEY" ]] || { echo "❌ --bundle mode needs --age-key/NYX_AGE_IDENTITY" >&2; exit 1; }
  [[ -f "$BUNDLE" ]] || { echo "❌ bundle is missing: $BUNDLE" >&2; exit 1; }
fi
# Never overwrite a live service binary.
case "$WORK" in
  "$HOME/nyx-selfhost"*|/etc/*|/var/lib/*)
    echo "❌ NYX_KT_DRILL_DIR=$WORK points at the production location — pick another path." >&2
    exit 1 ;;
esac

QUERY_PID=""
AUDITOR_PID=""
cleanup() {
  # Kill only PIDs owned by this script, never `pkill -f`: that pattern can match the
  # caller shell line itself.
  for pid in "$QUERY_PID" "$AUDITOR_PID"; do
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
}
stop_query() {
  if [[ -n "$QUERY_PID" ]] && kill -0 "$QUERY_PID" 2>/dev/null; then
    kill "$QUERY_PID" 2>/dev/null || true
    wait "$QUERY_PID" 2>/dev/null || true
  fi
  QUERY_PID=""
}
stop_auditor() {
  if [[ -n "$AUDITOR_PID" ]] && kill -0 "$AUDITOR_PID" 2>/dev/null; then
    kill "$AUDITOR_PID" 2>/dev/null || true
    wait "$AUDITOR_PID" 2>/dev/null || true
  fi
  AUDITOR_PID=""
}

rand_hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# Workspace, binaries and keys
rm -rf "$WORK"
mkdir -p "$WORK/bin" "$WORK/live" "$WORK/snap" "$WORK/audit"
echo "workspace : $WORK"

SIGN_SEED="$(rand_hex 32)"
PREFIX_KEY="$(rand_hex 32)"
OPENING_KEY="$(rand_hex 32)"
rand_hex 32 > "$WORK/auditor.key"
chmod 600 "$WORK/auditor.key"

echo "── building binaries into \$WORK/bin (live service binaries untouched) ──"
NYX_KT_V2_BINARY="$WORK/bin/nyx-kt-query-v2" \
NYX_KT_V2_AUDITOR_BINARY="$WORK/bin/nyx-kt-auditor-v2" \
NYX_KT_V2_INIT_BINARY="$WORK/bin/nyx-kt-v2-init" \
NYX_KT_V2_CHECK_BINARY="$WORK/bin/nyx-kt-v2-check" \
  "$ROOT/server/kt-query/build.sh" >"$WORK/build.log" 2>&1 || {
    tail -30 "$WORK/build.log" >&2
    echo "❌ build failed" >&2
    exit 1
  }
QUERY="$WORK/bin/nyx-kt-query-v2"
AUDITOR="$WORK/bin/nyx-kt-auditor-v2"
CHECK="$WORK/bin/nyx-kt-v2-check"

AUDITOR_PUB="$("$AUDITOR" -name "$AUDITOR_NAME" -key-file "$WORK/auditor.key" -print-public-key | head -1)"
[[ ${#AUDITOR_PUB} -eq 3904 ]] || { echo "❌ auditor public key is not 1952 bytes of hex (${#AUDITOR_PUB})" >&2; exit 1; }

write_config() {
  local path="$1" db="$2" signing="$3"
  cat > "$path" <<YAML
api:
  signing-key: $signing
  prefix-key: $PREFIX_KEY
  opening-key: $OPENING_KEY
  auditors:
    $AUDITOR_NAME: $AUDITOR_PUB
  distinguished: 1h
db:
  file: $db
YAML
  chmod 600 "$path"
}
CONFIG="$WORK/config.yaml"
write_config "$CONFIG" "$WORK/live/tree.db" "$SIGN_SEED"

# Helpers for the services: start_query <db-dir> <snapshot-dir>
start_query() {
  local db="$1" snap="$2"
  "$QUERY" \
    -config "$CONFIG" \
    -db "$db" \
    -read-addr "127.0.0.1:${READ_PORT}" \
    -write-addr "127.0.0.1:${WRITE_PORT}" \
    -auditor-addr "127.0.0.1:${AUDITOR_PORT}" \
    -metrics-addr "127.0.0.1:${METRICS_PORT}" \
    -snapshot-dir "$snap" \
    -snapshot-interval 2s \
    -snapshot-keep 3 \
    >>"$WORK/server.log" 2>&1 &
  QUERY_PID=$!

  for _ in $(seq 1 80); do
    if curl -fsS --max-time 2 "$BASE/healthz" >/dev/null 2>&1; then
      return 0
    fi
    if ! kill -0 "$QUERY_PID" 2>/dev/null; then
      tail -20 "$WORK/server.log" >&2
      fail "nyx-kt-query-v2 died at start"
    fi
    sleep 0.5
  done
  tail -20 "$WORK/server.log" >&2
  fail "nyx-kt-query-v2 not ready within 40 seconds"
}

# auditor_once <state-file>
auditor_once() {
  local state="$1"
  "$AUDITOR" \
    -name "$AUDITOR_NAME" \
    -key-file "$WORK/auditor.key" \
    -state-file "$state" \
    -read-url "$BASE" \
    -auditor-addr "127.0.0.1:${AUDITOR_PORT}" \
    -metrics-addr 0 \
    -once >>"$WORK/auditor.log" 2>&1
}

# head_fields: "size root" from `nyx-kt-v2-check head`.
head_fields() {
  "$CHECK" head -url "$BASE" | sed -n 's/^OK head treeSize=\([0-9]*\) root=\([0-9a-fA-F]*\).*/\1 \2/p'
}

# write_entries <count> <key-version> <offset>; prints the writer output
write_entries() {
  local count="$1" version="$2" offset="$3"
  (cd "$ROOT/server" && \
    KT_V2_SERVER_URL="http://127.0.0.1:${WRITE_PORT}" \
    KT_DRILL_ENTRIES="$count" \
    KT_DRILL_KEY_VERSION="$version" \
    KT_DRILL_INDEX_OFFSET="$offset" \
    ./node_modules/.bin/tsx scripts/kt-v2-drill-entries.ts)
}

# wait_snapshot_auditor <dir> <tree-size> prints the archive whose manifest RECORDS
# an auditor head at that tree size. It proves an archive made after the auditor
# signed is self-contained, the opposite of a pre-auditor archive.
wait_snapshot_auditor() {
  local dir="$1" size="$2"
  for _ in $(seq 1 80); do
    if [[ -f "$dir/latest.json" ]]; then
      local got
      got="$(jq -r '.auditorTreeSize // 0' "$dir/latest.json")"
      if [[ "$got" == "$size" ]]; then
        jq -r '.file' "$dir/latest.json"
        return 0
      fi
    fi
    sleep 0.5
  done
  return 1
}

# wait_snapshot <dir> <tree-size> <root>; prints the archive name
wait_snapshot() {
  local dir="$1" size="$2" root="$3"
  for _ in $(seq 1 80); do
    if [[ -f "$dir/latest.json" ]]; then
      local got_size got_root
      got_size="$(jq -r '.treeSize' "$dir/latest.json")"
      got_root="$(jq -r '.root' "$dir/latest.json")"
      if [[ "$got_size" == "$size" && "$got_root" == "$root" ]]; then
        jq -r '.file' "$dir/latest.json"
        return 0
      fi
    fi
    sleep 0.5
  done
  return 1
}

# `--bundle` mode: run by the OPERATOR, not by CI.
bundle_mode() {
  echo "⚠️  --bundle mode: this script opens LOG KEYS (config.yaml + auditor.key)"
  echo "    from an encrypted bundle, copies them to a temporary directory in /tmp,"
  echo "    and deletes it at the end. Only run this on a machine you trust."

  TMP_BUNDLE="$(mktemp -d "${TMPDIR:-/tmp}/nyx-kt-bundle-XXXXXX")"
  # A copy of the key must not be left in /tmp when the script fails midway.
  wipe_bundle() {
    if command -v shred >/dev/null 2>&1; then
      find "$TMP_BUNDLE" -type f -exec shred -u {} + 2>/dev/null || true
    fi
    rm -rf "$TMP_BUNDLE"
  }
  cleanup_bundle() { stop_query; stop_auditor; wipe_bundle; }
  trap 'cleanup_bundle; summary || exit 1' EXIT

  # Steps that do not apply here are marked ➖, not a false ✅ and not an ❌: the
  # bundle already holds the archive and keys, so no write, snapshot, disaster or
  # negative control runs.
  for i in 0 1 2 3 8 9; do STEP_STATUS[$i]="➖ mode --bundle"; done

  age -d -i "$AGE_KEY" "$BUNDLE" >"$TMP_BUNDLE/bundle.tar.gz" || fail "bundle decryption failed (wrong age key?)"
  tar -C "$TMP_BUNDLE" -xzf "$TMP_BUNDLE/bundle.tar.gz" || fail "bundle archive is corrupted"
  STAGE="$(find "$TMP_BUNDLE" -maxdepth 1 -type d -name 'nyx-backup-*' | head -1)"
  [[ -n "$STAGE" ]] || fail "unknown bundle structure (no nyx-backup-*/)"
  [[ -f "$STAGE/kt/kt-v2.tgz" ]] || fail "the bundle has no kt/kt-v2.tgz — did backup.sh skip the KT log?"

  mkdir -p "$WORK/bundle"
  tar -C "$WORK/bundle" -xzf "$STAGE/kt/kt-v2.tgz" || fail "kt-v2.tgz is corrupt"

  local kt_dir="$WORK/bundle/v2"
  [[ -f "$kt_dir/etc/config.yaml" ]] || fail "bundle does not contain v2/etc/config.yaml (log key missing — finding)"
  [[ -f "$kt_dir/etc/auditor.key" ]] || fail "bundle does not contain v2/etc/auditor.key (auditor key missing — finding)"
  [[ -d "$kt_dir/db" ]] || fail "bundle does not contain v2/db"

  CONFIG="$kt_dir/etc/config.yaml"
  cp -a "$kt_dir/db" "$WORK/live/restored"
  cp -a "$kt_dir/snapshots" "$WORK/bundle-snapshots" 2>/dev/null || true
  local state="$kt_dir/auditor-state.json"
  [[ -f "$state" ]] || fail "the bundle has no auditor-state.json — the auditor cannot resume (finding)"

  step 4
  "$QUERY" -check -config "$CONFIG" -db "$WORK/live/restored" || fail "-check on the DB from the bundle failed"
  start_query "$WORK/live/restored" "$WORK/snap"
  "$CHECK" head -url "$BASE" | tee "$WORK/bundle-head.txt"
  ok "(-check) DB from the bundle opens, instance serves the head"

  step 5
  "$CHECK" config -url "$BASE" -expect-abi 2 || fail "/config is not abiVersion 2"
  "$CHECK" verify-search -url "$BASE" -key "$DISTINGUISHED_KEY_B64" \
    -config "$CONFIG" -anchor "$WORK/bundle-anchor.json" \
    || fail "the distinguished proof from the bundle failed the verifier"
  ok "distinguished proof passed verification (anchor created)"

  step 6
  local grow
  grow="$(write_entries 1 2 0)"
  echo "$grow" | grep -v '^DRILL_FIRST_VALUE=' | tail -3
  "$CHECK" verify-search -url "$BASE" -key "$DISTINGUISHED_KEY_B64" \
    -config "$CONFIG" -anchor "$WORK/bundle-anchor.json" \
    || fail "the log from the bundle cannot grow without breaking the anchor"
  ok "log grows and the old anchor can still be verified"

  step 7
  cp "$state" "$WORK/bundle-auditor-state.json"
  auditor_once "$WORK/bundle-auditor-state.json" \
    || fail "the auditor cannot resume from the state in the bundle"
  ok "auditor resumes state from the bundle"

  step 10
  assert_metrics
  pass

  echo
  echo "✅ BUNDLE MODE PASSED for $BUNDLE (steps 1–4, 9, 10 do not apply)."
}

# assert_metrics: post-recovery metrics carry no identity label.
assert_metrics() {
  local body
  body="$(curl -fsS --max-time 5 "http://127.0.0.1:${METRICS_PORT}/metrics" 2>/dev/null || true)"
  [[ -n "$body" ]] || fail "/metrics on the recovered instance did not respond at :${METRICS_PORT}"
  echo "$body" | grep -q '^nyx_kt_query_tree_size ' || fail "nyx_kt_query_tree_size is missing"
  echo "$body" | grep -q '^nyx_kt_query_reads_total{' || fail "nyx_kt_query_reads_total is missing"
  if echo "$body" | grep -Eq '="[0-9a-fA-F]{32,}"'; then
    fail "a metric label looks like a long hash (possible identity leak)"
  fi
  if echo "$body" | grep -Eq '="[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}'; then
    fail "a metric label looks like a UUID (identity-leak indicator)"
  fi
  ok "$(echo "$body" | grep -c '^nyx_kt_query_') nyx_kt_query_* series without identity labels"
}

trap 'cleanup; summary || exit 1' EXIT

if [[ -n "$BUNDLE" ]]; then
  bundle_mode
  exit 0
fi

# 1. Write entries through the production writer path
step 0
start_query "$WORK/live" "$WORK/snap"
echo "   query PID=$QUERY_PID (workspace drill, port $READ_PORT/$WRITE_PORT/$AUDITOR_PORT)"

WRITE_OUT="$(write_entries "$ENTRIES" 1 0)" || fail "production writer failed"
# DRILL_FIRST_VALUE is 3238 hex bytes; it is never printed in full.
echo "$WRITE_OUT" | grep -v '^DRILL_FIRST_VALUE=' | sed 's/^/   /'
FIRST_HASH="$(echo "$WRITE_OUT" | sed -n 's/^DRILL_FIRST_HASH=//p' | tail -1)"
FIRST_VALUE="$(echo "$WRITE_OUT" | sed -n 's/^DRILL_FIRST_VALUE=//p' | tail -1)"
[[ -n "$FIRST_HASH" && -n "$FIRST_VALUE" ]] || fail "writer did not return the entry hash/value"
ok "$ENTRIES entries written through publishKeyTransparencyEntry → gRPC Update"

# 2. Verified snapshot
step 1
read -r SIZE_BEFORE ROOT_BEFORE <<<"$(head_fields)"
[[ -n "${SIZE_BEFORE:-}" && -n "${ROOT_BEFORE:-}" ]] || fail "cannot read the tree head"

ARCHIVE="$(wait_snapshot "$WORK/snap" "$SIZE_BEFORE" "$ROOT_BEFORE")" \
  || { jq . "$WORK/snap/latest.json" 2>/dev/null || true; fail "snapshot treeSize=$SIZE_BEFORE did not appear"; }
[[ -f "$WORK/snap/$ARCHIVE" ]] || fail "archive $ARCHIVE is named by latest.json but is missing"
# The copy is taken OUTSIDE the snapshot directory: the log process trims old
# archives on every round (`-snapshot-keep 3`), so a pre-disaster archive read
# straight from $WORK/snap can vanish mid-drill.
mkdir -p "$WORK/archive"
cp -p "$WORK/snap/$ARCHIVE" "$WORK/archive/$ARCHIVE"
ARCHIVE_PATH="$WORK/archive/$ARCHIVE"
echo "   archive: $ARCHIVE ($(stat -c%s "$ARCHIVE_PATH") bytes)"
echo "   head : size=$SIZE_BEFORE root=$ROOT_BEFORE"
# The auditor has signed nothing yet, so the manifest MUST have empty auditor
# fields; otherwise those fields cannot be trusted.
[[ "$(jq -r '.auditorTreeSize // 0' "$WORK/snap/latest.json")" == "0" ]] \
  || fail "manifest claims an auditor head even though the auditor has not run"
ok "latest.json = live tree (size + root), without auditor head (honest)"

# 3. Pre-disaster proof passes the verifier plus auditor head
step 2
# Mode 3 (ThirdPartyAuditing): the client MUST receive a fresh auditor head, so the
# auditor must finish one round before a proof can verify. That is exactly what
# production does with `api.auditors` filled.
auditor_once "$WORK/auditor-state.json" || { tail -20 "$WORK/auditor.log" >&2; fail "auditor -once failed"; }
ok "auditor signed the tree head (mode 3 active)"

# The next snapshot MUST record the auditor head in its manifest. That is the
# normal production archive (hourly signing, daily snapshot): self-contained, while
# $ARCHIVE is the deliberate worst case.
AUDITED_ARCHIVE="$(wait_snapshot_auditor "$WORK/snap" "$SIZE_BEFORE")" \
  || { jq . "$WORK/snap/latest.json" 2>/dev/null || true; fail "the snapshot after the auditor does not record auditorTreeSize=$SIZE_BEFORE"; }
AUDITED_NAME="$(jq -r '.auditorName' "$WORK/snap/latest.json")"
ok "snapshot $AUDITED_ARCHIVE records auditor head $AUDITED_NAME (treeSize=$SIZE_BEFORE)"

ANCHOR="$WORK/anchor.json"
"$CHECK" verify-search -url "$BASE" -hash "$FIRST_HASH" -expect-value "$FIRST_VALUE" \
  -config "$CONFIG" -anchor "$ANCHOR" || fail "pre-disaster proof did not pass the verifier"
[[ "$(jq -r '.treeSize' "$ANCHOR")" == "$SIZE_BEFORE" ]] || fail "anchor did not record the pre-disaster tree size"
"$CHECK" config -url "$BASE" -expect-abi 2 || fail "/config is not abiVersion 2"
"$CHECK" tree-size -addr "127.0.0.1:${AUDITOR_PORT}" || fail "auditor service did not answer TreeSize"
"$CHECK" audit -addr "127.0.0.1:${AUDITOR_PORT}" -start 0 -limit 100 || fail "auditor service did not answer Audit"
ok "VerifySearch passed, abiVersion=2, TreeSize+Audit respond"

# 4. Disaster
step 3
stop_query
stop_auditor
rm -rf "$WORK/live" "$WORK/snap"
[[ ! -e "$WORK/live" ]] || fail "live database still exists"
# The snapshot directory goes too: no other archive may rescue the drill, and none
# may be newer than this one.
ok "drill processes stopped, live DB deleted; the only copy = $ARCHIVE_PATH"

# 5. Restore from the archive and config only
step 4
mkdir -p "$WORK/live"
tar -xzf "$ARCHIVE_PATH" -C "$WORK/live" || fail "archive extraction failed"
# `-check` with an expected head: exit 0 alone is not enough, because LevelDB
# recovers from a partial copy, so the numbers are compared with the manifest.
"$QUERY" -check -config "$CONFIG" -db "$WORK/live" \
  -expect-size "$SIZE_BEFORE" -expect-root "$ROOT_BEFORE" \
  || fail "-check: the extracted result does not match the manifest (the archive is not a valid backup)"
start_query "$WORK/live" "$WORK/snap"
"$CHECK" head -url "$BASE" -expect-size "$SIZE_BEFORE" -expect-root "$ROOT_BEFORE" \
  || fail "the recovered tree head differs from the one before the disaster"
ok "head identical to manifest (size=$SIZE_BEFORE) and -check passed"

# 6. The restored instance serves a proof that passes the verifier
step 5
"$CHECK" config -url "$BASE" -expect-abi 2 || fail "/config of the restored instance is not abiVersion 2"

# DRILL FINDING (first run): an archive made BEFORE the auditor signed a tree head
# holds no auditor head, so the restored instance answers `auditor tree head not
# provided even though auditing is required`: mode 3 refuses to serve proofs until
# the auditor runs again. The production recovery order is therefore DB -> service
# -> auditor -> proofs. The lines below follow that order.
if ! "$CHECK" verify-search -url "$BASE" -hash "$FIRST_HASH" -config "$CONFIG" \
     -anchor "$WORK/pre-auditor-anchor.json" >/dev/null 2>&1; then
  echo "   ℹ️  without an auditor head, verification is rejected (correct mode 3 behavior)"
fi
auditor_once "$WORK/auditor-state.json" || { tail -20 "$WORK/auditor.log" >&2; fail "the auditor cannot resume on the recovered instance"; }
ok "auditor re-signed the tree head on the recovered instance"

# The pre-disaster anchor is reused as is: a client that survived knows nothing about
# the disaster, so this request must pass on its old anchor.
"$CHECK" verify-search -url "$BASE" -hash "$FIRST_HASH" -expect-value "$FIRST_VALUE" \
  -config "$CONFIG" -anchor "$ANCHOR" || fail "old entry proof failed the verifier after recovery"
ok "old entry proof passed VerifySearch with the pre-disaster anchor"

# 7. Growth without a fork
step 6
GROW_OUT="$(write_entries 1 2 "$ENTRIES")" || fail "writing a new entry after recovery failed"
echo "$GROW_OUT" | grep -v '^DRILL_FIRST_VALUE=' | tail -2 | sed 's/^/   /'
read -r SIZE_AFTER ROOT_AFTER <<<"$(head_fields)"
[[ -n "${SIZE_AFTER:-}" ]] || fail "cannot read the tree head after growth"
[[ "$SIZE_AFTER" -gt "$SIZE_BEFORE" ]] || fail "log did not grow ($SIZE_AFTER ≤ $SIZE_BEFORE)"
"$CHECK" verify-search -url "$BASE" -hash "$FIRST_HASH" -expect-value "$FIRST_VALUE" \
  -config "$CONFIG" -anchor "$ANCHOR" \
  || fail "consistency proof from the pre-disaster anchor was rejected after recovery"
[[ "$(jq -r '.treeSize' "$ANCHOR")" == "$SIZE_AFTER" ]] || fail "anchor did not advance to the latest tree size"
ok "size $SIZE_BEFORE → $SIZE_AFTER (root ${ROOT_AFTER:0:16}…), anchor advanced without a fork"

# 8. Auditor v2 on the restored instance, including an auditor that LOST its state
step 7
# A lost `auditor-state.json` must still be able to audit the log from scratch. That
# is a separate property from continuing state: a backup holds state, but an operator
# may only have the snapshot archive.
rm -f "$WORK/auditor-fresh-state.json"
auditor_once "$WORK/auditor-fresh-state.json" \
  || { tail -20 "$WORK/auditor.log" >&2; fail "auditor with empty state failed to audit the recovered instance"; }
ok "$(tail -1 "$WORK/auditor.log")"
ok "auditor bootstrap from empty state (re-audit of the whole log) complete"

# 9. Negative controls
step 8
# (a) forged root
if "$CHECK" head -url "$BASE" -expect-root "$(printf '0%.0s' {1..64})" >/dev/null 2>&1; then
  fail "head -expect-root accepted a fake root"
fi
# (b) forged expectation
if "$CHECK" verify-search -url "$BASE" -hash "$FIRST_HASH" -expect-value "00" \
     -config "$CONFIG" -anchor "$ANCHOR" >/dev/null 2>&1; then
  fail "verify-search accepted a fake expected value"
fi
# (c) wrong log key: proof that a snapshot without its key is useless
write_config "$WORK/wrong-config.yaml" "$WORK/live/tree.db" "$(rand_hex 32)"
WRONG_OUT="$("$CHECK" verify-search -url "$BASE" -hash "$FIRST_HASH" -expect-value "$FIRST_VALUE" \
  -config "$WORK/wrong-config.yaml" -anchor "$WORK/nonexistent-anchor.json" 2>&1)" && \
  fail "verify-search accepted a tree head signed by another key"
echo "   wrong key rejected: $(echo "$WRONG_OUT" | head -1)"
# (d) archive damaged by one byte
CORRUPT="$WORK/corrupt.tar.gz"
cp "$ARCHIVE_PATH" "$CORRUPT"
OFFSET=$(( $(stat -c%s "$CORRUPT") / 2 ))
ORIG_BYTE="$(dd if="$CORRUPT" bs=1 skip="$OFFSET" count=1 2>/dev/null | od -An -tu1 | tr -d ' \n')"
FLIP_BYTE=$(( (ORIG_BYTE + 128) % 256 ))
printf "\\$(printf '%03o' "$FLIP_BYTE")" | dd of="$CORRUPT" bs=1 seek="$OFFSET" count=1 conv=notrunc 2>/dev/null
NEW_BYTE="$(dd if="$CORRUPT" bs=1 skip="$OFFSET" count=1 2>/dev/null | od -An -tu1 | tr -d ' \n')"
[[ "$NEW_BYTE" != "$ORIG_BYTE" ]] || fail "failed to corrupt one archive byte (offset $OFFSET)"
mkdir -p "$WORK/corrupt"
if tar -xzf "$CORRUPT" -C "$WORK/corrupt" 2>/dev/null; then
  fail "tar accepted the corrupted archive (byte $ORIG_BYTE→$NEW_BYTE @ $OFFSET)"
fi
# A truncated archive is a partial copy. LevelDB can RECOVER from the files present,
# so plain `-check` can exit 0 (treeSize=0) while the expected-head gate must reject it.
TRUNCATED="$WORK/truncated.tar.gz"
head -c "$(( $(stat -c%s "$ARCHIVE_PATH") / 2 ))" "$ARCHIVE_PATH" > "$TRUNCATED"
mkdir -p "$WORK/truncated"
if tar -xzf "$TRUNCATED" -C "$WORK/truncated" 2>/dev/null; then
  fail "tar accepted the truncated archive"
fi
TRUNC_OUT="$("$QUERY" -check -config "$CONFIG" -db "$WORK/truncated" 2>&1)" && TRUNC_RC=0 || TRUNC_RC=1
TRUNC_SIZE="$(echo "$TRUNC_OUT" | sed -n 's/.*treeSize=\([0-9]*\).*/\1/p' | tail -1)"
if [[ "$TRUNC_RC" -eq 0 ]]; then
  echo "   ℹ️  plain -check on the truncated extraction exits 0 (treeSize=${TRUNC_SIZE:-?}) — partial LevelDB recovery; that is why the exit code is not used as proof"
fi
if "$QUERY" -check -config "$CONFIG" -db "$WORK/truncated" \
     -expect-size "$SIZE_BEFORE" -expect-root "$ROOT_BEFORE" >/dev/null 2>&1; then
  fail "truncated archive passed -check -expect-size/-expect-root (verification gate leaks)"
fi
"$CHECK" head -url "$BASE" -expect-size "$SIZE_AFTER" >/dev/null \
  || fail "the drill instance is no longer healthy after the negative control"
ok "fake root, fake value, wrong key, corrupted and truncated archives are all rejected"

# 10. Rollback scenario (observation, not policy)
step 9
stop_query
remove_rb() { rm -rf "$WORK/rb"; }
remove_rb
mkdir -p "$WORK/rb/live" "$WORK/rb/snap"

start_query "$WORK/rb/live" "$WORK/rb/snap"
RB_A="$(write_entries 3 1 0)" || fail "rollback: first batch write failed"
echo "$RB_A" | grep -v '^DRILL_FIRST_VALUE=' | tail -2 | sed 's/^/   /'
RB_HASH="$(echo "$RB_A" | sed -n 's/^DRILL_FIRST_HASH=//p' | tail -1)"
read -r RB_SIZE_N RB_ROOT_N <<<"$(head_fields)"
RB_ARCHIVE="$(wait_snapshot "$WORK/rb/snap" "$RB_SIZE_N" "$RB_ROOT_N")" \
  || fail "rollback: snapshot at size=$RB_SIZE_N did not appear"
# As in step 2, the old archive is copied out because the snapshotter trims it on the
# next write.
mkdir -p "$WORK/rb/archive"
cp -p "$WORK/rb/snap/$RB_ARCHIVE" "$WORK/rb/archive/$RB_ARCHIVE"
RB_ARCHIVE_PATH="$WORK/rb/archive/$RB_ARCHIVE"
echo "   old snapshot: $RB_ARCHIVE (size=$RB_SIZE_N)"

write_entries 2 3 3 >/dev/null || fail "rollback: second batch write failed"
read -r RB_SIZE_NM RB_ROOT_NM <<<"$(head_fields)"
[[ "$RB_SIZE_NM" -gt "$RB_SIZE_N" ]] || fail "rollback: tree did not grow"
echo "   tree: size=$RB_SIZE_N → $RB_SIZE_NM (root ${RB_ROOT_NM:0:16}…)"
auditor_once "$WORK/rb/auditor-state.json" || fail "rollback: auditor -once (pre-disaster) failed"
"$CHECK" verify-search -url "$BASE" -hash "$RB_HASH" -config "$CONFIG" -anchor "$WORK/rb/anchor.json" \
  || fail "rollback: pre-disaster verification failed"
echo "   client + auditor already saw size=$RB_SIZE_NM"

stop_query
rm -rf "$WORK/rb/live" "$WORK/rb/snap"
mkdir -p "$WORK/rb/live"
tar -xzf "$RB_ARCHIVE_PATH" -C "$WORK/rb/live" || fail "rollback: old archive extraction failed"
start_query "$WORK/rb/live" "$WORK/rb/snap"
read -r RB_RESTORED RB_ROOT_RESTORED <<<"$(head_fields)"
[[ "$RB_RESTORED" == "$RB_SIZE_N" ]] || fail "rollback: recovered instance is not at size=$RB_SIZE_N"
echo "   recovered from old archive: size=$RB_RESTORED (root ${RB_ROOT_RESTORED:0:16}…)"

# A client with a newer anchor MUST be rejected; acceptance is a serious finding.
RB_CLIENT_MSG="$("$CHECK" verify-search -url "$BASE" -hash "$RB_HASH" \
  -config "$CONFIG" -anchor "$WORK/rb/anchor.json" 2>&1)" && RB_CLIENT_ACCEPT=1 || RB_CLIENT_ACCEPT=0
# An auditor with newer state only RECORDS its behaviour (refuse or fail).
RB_AUDIT_MSG="$(auditor_once "$WORK/rb/auditor-state.json" 2>&1)" && RB_AUDIT_ACCEPT=1 || RB_AUDIT_ACCEPT=0
RB_AUDIT_MSG="$(tail -3 "$WORK/auditor.log" | tr '\n' ' ')"
tail -5 "$WORK/auditor.log" | sed 's/^/   auditor: /'

{
  echo "rollback from snapshot size=$RB_SIZE_N after client/auditor saw size=$RB_SIZE_NM"
  echo "client : $([[ "$RB_CLIENT_ACCEPT" == 1 ]] && echo ACCEPTED || echo REJECTED) — $(echo "$RB_CLIENT_MSG" | head -1)"
  echo "auditor: $([[ "$RB_AUDIT_ACCEPT" == 1 ]] && echo ACCEPTED || echo REJECTED) — $RB_AUDIT_MSG"
} | tee "$WORK/rollback-report.txt" | sed 's/^/   /'

if [[ "$RB_CLIENT_ACCEPT" == 1 ]]; then
  fail "a client with a newer anchor ACCEPTED the rolled-back log (security finding)"
fi
if [[ "$RB_AUDIT_ACCEPT" == 1 ]]; then
  echo "   ⚠️  FINDING: auditor accepted a rolled-back log and signed a new head."
  echo "       Recorded in docs/39 §39.5 as real behavior, not hidden."
fi
ok "rollback behavior recorded: client rejects (required), auditor $([[ "$RB_AUDIT_ACCEPT" == 1 ]] && echo accepts || echo rejects)"

# 11. Post-recovery metrics
step 10
assert_metrics
pass

echo
echo "✅ KT v2 RECOVERY DRILL PASSED: $ENTRIES entries → snapshot $ARCHIVE → DB deleted"
echo "   → recovered (size=$SIZE_BEFORE identical) → grew to size=$SIZE_AFTER without breaking the anchor,"
echo "   auditor runs on the recovered instance, and all negative controls are truly red."
echo "   Rollback report: $WORK/rollback-report.txt"
