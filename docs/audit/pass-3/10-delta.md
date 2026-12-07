# Pass 3 — Delta report

Base: `3a658719`. Pass report 1: `docs/audit/AUDIT_REPORT.md`.
Pass 2: `docs/audit/pass-2/`. New discovery: `20-findings.md`.
Crypto focus verification: `30-crypto-handshake.md`.

## One paragraph summary

The three most important regressions/debts from pass 2 **closed and me
verify in code**, not just in tests: view-once works again (and now
cannot be used to delete regular messages), typing and 1:1 session key recovery
uses a per-conversation token, and the SYSTEM write gate rejects the member token
which is stale. Neither Critical nor High findings survive. But improvements
it raises `SessionKey` to **trust anchor**, and one finds **Medium**
just emerged from there: the line `SessionKey` is client-writable for the conversation
and any device (`routes/sessionKeys.ts`), so that the "participant" proof can
forged (N3-01). Crypto focus (handshake X3DH v2) found no weaknesses
authentication: transcript binds both identities + all ciphertexts, verified
before decapsulation, and there is no v1 fallback.

## A. Fixed and verified (with code proof)

| ID | Claim repairs | Proof | Verdict |
|---|---|---|---|
| REG-1 | View-once: recipient passes through participant evidence per conversation; event limited to `isViewOnce`; `message:viewed` only to proven participants | `realtimeHandlers.ts:929-1019` (`if (msg.isViewOnce !== true) return`, `isConversationParticipant`, `finalizeViewOnceIfAllOpened`); client unchanged (`Lightbox.tsx:38`) | **Closed.** 1:1 receiver has line `SessionKey` for device → `isRecipient` true → line cleared + `message:viewed` sent |
| REG-1b | View-once groups no longer delete other people's messages | `realtimeHandlers.ts:986-1000` (branch `isGroup`), `routes/messages.ts:145-172` (`content: null` only for those who have opened), `viewOnceRecipients.ts:120-135` | **Closed.** The row persists until the final opening, then is removed |
| REG-2 | Typing & `session:fulfill_response` using participant `conversationId` payload | `realtimeHandlers.ts:555-570, 634-670`; `conversationParticipants.ts:78-130` | **Closed** (with note N3-01) |
| REG-2b | Presence 1:1 lives without writing new membership lines | `presencePeers.ts:92-140` (two sources: membership + `sessionKey`) | **Closed.** 1:1 has session keys for all participant devices |
| N-02 | Typing filters are scoped to conversations | `realtimeHandlers.ts:556-566` | **Closed** |
| N-03 | SYSTEM write gate rejects stale tokens | `routingIdentity.ts:200-222` (`requireFresh`), `groupRealtimeAuth.ts:96-101` | **Closed**; `evaluateMemberToken` is used with `/api/groups/*` |
| N-01 | `GET /api/users/:id` is not anonymous | `users.ts:43` (`router.use(requireAuth)`) + explicit guard `users.ts:687` | **Closed** (pass 2 finding was indeed wrong; pass 2 correction accepted) |
| Leftover F-10 | `script-src` without `'unsafe-inline'` | `app.ts:101-124`; `style-src` fixed (disable block loader) | **Closed** for scripts; Residual `style-src` is recorded |
| F-11 | `storeReceivedSessionKey` does not install blind lock | `crypto.ts:3399-3448` — non-X3DH rejected, cross-check `initiatorSigningKeyV2` vs bundle, `return` before `storeSessionKeySecurely`; fulfiller must be participant (`realtimeHandlers.ts:640-647`) | **Closed** |
| F-12 / F-13 | Off & advisory variables | `40-fixes.md` §Residual; `oxlint` 236→**230** warning | **Closed** (I didn't reverify the F-13 — needs networking) |

## B. Still open

| ID | Status | Notes |
|---|---|---|
| F-13 | **Not verified** | `pnpm audit --prod` needs network. The pass 2 ("no known vulnerabilities") claim stands on one execution that I did not repeat. |
| CSP `style-src 'unsafe-inline'` | **Open, intentional** | `app.ts` still loads it for the block loader. Not a script execution vector; do not consider full CSP. |

There were no findings of Pass 1/Pass 2 with high levels that were still open.

## C. New regression

No functional regression of `3a658719`: client unchanged for view-once
and typing, and the third source of participant evidence is in production data (line
membership, tagged receipt, device session key). What emerged was
**collateral weakening**: participant evidence may be falsified (N3-01, `20-findings.md`).

## D. New findings

| ID | Level | Concise |
|---|---|---|
| N3-01 | **Medium** (High confidence) | `POST /api/session-keys/:conversationId/ratchet` simply checks for **existing** conversations, then writes `SessionKey` for any `deviceId`. Because pass 2 uses `SessionKey` as proof of participant, membership becomes **forgeable**: delete other people's 1:1 views, typing to random IDs, and presence of victims without ever interacting. |
| N3-02 | Low | OTPK regenerate pathway `return` before `deleteOneTimePreKey` → Local OTPK is never consumed (asymmetric to normal pathway). |
| N3-03 | Information | OTPK is derived deterministically from `masterSeed` + `keyId` via `Uint32Array` **host-endian**; "one-time" provides no post-compromise protection beyond masterSeed, and derivation depends on platform endianness. |
| N3-04 | UNVERIFIED | `pqSignature` bundle was never verified; authentication relies on KEM to `pqIdentityKey` + KT. Does `fetchPreKeyBundle` enforce KT **I haven't read yet** — otherwise MITM by the server when the first contact is not detected (new pin does not exist yet). |

## E. Test & checks this pass

- `npx tsc --noEmit` (server): **exit 0**.
- `npx oxlint server/src web/src`: **0 errors**, 230 warnings (down 6 from pass 2).
- `pnpm --filter nyx-server run test`: **764 tests, 762 passes, 0 fails, 2 skips**
  (79 s). Up 25 tests from pass 2 — matching the new tests
  (`conversationParticipants`, `viewOnceRecipients`, `cspPolicy`, view-once case
  group). This time the test **tests the form of real data** (what payload `Lightbox`
  there is, 1:1 without membership row), so previous REG-1/REG-2 failure
  will be caught.
- `vitest run` (pqHandshake, x3dhOracleVectors, x3dhOracleInterop): **3 files,
  17 tests, 17 passes** (10.9 s). This includes negative handshake control (key
  other verification rejected, ciphertext changed rejected, blob OTPKed without key
  local hard fail) and oracle DR interop. The full web suite is not running
  (531 s); file `web/src` that changed in `3a658719` (`api.ts`, `crypto.ts`,
  `messagePipeline.ts`) covered the above tests except CSRF line `api.ts`.

## F. Recommended follow-up sequence

1. **N3-01** — close write `SessionKey` for non-owned conversations
   caller (gate membership, and reject `deviceId` which is not a device
   caller/participant). This restores the credibility of the REG-1/REG-2 gate.
2. **N3-04** — ensure `fetchPreKeyBundle` enforces KT; if not, make it
   rejection (not warning) for handshake with `signingKeyV2` no
   terverifikasi.
3. **N3-02** — call `deleteOneTimePreKey` also on the regenerate line.
4. F-13: run `pnpm audit --prod` before release.
