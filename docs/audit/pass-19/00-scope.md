# Pass 19 — Scope: remove device classic identity

Status: **completed (2026-12-04)**. Step 1 (`pqSignature`), **Part A+B**
(X-Wing transcript + new KT log values, oracle/worker/proxy/client/server), and
**Part C** (scheme, shared contract, vault/keygen, seal, burner, safety number,
gate) has been executed. Part C security review notes:
[`03-security-review-c.md`](./03-security-review-c.md). Plan below stay
as a record of work order, not remaining work.

**Detailed execution plan (verified to code, replacing rough order in
bottom): [`01-execution-plan.md`](./01-execution-plan.md).** Corrections made
put in there: the burner link is now 6 parts (instead of 5) and will be **4
part** without a version marker, the KT value parser uses the exact length (not
minimum), and the payload worker no longer needs a classic identity at all.

Policy reference: `docs/43` §43.1 (one version, no second read path),
§43.4 (crypto audit), `AGENTS.md` (greenfield, no compatibility).

**Revised 2026-12-03:** due to pre-launch no data, plan no longer used
schema/version markers for old data (no `scheme` pin, fingerprint prefix,
vault tag, or burner link marker). See the "Principles" section in
`01-execution-plan.md`.

## Decisions

One device = **one identity**: X-Wing (X25519 + ML-KEM-768) for KEM and
ML-DSA-65 for signature.

X25519 **wasn't** removed from inside the X-Wing. That's a hybrid hedge, not an identity
second; removing it only saves 32 B public key + 32 B ciphertext while
loses hedge and exits the construct used libsodium/circl.
What was removed was **separate classic identity**, which on X3DH v2 is not
doing DH at all:

- `Device.publicKey` (X25519) and `Device.signingKey` (Ed25519);
- `PreKeyBundle.identityKey`, `.key`, `.signature`, `.cryptoVersion`;
- `OneTimePreKey.publicKey`;
- `Device.cryptoVersion` (always 2 in practice).

`responderIdentityKey` in the transcript is only co-signed. Replace it
with the X-Wing key being **really** the target of `ctId` even more so
strong: the transcript binds to the key that is used, not to other keys that are not
berperan.

## Byte budget (measured from code)

Bundle v2 ≈ 14,7 KB base64url:

| Fields | base64url | Notes |
|---|---|---|
| `pqIdentityKey` | 1.622 | X-Wing 1.216 B |
| `pqKey` | 1.622 | X-Wing 1.216 B |
| `signingKeyV2` | 2.603 | ML-DSA-65 1.952 B |
| `signatureV2` | 4.412 | ML-DSA-65 3.309 B |
| `pqSignature` | 4,412 | **deleted pass-19 step 1** |
| classic fields (`identityKey`, `key`, `signature`) | ±215 | deleted in step 3 |

Wire handshake v2 = `4 + 1120×2 (+1120) + 3309`; it **does** not contain keys
identity, only ciphertext and signature. So classic identity erasure does not
change the message wire size at all. Messages remain 8 KB (padding traffic cover) —
no message bandwidth savings, and padding is not permitted reduced.

## File map (all touch points)

### Contract & schema
- `server/prisma/schema.prisma` — `Device` (discard `publicKey`,
  `signingKey`, `cryptoVersion`; `pqPublicKey`/`signingKeyV2` is mandatory),
  `PreKeyBundle` (remain `pqIdentityKey`, `pqKey`, `signatureV2`),
  `OneTimePreKey` (remain `pqPublicKey`).
- `packages/shared/src/pqBundle.ts` — `BundleV2SigningFields` → `{pqIdentityKey, pqSignedPreKey, signingKeyV2}`; `BUNDLE_V2_FIELD_LENGTHS` ikut.
- `packages/shared/src/pqHandshake.ts` — `responderIdentityKey` (32 B) →
`responderPqIdentityKey` (1.216 B), `assertLength` wear
  `XWING_PUBLIC_KEY_BYTES`.
- `packages/shared/src/types.ts` — `ISignedPreKey` → `{pqKey}`,
`IOneTimePreKey` → `{keyId, pqKey}`, `IDeviceTemplate`/`IPreKeyBundle` without
  `identityKey`/`signingKey`; `Participant`/`ProfileUser`/`ContactRecord` only
  `pqPublicKey` + `signingKeyV2`.
- `packages/shared/src/ktValue.ts` — finished log value
  `version|keyVersion|pqIdentityKey(1216)|signingKeyV2(1952)|day`. Format name
  `nyx-kt-value-v2` is retained because the log has never been written (pre-launch);
  Go treats values ​​as opaque, so there is no Go change.

### Server
- `server/src/utils/keyBundle.ts` — `toDeviceTemplate`,
  `toPublicDeviceBundle`, `requireBundleDevice`, `toOneTimePreKey`.
