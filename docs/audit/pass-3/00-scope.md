# Pass 3 — Scope, method, constraints

Date: 2026-11-01. Base: `3a658719` ("fix(audit): close residual pass 2 — proof
participants per conversation, view-once recipient list, CSRF fail-closed") in `main`.

Previous reports are read first (`AUDIT_REPORT.md`, `pass-2/*`). Pass 3
**do not** repeat findings that have already been covered, and prioritize:

1. verify each repair pass 2 by reading the changed code, then
   matches it to **data the client actually wrote** (not comments
   or test);
2. look for new bugs that the fix introduces;
3. areas that pass 1 and 2 declare **unread**;
4. special focus of this pass: **crypto worker & handshake** (focus slot at prompt
   empty re-run; chosen because the previous two passes only touched the surface
   crypto via server route).

## Method

- Diff `3a658719` is read per file, then each **new trust anchor** is traced
  down to the path that wrote it. This is what found N3-01: gate pass 2 using
  `SessionKey` as proof of membership, and `SessionKey` is client writable
  for any `conversationId`/`deviceId`.
- Crypto path is read from inside to outside: handshake transcript → sign verification
  hand → decapsulation → derivation → state storage. Each primitive is searched
  the calling site, not just the definition.
- The five most risky "Verified-OK" claims are re-examined
  independent: (a) handshake transcript authentication v2, (b) no fallback v1,
  (c) nonce handling, (d) key material zeroization, (e) bonding
  `signingKeyV2` payload to bundle peer.

## Which is executed on this pass

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | exit 0 |
| `npx oxlint server/src web/src` | **0 error**, 230 warning (`no-unused-vars`) |
| `pnpm --filter nyx-server run test` | **764 tests, 762 passes, 0 fails, 2 skips** (79 s) |
| `vitest run` (pqHandshake, x3dhOracleVectors, x3dhOracleInterop) | lihat `10-delta.md` §E |

## What is NOT executed (limitations)

- E2E Playwright and WebTransport E2E (requires Postgres/Redis/sidecar/coturn).
- `cargo test/clippy/audit`, 58 Go KT tests, drill backup/alert/load/fuzz, DR
  oracle (`go run . -check`) — requires toolchain/network.
- `pnpm audit --prod`: need network. Pass 2 notes "No known vulnerabilities";
  I have **not yet** re-verified that status myself.
- `routes/auth.ts` (1875 lines): register/login/recovery/PoW remains unread
  full; only token patterns are grep.
- Unreadable crypto chemistry function body: `packages/spqr-wasm` (Rust),
  KT verification in WASM (`packages/keytrans-wasm-v2`), and ML-DSA arithmetic /
  X-Wing in `packages/shared` (used as a primitive, not re-audited).
- `web/src/components/*` besides `Lightbox.tsx`: pass 1 has swept all over
  `web/src` for XSS sinks; pass 3 does not repeat.
