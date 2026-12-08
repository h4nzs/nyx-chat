# packages/spqr-wasm — pembungkus WASM ratchet SPQR (docs/33)

Thin packaging for crate [`spqr`](https://github.com/signalapp/SparsePostQuantumRatchet)
(SparsePostQuantumRatchet, AGPL-3.0) pinned in `docs/30` §30.2. The artifact
used `web/src/lib/spqrRatchet.ts` as **message-key generator** ratchet path
v2 (PQ forward security **and** post-compromise security).

## Why raw WASM (without `wasm-bindgen`/`wasm-pack`)

- Toolchain required is only `cargo` + target `wasm32-unknown-unknown` — no
  there is step `wasm-bindgen`, no additional NPM dependencies, no JS glue
  which comes into the bundle and must be checked.
- Its ABI is intentionally primitive (scratch buffer + numeric result code), so it's modular
  it can't "leak" into JS via bindings that we don't review.
- **Host injected entropy**: `getrandom` redirected to backend `custom`
  (`--cfg getrandom_backend="custom"`) and filled from scratch input
  (`spqr_seed_entropy`). In production the random bytes come from
  `crypto.getRandomValues`; WASM module does not contact anything.

## Building

```bash
cd packages/spqr-wasm
./build.sh                                  # crate ter-vendor (vendor/signal/spqr)
SPQR_CRATE_PATH=~/signal/SparsePostQuantumRatchet ./build.sh   # another checkout (chase the pin)
# → dist/spqr.wasm
```

Prerequisites: `rustup target add wasm32-unknown-unknown` and `protoc`
(build-dependency `spqr` uses `prost-build`). The default source is copy
vendored at `vendor/signal/spqr` (see `vendor/README.md`); without clones
Signals outside the repo build work. Build takes time (LTO, `codegen-units = 1`).

`Cargo.toml` **generated** by `build.sh` from `Cargo.toml.in` because it contains the
crate path is selected, so it is not committed. `Cargo.lock` is also committed so
that the build is reproducible. `dist/spqr.wasm` **committed** (exception in
`.gitignore`) as a ready-to-use artifact; if it is lost, the WASM test is skipped and
capability `spqr-ratchet` lost its implementation.

## ABI

| Export | Arti |
|---|---|
| `spqr_in_ptr()` / `spqr_out_ptr()` / `spqr_out_len()` | address & length of scratch buffer |
| `spqr_seed_entropy(len)` | fill the host entropy buffer from `len` first byte of scratch input |
| `spqr_empty_state()` | empty state (reference) |
| `spqr_current_version(len)` | `0` = V0, `1` = V1, `100` = still negotiating |
| `spqr_initial_state(auth_key_len, direction, version, min_version)` | initial state |
| `spqr_send(state_len, entropy_len)` | framed `{state, msg, key}` |
| `spqr_recv(state_len, msg_len)` | `{state, key}` ber-frame |

Framing output — `send`: `u32 state_len | state | u32 msg_len | msg | u8 key_present | u32 key_len | key`;
`recv`: `u32 state_len | state | u8 key_present | u32 key_len | key`.

All exports return `i32`: `0` success, `1` error crate, `3` no arguments
valid, `4` entropy exhausted/not injected. The module has **zero imports** (test-protected).

> ⚠️ The memory access order is part of the contract: `spqr_in_ptr()` first
> called triggers lazy allocation +`memory.grow`, and grow **releases** ArrayBuffer
> which is already held. The memory getter must be called first and is `memory.buffer`
> read last (see comment in `web/src/lib/spqrRatchet.ts`).

## Test & benchmark

```bash
pnpm --filter nyx-web run test -- src/lib/__tests__/spqrRatchet.test.ts
NYX_BENCH=1 pnpm --filter nyx-web run bench:spqr
```

Test uses real build modules and locks 10 properties (ABI without
import, version negotiation, message-key agreement, deterministic host entropy,
less entropy → `SpqrError(4)`, fuzz, lost 1..N−1 messages, outgoing delivery
sequence, two-way loss). If `dist/spqr.wasm` is not present, the suite is skipped
(not failure).