- `server/src/utils/mappers.ts` — `hoistKeys`, `toParticipant`,
  `PrismaUserProfileInput`, `HoistedDevice`.
- `server/src/routes/keys.ts` — zod body, verify `signatureV2` (required, not
  optional), upsert bundle/device, `identityKeysChanged`/`publishIdentityKeyChange`,
  `select` in `/public-keys`, `RETURNING` OTPK (`publicKey` → `pqPublicKey`),
  `/initial-session` (return `initiatorSigningKeyV2`).
- `server/src/routes/users.ts` — `PUT /me/keys` (zod + update + log KT).
- `server/src/routes/auth.ts` — `POST /register` (zod + `devices.create` + log
KT), re-sync keys at login, and **remove** opt-in blocks
  `KT_V2_BACKFILL_ON_LOGIN` (ikut `docker-compose.yml`, `scripts/check-status.mjs`,
  `STATUS.md`, docs/10/34/36/43).
- `server/src/network/realtimeHandlers.ts` (device identity 624/713/730),
  `server/src/utils/deviceLinking.ts` (pending link 32 B), and
  `server/src/pir/snapshot.ts` + `server/src/jobs/pirSnapshot.ts` (rekaman PIR
load `publicKey`/`signingKey`) — also changed; see C8 in
  `01-execution-plan.md`.
- `server/src/utils/ktIdentityLog.ts` — `IdentityKeyChangeInput` only
  `pqIdentityKey` + `signingKeyV2`; `identityKeysChanged` compare both of them;
  `backfillKtV2IdentityOnLogin` **deleted in the same commit** — ia calls the
  old form `publishKeyTransparencyEntry`, so leave it alone make `tsc` file.
- `server/src/utils/keyTransparency.ts` — `KtLogEntryInput` without
  `identityKey`/`signingKey`; `encodeKtValueV2` new shape.
- `server/scripts/{kt-v2-drill-entries,client-drill-seed}.ts` +
  `web/scripts/client-restore-drill.ts` / `scripts/client-restore-drill.sh` —
construction of test values/bundles takes a new form. `audit-v1-residuals.ts`
  **removed** (Device v1 concept no longer exists), along with
  `server/tests/legacyV1Metrics.test.ts` and counter `LEGACY_V1_USAGE`.

### Client — crypto
- `web/src/workers/crypto.worker.ts` — `registerAndGenerateKeys` is no longer available
  derived classic `encryption`/`signing`/`signedPreKey`; `storePrivateKeys`/
  `retrievePrivateKeys` is just `pqEncryption`/`pqSignedPreKey`/`signingV2`/
  `masterSeed`; `generate_otpk_batch` is X-Wing only; `x3dh_v2_*` wears
  `responderPqIdentityKey`; `burner_dr_init_*` without `hostClassicalPk`.
- `web/src/store/auth.ts` — upload PQ-only bundle; accessories **deleted**
  (`getEncryptionKeyPair`/`getSigningPrivateKey`/`getSignedPreKeyPair`, including the
  wrapper `getMyEncryptionKeyPair` in `utils/crypto.ts:916`) and all callers
  converted (C8). `shadowVaultDb.getVaultKey` (vault key from private key
  classic) and `groupMailbox` (device identity) are required to select the PQ root automatically
  aware — not a name change.
- `web/src/utils/crypto.ts` — `PreKeyBundle` without classic fields;
  `establishSessionFromPreKeyBundle` sends `responderPqIdentityKey`;
  `sealAdminTokenEnvelope`/`openSealedForDevice` being pure X-Wing
  (`pq_box_seal_v2`); `peerClassicalPk`, `senderDeviceKey`, group state id
  using `pqIdentityKey`.

### Client — identity surface
- `web/src/utils/safetyNumber.ts` — fingerprint = canonical order
`pqIdentityKey` + `signingKeyV2` (without X25519/Ed25519).
- `web/src/lib/deviceLinkTag.ts` + `deviceLinking.ts` — transcript tags only
  `{token, pqPublicKey, signingKeyV2}`; `LINK_TAG_TRANSCRIPT_VERSION` fixed
  `'1'` (no old form ever used).
- `web/src/store/burner.ts` — link **6 parts → 4 parts**
  (`#roomId:hostUserId:hostDeviceId:hostPqPk`); `hostClassicalPk`,
`guestClassicalPk`, `pqOnly`, and `burnerVersion` are missing from state/payload,
  and `classicalPk` is missing from the room creation body + server room status.
- `web/src/lib/linkHistory{Export,Client}.ts`, `historyArchiveSignature.ts`,
  `peerIdentityTrust.ts`, `messagePipeline.ts`, `store/{message,conversation,verification}.ts`,
  `components/{UserInfoPanel,UserInfoModal,ProfilePage,LinkDevicePage,Restore}.tsx`
