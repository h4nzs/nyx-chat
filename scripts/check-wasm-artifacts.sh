#!/usr/bin/env bash
# Guard the WASM artifacts that MUST be committed.
#
# Why it exists: `web/src/workers/crypto.worker.ts` imports
# `packages/spqr-wasm/dist/spqr.wasm?url` and the KT v2 verifier loads
# `packages/keytrans-wasm-v2/dist/keytrans-v2.wasm`. A forgotten commit makes the web
# build fail deep inside Vite with "Could not resolve .../spqr.wasm?url". This script
# fails FAST with the cause and the fix.
#
# It verifies each artifact HASH against `packages/wasm-artifacts.json`. Size alone
# proves nothing: any large enough binary passes, and no check tied the binary shipped
# to the browser to the vendored source. Provenance is proven by
# `scripts/wasm-repro-build.sh --verify` (CI job `wasm`); this script is the fast net,
# so drift shows up before a 5-minute build starts.
#
# Usage:
#   bash scripts/check-wasm-artifacts.sh
#   NYX_WASM_ARTIFACTS="packages/x/dist/y.wasm:1000" bash scripts/check-wasm-artifacts.sh  # test
#
# List format: "path:minimum_bytes", split by whitespace or newlines. The minimum only
# catches empty, stub or truncated files; the real sizes are far above it (spqr about
# 507 KiB, keytrans-v2 about 273 KiB).

set -euo pipefail

cd "$(dirname "$0")/.."

DEFAULT_ARTIFACTS="
packages/spqr-wasm/dist/spqr.wasm:100000
packages/keytrans-wasm-v2/dist/keytrans-v2.wasm:100000
"
ARTIFACTS="${NYX_WASM_ARTIFACTS:-$DEFAULT_ARTIFACTS}"

say_error() {
  # A GitHub annotation on Actions, a plain message locally.
  printf '::error file=%s::%s\n' "$1" "$2"
  printf 'GUARD GAGAL: %s\n' "$2" >&2
}

failed=0
checked=0

hash_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

# Expected hash per path, read from packages/wasm-artifacts.json. Without the manifest
# the hash check is skipped with a warning, not a failure, so a test run with
# NYX_WASM_ARTIFACTS still works.
declare -A MANIFEST_SHA=()
MANIFEST_PATH="$(cd "$(dirname "$0")/.." && pwd)/packages/wasm-artifacts.json"
if [[ -f "$MANIFEST_PATH" ]] && command -v node >/dev/null 2>&1; then
  while IFS=$'\t' read -r mp msha; do
    [[ -n "$mp" ]] && MANIFEST_SHA["$mp"]="$msha"
  done < <(MANIFEST_PATH="$MANIFEST_PATH" node -e '
    const m = JSON.parse(require("fs").readFileSync(process.env.MANIFEST_PATH, "utf8"));
    for (const a of m.artifacts ?? []) console.log(`${a.path}\t${a.sha256}`);
  ')
else
  echo "peringatan: packages/wasm-artifacts.json tidak terbaca (atau node tidak ada) — verifikasi HASH dilewati." >&2
fi

for entry in $ARTIFACTS; do
  path="${entry%%:*}"
  minimum="${entry##*:}"
  if [[ "$path" == "$minimum" ]]; then
    echo "entri tidak valid (butuh path:ukuran_minimum): $entry" >&2
    failed=1
    continue
  fi

  checked=$((checked + 1))

  if [[ ! -f "$path" ]]; then
    say_error "$path" "$path hilang dari working tree — jalankan build.sh paketnya lalu commit artefaknya (bukan hanya pembungkusnya)."
    failed=1
    continue
  fi

  size="$(wc -c < "$path" | tr -d '[:space:]')"
  if [[ "$size" -lt "$minimum" ]]; then
    say_error "$path" "$path hanya $size byte (< $minimum) — artefak kosong/stub/terpotong."
    failed=1
    continue
  fi

  # Git-tracked means really committed, not a local file that happens to exist; that
  # was the real cause of a broken CI build on a green dev machine.
  if git rev-parse --git-dir >/dev/null 2>&1; then
    if ! git ls-files --error-unmatch "$path" >/dev/null 2>&1; then
      say_error "$path" "$path ada di disk tapi TIDAK ter-track git — commit artefaknya (lihat NOTICE + .gitignore pengecualian dist/)."
      failed=1
      continue
    fi
  fi

  # Compare with the manifest: this ties the binary to the vendored source. A failure
  # here means artifact and source drifted apart.
  if [[ -n "${MANIFEST_SHA[$path]:-}" ]]; then
    actual="$(hash_of "$path")"
    if [[ "$actual" != "${MANIFEST_SHA[$path]}" ]]; then
      # Never use a backtick in this message: inside a double-quoted string it starts
      # command substitution and the message ends up running the 5-minute WASM build
      # before printing anything.
      say_error "$path" "hash tidak cocok manifest ($actual != ${MANIFEST_SHA[$path]}). Jalankan 'bash scripts/wasm-repro-build.sh --update' lalu commit .wasm + manifest; kalau hash bergeser tanpa perubahan sumber, itu tanda build tidak lagi reprodusibel — perbaiki penyebabnya, jangan cukup perbarui manifest."
      failed=1
      continue
    fi
  fi

  echo "ok: $path ($size byte, ter-track, hash cocok manifest)"
done

if [[ "$checked" -eq 0 ]]; then
  echo "tidak ada artefak yang diperiksa — daftar NYX_WASM_ARTIFACTS kosong?" >&2
  exit 1
fi

if [[ "$failed" -ne 0 ]]; then
  cat >&2 <<'EOF'

Perbaikan (sumber Signal ter-vendor di repo; pin di NOTICE):
  bash scripts/wasm-repro-build.sh --update    # bangun ulang DI ROOT KANONIK + tulis manifest
lalu commit `packages/*/dist/*.wasm` + `packages/wasm-artifacts.json` dalam SATU commit.

Hash harus dibangun di root kanonik (`/tmp/nyx-wasm-repro`): unit hash cargo memuat
path paket, jadi build dari direktori lain menghasilkan simbol termangled yang
berbeda walau kode-nya identik. Job CI `wasm` membangun ulang dari `vendor/` dan
membandingkan hash — itu bukti bahwa biner yang dikirim ke browser berasal dari
sumber yang tertinjau.
EOF
  exit 1
fi

echo "semua artefak WASM ter-commit dan wajar ($checked diperiksa)."
