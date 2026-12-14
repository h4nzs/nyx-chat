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
  *) echo "pemakaian: $0 [--verify|--update]" >&2; exit 2 ;;
esac

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

# Copy only what the builder needs: no `target/` (hundreds of MB) and no
# `Cargo.toml` or dist from an earlier build.
stage_tree() {
  rm -rf "$CANONICAL_ROOT"
  mkdir -p "$CANONICAL_ROOT/packages" "$CANONICAL_ROOT/vendor/signal"
  for pkg in spqr-wasm keytrans-wasm-v2; do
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
}

report() {
  local label="$1" file="$2"
  printf '%-46s %10s byte  %s\n' "$label" "$(wc -c < "$file" | tr -d '[:space:]')" "$(sha256_of "$file")"
}

echo "== root kanonik: $CANONICAL_ROOT"
stage_tree

echo "== membangun dari sumber ter-vendor (toolchain dari rust-toolchain.toml)…"
(cd "$CANONICAL_ROOT/packages/spqr-wasm" && ./build.sh >/tmp/nyx-repro-spqr.log 2>&1) \
  || { echo "GUARD GAGAL: build spqr-wasm gagal (lihat /tmp/nyx-repro-spqr.log)" >&2; tail -20 /tmp/nyx-repro-spqr.log >&2; exit 1; }
(cd "$CANONICAL_ROOT/packages/keytrans-wasm-v2" && ./build.sh >/tmp/nyx-repro-keytrans-v2.log 2>&1) \
  || { echo "GUARD GAGAL: build keytrans-wasm-v2 gagal (lihat /tmp/nyx-repro-keytrans-v2.log)" >&2; tail -20 /tmp/nyx-repro-keytrans-v2.log >&2; exit 1; }

SPQR_BUILT="$CANONICAL_ROOT/packages/spqr-wasm/dist/spqr.wasm"
KT_V2_BUILT="$CANONICAL_ROOT/packages/keytrans-wasm-v2/dist/keytrans-v2.wasm"
SPQR_DIST="$SRC_ROOT/packages/spqr-wasm/dist/spqr.wasm"
KT_V2_DIST="$SRC_ROOT/packages/keytrans-wasm-v2/dist/keytrans-v2.wasm"

echo "== hasil build"
report "spqr.wasm (root kanonik)" "$SPQR_BUILT"
report "keytrans-v2.wasm (root kanonik)" "$KT_V2_BUILT"
RUSTC_VERSION="$(cd "$CANONICAL_ROOT/packages/spqr-wasm" && rustc --version)"

if [[ "$MODE" == "update" ]]; then
  mkdir -p "$(dirname "$SPQR_DIST")" "$(dirname "$KT_V2_DIST")"
  cp "$SPQR_BUILT" "$SPQR_DIST"
  cp "$KT_V2_BUILT" "$KT_V2_DIST"
  CANONICAL_ROOT="$CANONICAL_ROOT" RUSTC_VERSION="$RUSTC_VERSION" \
    SPQR_PIN="$(awk '$0 ~ /^Upstream:/ && index($0, "SparsePostQuantumRatchet") { found = 1 } found && $0 ~ /^Pinned commit:/ { print $3; exit }' "$SRC_ROOT/NOTICE")" \
    SPQR_SHA="$(sha256_of "$SPQR_BUILT")" \
    KT_V2_SHA="$(sha256_of "$KT_V2_BUILT")" \
    SPQR_BYTES="$(wc -c < "$SPQR_BUILT" | tr -d '[:space:]')" \
    KT_V2_BYTES="$(wc -c < "$KT_V2_BUILT" | tr -d '[:space:]')" \
    MANIFEST="$MANIFEST" node -e '
      const fs = require("fs");
      const manifest = {
        note: "Dibuat scripts/wasm-repro-build.sh --update. Jangan diedit tangan: hash di sini adalah kontrak antara biner yang DI-COMMIT dan sumber ter-vendor yang bisa dibangun ulang (lihat CONTRIBUTING, NOTICE, docs/33 §33.10).",
        canonicalRoot: process.env.CANONICAL_ROOT,
        toolchain: "1.95.0",
        rustc: process.env.RUSTC_VERSION,
        artifacts: [
          { path: "packages/spqr-wasm/dist/spqr.wasm", bytes: Number(process.env.SPQR_BYTES), sha256: process.env.SPQR_SHA, source: `vendor/signal/spqr@${process.env.SPQR_PIN}` },
          { path: "packages/keytrans-wasm-v2/dist/keytrans-v2.wasm", bytes: Number(process.env.KT_V2_BYTES), sha256: process.env.KT_V2_SHA, source: "packages/keytrans-v2@nyx-kt-v2-fork (docs/35 §35.7)" }
        ]
      };
      fs.writeFileSync(process.env.MANIFEST, JSON.stringify(manifest, null, 2) + "\n");
      console.log(`manifest diperbarui: ${process.env.MANIFEST}`);
    '
  echo "== selesai (--update): dist/*.wasm + manifest sudah disinkronkan. Commit keduanya bersama."
  exit 0
