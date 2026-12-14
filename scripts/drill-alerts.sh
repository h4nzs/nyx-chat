#!/usr/bin/env bash
# Copyright (c) 2026 [han]. All rights reserved.
# This file is part of NYX, licensed under the AGPL-3.0.
# For commercial licensing, contact [admin@nyx-app.my.id].
#
# ALERT DRILL: one command that proves the rules in `ops/prometheus/alerts.yml` can
# really fire, not just that they are written. Four layers:
#
#   1. `promtool check config`  the scrape config is valid.
#   2. `promtool check rules`   every PromQL expression compiles.
#   3. `promtool test rules`    unit tests: each rule has a FIRING case and, for
#                               thresholds that are easy to get wrong, a
#                               NON-FIRING case. This layer found the dead rules
#                               (for example `A and B` with unmatched labels).
#   4. Metric contract and coverage: every `nyx_*` metric used by a rule OR by a
#                               dashboard panel must be declared, and every rule
#                               must have a drill case. A panel with a misspelled
#                               metric only shows "No data", never an error, so
#                               this layer is the only thing that catches it.
#
# The four declaration sources, all in the repo:
#   - server/src/utils/metrics.ts                       -> nyx-api metrics
#   - server/kt-query/cmd/nyx-kt-auditor-v2/metrics.go  -> KT auditor metrics
#   - server/kt-query/cmd/nyx-kt-query-v2/metrics.go    -> KT log metrics
#   - server/transport-sidecar/src/metrics.rs           -> WT sidecar metrics
# A rule that names a metric outside these four can never fire, and nothing else
# reports that mistake.
#
# Optional, when the exporters run: scrape the real `/metrics` of each exporter and
# check that no metric name is undeclared (a misspelled name keeps the rule quiet).
# An exporter that does not answer is SKIPPED with a note, never counted as a pass.
#
# Usage:
#   scripts/drill-alerts.sh
#   METRICS_URL=http://127.0.0.1:9464/metrics scripts/drill-alerts.sh
#   AUDITOR_METRICS_URL=http://127.0.0.1:9469/metrics scripts/drill-alerts.sh
#   KT_QUERY_METRICS_URL=http://127.0.0.1:9468/metrics scripts/drill-alerts.sh
#   SIDECAR_METRICS_URL=http://127.0.0.1:9465/metrics scripts/drill-alerts.sh
#   SKIP_LIVE=1 scripts/drill-alerts.sh          # skip the live layer
#
# promtool comes from PATH when present; otherwise it is downloaded (pinned) into
# `.cache/promtool/`. No network and no promtool means the script stops with a clear
# message, never a false pass.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROM_DIR="$ROOT/ops/prometheus"
ALERTS="$PROM_DIR/alerts.yml"
TESTS="$PROM_DIR/tests.yml"
CONFIG="$PROM_DIR/prometheus.yml"
METRICS_TS="$ROOT/server/src/utils/metrics.ts"
AUDITOR_METRICS_GO="$ROOT/server/kt-query/cmd/nyx-kt-auditor-v2/metrics.go"
KT_QUERY_METRICS_GO="$ROOT/server/kt-query/cmd/nyx-kt-query-v2/metrics.go"
SIDECAR_METRICS_RS="$ROOT/server/transport-sidecar/src/metrics.rs"
DASHBOARD="$ROOT/ops/grafana/dashboards/nyx-overview.json"

# The promtool version is pinned so the drill is deterministic: old rule formats
# stay valid in new versions, but test behaviour must not change unnoticed.
PROMTOOL_VERSION="${PROMTOOL_VERSION:-3.15.0}"
CACHE_DIR="$ROOT/.cache/promtool"
METRICS_URL="${METRICS_URL:-http://127.0.0.1:9464/metrics}"
AUDITOR_METRICS_URL="${AUDITOR_METRICS_URL:-http://127.0.0.1:9469/metrics}"
KT_QUERY_METRICS_URL="${KT_QUERY_METRICS_URL:-http://127.0.0.1:9468/metrics}"
SIDECAR_METRICS_URL="${SIDECAR_METRICS_URL:-http://127.0.0.1:9465/metrics}"

