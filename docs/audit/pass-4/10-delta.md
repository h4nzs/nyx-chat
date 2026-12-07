# Pass 4 — Delta report

Base: `7395c91e`. Pass report 1: `docs/audit/AUDIT_REPORT.md`.
Pass 2: `docs/audit/pass-2/`. Pass 3: `docs/audit/pass-3/`.
New find: `20-findings.md`. Transport focus verification: `30-sidecar.md`.

## One paragraph summary

The four findings of pass 3 are **covered in the code**, and I verified them with
read paths that write data, not just tests: guard ratchet is now fail-closed
with the form order → reader → device, OTPK is consumed in both paths,
The derivation of `keyId` no longer relies on endianness, and session establishment stops
when the peer key changes. But the fix moves the gap one step:
`issuedByServer` (new participant proof anchor) written by
`POST /api/conversations` **without any validation** over `deviceId` — temporary
The tightly guarded ratchet endpoint can't actually write the anchor. As a result
anyone with an account can "register" other people's real devices
to a conversation he created, without notification, and that person becomes a *participant
proven* there (N4-01, Medium). On the transport side, the Rust sidecar turns out
implement a 32 KB limit only on bidi lines; uni path read **entirely**
stream to uncapped memory (N4-03, Low, authenticated clients only). Nothing
Critical/High findings.

## A. Fixed and verified (with code proof)

| ID | Claim repairs | Proof | Verdict |
|---|---|---|---|
| N3-01 | Ratchet fail-closed: payload form (cap 500, base64url, ≤8 KB, `sessionId` ≤128, `deviceId` ≤128, duplicates merged) → participant caller proven **without** using `SessionKey` (circular) → real & registered device | `sessionKeyRelayGuard.ts:70-105` (`normalizeKeys`), `:107-143` (`provenParticipants`), `:145-232` (`authorizeSessionKeyRelay`); route calls it before writing (`routes/sessionKeys.ts:63-69`) | **Closed on that endpoint.** Proof of using tokenized membership + tagged receipt + line `issuedByServer`, exactly as claimed. The rest of the gap is on the other route (N4-01). |
| N3-01 advanced | View-once: the opener must be in the recipient list if the message has a list | `realtimeHandlers.ts:970-985`, `viewOnceRecipients.ts:99-121` | **Closed.** `isRecipient` is checked first, then `isAddressedViewOnceRecipient`; `false` → `return` without `delete`, without `message:viewed`, without opening recording. The old message (`null`) reverted to the old behavior. |
| N3-02 | Regenerate OTPK removes local prekey after successful derivation | diff `crypto.ts:3315-3336` — `deleteOneTimePreKey(otpkId)` **previous** `return regenerated` | **Closed.** Normal and regenerate paths are now equivalent; regenerate fails does not delete (and the fallback underneath rejects OTPKed blobs). |
| N3-03 | `keyId` Explicit little-endian OTPK in both places | `crypto.worker.ts:985-990` (regenerate) and `:1546-1551` (creation), both `DataView.setUint32(0, keyId, true)` | **Closed.** On the little-endian host the bytes are identical → no migration; only the big-endian platform changed. |
| N3-04 | Peer key changing/conflicting with logs stops session establishment | `crypto.ts:3225-3235` — `throw new Error('IDENTITY_CHANGED: …')` before `from_base64` bundle/derivation | **Closed to `changed`.** `unavailable` intentionally does not block (F-09, banner). The claim "fetchPreKeyBundle does not call KT" matches the code I read. |
| Latent bugs create | `initiatorCiphertext` (not in the schema) and the ciphertext obligation X3DH | `routes/conversations.ts:210-222` — writes `initiatorCiphertexts`, can be `null`, `issuedByServer: true` | **Closed** for both bugs. |

## B. Still open

| ID | Status | Notes |
|---|---|---|
| F-13 | **Not verified** (since pass 1) | `pnpm audit --prod` needs network; not a single pass re-runs it. |
| CSP `style-src 'unsafe-inline'` | Open, deliberate | Not a script execution vector; don't call it "full CSP". |
| Coverage | Open | `routes/auth.ts`, `packages/spqr-wasm`, WASM KT, and the entire Rust executable remain unaudited. |

## C. New regression

There is no functional regression of `7395c91e` that I can prove: client
view-once unchanged, 1:1 build path remains `best-effort` (failure
sealing does not fail chat), and all server tests pass.

There is not regression but **weakening of the anchor**: evidence of new participants
(`issuedByServer`) can be printed via a non-validated line (N4-01), and
the "ratchet comes back to life" claim is incorrect because the function has no caller
(N4-02).

## D. New findings

| ID | Level | Concise |
|---|---|---|
| N4-01 | **Medium** (High confidence) | `POST /api/conversations` writes `SessionKey.issuedByServer` for any `deviceId`: no ownership/participant checks, no amount stamp, no base64/size validation (schema only `z.string()`). Someone else's real device can be "registered" without notification; the victim then appears in the attacker's presence, can be sent `typing`, and becomes a **proven participant** in that conversation (so the ratchet line for the device can be written). |
| N4-02 | Low | `ensureAndRatchetSession` **has no caller** in `web/src` (grep: definition only). CHANGELOG calls "life again". Additionally the bootstrap anchor only proves the **receiver** (the authoring device is intentionally bypassed during sealing), so the 1:1 authoring has no proof and will receive a 403 when the function is used. |
| N4-03 | Low | Sidecar: 32 KB limit enforced **before allocation in bidi lanes only**. The uni path reads the entire stream to uncapped `Vec` (`buffer.extend_from_slice`), then parses it with `usize::MAX`; `ServerConfig::builder()` does not set transport limits. Authenticated clients can hold sidecar memory, and >32 KB payloads are still forwarded to `nyx:upstream:*`. |
| N4-04 | Information | The URL ticket is only used if **both** `id` and `deviceId` exist; tickets without `deviceId` fall into the bidi auth line. Not a bug (fail-closed), but means a "half" ticket behaves like no ticket. |

## E. Test & checks this pass

- `npx tsc --noEmit` (server): **exit 0**.
- `npx oxlint server/src web/src`: **0 errors**, 230 warnings (unchanged from pass 3).
- `pnpm --filter nyx-server run test`: **775 tests, 773 passes, 0 fails, 2 skips**
  (70.7 s). Up 11 tests from pass 3 — match `sessionKeyRelayGuard.test.ts`
  (9 cases) and additionally `realtimeAuthorization`.
- `vitest run` (pqHandshake, x3dhOracleVectors, x3dhOracleInterop): **3 files,
  17 tests, 17 passes** (10.4 s) after change `crypto.ts`/`crypto.worker.ts`.
- `cargo test` **not** executed; there are no compile/test claims for Rust.

## F. Recommended follow-up sequence

1. **N4-01** — validate `initialSession` on `POST /api/conversations` with
   same rules as guard ratchet: cap 500, base64url ≤8 KB, and
   `deviceId` must belong to `userIds` (or the caller). This closes the printing path
   anchor without touching the format wire.
2. **N4-03** — apply stamp on uni line (read maximum `5 + MAX_BIDI_PAYLOAD_BYTES`
   then reject the rest) or set a QUIC transport limit; now the rule is 32 KB
   only applies to one of the three paths.
3. **N4-02** — resolve: delete `ensureAndRatchetSession` (and claim CHANGELOG),
   or call him and include the manufacturing device in the sealing so that the manufacturer is 1:1
   have proof.
4. F-13: run `pnpm audit --prod` before release.
