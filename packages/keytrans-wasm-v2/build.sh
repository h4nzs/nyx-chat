#!/usr/bin/env bash
# Build the KT v2 verifier (`libsignal-keytrans-v2` wrapper, the NYX fork with
# ML-DSA-65 and a SHA-256 index).
#
# The source is `packages/keytrans-v2` (a fork inside this repo), so a clean clone
# builds without an outside checkout. Output: dist/keytrans-v2.wasm (raw module, no
# wasm-bindgen/wasm-pack).
#
# Prerequisites: rustup (toolchain pinned by `rust-toolchain.toml`), protoc (a build
# dependency through prost-build).
set -euo pipefail

cd "$(dirname "$0")"

REPO_ROOT="$(cd ../.. && pwd)"
KEYTRANS_V2_PATH="${KEYTRANS_V2_PATH:-$REPO_ROOT/packages/keytrans-v2}"

if [[ ! -f "$KEYTRANS_V2_PATH/Cargo.toml" ]]; then
  echo "❌ Crate libsignal-keytrans-v2 tidak ditemukan di: $KEYTRANS_V2_PATH" >&2
  exit 1
fi

command -v protoc >/dev/null || { echo "❌ protoc tidak ada di PATH (dibutuhkan prost-build)." >&2; exit 1; }

rustup target add wasm32-unknown-unknown >/dev/null 2>&1 || true

sed "s|__KEYTRANS_V2_PATH__|$KEYTRANS_V2_PATH|" Cargo.toml.in > Cargo.toml

# Remap absolute paths to fixed prefixes so the artifact hash does not depend on the
# machine.
CARGO_HOME_DIR="${CARGO_HOME:-$HOME/.cargo}"
RUSTUP_HOME_DIR="${RUSTUP_HOME:-$HOME/.rustup}"
RUSTFLAGS_REPRO="--remap-path-prefix=$KEYTRANS_V2_PATH=/nyx/packages/keytrans-v2"
RUSTFLAGS_REPRO="$RUSTFLAGS_REPRO --remap-path-prefix=$REPO_ROOT=/nyx"
RUSTFLAGS_REPRO="$RUSTFLAGS_REPRO --remap-path-prefix=$CARGO_HOME_DIR=/cargo"
RUSTFLAGS_REPRO="$RUSTFLAGS_REPRO --remap-path-prefix=$RUSTUP_HOME_DIR=/rustup"

mkdir -p dist
RUSTFLAGS="$RUSTFLAGS_REPRO" \
  cargo build --release --target wasm32-unknown-unknown

cp target/wasm32-unknown-unknown/release/nyx_keytrans_wasm_v2.wasm dist/keytrans-v2.wasm
echo "rustc: $(rustc --version)"
ls -l dist/keytrans-v2.wasm
sha256sum dist/keytrans-v2.wasm
