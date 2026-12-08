# Pass 5 — Scope, method, constraints

Date: 2026-11-01. Base: `537c432b` ("fix(audit): validate participant evidence anchor
and limit read sidecar streams") in `main`.

Previous reports are read first (`AUDIT_REPORT.md`, `pass-2/*`, `pass-3/*`,
`pass-4/*`). Pass 5 **doesn't** repeat findings that have already been covered, and
prioritize:

1. Verify repair pass 4 (N4-01, N4-02, N4-03) by reading the code
   change, then look for new bugs introduced;
2. pass areas 1–4 state **unread**: SPQR braid path in the client
   (`spqrWire.ts`, `spqrNegotiation.ts`, `spqrSession.ts`, `spqrRatchet.ts`,
   `spqrState.ts`, integrasi `crypto.ts` + `crypto.worker.ts`), `packages/spqr-wasm`,
and `routes/auth.ts`;
3. special focus of this pass: **ratchet v2 (braid SPQR)** — the only crypto path
   unread production, and the only place where the wire format
   new coexist with v1 frozen format.

## Method

- Diff `537c432b` read per file; each fix is matched against **data
  client sent** (standard base64 encoding vs base64url, `includeSelf`) and
  with **another path writing the same table/file**.
- For SPQR: path read from wire down — `spqrWire` (parser header) →
  `spqrNegotiation` (version decision) → `spqrSession` (braid step) →
  `spqrRatchet` (ABI WASM) → `crypto.worker` (op) → `crypto.ts` (kirim/terima) →
`messagePipeline` (session initialization). Any “fail-closed” claims are searched
  the caller, not just the comment.
- Production integration checked with grep usage (`spqrSendStep`,
  `parseSpqrHeader`, `ackV`, `deleteSpqrState`, `peerAckRatchetVersion`), then
the function body is read.
- The five riskiest "Verified-OK" claims were independently double-checked:
  (a) declaration of a sealed payload only version; (b) v2 header never
  read as v1; (c) kill switch stops send/advertisement but not read;
  (d) transaksionalitas state braid; (e) batas wire frame braid.

## Which is executed on this pass

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | **exit 0** |
| `npx tsc --noEmit` (web) | **exit 0** |
| `npx oxlint server/src web/src` | **0 error**, 230 warning (`no-unused-vars`) |
| `pnpm --filter nyx-server run test` | **779 tests, 777 passes, 0 fails, 2 skips** |
| `vitest run` 6 SPQR files (wire, session, ratchet, state, negotiation, messagePath) | **69 tests, 69 passes** (15.8 s) |

## What is NOT executed (limitations)

- `cargo test` on `packages/spqr-wasm` and sidecar; the entire Rust statement in
  this report is from reading the code, not executing it.
- E2E `spqr.spec.ts` (includes rollback of two real clients) — needs sidecar +
  Chrome full build.
- `pnpm audit --prod` (F-13, needs network), Go KT test, drill, DR oracle, fuzz.
- full `routes/auth.ts`, detailed `packages/keytrans-wasm-v2`, `metrics.rs`.
- Fuzz framing transport campaign is not rerun.
