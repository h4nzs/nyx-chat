# Pass 19 Part C — security review notes

Date: 2026-12-04. Scope: removal of residual device classic identity
(`Device.publicKey`/`signingKey`, `PreKeyBundle.identityKey`/`key`/`signature`,
`OneTimePreKey.publicKey`, `cryptoVersion`) from scheme, contract `@nyx/shared`,
worker, client, server, and gate `check-pq-only`.

## Properties that changed and why

1. **Device identity = X-Wing + ML-DSA-65.** Bundle now
   `{pqIdentityKey, signingKeyV2, signedPreKey.pqKey}`; OTPK `{keyId, pqKey}`.
No classical DH is missing from the v2 pathway: the X3DH v2 transcript is present
   binds `responderPqIdentityKey` since Part A, and the classical chord does not
   never used for DH/signature on that line.
2. **`sealForDevice`/`openSealedForDevice` murni X-Wing.** Parameter
`_classicalPublicKey`/`_classicalPrivateKey` is deleted, not ignored: no
   there are other calls that can look as if they use classic keys.
3. **Vault key root (`shadowVaultDb.getVaultKey`).** Dropped
   (`crypto_generichash`) from the device's **X-Wing private key**. Previously it came from
   the X25519 private key. Consequence: a local vault (`.nyxbak`/SQLite) created
   before this change can no longer be opened. Legitimate because pre-launch without
   user data (docs/43 §43.1); no second read path is added.
   The key remains per-device and never exits the process.
4. **Device identity in group key distribution** (`groupMailbox`,
   `targetDeviceKey`, `senderDeviceKey`) is now the base64url of `pqPublicKey`.
   Pencocokan penerima (`resolveDeviceSigningKeys`, `storeReceivedSessionKey`,
skip own device distribution) uses the same value, so
   `signingKeyV2` is used to verify messages always belong to that device
   intended — not another device that happens to share a classic identity.
5. **Signature ratchet group** only ML-DSA-65 (`sigV: 2`); workers no longer
   received/used `signingPrivateKey` Ed25519. Fixed v4 signature
   `ML-DSA(domain GROUP, n || ciphertext)` — no changes to data
   signed, only the primitives are singletons.
6. **Safety number** = `pqIdentityKey (1.216 B) || signingKeyV2 (1.952 B)` for
   both parties, exact length. No more 32/64 B or field normalization
   empty: Missing/wrong length `signingKeyV2` rejected verification
   (fail-closed) instead of producing comparable numbers.
7. **Device linking.** `linkTag` menandatangani
`{token, pqPublicKey, signingKeyV2}`; Old devices reject that claim
   The `pqPublicKey`/`signingKeyV2` don't match, and the server still won't work
   create tags (does not hold QR secrets).
8. **Burner.** 4-part exact link `#roomId:hostUserId:hostDeviceId:pqPk`;
   the parser rejects 5/6 parts (old format). Guest compares `userId`,
   `deviceId`, and `pqPk` with the host row on the server — `userId` is mandatory,
   because without that the attacker can create a room with his own key then
   pasting the victim's userId in the link. The host bond is not weakened: `pqPk` is
   the key that X-Wing actually uses, and `classicalPk` that used to come along
   compared to no longer being used for anything.
   Worker burner has previously only read `hostPqPk`/`hostPqSk`,
   so deleting classic fields in the client doesn't change the wire.

## That doesn't change

- Padding 8 KB, envelope XChaCha, format at-rest `ENC2:`/`ENC1:`, domain
separation ML-DSA, and handshake transcript size v2.
- `LINK_TAG_TRANSCRIPT_VERSION` remains `'1'` (pre-launch; no legacy link).
- The server still does not hold plaintext or identity; KT logs only receive
  public materials.

## Follow-up — v1 signature path removed

`group_ratchet_decrypt`/`group_decrypt_skipped` still accepting
`senderSigningPublicKey` + `signatureVersion` optional although no manufacturer
`sigV: 1` again. That path is removed: worker/proxy accept only
`senderSigningKeyV2` (required) and verify ML-DSA-65 domain `GROUP`, without
branch `signatureVersion ?? 1` that could pass Ed25519. Resolution
`senderSigningKey` Ed25519 (receiver state + fallback `fetchPreKeyBundles`) ikut
removed because it is only used for that parameter — one fetch bundle path
per group message is lost. `store/verification.ts` removes the `migrated` flag
never `true` (no legacy format migration since purge).

