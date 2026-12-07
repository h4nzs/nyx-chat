# Pass 4 — Cakupan, metode, batasan

Date: 2026-11-01. Base: `7395c91e` ("fix(audit): close pass-3 findings and
turn on ratchet with participant proof") in `main`.

Previous reports are read first (`AUDIT_REPORT.md`, `pass-2/*`, `pass-3/*`).
Pass 4 **doesn't** repeat findings already covered, and prioritizes:

1. verify each pass 3 repair claim by reading the changed code;
2. look for new bugs that the fix introduces — especially on **trust
   new anchor** (`SessionKey.issuedByServer`) and the path that wrote it;
3. areas that pass 1–3 state **unread**: Rust sidecar
   (`server/transport-sidecar`), `packages/spqr-wasm`, WASM KT, and
`routes/auth.ts` full;
4. special focus of this pass: **transport & sidecar Rust** (the only layer
   the previous three passes were never read, and the only NYX process
   which accepts direct connections from the internet without Express in front of it).

## Metode

- Diff `7395c91e` read per file. Each fix is matched against **data
  that the client actually writes** and with **another path that writes the table
  the same** — not with comments or tests. This is what found N4-01: endpoint
  The guard (ratchet) is now tight, but the endpoint writes the anchor
  the same (conversation creation) is not validated at all.
- For sidecar: `protocol.rs` full read (502 lines, including entire test),
  then `main.rs` on the auth line (ticket + BWH), bidi, uni, datagram, and
  QUIC configuration. Framing decisions are matched to the client
  (`web/src/workers/transport.worker.ts`).
- The five riskiest "Verified-OK" claims were independently double-checked:
  (a) JWT sidecar (algorithm, `exp`, no backup secret), (b) 32 KB limit
  before allocation, (c) gate guard ratchet sequence, (d) view-once calculation
  "everything has opened", (e) OTPK consumption on both lines.

## Which is executed on this pass

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | **exit 0** |
| `npx oxlint server/src web/src` | **0 error**, 230 warning (`no-unused-vars`) |
| `pnpm --filter nyx-server run test` | **775 tests, 773 passes, 0 fails, 2 skips** (70.7 s) |
| `vitest run` (pqHandshake, x3dhOracleVectors, x3dhOracleInterop) | **3 files, 17 tests, 17 passes** (10.4 s) |

## What is NOT executed (limitations)

- **`cargo test` / `cargo clippy` / `cargo audit`**: not executed. Entire
  the sidecar finding in `30-sidecar.md` comes from **reading the code**, not from
  execution or reproduction.
- E2E Playwright and WebTransport E2E (need Postgres/Redis/sidecar/coturn),
  58 Go KT tests, drill backup/alert/load/fuzz, DR oracle.
- `pnpm audit --prod`: need network. F-13 status remains **unverified**
since pass 1.
- `routes/auth.ts` (1875 lines): register/login/recovery/PoW remains unread
  full; only the token path is grep.
- `packages/spqr-wasm` (Rust), `spqrRatchet.ts`, and WASM KT
  (`packages/keytrans-wasm-v2`) not read — remains coverage debt.
- ML-DSA / X-Wing primitives in `packages/shared` are used as primitives, no
  diaudit ulang.
