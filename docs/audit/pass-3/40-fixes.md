# Pass 3 — Perbaikan

Date: 2026-11-01. Finding base: `10-delta.md`, `20-findings.md`,
`30-crypto-handshake.md`. No protocol/crypto wire changes: fix
resides in endpoint authorization, local OTPK accounting, and session establishment gateway.

| ID | Repair | File | Proof/test |
|---|---|---|---|
| **N3-01** | `POST /api/session-keys/:conversationId/ratchet` is now **fail-closed**. Gate sequence: payload form (stamp **500** key, `sessionId` ≤128, `deviceId` ≤128, `encryptedKey` base64url ≤8 KB, duplicates merged) → caller must be **proven participant** via proof that he cannot write himself for the conversation (token membership line, opaque tagged receipt, **or** the device has a line `SessionKey` marked `issuedByServer` from conversation creation) → each `deviceId` must be a real device and **already registered** in that conversation (ratchet = rotation, not registration), and other people's devices are allowed only if the owner is also a proven participant. Without it **403** (`SESSION_KEY_NOT_PARTICIPANT` / `SESSION_KEY_UNKNOWN_DEVICE` / `SESSION_KEY_NOT_ENROLLED` / `SESSION_KEY_UNKNOWN_PEER`). | `server/src/utils/sessionKeyRelayGuard.ts` (new), `server/src/routes/sessionKeys.ts`, `server/prisma/schema.prisma` (`SessionKey.issuedByServer`), `server/src/routes/conversations.ts` | `server/tests/sessionKeyRelayGuard.test.ts` (9 tests): outsider 403 without touching table `Device`; participants may use their devices; 1:1 can be via receipt; the victim's device (not yet registered) is rejected; registered devices belonging to non-participants remain rejected; bootstrap via create line; own device without proof of permanent participant 403; `deviceId` ghost rejected; stamp/format rejected; duplicates merged |
| **N3-01 — ratchet revived** | The ratchet endpoint is used again via a valid path: `POST /api/conversations` receives `initialSession` (server written line, `issuedByServer: true`) and `startConversation` now seals the initial session key to the peer device before calling that endpoint (best-effort — sealing failure does not fail chat creation). `ensureAndRatchetSession` uses the same sealer (`sealSessionKeyForParticipants`), stores local keys **only after** the server replies 2xx, and preserves `status` server errors (403 differentiated from local bugs). Two latent build path bugs are also fixed: the `initiatorCiphertext` field (not in the schema → `createMany` throws) and the X3DH ciphertext obligation that regular session key distribution does not have. | `web/src/utils/crypto.ts` (`sealSessionKeyForParticipants`, `buildInitialSessionForConversation`, `ensureAndRatchetSession`), `web/src/store/conversation.ts` (`startConversation`) | `tsc` web 0; handshake suite 17/17; server behavior locked 9 guard tests |
| **N3-01 continued** | Layered defenses on the view-once path: if a message has a **recipient list** (new line), the opener must be on that list — so memberships faked before the above gate exists cannot delete/empty someone else's view-once. Old messages without register → `null` → old behavior. | `server/src/utils/viewOnceRecipients.ts` (`isAddressedViewOnceRecipient`), `server/src/network/realtimeHandlers.ts` | `realtimeAuthorization.test.ts`: "fake membership still can't delete other people's view-once" (no `delete`, no `message:viewed`, no opening logging) |
| **N3-02** | The OTPK regenerate path now removes local prekeys **after successful derivation**, the same as the normal path. Failed regenerates do not delete (the fallback underneath does reject OTPKed blobs). | `web/src/utils/crypto.ts` (`deriveSessionKeyAsRecipient`) | checked `tsc` website; handshake behavior does not change for success path |
| **N3-03** | The `keyId` OTPK derivation uses `DataView.setUint32(…, true)` (explicit little-endian) in **both** places (batch generation + regenerate). On a little-endian host the bytes are identical to the old behavior, so there is no migration; The only thing that has changed is that the big-endian platform previously could not regenerate the same OTPK. | `web/src/workers/crypto.worker.ts` | `tsc` web + handshake suite |
| **N3-04** | Verified: `fetchPreKeyBundle` **doesn't** call KT, but `establishSessionFromPreKeyBundle` calls `observePeerIdentityKey`, which drops the username (`resolvePeerUsername`) and checks the logs; the result is just `console.warn`. Now `status === 'changed'` (TOFU change **or** `mismatch` log conflict on first contact) **throws** `IDENTITY_CHANGED` before the session is established — unverified keys are not used to encrypt. `unavailable` (dead log) remains non-blocking, as per audit F-09 (banner "unproven"). | `web/src/utils/crypto.ts` (`establishSessionFromPreKeyBundle`) | `tsc` web; negative handshake control still passes (`x3dhOracleVectors`) |

## Which is still open (honest)

| Item | Status |
|---|---|
| **F-13** `pnpm audit --prod` | Not yet running on this pass/3 (needs network). Pass 2 claims remain unverified. |
| **`style-src 'unsafe-inline'`** | Intentional (block `<style>` loader). Not a script execution vector; don't call it "full CSP". |
| **Regenerate OTPK failed** | If regenerate fails, the prekey **isn't** removed and the handshake falls into a non-regenerate path that rejects the OTPKed blob. Consequence: the message cannot be decrypted; The prekey remains recorded until the next refill. This is old behavior that has not been made worse. |
| **N3-03 migration** | Vaults from big-endian platforms (not present in practical targets) will not regenerate old OTPKs; there is no upgrade path because there is no big-endian deployment. |
| **Ratchet on old conversation** | Conversations created **before** this change do not have the line `issuedByServer`. Participants there receive proof via receipt after the first message is read (line `mark_as_read`) or membership line; until it is there, the server answers 403 `SESSION_KEY_NOT_PARTICIPANT` and the client does not save the new key. |

## Checks

- `npx tsc --noEmit` (server) → exit 0.
- `npx oxlint src tests` (server) → **0 errors** (46 warnings old `no-unused-vars`).
- `npx tsx --test` on `sessionKeyRelayGuard`, `realtimeAuthorization`,
  `viewOnceRecipients`, `schemaPrivacy`, `sessionKeys` → see results in commit.
- Web: `npx tsc --noEmit` + `vitest` (pqHandshake, x3dhOracle*) after changes
  `crypto.ts`/`crypto.worker.ts`.
- Not running: E2E Playwright/WebTransport, `cargo test`, Go KT test,
  `pnpm audit --prod` (requires network/toolchain).
