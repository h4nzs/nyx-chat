# 06 — Test & Documentation Gap Analysis

## 6.1 Baseline test (executed)

| Suites | Command | Results |
|---|---|---|
| Server (`node:test` via `tsx`) | `cd server && pnpm run test` | **711 tests, 709 passes, 2 skips, 0 fails**, ~119 s |
| Web (`vitest`) | `cd web && pnpm run test` | see `01-baseline.md` (full rerun; first run truncated tool timeout, not test failure) |
| E2E Playwright | not executed | need Postgres + Redis + API + Vite + sidecar (+ coturn for `call.spec`) |
| Rust sidecars | not executed | toolchain exists (`cargo 1.95.0`), `cargo test` is not executed in this audit |
| Go KT | not executed | `go1.27.1` exists, `build.sh test` is not executed |
| `pnpm audit --prod` | run | 3 advisories (1 moderate, 2 low) |

## 6.2 Critical areas **without** tests that cover the findings in this report

| Priority | Tests that should be added | Close |
|---|---|---|
| 1 | `realtimeHandlers`: `message:view_once_opened` by third user → `message.delete` **not** called, event `message:viewed` not sent | F-01 |
| 2 | `realtimeHandlers`: `group:fulfilled_key` / `metadata:updated` with `conversationId` group to which the sender does not belong → rejected, no line SYSTEM | F-02 |
| 3 | `redisBridge`: `isActiveDeviceAllowed` when Redis GET error → `false`, and error results are not cached | F-04 |
| 4 | `messages.ts`: POST REST stores hash `deleteSecret`; DELETE with the same token → 204; no token → 403 | F-03 |
| 5 | `messages.ts`: pagination with row `seq: 0` still returns `nextCursor` as long as `hasMore` | F-07 |
| 6 | `uploads.ts`: `urlTtl` out of bounds → 400/ter-clamp; `fileRetention` negative/giant rejected | F-06 |
| 7 | `handlePresence`: `typing` with target outside peer → not sent; target > stamp → rejected | F-05 |
| 8 | `session:fulfill_response` + `storeReceivedSessionKey`: keys for other conversations/from non-participants never overwrite state | F-11 (after impact confirmed) |

Crypto invariant tests that **already exist** and are worth keeping: `cryptoKnownAnswer.test.ts`, `drProtocol.test.ts` (19 tests), `groupMetadata.test.ts`, `pqBundle.test.ts`, `mlDsa.test.ts`, `atRestSecrets.test.ts`, `schemaPrivacy.test.ts`, `dumpAudit.test.ts`, `senderIdentity.test.ts`, `tier2Residual.test.ts`, `clientVersion.test.ts`, `refreshReplay.test.ts`, `groupAccess.test.ts`, `realtimeHandlers.test.ts`, `gatewayParity.test.ts`.

## 6.3 Document ↔ code gap

| # | Documents | Claim | Reality | Level |
|---|---|---|---|---|
| D-01 | `docs/05-message-pipeline.md` §5.4 | "REST message send exists (`POST /api/messages`) but the client uses WebTransport when connected" | Client **never** uses `POST /api/messages`; offline = IndexedDB queue, not REST fallback. That route also doesn't save `deleteSecret` (F-03). | Misleading |
| D-02 | `docs/03-security-model.md` §3.3 | "Single active device: enforced server-side per-opcode" | True when Redis is healthy; **fail-open** when Redis errors and the results are cached 60 s (F-04). | Requires qualifications |
| D-03 | `docs/05` §5.1 | "Sidecar publishes `nyx:upstream:1`" | The code `pSubscribe('nyx:upstream:*')` then parses the opcode from the channel name — more general than written, not wrong. | Information |
| D-04 | `README.md` §KT | "An ML-DSA-65 log v2 runs alongside as dual-write; verification and reads still use v1" | According to `AGENTS.md` and docs/38 v1 was **deprecated** 2026-10-28 and clients only accept ABI 2. README seems to be lagging behind `STATUS.md`/docs/38. **Needs to be confirmed** with the repo owner before fixing (it could be that the README is intentionally conservative). | Misleading (likely stale) |
| D-05 | `README.md` §Crypto | "Double Ratchet (hybrid PQ) · SPQR ML-KEM Braid (v2)" | Accurate to code. The wording "Signal Protocol" (if present in the repo description) will over-state: there is no classic X3DH Signal. | Accurate |
| D-06 | `docs/04` §4.4 | "`pqSignature` is not verified on path v2" | Code-compliant — documented decisions, not bugs. | Accurate |

**Status 2026-11-01 (residuals closed):** D-01 (`docs/05` §5.4), D-02 (`docs/03`
§3.3) and D-04 (README §KT) are already synchronized to real behavior; D-03 is
just a general level difference (not drift). Look `pass-2/40-fixes.md` for the
complete list and tests.

## 6.4 Recommended sequence of test improvements

1. All realtime authorization tests (F-01, F-02, F-05) — cheap, and lock out current incorrect behavior.
2. Redis fail-open test (F-04) — a unit test with throwing mocks.
3. REST message contract test (F-03, F-07) — closes the D-01 document drift at once.
4. Test presign (F-06) and sync IDs (F-09) input limits.
5. Once the F-11 is confirmed: session key injection test (most valuable if it turns out the client received it blind).
