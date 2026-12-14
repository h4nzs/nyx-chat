#!/usr/bin/env bash
# Re-vendor the Signal code into `vendor/`.
#
# Why `vendor/` exists: one clone of this repo builds everything (CI too, with no
# local checkout), and the code in use can be reviewed in place. The pins stay
# recorded in `NOTICE` and `docs/30` §30.2; this script keeps `vendor/` matching them.
#
# Usage:
#   scripts/vendor-signal.sh                  # uses $HOME/signal, checks the pinned commit
#   SIGNAL_ROOT=/path/other scripts/vendor-signal.sh
#   scripts/vendor-signal.sh --force          # continue even on a commit mismatch
#
# Afterwards: rebuild the WASM artifacts (`packages/spqr-wasm/build.sh`; the KT v2
# verifier is the local fork `packages/keytrans-v2`, not vendored Signal code) and
# commit `vendor/` with the artifacts. For Go: `cd server/kt-query && go mod vendor`.
set -euo pipefail

PIN_SPQR="06959b4708f9b7b1e94d0f8cc835f3958c077e94"
PIN_KT_SERVER="30b7a2a40604fbe04545d47f26e4c5a35f5d3161"
PIN_KT_AUDITOR="13a9126a63081c189de8422bb2e7dca770adec9f"

SIGNAL_ROOT="${SIGNAL_ROOT:-$HOME/signal}"
FORCE=0
[[ "${1:-}" == "--force" ]] && FORCE=1

cd "$(dirname "$0")/.."
REPO_ROOT="$(pwd)"

fail() { echo "GAGAL: $*" >&2; exit 1; }

check_pin() {
  local dir="$1" pin="$2" name="$3" head
  [[ -d "$dir/.git" ]] || fail "$name tidak ditemukan di $dir (set SIGNAL_ROOT / clone dulu)"
  head="$(git -C "$dir" rev-parse HEAD)"
  if [[ "$head" != "$pin" ]]; then
    if [[ "$FORCE" -eq 1 ]]; then
      echo "PERINGATAN: $name di commit $head, bukan pin $pin (--force)" >&2
    else
      fail "$name di commit $head, bukan pin $pin. Checkout dulu commit pin itu, atau jalankan ulang dengan --force."
    fi
  fi
}

# 1. The `spqr` crate, copied whole (src, benches, proofs, build.rs, metadata). It is
#    self-contained (dev-dependency `spqr = { path = "." }`), so its manifest needs
#    no change.
SPQR_SRC="$SIGNAL_ROOT/SparsePostQuantumRatchet"
check_pin "$SPQR_SRC" "$PIN_SPQR" "SparsePostQuantumRatchet"

SPQR_DST="$REPO_ROOT/vendor/signal/spqr"
rm -rf "$SPQR_DST"
mkdir -p "$SPQR_DST"
# `Cargo.lock` is copied as is (upstream commits it). Never let cargo in this
# directory rewrite the lock: that makes the copy differ from the pin with no code
# change (it happened: `cargo test` inside vendor/ bumped some dependency versions in
# the committed lock).
for item in Cargo.toml Cargo.lock build.rs LICENSE README.md SECURITY.md src benches proofs; do
  [[ -e "$SPQR_SRC/$item" ]] || fail "SparsePostQuantumRatchet/$item tidak ada"
  cp -R "$SPQR_SRC/$item" "$SPQR_DST/"
done
echo "vendor: spqr      -> $SPQR_DST ($(du -sh "$SPQR_DST" | cut -f1))"

# 2. Provenance note inside vendor/
{
  cat <<EOF
# \`vendor/signal\` — kode Signal yang dipakai apa adanya

Dihasilkan \`scripts/vendor-signal.sh\` (jangan disunting tangan). Lisensi,
atribusi, dan daftar artefak yang dikirim ada di [\`NOTICE\`](../../NOTICE).

| Direktori | Upstream | Commit | Catatan |
|---|---|---|---|
| \`spqr/\` | https://github.com/signalapp/SparsePostQuantumRatchet | \`$PIN_SPQR\` | crate \`spqr\` v1.6.0 disalin utuh (\`src\`, \`benches\`, \`proofs\`, \`build.rs\`, \`Cargo.lock\` upstream apa adanya) |
| \`../../server/kt-query/vendor/\` | https://github.com/signalapp/key-transparency-server | \`$PIN_KT_SERVER\` | dihasilkan \`go mod vendor\`, bukan oleh skrip ini |
| \`../../server/kt-query/cmd/nyx-kt-auditor-v2/testdata/\` | https://github.com/signalapp/key-transparency-auditor | \`$PIN_KT_AUDITOR\` | hanya test vector + referensi port Go; kode Java tidak di-vendor |

Semua dipakai **tanpa patch**: perubahan perilaku harus datang dari naiknya
pin, bukan suntingan di sini (jangan jalankan \`cargo\` di dalam direktori
vendor — itu menulis ulang \`Cargo.lock\`/\`target/\`; gunakan salinan lain bila
perlu). Rebuild artefak WASM:

\`\`\`bash
(cd packages/spqr-wasm && ./build.sh)          # SPQR_CRATE_PATH=... untuk checkout lain
# Verifier KT v2 dibangun dari fork lokal packages/keytrans-v2 (bukan vendor Signal):
(cd packages/keytrans-wasm-v2 && ./build.sh)
\`\`\`

Setelah pin naik: jalankan \`scripts/vendor-signal.sh\`, rebuild artefak, lalu
commit \`vendor/\`, \`dist/*.wasm\`, dan pembaruan \`NOTICE\` + \`docs/30\` §30.2
dalam satu perubahan.
EOF
} > "$REPO_ROOT/vendor/README.md"

echo
echo "Selesai. Total vendor Rust: $(du -sh "$REPO_ROOT/vendor" | cut -f1)"
echo "Langkah berikutnya: rebuild artefak WASM, lalu (bila perlu) 'go mod vendor' di server/kt-query."
