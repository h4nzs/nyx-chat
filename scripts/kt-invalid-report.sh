#!/usr/bin/env bash
# Copyright (c) 2026 Dehan Amada. All rights reserved.
# SPDX-License-Identifier: AGPL-3.0-only
#
# Report for `nyx_kt_writes_total{result="invalid"}`.
#
# The report answers these questions and nothing else:
#   1. How many KT writes were SKIPPED, and what share of all writes is `invalid`?
#      (Prometheus)
#   2. How many devices lack a PQ key (empty `signingKeyV2`), and how many of those
#      are still active? (Postgres, aggregates only)
#   3. Why: an old device or a malformed input? (journal, grouped by `<reason>`)
#
# Properties it keeps: READ ONLY and identity free. No row `SELECT`, no
# usernameHash/userId/IP is printed, and nothing is written to the DB. Safe to run
# daily by an operator, no root needed.
#
# Usage:
#   bash scripts/kt-invalid-report.sh
#   PROMETHEUS_URL=http://127.0.0.1:9090 bash scripts/kt-invalid-report.sh
#   NYX_API_JOURNAL_UNIT=nyx-api bash scripts/kt-invalid-report.sh
#   SKIP_DB=1 / SKIP_JOURNAL=1 bash scripts/kt-invalid-report.sh
#
# Needs curl and jq (Prometheus), psql (optional), journalctl (optional).

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROM="${PROMETHEUS_URL:-http://127.0.0.1:9090}"
UNIT="${NYX_API_JOURNAL_UNIT:-nyx-api}"
SINCE="${NYX_INVALID_SINCE:-30 days ago}"

need() { command -v "$1" >/dev/null 2>&1 || { echo "❌ '$1' is not on PATH" >&2; exit 1; }; }
need curl
need jq

prom_query() {
  local query="$1"
  curl -fsS --max-time 8 --get "$PROM/api/v1/query" --data-urlencode "query=$query" 2>/dev/null \
    | jq -r '.data.result[]? | "\(.metric.result // .metric.le // "value")\t\(.value[1])"' || true
}

echo "== 1/3  Prometheus ($PROM) =="
if ! curl -fsS --max-time 5 "$PROM/-/ready" >/dev/null 2>&1; then
  echo "   ⏭️  Prometheus did not respond — metrics section skipped (not a pass)."
else
  printf '   %-14s %s\n' "result" "writes (24h)"
  for window in 24h 7d; do
    echo "   ── window $window ──"
    out="$(prom_query "sum by (result) (increase(nyx_kt_writes_total[$window]))")"
    if [[ -z "$out" ]]; then
      echo "   (no series — no KT write in this window yet)"
    else
      echo "$out" | awk -F'\t' '{printf "   %-14s %.0f\n", $1, $2}'
    fi
  done

  # Invalid share. `or vector(0)` is required: with no writes at all the vector is
  # empty and "0%" would render as "No data", which is a different thing.
  share="$(curl -fsS --max-time 8 --get "$PROM/api/v1/query" \
    --data-urlencode 'query=(sum(increase(nyx_kt_writes_total{result="invalid"}[24h])) / clamp_min(sum(increase(nyx_kt_writes_total[24h])), 1)) or vector(0)' \
    2>/dev/null | jq -r '.data.result[0].value[1] // "0"')"
  echo
  printf '   invalid share (24h): %.2f%%  (alert threshold 5%%)\n' "$(awk -v s="$share" 'BEGIN { printf "%.2f", s * 100 }')"
fi

echo
echo "== 2/3  Devices without a PQ key (Postgres, aggregate) =="
if [[ "${SKIP_DB:-0}" == "1" ]]; then
  echo "   ⏭️  skipped (SKIP_DB=1)"
else
  if [[ -z "${DATABASE_URL:-}" && -f "$ROOT/server/.env" ]]; then
    # Read only; the value is never printed.
    set -a
    # shellcheck disable=SC1091
    . "$ROOT/server/.env"
    set +a
  fi
  if [[ -z "${DATABASE_URL:-}" ]] || ! command -v psql >/dev/null 2>&1; then
    echo "   ⏭️  skipped (DATABASE_URL or psql unavailable)"
  else
    PG_URL="${DATABASE_URL%%\?*}"
    psql "$PG_URL" -X -q -A -t -v ON_ERROR_STOP=1 <<'SQL' | awk -F'|' '{printf "   %-34s %s\n", $1, $2}'
BEGIN READ ONLY;
SELECT 'total devices', count(*) FROM "Device";
SELECT 'devices without signingKeyV2', count(*) FROM "Device" WHERE "signingKeyV2" IS NULL;
SELECT 'devices with signingKeyV2', count(*) FROM "Device" WHERE "signingKeyV2" IS NOT NULL;
SELECT 'old devices active <=30 days', count(*) FROM "Device" WHERE "signingKeyV2" IS NULL AND "lastActiveAt" > now() - interval '30 days';
SELECT 'old devices active <=90 days', count(*) FROM "Device" WHERE "signingKeyV2" IS NULL AND "lastActiveAt" > now() - interval '90 days';
ROLLBACK;
SQL
    echo "   (no device creation date column: the schema only stores lastActiveAt"
    echo "    as 15-minute buckets, so 'old' here = no PQ key yet.)"
  fi
fi

echo
echo "== 3/3  Cause from the journal (grouped, no identifier) =="
if [[ "${SKIP_JOURNAL:-0}" == "1" ]]; then
  echo "   ⏭️  skipped (SKIP_JOURNAL=1)"
else
  lines=""
  for args in "--user -u $UNIT" "-u $UNIT"; do
    if lines="$(journalctl $args --since "$SINCE" --no-pager -o cat 2>/dev/null | grep -F '[KT] Log entry skipped' || true)"; [[ -n "$lines" ]]; then break; fi
  done
  if [[ -z "$lines" ]]; then
    echo "   (no '[KT] Log entry skipped' lines in $SINCE —"
    echo "    the journal may have rotated since the last skipped write)"
  else
    echo "$lines" \
      | sed -E 's/.*skipped \(keyVersion [0-9]+, ([a-z_]+)\): (.+)$/\1\t\2/' \
      | sort | uniq -c | sort -rn \
      | awk -F'\t' '{printf "   %6s  %s\n", $1, $2}'
    echo "   total: $(echo "$lines" | wc -l) rows"
  fi
fi

echo
echo "How to read:"
echo "  - share <1% and few active old devices  → normal migration debt, no alarm needed."
echo "  - share >5% for 6 hours (alert)              → push PQ device rotation (docs/10 §10.23)."
echo "  - reason other than KT_V2_SIGNING_KEY_INVALID      → malformed input: client bug, not an old device."
