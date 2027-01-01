#!/usr/bin/env bash
# Build the COMMITTED WASM artifacts in a canonical root so their hash is
# reproducible and CI can verify it.
#
# Why a canonical root and not just `--remap-path-prefix`?
# -------------------------------------------------------
# The attempts behind this script, recorded so nobody repeats them:
#
#   1. `build.sh` as is -> a DIFFERENT hash per directory (62a72c14 vs 69c8d9f2):
#      rustc embeds the absolute source path.
#   2. With every path remapped to a fixed prefix (`/nyx`, `/nyx-vendor/*`,
#      `/cargo`, `/rustup`) -> still DIFFERENT (51fa0767 vs c1f2c58f) although the
#      files are semantically equal. A per-section compare shows it: the
#      `type`/`table`/`memory`/`global`/`data`/`producers` sections match, while
#      `func`/`code`/`elem`/`name` do not.
#   3. Cause: cargo derives the unit hash from the package id, and the package id of a
#      path dependency holds its absolute path (`spqr 1.6.0 (path+file:///.../vendor
#      /signal/spqr)`). That unit hash becomes the Rust symbol disambiguator
#      (`...17h<16 hex>`), which changes the mangled names, which changes symbol order
#      at link time, which changes `func`/`code`/`elem`.
#
# Conclusion: byte-identical output needs an IDENTICAL build path, so this script
# copies the needed sources into one fixed root and builds there. The path remap in
# `build.sh` stays: without it the canonical root path leaks into the artifact (panic
# messages) and the hash depends on its value.
#
# Usage:
#   bash scripts/wasm-repro-build.sh --verify    # default; fails on a hash mismatch
#   bash scripts/wasm-repro-build.sh --update    # refresh dist/*.wasm and the manifest
#
# Root override, for debugging; the manifest records the value:
#   NYX_WASM_REPRO_ROOT=/tmp/other bash scripts/wasm-repro-build.sh --verify
#
# Needs rustup with each package toolchain pin (`rust-toolchain.toml`), protoc, and the
# wasm32-unknown-unknown target. Network is only needed for missing crates.io cache
# entries (Cargo.lock is committed and used with `--locked`).
set -euo pipefail

SRC_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CANONICAL_ROOT="${NYX_WASM_REPRO_ROOT:-/tmp/nyx-wasm-repro}"
MANIFEST_REL="packages/wasm-artifacts.json"
MANIFEST="$SRC_ROOT/$MANIFEST_REL"

MODE="verify"
case "${1:-}" in
  --verify|"") MODE="verify" ;;
  --update)    MODE="update" ;;
  *) echo "usage: $0 [--verify|--update]" >&2; exit 2 ;;
esac

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

# Copy only what the builder needs: no `target/` (hundreds of MB) and no
# `Cargo.toml` or dist from an earlier build.
stage_tree() {
  rm -rf "$CANONICAL_ROOT"
  mkdir -p "$CANONICAL_ROOT/packages" "$CANONICAL_ROOT/vendor/signal" "$CANONICAL_ROOT/vendor/mp4san"
  for pkg in spqr-wasm keytrans-wasm-v2 mediasan-wasm; do
    mkdir -p "$CANONICAL_ROOT/packages/$pkg"
    tar --exclude=./target --exclude=./Cargo.toml --exclude=./dist \
      -cf - -C "$SRC_ROOT/packages/$pkg" . | tar -xf - -C "$CANONICAL_ROOT/packages/$pkg"
  done
  # The KT v2 fork is a local crate, not vendored Signal code, so its Cargo.toml is
  # kept; only target/ goes.
  mkdir -p "$CANONICAL_ROOT/packages/keytrans-v2"
  tar --exclude=./target -cf - -C "$SRC_ROOT/packages/keytrans-v2" . \
    | tar -xf - -C "$CANONICAL_ROOT/packages/keytrans-v2"
  for crate in spqr; do
    mkdir -p "$CANONICAL_ROOT/vendor/signal/$crate"
    tar --exclude=./target -cf - -C "$SRC_ROOT/vendor/signal/$crate" . | tar -xf - -C "$CANONICAL_ROOT/vendor/signal/$crate"
  done
  # mp4san/webpsan (MIT, NOTICE §5) are vendored at vendor/mp4san.
  tar --exclude=./target --exclude=./.git -cf - -C "$SRC_ROOT/vendor/mp4san" . \
    | tar -xf - -C "$CANONICAL_ROOT/vendor/mp4san"
}