— replace `publicKey`/`signingKey` with `pqPublicKey`/`signingKeyV2`; UI
  "fingerprint" displays the X-Wing key.

### Vectors, tests, tools
- `tools/dr-oracle/main.go` — `handshakeV2Transcript` (the 1,216-byte identity),
`x3dhV2Recipient`/`interopRecipientRequest` without `identityKey`/`signedPreKey`
  classic; then `go run . -write` **and** `-check`.
- `web/src/lib/__tests__/fixtures/x3dhOracleVectors.json` — regeneration.
- `web/src/lib/__tests__/{pqHandshake,x3dhOracleVectors,x3dhOracleInterop,deviceLinkTag,linkHistory,burnerV2RootKey}.test.ts`,
  `server/tests/{pqBundle,keyBundle,ktIdentityLog,keyTransparency}.test.ts` — adjust shape.
- `scripts/pq-only-baseline.json` + `pq-only-exceptions.json` — final target
`{}` and tier `hybrid-v2-identity` removed from `scripts/check-pq-only.mjs`.
- `docs/{03,04,14,17,36,43}`, `STATUS.md` (if capability changes),
  `CHANGELOG.md`.

## Work order (one pass, sequentially)

1. `schema.prisma` + `packages/shared` (bundle, transcript, types, ktValue) →
   `pnpm --filter @nyx/shared run build` + `npx prisma generate`.
2. `tools/dr-oracle` also changes **before** the client, then `-write` → `-check`.
3. Worker + proxy + `store/auth.ts` (keygen/recovery/OTPK).
4. `utils/crypto.ts` (handshake, seal, group state) + `messagePipeline.ts`.
5. Kontrak API server (`keys`, `users`, `auth`, `ktIdentityLog`,
   `keyTransparency`, `mappers`, `keyBundle`).
6. Client identity surface (safety number, device link, link history, burner,
   profile UI).
7. Gate: `node scripts/check-pq-only.mjs` (target 0 files), delete tier
   `hybrid-v2-identity`, `pq-only-baseline.json` → `{}`.
8. Document + CHANGELOG + this ledger.

## Verify

```
pnpm --filter @nyx/shared run build
(cd server && npx prisma generate && npx tsc --noEmit)
(cd web && npx tsc --noEmit)
pnpm -r --if-present run test
(cd tools/dr-oracle && go vet ./... && go test ./... && go run . -check)
node scripts/check-pq-only.mjs
pnpm run lint
```

`pnpm -r run build` (web `tsc -b && vite build`) before closing the pass, because
`@nyx/shared` is consumed from `dist/`.

## Risks to be aware of

- Handshake transcript changed → all old sessions cannot be continued. Safe
  just because of pre-launch without data; do not run if there are live clients.
- KT log value changed shape. There are no old logs in greenfield; when it's in
  dev environment, discard — do not translate (no second reader allowed).
- Local browser dev data (identity pins, verified fingerprints, the vault,
burner link) is in the old format and will be rejected in the new form. Clean once;
  no need for compatibility code because there are no users yet.
- `AGENTS.md` requires a written security review for property changes
  crypto; Note the review results in this ledger pass before merging.
- Don't shrink the 8 KB padding "because it saves bytes": the real savings are in
  bundle and storage, not ordered.

## What has been completed in this pass

**Part A+B (2026-12-04).** Handshake v2 transcripts are now binding
`responderPqIdentityKey` (1.216 B); the KT log value becomes 3,174 B without the field
classic; `backfillKtV2IdentityOnLogin` + `KT_V2_BACKFILL_ON_LOGIN` flag removed;
oracle vector and KT fixture are regenerated (`go run . -write`, `kt-v2-fixtures`).
Handler `x3dh_v2_*` no longer accepts classic identity; peer pin and verdict
KT only compares the PQ key (`logPqIdentityKey`).

`PeerIdentityTrust` only reads blob `nyx_peer_identity_v1`. Pin read path
old `ID_PUB_*` (`legacyTrustedKey`) and helper `savePeerIdentityKey`/
`getPeerIdentityKey` deleted; table `identityKeys` just keeps the key
profile (`saveProfileKey`) and follow the backup/wipe path.

`PreKeyBundle.pqSignature` removed from schema, contract `@nyx/shared`, response
server (`keyBundle.ts`), validate/upsert `routes/keys.ts`, client API type, and
bundle delivery (`store/auth.ts`). That field is never read by the v2 path
(bundle authentication is in `signatureV2`), so there is no loss of security.
Measurable effect: one bundle down ±4.4 KB base64url (±30%), and one call
`crypto_sign_detached` is missing from `web/src/store/auth.ts` (the baseline gate
lets the PQ-only count drop 2 → 1).
