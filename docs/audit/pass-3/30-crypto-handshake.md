# Pass 3 — Focus verification: crypto worker & handshake

This area is **unread** on pass 1 and pass 2 (both states
so in `00-scope.md` respectively). What to check: X3DH v2 handshake
(X-Wing + ML-DSA-65), session key derivation, AEAD, Double Ratchet state in worker,
and session key distribution paths. Not checked: Rust SPQR, WASM KT, and
primitive implementation in `packages/shared`.

## 1. Handshake transcript binds identity and all ciphertext — OK

`packages/shared/src/pqHandshake.ts:154-173`:

```ts
return concatLengthPrefixed([
  initiatorSigningKeyV2, responderIdentityKey, ctId, ctSpk, ctOtpk ?? empty,
])
```

- Both identities enter the transcript, plus a fixed length per field
  (`concatLengthPrefixed`) so there is no connection ambiguity.
- Signed by the initiator with domain `PQ_V2_DOMAINS.HANDSHAKE`
  (`crypto.worker.ts:918-925`), verified receiver **before** decapsulation
  (`:950-955`, and identical to the regenerate path `:1000-1005`), then `throw`.
- Negative control already exists and passed in the repo: another verification key is rejected,
  ciphertext changed rejected (`x3dhOracleVectors.test.ts` — 9 tests, passed on pass
  this; two log line "invalid initiator signature" in stderr is control
  expected negative).

**Not found:** handshake without signature verification, verify after
decapsulation, or transcript without recipient key.

## 2. No fallback to v1 — OK

| Jalur | Perilaku | Bukti |
|---|---|---|
| Derivasi penerima | `if (handshakeVersion !== 2) throw` | `crypto.ts:3225-3228` |
| Session key storage | non-JSON-X3DH payload rejected with `return` | `crypto.ts:3560-3563` |
| Initiation | throw without `pqIdentityKey`/`pqSignature`/`signingKeyV2` | `crypto.ts:3136-3138, 3180-3186` |
| OTPKed blob without local key | throw, not the "other key" derivation | `crypto.worker.ts:966-970` — locked test (`x3dhOracleVectors.test.ts`) |

Consistent with the PQ-only claim on `docs/04` and no stealth path to
`crypto_box_seal`.

## 3. Nonce & AEAD — OK

- `xchacha_seal`/`xchacha_open` uses the canonical envelope `nonce(24)||ct`,
  base64url, key `memzero` in `finally` (`crypto.worker.ts:820-842`).
- `pq_box_seal_v2` creates a random nonce **per call** (`:858`) and
  delete it after use (`:863`).
- `dr_ratchet_encrypt` takes message key from `kdfChain(CKs)` then random nonce
  24 bytes per message (`:1681-1688`); no counter derived nonce can
  collision between messages.
- Fixed 8 KB padding (`padBuffer`, `:1691-1694`) → size does not leak content.

**Not found:** static nonce, nonce of `Date.now`, or no encryption
AEAD.

## 4. Zeroization — OK with one note

Key material removed in `finally`: derived seed & identity private key
(`:728-741`), shared secret KEM (`:855-857`, `:881-887`), state ratchet
(`:1703-1713`), regenerated OTPK (`:1030-1036`).

Note: `mlDsaSign`/`mlDsaVerify` accepts `Uint8Array` which was **copied** from
`signingV2.secretKey` (`:921-922`, `new Uint8Array(mySigningV2.secretKey)`) —
the copy is not `memzero`. The traces are small (temporary copy, GC) and the same
for all ML-DSA usage in the repo, so I recorded it as **Info**, right
finding: adding `memzero` to the copy is cheap, but not a leak
which can be proven.

## 5. Binding of `signingKeyV2` payload to peer bundle — OK

F-11 attack vector (attacker installs his own verification key in
payload) is closed in two paths, both reading the peer bundle and then comparing:

- message path: `messagePipeline.ts:361-367` → `initiatorV2KeyMismatch` → `throw`
  (`:395-397`);
- jalur sinkronisasi offline `session:new_key`: `crypto.ts:3515-3532` → `throw`.

After that the key is only installed if the X3DH v2 derivation is successful
(`crypto.ts:3419-3421` → `storeSessionKeySecurely`). So
`storeReceivedSessionKey` **does** install blind lock — pass 2 claim is correct.

## 6. Participant & view-once evidence — the mechanism is correct, the source is weak

`MessageViewOnceOpen`/`MessageViewOnceRecipient` save
`conversationScopedTag(conversationId, userId)` (peppered HMAC), not userId
(`schema.prisma:370-407`) — DB dump doesn't say who opened what, and
the document does not exaggerate. The calculation "all is unlocked" is wearing
`count(open) >= count(recipient)` with **filtered** recipient list
`filterConversationParticipants` and sender are discarded
(`viewOnceRecipients.ts:78-118`), so clients cannot trigger early deletion
by eliminating members — relay and register use the same source.

What is weak is not the mechanism but the **source of evidence of membership**: one of
three sources (`SessionKey`) are client writable. That's N3-01 in `20-findings.md`;
without that fix, REG-1 technically works for authorized users but
not resistant to authenticated users abusing the API.

## 7. Concise: what I didn't check

- `packages/spqr-wasm` (Rust) and `spqrRatchet.ts` — unaudited SPQR braid
  on this pass.
- Verify KT in WASM and anchor consistency; N3-04 marks the section
  **not proven**, not the part that has been proven wrong.
- ML-DSA/X-Wing arithmetic in `packages/shared` (used as primitive).
- Entire lock leak to main thread via payload `postMessage`:
  `dr_ratchet_encrypt` returns `mk` to the caller (`:1710`), which indeed
  message path required; I didn't trace all the callers of `mk`.
