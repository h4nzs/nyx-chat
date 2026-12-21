#!/usr/bin/env bash
# Build the raw WASM wrapper for the vendored `mp4san` and `webpsan` crates.
#
# The default source is `vendor/mp4san` (MIT, NOTICE §5), so a clean clone
# builds with no checkout outside the repo. Override it to chase a new pin:
#
#   MEDIASAN_ROOT=/path/to/mp4san ./build.sh
#
# Output: dist/mediasan.wasm (raw module, no wasm-bindgen/wasm-pack).
# The artifact hash is recorded in `packages/wasm-artifacts.json`; CI rebuilds
# it through `scripts/wasm-repro-build.sh --verify`.
set -euo pipefail

cd "$(dirname "$0")"

REPO_ROOT="$(cd ../.. && pwd)"
MEDIASAN_ROOT="${MEDIASAN_ROOT:-$REPO_ROOT/vendor/mp4san}"

if [[ "$REPO_ROOT" != "${NYX_WASM_REPRO_ROOT:-/tmp/nyx-wasm-repro}" ]]; then
  echo "⚠️  Building in $REPO_ROOT, not the canonical root for CI verification." >&2
  echo "    This artifact will NOT match packages/wasm-artifacts.json (CI red)." >&2
  echo "    For a verified artifact: bash scripts/wasm-repro-build.sh --update" >&2
fi
if [[ ! -f "$MEDIASAN_ROOT/Cargo.toml" ]]; then
  echo "❌ mp4san source not found at: $MEDIASAN_ROOT" >&2
  echo "   Restore vendor/mp4san (pin in NOTICE) or set MEDIASAN_ROOT." >&2
  exit 1
fi

rustup target add wasm32-unknown-unknown >/dev/null 2>&1 || true

sed "s|__MEDIASAN_ROOT__|$MEDIASAN_ROOT|" Cargo.toml.in > Cargo.toml

CARGO_HOME_DIR="${CARGO_HOME:-$HOME/.cargo}"
RUSTUP_HOME_DIR="${RUSTUP_HOME:-$HOME/.rustup}"
RUSTFLAGS_REPRO="--remap-path-prefix=$MEDIASAN_ROOT=/nyx-vendor/mp4san"
RUSTFLAGS_REPRO="$RUSTFLAGS_REPRO --remap-path-prefix=$REPO_ROOT=/nyx"
RUSTFLAGS_REPRO="$RUSTFLAGS_REPRO --remap-path-prefix=$CARGO_HOME_DIR=/cargo"
RUSTFLAGS_REPRO="$RUSTFLAGS_REPRO --remap-path-prefix=$RUSTUP_HOME_DIR=/rustup"

mkdir -p dist
RUSTFLAGS="$RUSTFLAGS_REPRO" cargo build --release --locked --target wasm32-unknown-unknown

cp target/wasm32-unknown-unknown/release/nyx_mediasan_wasm.wasm dist/mediasan.wasm
echo "rustc: $(rustc --version)"
ls -l dist/mediasan.wasm
sha256sum dist/mediasan.wasm