fail() { echo "❌ $*" >&2; exit 1; }
ok() { echo "✅ $*"; }

resolve_promtool() {
  if [[ -n "${PROMTOOL:-}" && -x "${PROMTOOL}" ]]; then
    echo "$PROMTOOL"
    return
  fi
  if command -v promtool >/dev/null 2>&1; then
    command -v promtool
    return
  fi
  local binary="$CACHE_DIR/promtool-$PROMTOOL_VERSION"
  if [[ -x "$binary" ]]; then
    echo "$binary"
    return
  fi
  local archive="$CACHE_DIR/prometheus-$PROMTOOL_VERSION.linux-amd64.tar.gz"
  mkdir -p "$CACHE_DIR"
  echo "⬇️  promtool $PROMTOOL_VERSION belum ada — mengunduh ke $CACHE_DIR" >&2
  curl -fsSL --retry 3 --max-time 120 -o "$archive" \
    "https://github.com/prometheus/prometheus/releases/download/v${PROMTOOL_VERSION}/prometheus-${PROMTOOL_VERSION}.linux-amd64.tar.gz" \
    || fail "unduh promtool gagal (set PROMTOOL=/path/ke/promtool untuk mode offline)"
  tar -xzf "$archive" -C "$CACHE_DIR" "prometheus-${PROMTOOL_VERSION}.linux-amd64/promtool"
  mv "$CACHE_DIR/prometheus-${PROMTOOL_VERSION}.linux-amd64/promtool" "$binary"
  chmod +x "$binary"
  echo "$binary"
}

PROMTOOL_BIN="$(resolve_promtool)"
echo "🔧 promtool: $PROMTOOL_BIN ($("$PROMTOOL_BIN" --version | head -1))"

echo
echo "── 1/4 konfigurasi scrape + aturan ──"
# `rule_files: alerts.yml` is relative to the config directory, so run from there.
(cd "$PROM_DIR" && "$PROMTOOL_BIN" check config "$(basename "$CONFIG")")
(cd "$PROM_DIR" && "$PROMTOOL_BIN" check rules "$(basename "$ALERTS")")
ok "config & aturan kompilasi bersih"

echo
echo "── 2/4 drill: uji unit aturan (menyala & tidak menyala) ──"
(cd "$PROM_DIR" && "$PROMTOOL_BIN" test rules "$(basename "$TESTS")")
ok "semua kasus drill lulus"

echo
echo "── 3/4 kontrak metrik + cakupan aturan ──"
# nyx_* metric names used by rules, without the histogram or `_total` suffix.
# Comment lines are dropped first, because explanatory comments mention metric names
# too, and a name split at a line break would look undeclared.
referenced="$(
  grep -vE '^\s*#' "$ALERTS" \
    | grep -oE 'nyx_[a-z0-9_]+' \
    | sed -E 's/_(bucket|count|sum)$//' \
    | sort -u
)"
# Server side: metric names are single-quoted strings. Go side (auditor and log):
# `defineCounter("...")` or `defineGauge("...")`. Rust side (sidecar): `name: "..."`
# in `METRIC_DEFS`. All three are patterned on purpose, so a name inside a comment or
# help text is not read as a declaration.
declared_ts="$(grep -oE "'nyx_[a-z0-9_]+'" "$METRICS_TS" | tr -d "'" || true)"
declared_go="$(grep -oE 'define(Counter|Gauge)\("nyx_[a-z0-9_]+' "$AUDITOR_METRICS_GO" | grep -oE 'nyx_[a-z0-9_]+' || true)"
declared_go_query="$(grep -oE 'define(Counter|Gauge)\("nyx_[a-z0-9_]+' "$KT_QUERY_METRICS_GO" | grep -oE 'nyx_[a-z0-9_]+' || true)"
declared_rs="$(grep -oE 'name: "nyx_[a-z0-9_]+' "$SIDECAR_METRICS_RS" | grep -oE 'nyx_[a-z0-9_]+' || true)"
declared="$(printf '%s\n%s\n%s\n%s\n' "$declared_ts" "$declared_go" "$declared_go_query" "$declared_rs" \
  | grep -v '^$' | sort -u)"

