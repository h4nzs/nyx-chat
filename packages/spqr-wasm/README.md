# packages/spqr-wasm — SPQR ratchet WASM wrapper (docs/33)

Thin packaging for crate [`spqr`](https://github.com/signalapp/SparsePostQuantumRatchet)
(SparsePostQuantumRatchet, AGPL-3.0) pinned in `NOTICE`. The artifact is used by
`web/src/lib/spqrRatchet.ts` as the **message-key generator** for the ratchet path
v2 (PQ forward security **and** post-compromise security).

## Why raw WASM (without `wasm-bindgen`/`wasm-pack`)

- The required toolchain is only `cargo` and the `wasm32-unknown-unknown` target — there
  is no `wasm-bindgen` step, no additional NPM dependencies, and no JS glue that enters
  the bundle and must be checked.
- Its ABI is intentionally primitive (scratch buffer + numeric result code), so it
  cannot "leak" into JS through bindings that we do not review.
- **Host-injected entropy**: `getrandom` is redirected to the `custom` backend
  (`--cfg getrandom_backend="custom"`) and filled from the input scratch
  (`spqr_seed_entropy`). In production the random bytes come from
  `crypto.getRandomValues`; the WASM module contacts nothing.

## Building

```bash
cd packages/spqr-wasm
./build.sh                                  # vendored crate (vendor/signal/spqr)
SPQR_CRATE_PATH=/path/to/SparsePostQuantumRatchet ./build.sh   # another checkout (chase the pin)
# → dist/spqr.wasm
```

Prerequisites: `rustup target add wasm32-unknown-unknown` and `protoc`
(the `spqr` build dependency uses `prost-build`). The default source is the copy
vendored at `vendor/signal/spqr` (see `vendor/README.md`); builds work without a
Signal checkout outside the repo. The build takes time (LTO, `codegen-units = 1`).

`Cargo.toml` is **generated** by `build.sh` from `Cargo.toml.in` because it contains
the selected crate path, so it is not committed. `Cargo.lock` is also committed to keep
the build reproducible. `dist/spqr.wasm` is **committed** (an exception in
`.gitignore`) as a ready-to-use artifact; if it is lost, the WASM test is skipped and
the `spqr-ratchet` capability loses its implementation.

## ABI

| Export | Meaning |
|---|---|
| `spqr_in_ptr()` / `spqr_out_ptr()` / `spqr_out_len()` | address and length of the scratch buffer |
| `spqr_seed_entropy(len)` | fill the host entropy buffer from the first `len` bytes of scratch input |
| `spqr_empty_state()` | empty state (reference) |
| `spqr_current_version(len)` | `0` = V0, `1` = V1, `100` = still negotiating |
| `spqr_initial_state(auth_key_len, direction, version, min_version)` | initial state |
| `spqr_send(state_len, entropy_len)` | framed `{state, msg, key}` |
| `spqr_recv(state_len, msg_len)` | framed `{state, key}` |

Output framing — `send`: `u32 state_len | state | u32 msg_len | msg | u8 key_present | u32 key_len | key`;
`recv`: `u32 state_len | state | u8 key_present | u32 key_len | key`.

All exports return `i32`: `0` success, `1` crate error, `3` invalid arguments,
`4` entropy exhausted/not injected. The module has **zero imports** (protected by a test).

> ⚠️ The memory access order is part of the contract: calling `spqr_in_ptr()` first
> triggers lazy allocation +`memory.grow`, and growth **releases** the already-held
> ArrayBuffer. The memory getter must be called first and `memory.buffer` must be read
> last (see the comment in `web/src/lib/spqrRatchet.ts`).

## Test and benchmark

```bash
pnpm --filter nyx-web run test -- src/lib/__tests__/spqrRatchet.test.ts
NYX_BENCH=1 pnpm --filter nyx-web run bench:spqr
```

The test uses the real built module and locks 10 properties (ABI without imports,
version negotiation, message-key agreement, deterministic host entropy, less entropy →
`SpqrError(4)`, fuzz, lost 1..N−1 messages, outgoing delivery sequence, two-way loss).
If `dist/spqr.wasm` is not present, the suite is skipped (not a failure).