report() {
  local label="$1" file="$2"
  printf '%-46s %10s byte  %s\n' "$label" "$(wc -c < "$file" | tr -d '[:space:]')" "$(sha256_of "$file")"
}

echo "== canonical root: $CANONICAL_ROOT"
stage_tree

echo "== building from vendored source (toolchain from rust-toolchain.toml)…"
(cd "$CANONICAL_ROOT/packages/spqr-wasm" && ./build.sh >/tmp/nyx-repro-spqr.log 2>&1) \
  || { echo "GUARD FAILED: spqr-wasm build failed (see /tmp/nyx-repro-spqr.log)" >&2; tail -20 /tmp/nyx-repro-spqr.log >&2; exit 1; }
(cd "$CANONICAL_ROOT/packages/keytrans-wasm-v2" && ./build.sh >/tmp/nyx-repro-keytrans-v2.log 2>&1) \
  || { echo "GUARD FAILED: keytrans-wasm-v2 build failed (see /tmp/nyx-repro-keytrans-v2.log)" >&2; tail -20 /tmp/nyx-repro-keytrans-v2.log >&2; exit 1; }
(cd "$CANONICAL_ROOT/packages/mediasan-wasm" && ./build.sh >/tmp/nyx-repro-mediasan.log 2>&1) \
  || { echo "GUARD FAILED: mediasan-wasm build failed (see /tmp/nyx-repro-mediasan.log)" >&2; tail -20 /tmp/nyx-repro-mediasan.log >&2; exit 1; }

SPQR_BUILT="$CANONICAL_ROOT/packages/spqr-wasm/dist/spqr.wasm"
KT_V2_BUILT="$CANONICAL_ROOT/packages/keytrans-wasm-v2/dist/keytrans-v2.wasm"
MEDIASAN_BUILT="$CANONICAL_ROOT/packages/mediasan-wasm/dist/mediasan.wasm"
SPQR_DIST="$SRC_ROOT/packages/spqr-wasm/dist/spqr.wasm"
KT_V2_DIST="$SRC_ROOT/packages/keytrans-wasm-v2/dist/keytrans-v2.wasm"
MEDIASAN_DIST="$SRC_ROOT/packages/mediasan-wasm/dist/mediasan.wasm"

echo "== build output"
report "spqr.wasm (canonical root)" "$SPQR_BUILT"
report "keytrans-v2.wasm (canonical root)" "$KT_V2_BUILT"
report "mediasan.wasm (canonical root)" "$MEDIASAN_BUILT"
RUSTC_VERSION="$(cd "$CANONICAL_ROOT/packages/spqr-wasm" && rustc --version)"

