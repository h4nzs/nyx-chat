# Pass-19 A+B — security review notes

Commit: `0190fa2a` (`feat(crypto): bind X-Wing identity in v2 transcript and streamline KT` log values). This change touches crypto properties, so
the reasons are noted here.

## What's changed

- **X3DH v2 transcript.** Byte `responderIdentityKey` (32 B, X25519) is replaced by
`responderPqIdentityKey` (1,216 B, X-Wing). The recipient signs the transcript with the
ML-DSA-65 device; sender verifies against `signingKeyV2` bundle. `HANDSHAKE_V2_VERSION` is
still `0x02` because there has not been a release yet (pre-launch greenfield, no
version/migration markers).
- **KT log value.** `version(1)|keyVersion(1)|pqIdentityKey(1216)|signingKeyV2(1952)|day(4)`
  = 3.174 B, parser demands **exact** length; field `identityKey` (32 B) and
  `signingKey` (32 B) is missing. `KtVerdict.logPqIdentityKey` is just comparing
  the PQ key, and the peer pin (`peerIdentityTrust`) receives the `pqIdentityKey` bundle.
- **Login backfill removed.** `backfillKtV2IdentityOnLogin` and flags
  `KT_V2_BACKFILL_ON_LOGIN` no longer exists; no writing path can
  produces the old value.

## Retained/tightened properties

- Fixed transcript binding: version, OTPK flags, initiator identity (X-Wing),
  recipient's identity (X-Wing), recipient's signed-prekey, OTPK if any, and third
  ciphertext. Negative controls prove the signature fails when either
  bytes changed — including when only **recipient PQ identity public key**
  that is claimed is different (the private key remains the property of the recipient).
- There is no more X25519 material in the transcript, so compromise the device's X25519 key
  Cannot shift handshake identity.
- KT log values ​​only contain public material; exact length rejects the value
  truncated/excessive, and `signingKeyV2` must be exactly 1.952 B
  (`KT_V2_SIGNING_KEY_INVALID`). Lost keys are distinguished as
  `IDENTITY_KEYS_MISSING`.
- Rotation only writes when the public material actually changes
  (`identityKeysChanged` compares PQ + ML-DSA), so re-upload that
  identical does not add entries.

## Residual risk (not regression, scheduled Part C)

- `Device.publicKey`/`signingKey`, `PreKeyBundle.identityKey`/`signature`, and
  the derivative X25519/Ed25519 in the keygen is still there; guard `check-pq-only` recorded two
  file `hybrid-v2-identity` with updated reasons. During the field
  it's there, the client still computes classic material, but the server no longer does
  read it in the v2 line and the transcript doesn't use it.
- `web/src/store/auth.ts` still signs classic `PreKeyBundle.signature`;
  the server ignores it. Deletions along with the fields are in Part C.

## Evidence

- `tools/dr-oracle`: `go vet ./...`, `go run . -write`, `go run . -check` hijau;
vector v1 is frozen unchanged.
- KT fixture regenerated (`kt-v2-fixtures`, value 3.174 B).
- Focus tests: `pqHandshake` (6), `x3dhOracleVectors` (10, including negative control
  another PQ identity), `ktBundleProofV2` (6), `peerIdentityTrust` (15),
  `keyTransparency`+`ktIdentityLog` (24) — all pass.
