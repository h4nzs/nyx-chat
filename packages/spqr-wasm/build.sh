#!/usr/bin/env bash
# Build the WASM wrapper for the `spqr` crate.
#
# The default source is the crate vendored in this repo (`vendor/signal/spqr`), so a
# clean clone builds without any Signal checkout outside it. Override it to another
# checkout (e.g. to chase a new pin before re-vendoring):
#
#   SPQR_CRATE_PATH=~/signal/SparsePostQuantumRatchet ./build.sh
#
# Output: dist/spqr.wasm (raw module, no wasm-bindgen/wasm-pack).
#
# REPRODUCIBLE. The artifact hash used to depend on the building machine's absolute
# paths, because rustc embeds source paths in the module (panic location file names +
# crate metadata). The hash of `packages/spqr-wasm/dist/spqr.wasm` therefore moved
# when the repo was cloned elsewhere (a build from /tmp gave 69c8d9f2…, the repo gave
# 62a72c14…), and CI could not prove that the binary sent to the browser came from the
# reviewed `vendor/signal/spqr`. So every absolute path is remapped to a fixed prefix
# (`/nyx`, `/cargo`, `/rustup`) and the toolchain is pinned (`rust-toolchain.toml`).
# The artifact and its hash are recorded in `packages/wasm-artifacts.json`;
# `scripts/check-wasm-artifacts.sh` checks that hash, and the CI `wasm` job rebuilds
# from vendor and compares.
#
# To update the artifact on purpose: run this build, then
# `node scripts/wasm-manifest.mjs --update`, and commit the `.wasm` plus the manifest
# together.
#
# Prerequisites: rustup (toolchain pinned by `rust-toolchain.toml`), protoc (a build
# dependency of `spqr` through prost-build).
set -euo pipefail

cd "$(dirname "$0")"

REPO_ROOT="$(cd ../.. && pwd)"
SPQR_CRATE_PATH="${SPQR_CRATE_PATH:-$REPO_ROOT/vendor/signal/spqr}"

# Honest warning: the artifact hash only matches the manifest when the build runs in
# the canonical root (`scripts/wasm-repro-build.sh`). Remapping is NOT enough — the
# cargo unit hash (which feeds the Rust symbol disambiguator) also contains the
# package's absolute path, so mangled symbols and link order differ even for identical
# code. See the long note in `scripts/wasm-repro-build.sh`.
if [[ "$REPO_ROOT" != "${NYX_WASM_REPRO_ROOT:-/tmp/nyx-wasm-repro}" ]]; then
  echo "⚠️  Membangun di $REPO_ROOT, bukan root kanonik untuk verifikasi CI." >&2
  echo "    Artefak ini TIDAK akan cocok dengan packages/wasm-artifacts.json (CI merah)." >&2
  echo "    Untuk artefak yang diverifikasi: bash scripts/wasm-repro-build.sh --update" >&2
fi
if [[ ! -f "$SPQR_CRATE_PATH/Cargo.toml" ]]; then
  echo "❌ Crate spqr tidak ditemukan di: $SPQR_CRATE_PATH" >&2
  echo "   Jalankan scripts/vendor-signal.sh (atau set SPQR_CRATE_PATH ke checkout SparsePostQuantumRatchet, pin docs/30 §30.2)." >&2
  exit 1
fi

command -v protoc >/dev/null || { echo "❌ protoc tidak ada di PATH (dibutuhkan prost-build)." >&2; exit 1; }

rustup target add wasm32-unknown-unknown >/dev/null 2>&1 || true

sed "s|__SPQR_PATH__|$SPQR_CRATE_PATH|" Cargo.toml.in > Cargo.toml

# Remap absolute paths to fixed prefixes. Order matters: the most specific prefix first
# (the vendored crate outside the repo), then the repo root, then the toolchain
# directories. Without this list the hash changes between machines and CI.
CARGO_HOME_DIR="${CARGO_HOME:-$HOME/.cargo}"
RUSTUP_HOME_DIR="${RUSTUP_HOME:-$HOME/.rustup}"
RUSTFLAGS_REPRO="--remap-path-prefix=$SPQR_CRATE_PATH=/nyx-vendor/spqr"
RUSTFLAGS_REPRO="$RUSTFLAGS_REPRO --remap-path-prefix=$REPO_ROOT=/nyx"
RUSTFLAGS_REPRO="$RUSTFLAGS_REPRO --remap-path-prefix=$CARGO_HOME_DIR=/cargo"
RUSTFLAGS_REPRO="$RUSTFLAGS_REPRO --remap-path-prefix=$RUSTUP_HOME_DIR=/rustup"

mkdir -p dist
# getrandom backend = custom: the host injects entropy through `spqr_seed_entropy`.
RUSTFLAGS="--cfg getrandom_backend=\"custom\" $RUSTFLAGS_REPRO" \
  cargo build --release --locked --target wasm32-unknown-unknown

cp target/wasm32-unknown-unknown/release/nyx_spqr_wasm.wasm dist/spqr.wasm
echo "rustc: $(rustc --version)"
ls -l dist/spqr.wasm
sha256sum dist/spqr.wasm