Wire `sigV` in the envelope is still written `2` and remains validated `!== 2` in
receiver: it's the only format marker, not the second line.

Verification: web `tsc -b` (0), `oxlint src` (0 errors; 177 warnings, down from
180), `vitest run src/lib/__tests__/groupV4Signature.test.ts` (4/4 lulus).
Not run: full suite, e2e, browser test.

## Follow-up — carrier `senderSigningKey` (Ed25519) removed

Second path remaining after v1 verification is missing: `senderSigningKey` Ed25519 still
written to receiver state (`GroupRatchetState.signingKey`) and passed on
the entire group distribution envelope, even though there are no more verification readers.
All deleted:

- **Receiver state:** field `signingKey` removed from `GroupRatchetState`
  (`types/crypto-common.ts`) and from read/write/archive/list `keychainDb.ts`;
  `handleGroupKeyDistribution` no longer accepts `senderSigningKey`, no
  computes `effectiveSigningKey`, and does not write it to state (incl
  same era replay track). `resolveDeviceSigningKeys` now only returns
  `signingKeyV2`.
- **Envelope distribusi:** `groupMailbox` (`ss`), `transportClient`
  (`session:new_key`, `emitGroupKeyDistribution`, `emitGroupKeyFulfillment`),
`socketListeners`, `messagePipeline`, `store/message`, and
  `ReceiveKeyPayload` no longer carries/forwards that field.
- **Server:** `group:fulfilled_key` no longer copies `senderSigningKey` to
  relay `session:new_key` or to `content` SYSTEM (this field only public
  forwarding, never read by server); `SystemMessagePayload` in
  `@nyx/shared` is also cleaned.
- **Test:** fixture `groupMailbox`/`keychainDbPersistence`/`realtimeHandlers`/
  `senderIdentity` no longer contains that field. Mock `@utils/crypto` in
  `groupMailbox.test.ts` complements `getMyPqIdentityKeyB64` (previously not
  exists so that the device's hint filter discards all envelopes — two red tests
  unrelated to this change).
- `docs/04`, `docs/16`, `docs/26`, `docs/28` documents updated: source
  verify group is `signingKeyV2` of envelope v4, not field Ed25519.

Verification: `pnpm --filter @nyx/shared run build` (0), web `tsc -b` (0),
`oxlint src` (0 error / 177 warning), server `tsc --noEmit` (0);
`vitest run groupMailbox + keychainDbPersistence + groupV4Signature` (29/29);
server `tsx --test realtimeHandlers + senderIdentity` (45/45). No
run: full suite, e2e, browser test.

## Verify

`pnpm --filter @nyx/shared run build`, `prisma generate` + server `tsc`, web
`tsc`, `go vet` + `go run . -check` (no drift), `node scripts/check-pq-only.mjs` (0 files, baseline & exceptions `{}`), `pnpm run check:status`, `pnpm run lint` (0 errors), build web+server. The affected test
run: server `{pqBundle,keyBundle,burnerRooms,deviceLinking,linkHistory, keyTransparency,ktIdentityLog,pirSnapshotJob,realtimeHandlers,mappers}` and web
`{deviceLinkTag,linkHistory,contactStore,burnerSession,pqHandshake, x3dhOracleVectors,x3dhOracleInterop,peerIdentityTrust,ktBundleProofV2, groupV4Signature}` — all pass.

## Tindak lanjut pasca-review (2026-12-04)

The two raw SQL consumption OTPKs on `server/src/routes/keys.ts` are still using
`RETURNING id, "keyId", "publicKey", "pqPublicKey"` even though it is a column
`OneTimePreKey.publicKey` has been removed in Part C. Because tsc doesn't read raw
The SQL and error are swallowed by `catch`, both paths will always send the bundle without
`oneTimePreKey`. Fixed to `RETURNING id, "keyId", "pqPublicKey"`;
The regression guard in `tests/keyBundle.test.ts` ensures only two RETURNINGS
valid and there is no remaining `"publicKey"`. Behavioral consequences have not been tested against
Real Postgres (unit tests only check the source).

API contract documents that still mention classic fields are also aligned:
`docs/12` (register/login/link-claim, bundle/OTPK/public-keys/initial-session),
`docs/14` (keygen + model identitas), `docs/16` (routing `targetDeviceKey`),
`docs/34` (KT v2 value), `docs/40` (payload linking + transcript tag), and
`docs/04` (vault + penyimpanan OTPK).
