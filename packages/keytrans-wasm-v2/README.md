# packages/keytrans-wasm-v2 — verifier Key Transparency v2 (docs/34, docs/35 §35.7)

WASM wrapper for crate `libsignal-keytrans-v2` (`packages/keytrans-v2`):
**modified NYX fork** of `libsignal/rust/keytrans` Signal (AGPL-3.0-only;
origins, pins, and modification list are in `NOTICE` §2) — tree head
has ML-DSA-65 and index `SHA-256("nyx-kt-v2-index" || searchKey)`, without ECVRF.
Use `web/src/lib/keyTransparencyV2.ts` / `ktBundleProof.ts` to verify
**search proof**, **monitor proof**, and **distinguished tree head** consistency
from KT logs — without trusting the server. Verifier v1 (ABI 1) has been removed
(`docs/38`); ABI 1 frames are rejected.

## Why raw WASM (without `wasm-bindgen`/`wasm-pack`)

- Only need `cargo` + target `wasm32-unknown-unknown`; there is no JS glue
  join the application bundle.
- **Zero import**: the module does not call any host functions.
- Protobuf is encoded/decoded **inside Rust** (prost), so the client doesn't need to
  protobuf parser and no intermediate formats to trust.

## Building

```bash
cd packages/keytrans-wasm-v2
./build.sh                                   # default source: packages/keytrans-v2 (in this repo)
KEYTRANS_V2_PATH=/path/lain ./build.sh       # crate libsignal-keytrans-v2 in another location
# → dist/keytrans-v2.wasm
```

Prerequisites: `rustup` (pinned toolchain `rust-toolchain.toml`), target
`wasm32-unknown-unknown`, and `protoc` (build-dependency crate uses
`prost-build`). `Cargo.toml` is generated `build.sh` from `Cargo.toml.in` → no
committed; `Cargo.lock` and `dist/keytrans-v2.wasm` are committed and maintained
`scripts/check-wasm-artifacts.sh` and `scripts/wasm-repro-build.sh --verify`.

## ABI

Source of truth: documentation in `src/lib.rs` (section "Framing v2"). Summary:

| Export | Arti |
|---|---|
| `kt_in_ptr()` / `kt_out_ptr()` | address of the input/output scratch buffer |
| `kt_run(input_len)` | execute one operation; results are written to scratch output |

Input frame (big-endian): `u8 op | u8 abi_version (REQUIRED 2) | u8 mode | u32 n_auditor_keys (n × (u32 len + ML-DSA-65 public key)) | u32 len + signature_key | u64 now_ms | u8 force_monitor | payload_a..d (u32 len + contents)`. **There is no VRF key field.**
Output frames: `u8 status | out_a..d | u32 len + error message`.

Operasi (`op`): 1 `verify_search`, 2 `verify_monitor`, 3 `verify_distinguished`,
4 `monitor_next`, 5 `condense_update`, 6 `monitor_build`.

All failures are returned as status/error messages — **no panic/trap**
(with `panic = "abort"` one panic shuts down the WASM instance, so input is validated
before entering the crate).

## Test & fixture

- Test client: `web/src/lib/__tests__/keyTransparencyV2.test.ts` and
  `ktBundleProofV2.test.ts`; test crate Rust: `packages/keytrans-v2/tests`.
- Fixture (`testdata/`) generated **true v2 log** deterministically
  (tree head timestamp is pinned so it doesn't expire); regeneration of `server/kt-query`:

```bash
go run ./cmd/kt-v2-fixtures -out ../../packages/keytrans-wasm-v2/testdata
```