missing="$(comm -23 <(echo "$referenced") <(echo "$declared") || true)"
if [[ -n "$missing" ]]; then
  echo "$missing" | sed 's/^/   - /' >&2
  fail "aturan merujuk metrik yang TIDAK dideklarasikan (aturan ini tidak akan pernah menyala)"
fi
ok "semua $(echo "$referenced" | wc -l) metrik nyx_* yang dirujuk aturan sudah dideklarasikan (metrics.ts + metrics.go ×2 + metrics.rs)"

# The same contract for dashboards: a panel with a misspelled metric does not error,
# it only shows "No data", and in production "No data" is usually read as "quiet
# right now". Only `expr` values are read, so a metric named only in a panel
# description is not treated as a query.
dash_referenced="$(
  grep '"expr"' "$DASHBOARD" \
    | grep -oE 'nyx_[a-z0-9_]+' \
    | sed -E 's/_(bucket|count|sum)$//' \
    | sort -u
)"
dash_missing="$(comm -23 <(echo "$dash_referenced") <(echo "$declared") || true)"
if [[ -n "$dash_missing" ]]; then
  echo "$dash_missing" | sed 's/^/   - /' >&2
  fail "dashboard merujuk metrik yang TIDAK dideklarasikan (panel itu akan menampilkan 'No data' selamanya)"
fi
ok "semua $(echo "$dash_referenced" | wc -l) metrik nyx_* yang dirujuk panel dashboard sudah dideklarasikan"

# Every rule MUST have a drill case: a new rule without one has never been shown to
# fire.
rules="$(grep -oE '^\s+- alert: [A-Za-z0-9_]+' "$ALERTS" | awk '{print $3}' | sort -u)"
drilled="$(grep -oE '^\s+alertname: [A-Za-z0-9_]+' "$TESTS" | awk '{print $2}' | sort -u)"
undrilled="$(comm -23 <(echo "$rules") <(echo "$drilled") || true)"
if [[ -n "$undrilled" ]]; then
  echo "$undrilled" | sed 's/^/   - /' >&2
  fail "aturan belum punya kasus drill di ops/prometheus/tests.yml"
fi
ok "semua $(echo "$rules" | wc -l) aturan punya kasus drill"

echo
echo "── 4/4 scrape nyata (opsional) ──"
if [[ "${SKIP_LIVE:-0}" == "1" ]]; then
  echo "⏭️  dilewati (SKIP_LIVE=1)"
else
  # The four exporters are separate: when nyx-api is up and the auditor is down, this
  # layer still checks the live one. "One did not answer" is no reason to skip the
  # rest; that is exactly the case worth seeing.
  label_and_urls=(
    "nyx-api:$METRICS_URL"
    "nyx-kt-auditor-v2:$AUDITOR_METRICS_URL"
    "nyx-kt-query-v2:$KT_QUERY_METRICS_URL"
    "nyx-sidecar:$SIDECAR_METRICS_URL"
  )
  for entry in "${label_and_urls[@]}"; do
    label="${entry%%:*}"
    url="${entry#*:}"
    body="$(curl -fsS --max-time 5 "$url" 2>/dev/null || true)"
    if [[ -z "$body" ]]; then
      echo "⏭️  exporter $label tidak menjawab di $url — dilewati (bukan lulus palsu)."
      continue
    fi
    live_names="$(
      echo "$body" | grep -E '^# TYPE ' | awk '{print $3}' \
        | sed -E 's/_(bucket|count|sum)$//' | sort -u
    )"
    undeclared="$(comm -23 <(echo "$live_names") <(echo "$declared") || true)"
    if [[ -n "$undeclared" ]]; then
      echo "$undeclared" | sed 's/^/   - /' >&2
      fail "exporter $label mengirim metrik yang tidak dideklarasikan (salah tulis nama = aturan diam)"
    fi
    ok "exporter $label hidup: $(echo "$live_names" | wc -l) keluarga metrik ter-scrape, semuanya terdeklarasi"
  done
fi

echo
echo "🎉 Drill alert lulus: config, $(echo "$rules" | wc -l) aturan, dan semua kasus menyala/tidak-menyala."
