# Pass 4 — Perbaikan

Date: 2026-11-01. Finding base: `10-delta.md`, `20-findings.md`,
`30-sidecar.md`. There are no changes to the wire protocol (transport frame, payload
E2EE, envelope) — improvements are in write path validation, sidecar read limits, and
completeness of participant evidence anchor.

| ID | Repair | File | Proof/test |
|---|---|---|---|
| **N4-01** | `POST /api/conversations` now validates `initialSession` with the same rules as guard ratchet via `authorizeInitialSessionKeys`: `sessionId` ≤128, cap **500** entries (zod `.refine` + validator), `deviceId` 1–128, `encryptedKey`/`initiatorCiphertext` **default base64** ≤8 KB, duplicates merged, and **owner of each `deviceId` must be in `userIds ∪ pembuat`** (`SESSION_KEY_FOREIGN_DEVICE`); unknown device → `SESSION_KEY_UNKNOWN_DEVICE`; empty list → `400 INITIAL_SESSION_EMPTY`. The rejection occurs **inside the transaction**, so the conversation is not created and the sandbox quota is returned (existing path `catch`). | `server/src/utils/sessionKeyRelayGuard.ts` (`authorizeInitialSessionKeys`), `server/src/routes/conversations.ts`, `server/src/utils/conversationSchemas.ts` | `server/tests/sessionKeyRelayGuard.test.ts` (+4 tests): third party device 403 and no lines written; participant device passes (optional ciphertext); ghost/base64 device false/empty rejected; 500 cap enforced |
| **N4-02** | Participant's proof anchor now **includes author**: `buildInitialSessionForConversation` adds `myId` to the participant list and uses `includeSelf: true`, so the author's own device also gets row `issuedByServer` — without it the 1:1 author doesn't have any proof (1:1s have no membership row, the receipt only comes after the peer reads) and the ratchet itself will be 403. The rotation (`ensureAndRatchetSession`) still passes through own device because the key is stored local. Claim "already autodialed" **corrected**: endpoint is secure and ready, but there is no autodialer in the UI yet. | `web/src/utils/crypto.ts` (`sealSessionKeyForParticipants` + `buildInitialSessionForConversation`), `CHANGELOG.md` | `tsc` web 0; handshake suite 17/17 |
| **N4-03** | Sidecar: **uni** path now stops reading at `FRAME_HEADER_BYTES + MAX_BIDI_PAYLOAD_BYTES + 1` bytes (was `extend_from_slice` indefinitely until stream closed) and parses with `MAX_BIDI_PAYLOAD_BYTES` (was `usize::MAX`), so payload >32 KB becomes `TooLarge` and never passes to `nyx:upstream:*`. Memory limit per stream is now the same as bidi lane. | `server/transport-sidecar/src/main.rs` | `cargo test` sidecar (see results in commit); datagram paths are allowed to use QUIC as the size limit |
| **N4-04** | Info, no code changes: URL tickets carrying only one of `id`/`deviceId` are intentionally treated as ticketless (fail-closed). It is noted here so that the operator issuing the half ticket does not think the ticket line is active. | — | — |

## Which is still open (honest)

| Item | Status |
|---|---|
| **F-13** `pnpm audit --prod` | Not yet running (needs network); Pass 2 claims remain unverified. |
| **`style-src 'unsafe-inline'`** | Intentional (block `<style>` loader). Not a script execution vector. |
| **"Half" ticket (N4-04)** | The fail-closed behavior is maintained, not changed: accepting a ticket without `deviceId` opens a weaker auth path. |
| **Race single-active-device in sidecar** | Note pass 4 as a verification gap (iterations `DashMap` + `insert` are not atomic). Not changed in this pass — it needed a design decision, not a mechanical patch. |
| **Coverage** | Full `routes/auth.ts`, `packages/spqr-wasm`, `spqrRatchet.ts`, WASM KT, and fuzz transport executions remain unaudited. |
