# Pass 6 — Delta report

Base: `537c432b` + **working tree** (fix pass 5 not yet committed).
Pass 1: `AUDIT_REPORT.md`. Pass 2–5: `pass-2/`…`pass-5/`.
New find: `20-findings.md`. Verify auth focus: `30-auth.md`.

## One paragraph summary

The three findings of pass 5 were fixed in the working tree and I verified them in the code:
obsolete paragraph in `spqrRatchet.ts` replaced actual status, SPQR suite now
**fail** (not silent skip) if `dist/spqr.wasm` does not exist, and comment
uni sidecar limit corrected to correct behavior. N5-01 (order v2
cross-era without archive) remains **open** — that's a protocol decision, not a patch.
New focus — `routes/auth.ts` which six passes just grep — **didn't find
Critical/High** gap: refresh rotation, ML-DSA recovery with one-time nonce,
QR linking, UV-required WebAuthn, and PoW are all properly gated. What was found
two defects Low: `/logout` disconnects the token but **doesn't** disconnect the socket
(different from `/logout-all` and `DELETE /sessions/:jti` which already shipped
`KICK`), and the Burner guest id is only **32 bit** so two guests can share it
relay channels on a scale of tens of thousands of sessions.

## A. Fixed and verified (working tree, not yet committed)

| ID | Claim repairs | Proof | Verdict |
|---|---|---|---|
| N5-02 | Document `spqrRatchet.ts` states the module is used in production + three-layer gate | `git diff web/src/lib/spqrRatchet.ts` (paragraph replaced, referencing `docs/33` §33.10 and `spqrNegotiation`) | **Closed.** No more "unused" claims. |
| N5-03 | WASM artifacts missing → test failed, not silent skip | diff `spqrSession.test.ts`, `spqrRatchet.test.ts`, `spqrMessagePath.test.ts`: `if (!HAS_WASM) { describe(... expect(HAS_WASM).toBe(true)) }` | **Closed.** On this machine `HAS_WASM` is true so the suite remains 69/69; if the artifact is gone, a new test fails hard. |
| N5-04 | Uni limit comment corrected: parser only reads first frame, remaining bytes ignored | `git diff server/transport-sidecar/src/main.rs:803-812` | **Closed as documentation.** Comments no longer promise non-existent disclaimers. |
| N5-01 | Order cross-era v2 | no change | **Still open** (Low) — see §B. |

## B. Still open

| ID | Status | Notes |
|---|---|---|
| N5-01 | **Open** | Braid state remains one line per conversation and is cleared on new sessions; v2 line does not use era archives like v1. Need protocol decision (state per `sessionId` vs documentation that rotation disconnect pending v2 message). |
| F-13 | **Not verified** since pass 1 | `pnpm audit --prod` needs network. |
| CSP `style-src 'unsafe-inline'` | Open, deliberate | Not a script execution vector. |
| Race single-active-device sidecar | **Not verified** | Inherited from pass 4. |
| Coverage | Open | WASM KT, detailed `metrics.rs`, Rust/fuzz/E2E execution. |

## C. New regression

There isn't any. Working tree changes are just docs + tests + comments; no
touching on runtime logic. `tsc` server/web, oxlint, and both suites pass.

## D. New findings

| ID | Level | Concise |
|---|---|---|
| N6-01 | Low (High confidence) | `POST /api/auth/logout` revokes the refresh family but does not ship `force_logout`/`KICK`, unlike `/logout-all` (`auth.ts:1406-1408`) and `DELETE /sessions/:jti` (`sessions.ts:104-108`). Relay does not check the blacklist per frame, so open sockets still receive messages after logging out. |
| N6-02 | Low (High confidence in the mechanism) | Burner guest id = `randomUUID().substring(0, 8)` → **32 bit**, no uniqueness check (guest not persisted). Two guests share a relay channel on a scale of tens of thousands of sessions; content remains E2EE, metadata does not. |
| N6-03 | Information | `isVerified` is raised by PoW regardless of attestation tier, even though the register/WebAuthn path uses the same field to mean "device proof". Do not use as device evidence. |

## E. Test & checks this pass

- `npx tsc --noEmit` server: **exit 0**.
- `npx tsc --noEmit` web (including the SPQR working tree): **exit 0**.
- `npx oxlint server/src web/src`: **0 error**, 230 warning (`no-unused-vars`).
- `pnpm --filter nyx-server run test`: **779 tests, 777 passes, 0 fails, 2 skips**.
- `vitest run` 6 SPQR files: **69 tests, 69 passes** (6/6 files).
- Not executed: `cargo test` (spqr-wasm/sidecar — important because working
  tree change `main.rs`), E2E, `pnpm audit --prod`, Go KT test, drill, fuzz.

## F. Recommended follow-up sequence

1. **N6-01** — three lines in `/logout`: send `force_logout` + `KICK` with
   `deviceId` of the refresh token, same as `DELETE /sessions/:jti`.
2. **N6-02** — use full guest id (36 char UUID or 16 byte base64url);
   there are no additional costs, and `burnerLimiter` still limits creation.
3. **N5-01** — disconnect braid archive per `sessionId` or document that
   session rotation disconnects unsent v2 messages.
4. Run `cargo test` for sidecar after change `main.rs`, then F-13
   (`pnpm audit --prod`) before release.
