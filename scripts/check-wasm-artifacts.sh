#!/usr/bin/env bash
# Guard the WASM artifacts that MUST be committed.
#
# Why it exists: `web/src/workers/crypto.worker.ts` imports
# `packages/spqr-wasm/dist/spqr.wasm?url` and the KT v2 verifier loads
# `packages/keytrans-wasm-v2/dist/keytrans-v2.wasm`. The media sanitizer loads
# `packages/mediasan-wasm/dist/mediasan.wasm?url`. A forgotten commit makes the web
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
packages/mediasan-wasm/dist/mediasan.wasm:100000
"
ARTIFACTS="${NYX_WASM_ARTIFACTS:-$DEFAULT_ARTIFACTS}"

say_error() {
  # A GitHub annotation on Actions, a plain message locally.
  printf '::error file=%s::%s\n' "$1" "$2"
  printf 'GUARD FAILED: %s\n' "$2" >&2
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
  echo "warning: packages/wasm-artifacts.json is not readable (or node is missing) — HASH verification skipped." >&2
fi

for entry in $ARTIFACTS; do
  path="${entry%%:*}"
  minimum="${entry##*:}"
  if [[ "$path" == "$minimum" ]]; then
    echo "invalid entry (needs path:minimum_size): $entry" >&2
    failed=1
    continue
  fi

  checked=$((checked + 1))

  if [[ ! -f "$path" ]]; then
    say_error "$path" "$path is missing from the working tree — run the package build.sh then commit its artifact (not just the wrapper)."
    failed=1
    continue
  fi

  size="$(wc -c < "$path" | tr -d '[:space:]')"
  if [[ "$size" -lt "$minimum" ]]; then
    say_error "$path" "$path is only $size bytes (< $minimum) — empty/stub/truncated artifact."
    failed=1
    continue
  fi

  # Git-tracked means really committed, not a local file that happens to exist; that
  # was the real cause of a broken CI build on a green dev machine.
  if git rev-parse --git-dir >/dev/null 2>&1; then
    if ! git ls-files --error-unmatch "$path" >/dev/null 2>&1; then
      say_error "$path" "$path is on disk but NOT tracked by git — commit the artifact (see NOTICE + the .gitignore dist/ exception)."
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
      say_error "$path" "hash does not match the manifest ($actual != ${MANIFEST_SHA[$path]}). Run 'bash scripts/wasm-repro-build.sh --update' then commit the .wasm + manifest; if the hash moves with no source change, the build is no longer reproducible — fix the cause, do not just update the manifest."
      failed=1
      continue
    fi
  fi

  echo "ok: $path ($size byte, tracked, hash matches manifest)"
done

if [[ "$checked" -eq 0 ]]; then
  echo "no artifact was checked — is the NYX_WASM_ARTIFACTS list empty?" >&2
  exit 1
fi

if [[ "$failed" -ne 0 ]]; then
  cat >&2 <<'EOF'

Fix (Signal source is vendored in the repo; pin in NOTICE):
  bash scripts/wasm-repro-build.sh --update    # rebuild IN THE CANONICAL ROOT + write the manifest
then commit `packages/*/dist/*.wasm` + `packages/wasm-artifacts.json` in ONE commit.

Hashes must be built in the canonical root (`/tmp/nyx-wasm-repro`): the cargo hash unit
contains the package path, so a build from another directory yields different mangled
symbols even for identical code. The `wasm` CI job rebuilds from `vendor/` and compares
the hash — that proves the binary sent to the browser came from reviewed source.
EOF
  exit 1
fi

echo "every WASM artifact is committed and sane ($checked checked)."
