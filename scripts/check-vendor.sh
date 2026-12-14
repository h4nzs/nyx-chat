#!/usr/bin/env bash
# Guard the vendored Signal sources.
#
# Why it exists: `vendor/signal/` (Rust crate `spqr`) and `server/kt-query/vendor/`
# (Go `keytransparency`) are the only reason this repo builds on a clean clone and in
# CI, where no Signal checkout exists. A forgotten commit breaks `packages/*/build.sh`
# and `go build` on other machines, and it makes `NOTICE` lie about what is shipped.
#
# Checks:
#   1. the vendored crate manifest exists;
#   2. the commit pins in `vendor/README.md` match the pins in `NOTICE`;
#   3. `server/kt-query/vendor/modules.txt` exists, `go.mod` has NO `replace` to a
#      local checkout, and every package listed in modules.txt is on disk;
#   4. every file above is git-tracked, not a local file that was never added.
#
# Usage: bash scripts/check-vendor.sh
set -euo pipefail

cd "$(dirname "$0")/.."

say_error() {
  # A GitHub annotation on Actions, a plain message locally.
  printf '::error file=%s::%s\n' "$1" "$2"
  printf 'GUARD GAGAL: %s\n' "$2" >&2
}

failed=0

check_file() {
  local path="$1" why="$2"
  [[ -f "$path" ]] || { say_error "$path" "$path hilang — $why"; failed=1; return 1; }
  return 0
}

tracked() {
  local path="$1"
  git rev-parse --git-dir >/dev/null 2>&1 || return 0
  if ! git ls-files --error-unmatch "$path" >/dev/null 2>&1; then
    say_error "$path" "$path ada di disk tapi TIDAK ter-track git — commit hasil 'scripts/vendor-signal.sh' (lihat NOTICE)."
    failed=1
  fi
}

# 1 and 4: the vendored Rust crate
if check_file vendor/signal/spqr/Cargo.toml "jalankan scripts/vendor-signal.sh"; then
  grep -q '^name = "spqr"' vendor/signal/spqr/Cargo.toml \
    || { say_error vendor/signal/spqr/Cargo.toml "bukan manifest crate 'spqr'."; failed=1; }
  # Upstream commits Cargo.lock, so a copy without it is not a whole copy; and a lock
  # rewritten by a local cargo means different dependency versions from the pin.
  if [[ ! -f vendor/signal/spqr/Cargo.lock ]]; then
    say_error vendor/signal/spqr/Cargo.lock "Cargo.lock upstream hilang — jalankan scripts/vendor-signal.sh (salinan harus utuh)."
    failed=1
  fi
  # The NOTICE pin line names the crate version. A re-vendor at a newer commit with
  # the old attribution left in place is otherwise invisible: both files here only
  # name the pin, and nothing compares it with the code on disk.
  notice_version="$(grep -E '^Pinned commit: .*crate version [0-9]+\.[0-9]+\.[0-9]+' NOTICE | head -1 | sed -E 's/.*crate version ([0-9]+\.[0-9]+\.[0-9]+).*/\1/' || true)"
  vendored_version="$(sed -n -E 's/^version = "([0-9]+\.[0-9]+\.[0-9]+)".*/\1/p' vendor/signal/spqr/Cargo.toml | head -1)"
  if [[ -z "$notice_version" ]]; then
    say_error NOTICE "baris 'Pinned commit:' spqr harus memuat 'crate version X.Y.Z' agar versi ter-vendor bisa dibandingkan."
    failed=1
  elif [[ -n "$vendored_version" && "$notice_version" != "$vendored_version" ]]; then
    say_error vendor/signal/spqr/Cargo.toml "crate versi $vendored_version, tapi NOTICE pin menulis $notice_version — re-vendor dan atribusi tidak sinkron."
    failed=1
  fi
  echo "ok: vendor/signal/spqr ($(du -sh vendor/signal/spqr | cut -f1))"
fi

# 2: the pins in vendor/README.md match NOTICE
if check_file vendor/README.md "jalankan scripts/vendor-signal.sh"; then
  pins="$(grep -E '^Pinned commit: [0-9a-f]{40}' NOTICE | awk '{print $3}')"
  [[ -n "$pins" ]] || { say_error NOTICE "tidak ada baris 'Pinned commit:' di NOTICE."; failed=1; }
  while read -r pin; do
    [[ -n "$pin" ]] || continue
    grep -q "$pin" vendor/README.md \
      || { say_error vendor/README.md "pin $pin ada di NOTICE tapi tidak di vendor/README.md — re-vendor lalu perbarui keduanya."; failed=1; }
  done <<< "$pins"
  echo "ok: vendor/README.md memuat semua pin NOTICE"
fi

# 3: the vendored Go modules
KT_QUERY=server/kt-query
if check_file "$KT_QUERY/vendor/modules.txt" "jalankan 'go mod vendor' di server/kt-query"; then
  if grep -qE '^replace github\.com/signalapp/keytransparency' "$KT_QUERY/go.mod"; then
    say_error "$KT_QUERY/go.mod" "masih memuat 'replace' ke checkout lokal — build jadi bergantung pada checkout di luar repo."
    failed=1
  fi
  missing=0
  while read -r pkg; do
    [[ -n "$pkg" ]] || continue
    if [[ ! -d "$KT_QUERY/vendor/$pkg" ]]; then
      say_error "$KT_QUERY/vendor/$pkg" "paket dicatat di modules.txt tapi tidak ada di disk — jalankan 'go mod vendor'."
      missing=$((missing + 1))
    fi
  done < <(grep -E '^github\.com/signalapp/keytransparency(/[^ ]*)?$' "$KT_QUERY/vendor/modules.txt")
  [[ "$missing" -eq 0 ]] || failed=1
  echo "ok: $KT_QUERY/vendor ($(du -sh "$KT_QUERY/vendor" | cut -f1))"
fi

# 4: git-tracked
if [[ -d vendor/signal ]]; then
  tracked vendor/signal/spqr/Cargo.toml
  tracked vendor/signal/spqr/Cargo.lock
  tracked vendor/README.md
fi
if [[ -d "$KT_QUERY/vendor" ]]; then
  tracked "$KT_QUERY/vendor/modules.txt"
  tracked "$KT_QUERY/vendor/github.com/signalapp/keytransparency/tree/transparency"
fi

if [[ "$failed" -ne 0 ]]; then
  cat >&2 <<'EOF'

Perbaikan:
  scripts/vendor-signal.sh                      # Rust (butuh checkout Signal pada pin NOTICE)
  (cd server/kt-query && go mod vendor)         # Go   (idem)
lalu commit `vendor/`, `server/kt-query/vendor/`, dan pembaruan NOTICE + docs/30 §30.2.
EOF
  exit 1
fi

echo "semua sumber Signal ter-commit dan konsisten dengan NOTICE."