if [[ "$MODE" == "update" ]]; then
  mkdir -p "$(dirname "$SPQR_DIST")" "$(dirname "$KT_V2_DIST")" "$(dirname "$MEDIASAN_DIST")"
  cp "$SPQR_BUILT" "$SPQR_DIST"
  cp "$KT_V2_BUILT" "$KT_V2_DIST"
  cp "$MEDIASAN_BUILT" "$MEDIASAN_DIST"
  CANONICAL_ROOT="$CANONICAL_ROOT" RUSTC_VERSION="$RUSTC_VERSION" \
    SPQR_PIN="$(awk '$0 ~ /^Upstream:/ && index($0, "SparsePostQuantumRatchet") { found = 1 } found && $0 ~ /^Pinned commit:/ { print $3; exit }' "$SRC_ROOT/NOTICE")" \
    MEDIASAN_PIN="$(awk '$0 ~ /^Upstream:/ && index($0, "mp4san") { found = 1 } found && $0 ~ /^Pinned commit:/ { print $3; exit }' "$SRC_ROOT/NOTICE")" \
    SPQR_SHA="$(sha256_of "$SPQR_BUILT")" \
    KT_V2_SHA="$(sha256_of "$KT_V2_BUILT")" \
    MEDIASAN_SHA="$(sha256_of "$MEDIASAN_BUILT")" \
    SPQR_BYTES="$(wc -c < "$SPQR_BUILT" | tr -d '[:space:]')" \
    KT_V2_BYTES="$(wc -c < "$KT_V2_BUILT" | tr -d '[:space:]')" \
    MEDIASAN_BYTES="$(wc -c < "$MEDIASAN_BUILT" | tr -d '[:space:]')" \
    MANIFEST="$MANIFEST" node -e '
      const fs = require("fs");
      const manifest = {
        note: "Generated by scripts/wasm-repro-build.sh --update. Do not edit by hand: the hashes here are the contract between the COMMITTED binary and the vendored source that can be rebuilt (see CONTRIBUTING, NOTICE, docs/33 §33.10).",
        canonicalRoot: process.env.CANONICAL_ROOT,
        toolchain: "1.95.0",
        rustc: process.env.RUSTC_VERSION,
        artifacts: [
          { path: "packages/spqr-wasm/dist/spqr.wasm", bytes: Number(process.env.SPQR_BYTES), sha256: process.env.SPQR_SHA, source: `vendor/signal/spqr@${process.env.SPQR_PIN}` },
          { path: "packages/keytrans-wasm-v2/dist/keytrans-v2.wasm", bytes: Number(process.env.KT_V2_BYTES), sha256: process.env.KT_V2_SHA, source: "packages/keytrans-v2@nyx-kt-v2-fork (NOTICE §2)" },
          { path: "packages/mediasan-wasm/dist/mediasan.wasm", bytes: Number(process.env.MEDIASAN_BYTES), sha256: process.env.MEDIASAN_SHA, source: `vendor/mp4san@${process.env.MEDIASAN_PIN}` }
        ]
      };
      fs.writeFileSync(process.env.MANIFEST, JSON.stringify(manifest, null, 2) + "\n");
      console.log(`manifest updated: ${process.env.MANIFEST}`);
    '
  echo "== done (--update): dist/*.wasm + manifest are synced. Commit both together."
  exit 0
fi

# --verify
if [[ ! -f "$MANIFEST" ]]; then
  echo "GUARD FAILED: $MANIFEST_REL is missing — run: bash scripts/wasm-repro-build.sh --update" >&2
  exit 1
fi

failed=0
while IFS=$'\t' read -r rel expected built; do
  if [[ ! -f "$SRC_ROOT/$rel" ]]; then
    echo "GUARD FAILED: $rel is missing from the working tree — a committed artifact is gone." >&2
    failed=1
    continue
  fi
  actual="$(sha256_of "$built")"
  disk="$(sha256_of "$SRC_ROOT/$rel")"
  if [[ "$actual" != "$expected" ]]; then
    echo "GUARD FAILED: the build result does NOT match the manifest for $rel" >&2
    echo "  manifest : $expected" >&2
    echo "  built    : $actual" >&2
    failed=1
  elif [[ "$disk" != "$expected" ]]; then
    echo "GUARD FAILED: the committed binary does NOT match the manifest for $rel" >&2
    echo "  manifest : $expected" >&2
    echo "  on disk  : $disk" >&2
    failed=1
  else
    echo "ok: $rel — committed binary = build result from vendored source ($expected)"
  fi
done < <(MANIFEST="$MANIFEST" SPQR_BUILT="$SPQR_BUILT" KT_V2_BUILT="$KT_V2_BUILT" MEDIASAN_BUILT="$MEDIASAN_BUILT" node -e '
  const m = JSON.parse(require("fs").readFileSync(process.env.MANIFEST, "utf8"));
  const built = { "packages/spqr-wasm/dist/spqr.wasm": process.env.SPQR_BUILT, "packages/keytrans-wasm-v2/dist/keytrans-v2.wasm": process.env.KT_V2_BUILT, "packages/mediasan-wasm/dist/mediasan.wasm": process.env.MEDIASAN_BUILT };
  for (const a of m.artifacts) console.log([a.path, a.sha256, built[a.path]].join("\t"));
')

if [[ "$failed" -ne 0 ]]; then
  cat >&2 <<'EOF'

This means one of two things:
  1. The vendored source changed without rebuilding the artifact → run
     `bash scripts/wasm-repro-build.sh --update` then commit `.wasm` + manifest.
  2. A change made the build non-deterministic again (rustc version,
     remap flags, another embedded path). Fix the cause — do NOT just
     refresh the manifest hash to make CI green; that removes all value
     from this verification.
EOF
  exit 1
fi

echo "every WASM artifact is reproducible from vendored source ($RUSTC_VERSION)."