fi

# --verify
if [[ ! -f "$MANIFEST" ]]; then
  echo "GUARD GAGAL: $MANIFEST_REL tidak ada — jalankan: bash scripts/wasm-repro-build.sh --update" >&2
  exit 1
fi

failed=0
while IFS=$'\t' read -r rel expected built; do
  if [[ ! -f "$SRC_ROOT/$rel" ]]; then
    echo "GUARD GAGAL: $rel tidak ada di working tree — artefak yang di-commit hilang." >&2
    failed=1
    continue
  fi
  actual="$(sha256_of "$built")"
  disk="$(sha256_of "$SRC_ROOT/$rel")"
  if [[ "$actual" != "$expected" ]]; then
    echo "GUARD GAGAL: hasil build TIDAK cocok manifest untuk $rel" >&2
    echo "  manifest : $expected" >&2
    echo "  dibangun : $actual" >&2
    failed=1
  elif [[ "$disk" != "$expected" ]]; then
    echo "GUARD GAGAL: biner yang di-commit TIDAK cocok manifest untuk $rel" >&2
    echo "  manifest : $expected" >&2
    echo "  di disk  : $disk" >&2
    failed=1
  else
    echo "ok: $rel — biner yang di-commit = hasil build dari sumber ter-vendor ($expected)"
  fi
done < <(MANIFEST="$MANIFEST" SPQR_BUILT="$SPQR_BUILT" KT_V2_BUILT="$KT_V2_BUILT" node -e '
  const m = JSON.parse(require("fs").readFileSync(process.env.MANIFEST, "utf8"));
  const built = { "packages/spqr-wasm/dist/spqr.wasm": process.env.SPQR_BUILT, "packages/keytrans-wasm-v2/dist/keytrans-v2.wasm": process.env.KT_V2_BUILT };
  for (const a of m.artifacts) console.log([a.path, a.sha256, built[a.path]].join("\t"));
')

if [[ "$failed" -ne 0 ]]; then
  cat >&2 <<'EOF'

Artinya salah satu dari dua hal:
  1. Sumber ter-vendor berubah tanpa artefak di-build ulang → jalankan
     `bash scripts/wasm-repro-build.sh --update` lalu commit `.wasm` + manifest.
  2. Ada perubahan yang membuat build tidak lagi deterministik (versi rustc,
     flag remap, path lain yang tersemat). Perbaiki penyebabnya — JANGAN
     sekadar memperbarui hash manifest untuk membuat CI hijau; itu menghapus
     seluruh nilai verifikasi ini.
EOF
  exit 1
fi

echo "semua artefak WASM reprodusibel dari sumber ter-vendor ($RUSTC_VERSION)."
